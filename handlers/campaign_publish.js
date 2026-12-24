'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  handlers/campaign_publish.js — Taline Campaign Manager: المعاينة والنشر والتأكيد وسجل التسليم (المرحلة 5)
 * ════════════════════════════════════════════════════════════
 *  التدفق: صفحة النشر → اختيار وجهات (قروبات/قنوات منفصلة) → «معاينة ونشر»: تُنشأ دفعة preview ويُرسل للمالك نفس المنشور
 *  بترتيب الأزرار الفعلي → «تأكيد النشر» (مرة واحدة، ذرّي) → نشر وجهة وجهة بوتيرة آمنة → تقرير بنجاح/فشل كل وجهة.
 *  المبادئ:
 *   - المالك فقط: authorize(ctx) في كل callback، وكل دالة قاعدة تتحقق من المالك أيضاً.
 *   - كل وجهة مستقلة: فشل وجهة لا يوقف غيرها. تُفحص الصلاحيات الحيّة (getChat + getChatMember) قبل كل وجهة.
 *   - لا إعادة إرسال مجهولة النتيجة: 429 فقط يُعاد بعد retry_after؛ أي خطأ اتصال أثناء الإرسال = «غير مؤكد» ولا يُعاد تلقائياً.
 *   - ما أُرسل يُسجَّل فوراً (campaign_post_messages) فلا يضيع معرّف رسالة حتى لو انقطعت العملية بعدها.
 *   - الدفعة تعمل في الخلفية بعد التأكيد (لا تحجب معالج التحديث)، والتقدّم يُحدَّث في رسالة المالك.
 *  حالة الحملة تصير «منشورة» قبل أول إرسال فعلي (لتعمل روابط الأزرار لحظة ظهور المنشور).
 * ════════════════════════════════════════════════════════════
 */
const logger = require('../utils/logger');
const K = require('../utils/campaign_kb');
const P = require('../utils/campaign_publish_plan');
const PUI = require('../utils/campaign_publish_ui');
const { toInfo } = require('./campaign_destinations');
const { MAX_TARGETS } = require('../database/campaign_publish_db');
const IX = require('../utils/campaign_interact_cfg');

const PUB_ACTS = new Set(['pu', 'pl', 'pt', 'pa', 'pn', 'pg', 'pp', 'pc', 'pb', 'ph', 'pr']);
const PACE_MS = 1100;                  // بين وجهة وأخرى
const STEP_GAP_MS = 350;               // بين رسائل الوجهة الواحدة
const MAX_RETRY = 2;
const MAX_RETRY_WAIT_S = 60;
const PROGRESS_EVERY_MS = 3000;
const PREPARE_COOLDOWN_MS = 3000;
const SELECTION_TTL_MS = 30 * 60 * 1000;
const MAX_PREVIEWS = 3;
const SEND_METHODS = new Set(['sendMessage', 'sendPoll', 'sendMediaGroup', 'sendPhoto', 'sendVideo', 'sendDocument', 'sendAnimation', 'sendAudio']);
const GENERIC_ERROR = 'حدث خطأ غير متوقع. حاول مرة أخرى.';

const errCode = (e) => {
  const c = e && ((e.response && e.response.error_code) !== undefined ? e.response.error_code : e.code);
  return Number.isInteger(c) ? c : null;
};
const errDesc = (e) => String((e && ((e.response && e.response.description) || e.description || e.message)) || '').replace(/\s+/g, ' ').slice(0, 200);
const retryAfterOf = (e) => {
  const v = e && ((e.response && e.response.parameters && e.response.parameters.retry_after) || (e.parameters && e.parameters.retry_after));
  return Number.isInteger(v) && v > 0 ? v : null;
};
const migratedTo = (e) => (e && e.response && e.response.parameters && e.response.parameters.migrate_to_chat_id) || (e && e.parameters && e.parameters.migrate_to_chat_id) || null;
/** نتيجة الإرسال مجهولة؟ (انقطاع/مهلة بلا رد من تيليجرام، أو خطأ خادم 5xx): قد تكون الرسالة وصلت. */
const isAmbiguous = (e) => { const c = errCode(e); return c === null || c >= 500; };
/** سبب عربي موجز للمالك. التفاصيل التقنية تذهب إلى السجل فقط. */
function reasonOf(e) {
  const d = errDesc(e); const c = errCode(e);
  if (migratedTo(e)) return 'تحوّلت المجموعة إلى مجموعة خارقة؛ أضفها من جديد في إدارة الوجهات.';
  if (c === 429) return 'تجاوز حد الإرسال لدى تيليجرام.';
  if (/message is too long|caption is too long|MESSAGE_TOO_LONG|MEDIA_CAPTION_TOO_LONG/i.test(d)) return 'النص أطول من حد تيليجرام.';
  if (/can't parse entities|can not parse entities/i.test(d)) return 'تنسيق النص غير صالح.';
  if (/BUTTON_URL_INVALID|wrong url|wrong HTTP URL/i.test(d)) return 'رابط أحد الأزرار غير مقبول من تيليجرام.';
  if (/wrong file identifier|wrong remote file|FILE_REFERENCE|file is too big|failed to get HTTP URL content/i.test(d)) return 'تعذّر استخدام أحد ملفات المنشور.';
  if (/chat not found|PEER_ID_INVALID|channel_private/i.test(d)) return 'الوجهة غير موجودة أو غير متاحة للبوت.';
  if (c === 403 || /kicked|not a member|not enough rights|have no rights|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|forbidden|need administrator/i.test(d)) return 'لا توجد صلاحية للبوت في الوجهة.';
  if (c === null) return 'تعذّر الاتصال بتيليجرام.';
  return 'رفض تيليجرام الإرسال (' + c + ').';
}

/** إرسال خطوة من الخطة إلى محادثة. raw=true للمعاينة في محادثة المالك (يمنع شبكة 2×2 في utils/button_mode). تعيد قائمة الرسائل المرسلة. */
async function sendStep(tg, chatId, step, { raw = false } = {}) {
  if (!SEND_METHODS.has(step.method)) throw new Error('campaign_publish: طريقة إرسال غير مسموحة: ' + step.method);
  let markup;
  if (step.markup) { markup = { inline_keyboard: step.markup.inline_keyboard }; if (raw) K.markRaw(markup); }
  if (step.method === 'sendPoll') return [await tg.callApi('sendPoll', { chat_id: chatId, question: step.poll.question, options: step.poll.options.map((t) => ({ text: t })), is_anonymous: step.poll.is_anonymous, allows_multiple_answers: step.poll.allows_multiple_answers })];
  if (step.method === 'sendMessage') return [await tg.sendMessage(chatId, step.text, { parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}) })];
  if (step.method === 'sendMediaGroup') { const r = await tg.sendMediaGroup(chatId, step.media); return Array.isArray(r) ? r : [r]; }
  return [await tg[step.method](chatId, step.fileId, { ...(step.caption ? { caption: step.caption, parse_mode: 'HTML' } : {}), ...(markup ? { reply_markup: markup } : {}) })];
}

function createPublisher(deps = {}) {
  const cdb = deps.cdb || require('../database/campaign_db');
  const pdb = deps.pdb || require('../database/campaign_publish_db');
  const ixdb = deps.ixdb || require('../database/campaign_interact_db');
  const log = deps.log || logger;
  const h = deps.helpers || {};                                   // { show, toast, authorize, botUsername, dest, openCampaign }
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }));
  const planDelivery = deps.planDelivery;                          // اختياري (للاختبار)
  const selection = new Map();                                     // uid → { cid, ids:Set, exp }
  const lastPrepare = new Map();                                   // uid → وقت آخر معاينة
  const active = new Set();                                        // معرّفات الدفعات الجارية في هذه العملية
  const running = new Set();                                       // وعود التنفيذ (للاختبار: idle())

  // تيليجرام يقبل إجابة واحدة لكل callback: أي toast يُعدّ إجابة، ويُجاب بصمت عند نهاية المعالجة إن لم يحدث.
  const answered = new WeakSet();
  const toast = (ctx, t, alert) => { if (ctx && typeof ctx === 'object') answered.add(ctx); return h.toast ? h.toast(ctx, t, alert) : Promise.resolve(); };
  // أي إجابة على الـcallback (من الناشر أو من المحرر عبر openCampaign) تُسجَّل فلا تتكرر.
  function track(ctx) {
    if (!ctx || typeof ctx.answerCbQuery !== 'function' || ctx.__pubTracked) return;
    const orig = ctx.answerCbQuery.bind(ctx);
    ctx.answerCbQuery = (...a) => { answered.add(ctx); return orig(...a); };
    ctx.__pubTracked = true;
  }
  const ack = (ctx) => {
    if (!ctx || typeof ctx !== 'object' || answered.has(ctx)) return Promise.resolve();
    answered.add(ctx);
    return ctx.answerCbQuery ? Promise.resolve(ctx.answerCbQuery()).catch(() => {}) : Promise.resolve();
  };
  const show = (ctx, page) => h.show(ctx, page);
  const bad = (ctx) => toast(ctx, 'طلب غير صالح');

  function selFor(uid, cid) {
    let s = selection.get(uid);
    if (!s || s.cid !== cid || s.exp < now()) { s = { cid, ids: new Set(), exp: now() + SELECTION_TTL_MS }; selection.set(uid, s); }
    return s;
  }
  const kindOfCode = (c) => (c === 'g' ? 'group' : c === 'c' ? 'channel' : null);

  // ── تحميل الحملة وحساب مشكلات النشر ──
  async function loadCampaign(uid, cid) {
    const f = await cdb.getFull(uid, cid); if (!f.ok) return f;
    const { campaign, buttons, media } = f.data;
    if (buttons.some((b) => IX.isInteractive(b.kind))) { const cfgs = await ixdb.configsFor(uid, cid, buttons); if (cfgs.ok) for (const b of buttons) if (cfgs.data.has(b.id)) b.cfg = cfgs.data.get(b.id); }
    const problems = [...new Set([...cdb.validateReadiness(f.data), ...K.checkKeyboardLimits(buttons), ...P.planProblems({ campaign, buttons, media })])];
    return { ok: true, full: f.data, problems, reqs: P.requirements({ campaign, buttons, media }) };
  }
  const runnable = (status) => status === 'ready' || status === 'published';

  async function showHome(ctx, uid, cid) {
    const L = await loadCampaign(uid, cid);
    if (!L.ok) { if (h.openCampaign) return h.openCampaign(ctx, uid, cid); return toast(ctx, L.message || 'الحملة غير موجودة.', true); }   // openCampaign تعرض رسالة «غير موجودة» وقائمة الحملات
    const st = L.full.campaign.status; const canPublish = runnable(st) && !L.problems.length;
    let groups = { total: 0, ready: 0 }, channels = { total: 0, ready: 0 };
    if (canPublish) {
      const [g, c] = await Promise.all([cdb.listDestinations(uid, 'group', { limit: 1 }), cdb.listDestinations(uid, 'channel', { limit: 1 })]);
      if (g.ok) groups = { total: g.data.total, ready: g.data.ready };
      if (c.ok) channels = { total: c.data.total, ready: c.data.ready };
    }
    const sel = selection.get(uid); const selected = sel && sel.cid === cid && sel.exp >= now() ? sel.ids.size : 0;
    return show(ctx, PUI.homePage({ campaign: L.full.campaign, problems: L.problems, selected, groups, channels, canMarkReady: st === 'draft' && !L.problems.length, canPublish }));
  }

  async function showSelect(ctx, uid, cid, kind, page) {
    const L = await loadCampaign(uid, cid); if (!L.ok) return showHome(ctx, uid, cid);
    if (!runnable(L.full.campaign.status) || L.problems.length) return showHome(ctx, uid, cid);
    const r = await cdb.listDestinations(uid, kind, { limit: PUI.PAGE, offset: page * PUI.PAGE });
    if (!r.ok) { await toast(ctx, r.message, true); return showHome(ctx, uid, cid); }
    const blockers = new Map(r.data.rows.map((d) => [d.id, P.destBlockers(d, L.reqs)]));
    const pr = await pdb.postedChats(uid, cid, r.data.rows.map((d) => d.chat_id));
    return show(ctx, PUI.selectPage({ campaign: L.full.campaign, kind, rows: r.data.rows, total: r.data.total, page, selected: selFor(uid, cid).ids, blockers, posted: new Set(pr.ok ? pr.data : []) }));
  }

  // ── المعاينة: إنشاء الدفعة وإرسال المنشور نفسه للمالك ──
  async function sendPreviews(ctx, uid, L, perRows) {
    const name = await h.botUsername(ctx); const tg = ctx.telegram; const chatId = ctx.chat.id;
    const tokens = new Map();
    for (const b of L.full.buttons) if (b.kind === 'deliver' && Number(b.enabled) === 1) { const t = await cdb.issueLink(uid, b.id, ''); if (t.ok) tokens.set(b.id, t.data.token); }
    let sent = 0;
    for (const perRow of perRows.slice(0, MAX_PREVIEWS)) {
      const plan = P.buildPlan({ campaign: L.full.campaign, buttons: L.full.buttons, media: L.full.media, perRow, planDelivery,
        tokenFor: (b) => tokens.get(b.id), deepLink: (tk) => (name ? cdb.buildDeepLink(name, tk) : null) });
      if (plan.problems.length || plan.skipped.length) return { ok: false, message: plan.problems[0] || 'تعذّر رسم زر تسليم لأن الرابط لم يتكوّن.' };
      if (perRows.length > 1) await tg.sendMessage(chatId, 'معاينة بحسب عدد الأزرار في الصف: ' + perRow);
      for (const s of plan.steps) await sendStep(tg, chatId, s, { raw: true });
      sent++;
    }
    return { ok: true, count: sent, layout: P.layoutOf(L.full.media) };
  }

  async function prepare(ctx, uid, cid) {
    const last = lastPrepare.get(uid) || 0;
    if (now() - last < PREPARE_COOLDOWN_MS) return toast(ctx, 'انتظر قليلاً ثم أعد المحاولة.');
    lastPrepare.set(uid, now());
    await pdb.recoverStale(uid, { activeIds: [...active] }).catch((e) => log.error('[CampaignPublish] recover: ' + (e && e.message)));
    const L = await loadCampaign(uid, cid); if (!L.ok) return showHome(ctx, uid, cid);
    if (!runnable(L.full.campaign.status) || L.problems.length) { await toast(ctx, 'لا يمكن النشر الآن.', true); return showHome(ctx, uid, cid); }
    const s = selection.get(uid);
    if (!s || s.cid !== cid || s.exp < now() || !s.ids.size) { await toast(ctx, 'حدد وجهة واحدة على الأقل.', true); return showHome(ctx, uid, cid); }
    const eligible = [], blocked = [];
    for (const did of s.ids) {
      const dr = await cdb.getDestination(uid, did); if (!dr.ok) { s.ids.delete(did); continue; }
      const d = dr.data; const why = P.destBlockers(d, L.reqs);
      if (why.length) blocked.push({ title: PUI.nameOf(d), reasons: why }); else eligible.push(d);
    }
    if (!eligible.length) { await toast(ctx, 'لا توجد وجهة قابلة للنشر في التحديد.', true); return showHome(ctx, uid, cid); }
    const posted = await pdb.postedChats(uid, cid, eligible.map((d) => d.chat_id));
    const postedSet = new Set(posted.ok ? posted.data : []);
    const created = await pdb.createRun(uid, cid, { version: L.full.campaign.version,
      targets: eligible.map((d) => ({ destId: d.id, chatId: d.chat_id, kind: d.kind, title: PUI.nameOf(d) })) });
    if (!created.ok) { await toast(ctx, created.message, true); return showHome(ctx, uid, cid); }
    const run = created.data.run;
    const perRows = [...new Set(eligible.map((d) => d.kb_per_row))].sort((a, b) => a - b);
    let pv;
    await ack(ctx);                                                  // الإرسال التالي قد يطول: أجب عن الضغطة الآن
    try { pv = await sendPreviews(ctx, uid, L, perRows); }
    catch (e) { log.error('[CampaignPublish] preview: ' + errDesc(e)); pv = { ok: false, message: 'رفض تيليجرام المعاينة. راجع تنسيق النص أو الوسائط.' }; }
    if (!pv.ok) { await pdb.cancelRun(uid, run.id).catch(() => {}); await ctx.reply('لا يمكن إرسال المعاينة: ' + pv.message).catch(() => {}); return undefined; }
    const page = PUI.previewPage({ campaign: L.full.campaign, run, layout: pv.layout, previews: pv.count > 1 ? pv.count + ' معاينات' : 'معاينة واحدة',
      eligible: eligible.map((d) => ({ title: PUI.nameOf(d), kind: d.kind, perRow: d.kb_per_row, posted: postedSet.has(String(d.chat_id)) })), blocked });
    await ctx.reply(page.text, { reply_markup: page.reply_markup });
    return undefined;
  }

  // ── التأكيد والتنفيذ ──
  async function confirm(ctx, uid, runId) {
    const claim = await pdb.claimRun(uid, runId);
    if (!claim.ok) {
      await toast(ctx, claim.message, true);
      if (['version_conflict', 'expired', 'not_preview', 'busy'].includes(claim.code)) return show(ctx, PUI.messagePage(claim.message, 'cmp:h'));
      return undefined;
    }
    const { run, targets, campaignStatus } = claim.data;
    await ack(ctx);
    const c = await cdb.getCampaign(uid, run.campaign_id);
    const campaign = c.ok ? c.data : { id: run.campaign_id, name: '', status: campaignStatus };
    const first = PUI.runPage({ campaign, run, targets: targets.map((t) => ({ ...t, status: 'pending' })) });
    await show(ctx, first);
    const msg = ctx.callbackQuery && ctx.callbackQuery.message;
    const p = execute({ ctx, uid, run, campaign, campaignStatus, anchor: msg ? { chatId: msg.chat.id, messageId: msg.message_id } : null })
      .catch((e) => log.error('[CampaignPublish] execute: ' + (e && e.message)))
      .finally(() => running.delete(p));
    running.add(p);
    return undefined;
  }

  async function notify(ctx, anchor, uid, run, campaign) {
    try {
      const t = await pdb.listTargets(uid, run.id); const r = await pdb.getRun(uid, run.id);
      if (!t.ok || !r.ok) return;
      const page = PUI.runPage({ campaign, run: r.data, targets: t.data });
      if (anchor) await ctx.telegram.editMessageText(anchor.chatId, anchor.messageId, undefined, page.text, { reply_markup: page.reply_markup });
      else await ctx.telegram.sendMessage(ctx.chat.id, page.text, { reply_markup: page.reply_markup });
    } catch (e) {
      if (!/message is not modified/i.test(errDesc(e))) log.debug && log.debug('[CampaignPublish] notify: ' + errDesc(e));
    }
  }

  async function execute({ ctx, uid, run, campaign, campaignStatus, anchor }) {
    active.add(run.id);
    const tg = ctx.telegram; const state = { flipped: campaignStatus !== 'ready' };
    let lastNotify = 0;
    try {
      const L = await loadCampaign(uid, run.campaign_id);
      const stale = !L.ok ? 'الحملة لم تعد متاحة.' : L.full.campaign.version !== run.campaign_version ? 'تغيّرت الحملة بعد التأكيد.' : L.problems.length ? 'الحملة لم تعد جاهزة: ' + L.problems[0] : null;
      if (stale) { await pdb.finishRun(uid, run.id, { note: stale }); await notify(ctx, anchor, uid, run, campaign); return; }
      const name = await h.botUsername(ctx);
      const list = await pdb.listTargets(uid, run.id);
      const todo = list.ok ? list.data.filter((t) => t.status === 'pending') : [];
      for (let i = 0; i < todo.length; i++) {
        await pdb.heartbeat(uid, run.id).catch(() => {});
        await processTarget({ ctx, tg, uid, run, L, name, target: todo[i], state, campaign });
        if (now() - lastNotify >= PROGRESS_EVERY_MS) { lastNotify = now(); await notify(ctx, anchor, uid, run, campaign); }
        if (i < todo.length - 1) await sleep(PACE_MS);
      }
      await pdb.finishRun(uid, run.id);
    } catch (e) {
      log.error('[CampaignPublish] run ' + run.id + ': ' + (e && e.message));
      await pdb.finishRun(uid, run.id, { note: 'توقفت العملية بخطأ داخلي.' }).catch(() => {});
    } finally {
      active.delete(run.id);
    }
    await notify(ctx, anchor, uid, run, campaign);
  }

  async function sendWithRetry(fn) {
    for (let attempt = 0; ; attempt++) {
      try { return await fn(); }
      catch (e) {
        const ra = retryAfterOf(e);
        if (errCode(e) === 429 && ra && ra <= MAX_RETRY_WAIT_S && attempt < MAX_RETRY) { await sleep(ra * 1000 + 250); continue; }   // 429 = لم تُرسَل: آمن للإعادة
        throw e;
      }
    }
  }

  async function processTarget({ ctx, tg, uid, run, L, name, target, state }) {
    const claimed = await pdb.claimTarget(uid, target.id);
    if (!claimed.ok || !claimed.data) return;                       // سبقتها عملية أخرى أو لم تعد الدفعة جارية
    let sentSteps = 0;
    const attempt = async () => {
      const done = (status, error) => ({ status, error: error || '' });
      if (!target.dest_id) return done('skipped', 'الوجهة غير معروفة.');
      const dr = await cdb.getDestination(uid, target.dest_id);
      if (!dr.ok) return done('skipped', 'الوجهة أُزيلت من القائمة.');
      let dest = dr.data;
      if (String(dest.chat_id) !== String(target.chat_id)) return done('skipped', 'تغيّر معرّف الوجهة.');
      let insp;
      try { insp = await h.dest.inspect(ctx, dest.chat_id); }
      catch (e) { log.error('[CampaignPublish] inspect ' + target.chat_id + ': ' + errDesc(e)); return done('failed', reasonOf(e)); }
      if (!insp.ok) return done('failed', 'المحادثة غير صالحة للنشر.');
      if (insp.kind !== dest.kind) return done('skipped', 'نوع الوجهة تغيّر. حدّث إدارة الوجهات.');
      await cdb.recordDestination(toInfo(insp.chat, insp.ev)).catch(() => {});
      const fresh = await cdb.getDestination(uid, dest.id); if (fresh.ok) dest = fresh.data;
      const live = { ...dest, bot_status: insp.ev.botStatus, can_publish: insp.ev.canPublish ? 1 : 0, checked_at: dest.checked_at || new Date().toISOString() };
      const why = P.destBlockers(live, L.reqs, insp.ev.perms);
      if (why.length) return done('skipped', why.join(' '));
      const { campaign, buttons, media } = L.full; const tokens = new Map();
      for (const b of buttons) {
        if (b.kind !== 'deliver' || Number(b.enabled) !== 1) continue;
        const t = await cdb.issueLink(uid, b.id, String(dest.chat_id));
        if (!t.ok) return done('failed', 'تعذّر إنشاء رابط أحد الأزرار.');
        tokens.set(b.id, t.data.token);
      }
      const plan = P.buildPlan({ campaign, buttons, media, perRow: dest.kb_per_row, planDelivery, tokenFor: (b) => tokens.get(b.id), deepLink: (tk) => (name ? cdb.buildDeepLink(name, tk) : null) });
      if (plan.problems.length || plan.skipped.length) return done('failed', plan.problems[0] || 'تعذّر رسم أحد أزرار التسليم.');
      if (!state.flipped) {
        const tr = await cdb.transition(uid, run.campaign_id, 'published');
        if (tr.ok) state.flipped = true;
        else if (tr.code === 'invalid_transition') { state.flipped = true; log.warn && log.warn('[CampaignPublish] الحملة ليست جاهزة للانتقال إلى منشورة عند النشر'); }
        else return done('failed', 'تعذّر تفعيل الحملة قبل النشر.');
      }
      for (let i = 0; i < plan.steps.length; i++) {
        const step = plan.steps[i]; let msgs;
        try { msgs = await sendWithRetry(() => sendStep(tg, dest.chat_id, step)); }
        catch (e) {
          log.error('[CampaignPublish] send ' + target.chat_id + ' ' + step.role + ': ' + errDesc(e));
          if (sentSteps) return done('partial', 'أُرسل ' + sentSteps + ' من ' + plan.steps.length + ' رسائل ثم: ' + reasonOf(e));
          return isAmbiguous(e) ? done('unknown', reasonOf(e) + ' قد تكون الرسالة وصلت.') : done('failed', reasonOf(e));
        }
        sentSteps++;
        for (const m of msgs) {
          const mid = m && m.message_id;
          if (Number.isSafeInteger(mid) && mid > 0) {
            const r = await (step.role === 'poll' ? ixdb.addPollMessage(uid, target.id, { buttonId: step.buttonId, messageId: mid }) : pdb.addMessage(uid, target.id, { messageId: mid, role: step.role, bodyKind: step.body })).catch((e) => ({ ok: false, message: e && e.message }));
            if (!r.ok) log.error('[CampaignPublish] تعذّر تسجيل معرّف رسالة منشورة: ' + (r.message || r.code));
          }
        }
        if (i < plan.steps.length - 1) await sleep(STEP_GAP_MS);
      }
      return done('sent');
    };
    let result;
    try { result = await attempt(); }
    catch (e) {
      log.error('[CampaignPublish] target ' + target.chat_id + ': ' + (e && e.message));
      result = sentSteps ? { status: 'partial', error: 'خطأ داخلي بعد إرسال ' + sentSteps + ' رسالة.' } : { status: 'failed', error: 'خطأ داخلي.' };
    }
    const fin = await pdb.finishTarget(uid, target.id, result.status, result.error);
    if (!fin.ok) log.error('[CampaignPublish] تعذّر تسجيل نتيجة الوجهة ' + target.id);
  }

  // ── الموزّع ──
  async function handleCallback(ctx, uid, act, args) {
    track(ctx);
    if (!h.authorize || !h.authorize(ctx)) { await toast(ctx, 'غير متاح'); return undefined; }   // المالك فقط داخل كل callback
    if (!PUB_ACTS.has(act)) return bad(ctx);
    const a = args || [];
    try {
      if (act === 'pc' || act === 'pb' || act === 'pr') {
        const rid = cdb.toId(a[0]); if (!rid) return bad(ctx);
        if (act === 'pc') return await confirm(ctx, uid, rid);
        if (act === 'pb') {
          const r = await pdb.getRun(uid, rid); if (!r.ok) { await toast(ctx, r.message, true); return undefined; }
          await pdb.cancelRun(uid, rid);
          return h.openCampaign ? await h.openCampaign(ctx, uid, r.data.campaign_id) : undefined;
        }
        const r = await pdb.getRun(uid, rid); if (!r.ok) { await toast(ctx, r.message, true); return undefined; }
        const [c, t] = await Promise.all([cdb.getCampaign(uid, r.data.campaign_id), pdb.listTargets(uid, rid)]);
        if (!c.ok || !t.ok) { await toast(ctx, 'العنصر غير موجود.', true); return undefined; }
        return await show(ctx, PUI.runPage({ campaign: c.data, run: r.data, targets: t.data }));
      }
      const cid = cdb.toId(a[0]); if (!cid) return bad(ctx);
      if (act === 'pu') { await pdb.recoverStale(uid, { activeIds: [...active] }).catch(() => {}); return await showHome(ctx, uid, cid); }
      if (act === 'pl') {
        const kind = kindOfCode(a[1]); const page = Number(a[2]);
        if (!kind || !Number.isInteger(page) || page < 0 || page > 99999) return bad(ctx);
        return await showSelect(ctx, uid, cid, kind, page);
      }
      if (act === 'pt') {
        const did = cdb.toId(a[1]); const m = /^([gc])(\d{1,5})$/.exec(String(a[2] || '')); if (!did || !m) return bad(ctx);
        const kind = kindOfCode(m[1]); const L = await loadCampaign(uid, cid);
        if (!L.ok || !runnable(L.full.campaign.status) || L.problems.length) return await showHome(ctx, uid, cid);
        const dr = await cdb.getDestination(uid, did, kind); if (!dr.ok) { await toast(ctx, dr.message, true); return await showSelect(ctx, uid, cid, kind, Number(m[2])); }
        const s = selFor(uid, cid);
        if (s.ids.has(did)) s.ids.delete(did);
        else {
          const why = P.destBlockers(dr.data, L.reqs);
          if (why.length) { await toast(ctx, why[0], true); return await showSelect(ctx, uid, cid, kind, Number(m[2])); }
          if (s.ids.size >= MAX_TARGETS) { await toast(ctx, 'بلغت الحد الأقصى للوجهات في الدفعة (' + MAX_TARGETS + ').', true); return await showSelect(ctx, uid, cid, kind, Number(m[2])); }
          s.ids.add(did);
        }
        return await showSelect(ctx, uid, cid, kind, Number(m[2]));
      }
      if (act === 'pa') {
        const kind = kindOfCode(a[1]); if (!kind) return bad(ctx);
        const L = await loadCampaign(uid, cid); if (!L.ok || !runnable(L.full.campaign.status) || L.problems.length) return await showHome(ctx, uid, cid);
        const s = selFor(uid, cid); const step = Math.min(cdb.LIMITS.PAGE_MAX || 50, 50); let off = 0, total = Infinity, capped = false;
        while (off < total) {
          const r = await cdb.listDestinations(uid, kind, { limit: step, offset: off }); if (!r.ok) break;
          total = r.data.total; if (!r.data.rows.length) break;
          for (const d of r.data.rows) { if (!P.destBlockers(d, L.reqs).length) { if (s.ids.size >= MAX_TARGETS) { capped = true; break; } s.ids.add(d.id); } }
          if (capped) break; off += step;
        }
        if (capped) await toast(ctx, 'اكتمل الحد الأقصى (' + MAX_TARGETS + ' وجهة).', true);
        return await showSelect(ctx, uid, cid, kind, 0);
      }
      if (act === 'pn') { selection.delete(uid); return await showHome(ctx, uid, cid); }
      if (act === 'pg') {
        const r = await cdb.transition(uid, cid, 'ready');
        if (!r.ok) { await toast(ctx, r.code === 'not_ready' ? 'الحملة غير مكتملة.' : r.code === 'invalid_transition' ? 'لا يمكن اعتماد الحملة من حالتها الحالية.' : r.message, true); return await showHome(ctx, uid, cid); }
        await toast(ctx, 'اعتُمدت الحملة كجاهزة للنشر.');
        return await showHome(ctx, uid, cid);
      }
      if (act === 'pp') return await prepare(ctx, uid, cid);
      if (act === 'ph') {
        const page = Number(a[1] === undefined ? 0 : a[1]); if (!Number.isInteger(page) || page < 0 || page > 99999) return bad(ctx);
        const c = await cdb.getCampaign(uid, cid); if (!c.ok) { await toast(ctx, c.message, true); return undefined; }
        const r = await pdb.listRuns(uid, cid, { limit: PUI.PAGE, offset: page * PUI.PAGE }); if (!r.ok) { await toast(ctx, r.message, true); return undefined; }
        return await show(ctx, PUI.historyPage({ campaign: c.data, rows: r.data.rows, total: r.data.total, page }));
      }
    } catch (e) {
      log.error('[CampaignPublish] callback ' + act + ': ' + (e && e.message));
      await toast(ctx, GENERIC_ERROR, true);
    } finally {
      await ack(ctx);
    }
    return undefined;
  }

  const idle = () => Promise.all([...running]);
  return { handleCallback, idle, active, selection, _internals: { prepare, confirm, execute, processTarget, sendWithRetry, loadCampaign } };
}

module.exports = { createPublisher, PUB_ACTS, sendStep, reasonOf, isAmbiguous, errCode, retryAfterOf, PACE_MS, STEP_GAP_MS, MAX_RETRY };
