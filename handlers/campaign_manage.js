'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  handlers/campaign_manage.js — Taline Campaign Manager: إدارة الحملات والمنشورات المنشورة (المرحلة 6)
 * ════════════════════════════════════════════════════════════
 *  نسخ الحملة، حفظها/إلغاؤها كقالب، إيقافها وتفعيلها، إعادة النشر في وجهات آخر دفعة، وإدارة كل منشور في وجهته:
 *  تحديث النص والتعليق والأزرار من الحملة، تعطيل/تفعيل أزرار منشور محدد، وحذف رسائله من الوجهة بتأكيد صريح.
 *  حذف القالب منفصل تماماً عن حذف الرسائل المنشورة: لا يلمس الأول الثانية أبداً.
 *  المالك فقط: authorize(ctx) داخل كل callback، وكل دالة قاعدة تتحقق من المالك أيضاً.
 *  لا يُرسَل شيء إلى الوجهات إلا بضغطة صريحة (تحديث/تعطيل/تفعيل/حذف)، والحذف يمرّ بصفحة تأكيد.
 * ════════════════════════════════════════════════════════════
 */
const logger = require('../utils/logger');
const MP = require('../utils/campaign_manage_plan');
const MUI = require('../utils/campaign_manage_ui');
const PP = require('../utils/campaign_publish_plan');
const UI = require('../utils/campaign_ui');
const IX = require('../utils/campaign_interact_cfg');
const { reasonOf, errCode, retryAfterOf } = require('./campaign_publish');

const MG_ACTS = new Set(['qg', 'qc', 'qt', 'qp', 'qa', 'qo', 'qv', 'qe', 'qb', 'qx', 'qy', 'qd', 'qz', 'qq', 'cs']);
const OP_GAP_MS = 350;
const MAX_RETRY = 2;
const MAX_RETRY_WAIT_S = 60;
const SELECTION_TTL_MS = 30 * 60 * 1000;
const GENERIC_ERROR = 'حدث خطأ غير متوقع. حاول مرة أخرى.';
const errDesc = (e) => String((e && ((e.response && e.response.description) || e.description || e.message)) || '').replace(/\s+/g, ' ').slice(0, 200);

function createManage(deps = {}) {
  const cdb = deps.cdb || require('../database/campaign_db');
  const mdb = deps.mdb || require('../database/campaign_manage_db');
  const ixdb = deps.ixdb || require('../database/campaign_interact_db');
  const log = deps.log || logger;
  const h = deps.helpers || {};                       // { show, toast, authorize, botUsername, openCampaign, pub }
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }));
  const planDelivery = deps.planDelivery;
  const busy = new Set();                             // منشورات قيد عملية الآن (تمنع الضغط المزدوج)

  const answered = new WeakSet();
  function track(ctx) {
    if (!ctx || typeof ctx.answerCbQuery !== 'function' || ctx.__mgTracked) return;
    const orig = ctx.answerCbQuery.bind(ctx); ctx.answerCbQuery = (...a) => { answered.add(ctx); return orig(...a); }; ctx.__mgTracked = true;
  }
  const toast = (ctx, t, alert) => { if (ctx && typeof ctx === 'object') answered.add(ctx); return h.toast ? h.toast(ctx, t, alert) : Promise.resolve(); };
  const ack = (ctx) => (!ctx || typeof ctx !== 'object' || answered.has(ctx) ? Promise.resolve() : (answered.add(ctx), ctx.answerCbQuery ? Promise.resolve(ctx.answerCbQuery()).catch(() => {}) : Promise.resolve()));
  const show = (ctx, page) => h.show(ctx, page);
  const bad = (ctx) => toast(ctx, 'طلب غير صالح');
  const goCampaign = (ctx, uid, cid) => (h.openCampaign ? h.openCampaign(ctx, uid, cid) : toast(ctx, 'الحملة غير موجودة.', true));

  async function withRetry(fn) {
    for (let attempt = 0; ; attempt++) {
      try { return await fn(); } catch (e) {
        const ra = retryAfterOf(e);
        if (errCode(e) === 429 && ra && ra <= MAX_RETRY_WAIT_S && attempt < MAX_RETRY) { await sleep(ra * 1000 + 250); continue; }
        throw e;
      }
    }
  }
  async function callEdit(tg, chatId, op) {
    const extra = op.markup ? { reply_markup: op.markup } : {};
    if (op.op === 'text') return tg.editMessageText(chatId, op.messageId, undefined, op.text, { parse_mode: 'HTML', ...extra });
    if (op.op === 'caption') return tg.editMessageCaption(chatId, op.messageId, undefined, op.caption, { parse_mode: 'HTML', ...extra });
    if (op.op === 'markup') return tg.editMessageReplyMarkup(chatId, op.messageId, undefined, op.markup);
    throw new Error('campaign_manage: عملية تعديل غير معروفة');
  }
  /** ينفّذ عمليات التعديل بتوقف قصير بينها. تعيد { ok, unchanged, failed:[{id, reason}] }. «not modified» لا يُعدّ فشلاً. */
  async function runOps(tg, chatId, ops) {
    const r = { ok: 0, unchanged: 0, failed: [] };
    for (let i = 0; i < ops.length; i++) {
      try { await withRetry(() => callEdit(tg, chatId, ops[i])); r.ok++; }
      catch (e) {
        if (/message is not modified/i.test(errDesc(e))) r.unchanged++;
        else { log.error('[CampaignManage] edit ' + chatId + ': ' + errDesc(e)); r.failed.push({ id: ops[i].messageId, reason: reasonOf(e) }); }
      }
      if (i < ops.length - 1) await sleep(OP_GAP_MS);
    }
    return r;
  }
  const summarize = (r) => ['عُدّلت: ' + r.ok + ' - بلا تغيير: ' + r.unchanged + ' - فشلت: ' + r.failed.length, ...r.failed.slice(0, 8).map((f) => '- رسالة ' + f.id + ': ' + f.reason)];

  // ── الصفحات ──
  async function manageHome(ctx, uid, cid) {
    const c = await cdb.getCampaign(uid, cid); if (!c.ok) return goCampaign(ctx, uid, cid);
    const [posts, last] = await Promise.all([mdb.listPosts(uid, cid, { limit: 1 }), mdb.latestRunTargets(uid, cid)]);
    return show(ctx, MUI.managePage({ campaign: c.data, posts: posts.ok ? posts.data.total : 0, hasLastRun: last.ok && last.data.length > 0 }));
  }
  async function postsList(ctx, uid, cid, page) {
    const c = await cdb.getCampaign(uid, cid); if (!c.ok) return goCampaign(ctx, uid, cid);
    const r = await mdb.listPosts(uid, cid, { limit: MUI.PAGE, offset: page * MUI.PAGE }); if (!r.ok) return toast(ctx, r.message, true);
    return show(ctx, MUI.postsPage({ campaign: c.data, rows: r.data.rows, total: r.data.total, page }));
  }
  async function loadPost(ctx, uid, tid) {
    const p = await mdb.getPost(uid, tid); if (!p.ok) { await toast(ctx, p.message, true); return null; }
    const c = await cdb.getCampaign(uid, p.data.target.campaign_id);
    if (!c.ok) { await show(ctx, MUI.resultPage(['الحملة محذوفة، فلا تُدار منشوراتها من هنا.', 'الرسائل ما زالت في الوجهة.'], 'cmp:h')); return null; }
    return { post: p.data, campaign: c.data };
  }
  const postView = async (ctx, uid, tid) => { const L = await loadPost(ctx, uid, tid); return L ? show(ctx, MUI.postPage(L)) : undefined; };

  /** خطة المنشور الحالية لوجهته (نفس رموز الروابط المصدرة سابقاً، فتبقى الأزرار المنشورة صالحة). */
  async function currentPlan(ctx, uid, target) {
    const f = await cdb.getFull(uid, target.campaign_id); if (!f.ok) return { ok: false, reason: 'الحملة غير متاحة.' };
    let counts;
    if (f.data.buttons.some((b) => IX.isInteractive(b.kind))) {
      const cfgs = await ixdb.configsFor(uid, target.campaign_id, f.data.buttons);
      if (cfgs.ok) for (const b of f.data.buttons) if (cfgs.data.has(b.id)) b.cfg = cfgs.data.get(b.id);
      counts = await ixdb.countsForTarget(target.id, f.data.buttons.filter((b) => b.cfg));      // الأعداد الحالية: لا تُصفَّر عند تحديث المنشور
    }
    const probs = [...cdb.validateReadiness(f.data), ...PP.planProblems({ campaign: f.data.campaign, buttons: f.data.buttons, media: f.data.media })];
    if (probs.length) return { ok: false, reason: 'الحملة غير مكتملة الآن: ' + probs[0] };
    const dr = target.dest_id ? await cdb.getDestination(uid, target.dest_id) : { ok: false };
    const perRow = dr.ok ? dr.data.kb_per_row : undefined;
    const tokens = new Map();
    for (const b of f.data.buttons) {
      if (b.kind !== 'deliver' || Number(b.enabled) !== 1) continue;
      const t = await cdb.issueLink(uid, b.id, String(target.chat_id)); if (!t.ok) return { ok: false, reason: 'تعذّر تجهيز رابط أحد الأزرار.' };
      tokens.set(b.id, t.data.token);
    }
    const name = await h.botUsername(ctx);
    const plan = PP.buildPlan({ campaign: f.data.campaign, buttons: f.data.buttons, media: f.data.media, perRow, planDelivery, counts, tokenFor: (b) => tokens.get(b.id), deepLink: (tk) => (name ? cdb.buildDeepLink(name, tk) : null) });
    if (plan.problems.length || plan.skipped.length) return { ok: false, reason: plan.problems[0] || 'تعذّر رسم أحد أزرار التسليم.' };
    return { ok: true, plan };
  }

  async function withLock(ctx, tid, fn) {
    if (busy.has(tid)) return toast(ctx, 'هناك عملية جارية على هذا المنشور.', true);
    busy.add(tid);
    try { return await fn(); } finally { busy.delete(tid); }
  }

  async function updatePost(ctx, uid, tid) {
    const L = await loadPost(ctx, uid, tid); if (!L) return undefined;
    const { target, messages } = L.post; const back = 'cmp:qv:' + tid;
    const cp = await currentPlan(ctx, uid, target); if (!cp.ok) return show(ctx, MUI.resultPage(['لا يمكن تحديث المنشور:', cp.reason], back));
    const m = MP.matchPost(messages, cp.plan.steps); if (!m.ok) return show(ctx, MUI.resultPage(['لا يمكن تحديث المنشور:', m.reason], back));
    await ack(ctx);
    const r = await runOps(ctx.telegram, target.chat_id, MP.editOps(m.pairs, { disabled: Number(target.buttons_disabled) === 1 }));
    if (r.ok + r.unchanged > 0) await mdb.touchEdit(uid, tid).catch(() => {});
    return show(ctx, MUI.resultPage(['تحديث المنشور في: ' + (target.title || target.chat_id), ...summarize(r), '', 'لا يُستبدل ملف الوسيط نفسه بالتعديل، فقط النص والتعليق والأزرار.'], back));
  }

  async function toggleButtons(ctx, uid, tid) {
    const L = await loadPost(ctx, uid, tid); if (!L) return undefined;
    const { target, messages } = L.post; const back = 'cmp:qv:' + tid; const disabling = Number(target.buttons_disabled) !== 1;
    let ops;
    if (disabling) ops = MP.disableOps(messages);
    else {
      const cp = await currentPlan(ctx, uid, target); if (!cp.ok) return show(ctx, MUI.resultPage(['لا يمكن تفعيل الأزرار:', cp.reason], back));
      const m = MP.matchPost(messages, cp.plan.steps); if (!m.ok) return show(ctx, MUI.resultPage(['لا يمكن تفعيل الأزرار:', m.reason], back));
      ops = MP.enableOps(m.pairs);
    }
    if (!ops.length) return show(ctx, MUI.resultPage(['لا توجد أزرار في هذا المنشور.'], back));
    await ack(ctx);
    const r = await runOps(ctx.telegram, target.chat_id, ops);
    if (r.failed.length === ops.length) return show(ctx, MUI.resultPage(['تعذّر ' + (disabling ? 'تعطيل' : 'تفعيل') + ' الأزرار.', ...summarize(r)], back));
    await mdb.setButtonsDisabled(uid, tid, disabling);
    return show(ctx, MUI.resultPage([(disabling ? 'عُطّلت' : 'فُعّلت') + ' أزرار المنشور في: ' + (target.title || target.chat_id), ...summarize(r)], back));
  }

  async function askDeletePost(ctx, uid, tid) {
    const L = await loadPost(ctx, uid, tid); if (!L) return undefined;
    const elig = MP.deleteEligibility(L.post.messages, now());
    if (!elig.todo.length && !elig.tooOld.length) return show(ctx, MUI.resultPage(['لا توجد رسائل حيّة لهذا المنشور.'], 'cmp:qv:' + tid));
    return show(ctx, MUI.confirmDeletePostPage({ campaign: L.campaign, post: L.post, elig }));
  }

  async function doDeletePost(ctx, uid, tid) {
    const L = await loadPost(ctx, uid, tid); if (!L) return undefined;
    const { target, messages } = L.post; const back = 'cmp:qv:' + tid;
    const elig = MP.deleteEligibility(messages, now());
    if (!elig.todo.length) return show(ctx, MUI.resultPage(['لا توجد رسائل يمكن حذفها الآن.', elig.tooOld.length ? 'تجاوزت ' + elig.tooOld.length + ' رسالة مهلة الحذف (48 ساعة).' : ''].filter(Boolean), back));
    await ack(ctx);
    const deleted = [], failed = [];
    for (let i = 0; i < elig.todo.length; i++) {
      const id = elig.todo[i];
      try { await withRetry(() => ctx.telegram.deleteMessage(target.chat_id, id)); deleted.push(id); }
      catch (e) {
        if (/message to delete not found|MESSAGE_ID_INVALID/i.test(errDesc(e))) deleted.push(id);        // لم تعد موجودة: تُعدّ محذوفة
        else { log.error('[CampaignManage] delete ' + target.chat_id + ': ' + errDesc(e)); failed.push({ id, reason: reasonOf(e) }); }
      }
      if (i < elig.todo.length - 1) await sleep(OP_GAP_MS);
    }
    if (deleted.length) await mdb.markMessagesDeleted(uid, tid, deleted);
    const lines = ['حذف المنشور من: ' + (target.title || target.chat_id), 'حُذفت: ' + deleted.length + ' - فشلت: ' + failed.length + (elig.tooOld.length ? ' - لم تُحاوَل (أقدم من 48 ساعة): ' + elig.tooOld.length : ''),
      ...failed.slice(0, 8).map((f) => '- رسالة ' + f.id + ': ' + f.reason)];
    if (h.deletePolls) { const pr = await h.deletePolls(ctx, uid, tid, target.chat_id); if (pr.deleted || pr.failed || pr.tooOld) lines.push('الاستطلاعات: حُذف ' + pr.deleted + ' - فشل ' + pr.failed + (pr.tooOld ? ' - أقدم من 48 ساعة: ' + pr.tooOld : '')); }
    if (failed.length) lines.push('', 'تحقق من أن للبوت صلاحية حذف الرسائل في الوجهة.');
    return show(ctx, MUI.resultPage(lines, back));
  }

  /** لون زر: cs:<حملة>:<زر> يفتح الاختيار، وcs:<حملة>:<زر>:<n|b|r|g> يطبّقه. */
  async function colorFlow(ctx, uid, cid, a) {
    const bid = cdb.toId(a[1]); if (!bid) return bad(ctx);
    const f = await cdb.getFull(uid, cid); if (!f.ok) return goCampaign(ctx, uid, cid);
    const b = f.data.buttons.find((x) => x.id === bid); if (!b) return toast(ctx, 'الزر غير موجود.', true);
    if (a[2] === undefined) return show(ctx, MUI.colorPage({ campaign: f.data.campaign, button: b }));
    if (!Object.prototype.hasOwnProperty.call(MUI.COLOR_CODES, a[2])) return bad(ctx);
    const style = MUI.COLOR_CODES[a[2]];
    const r = await mdb.setButtonStyle(uid, bid, style); if (!r.ok) return toast(ctx, r.message, true);
    await toast(ctx, r.data.unchanged ? 'اللون كما هو.' : 'تم تحديد لون الزر: ' + (UI.COLOR_LABELS[style] || UI.COLOR_LABELS[''])); return h.openButton ? h.openButton(ctx, uid, cid, bid) : undefined;
  }

  async function republish(ctx, uid, cid) {
    const t = await mdb.latestRunTargets(uid, cid); if (!t.ok) return toast(ctx, t.message, true);
    const ids = [];
    for (const row of t.data) { if (!row.dest_id) continue; const d = await cdb.getDestination(uid, row.dest_id); if (d.ok) ids.push(d.data.id); }
    if (!ids.length) return toast(ctx, 'لا توجد وجهات صالحة من آخر دفعة.', true);
    if (!h.pub) return toast(ctx, 'خدمة النشر غير متاحة.', true);
    h.pub.selection.set(uid, { cid, ids: new Set(ids), exp: now() + SELECTION_TTL_MS });
    return h.pub.handleCallback(ctx, uid, 'pp', [String(cid)]);                     // المعاينة والتأكيد كالمعتاد (لا نشر دون تأكيد)
  }

  async function handleCallback(ctx, uid, act, args) {
    track(ctx);
    if (!h.authorize || !h.authorize(ctx)) { await toast(ctx, 'غير متاح'); return undefined; }
    if (!MG_ACTS.has(act)) return bad(ctx);
    const a = args || []; const id = cdb.toId(a[0]); if (!id) return bad(ctx);
    try {
      if (['qe', 'qb', 'qx', 'qy'].includes(act) && await require('./campaign_private').isPrivate(id)) return await toast(ctx, 'غير متاح لمنشور الخاص. استعمل «التفاعلات والنتائج».', true);
      if (act === 'qg') return await manageHome(ctx, uid, id);
      if (act === 'qc') {
        const r = await mdb.copyCampaign(uid, id); if (!r.ok) { await toast(ctx, r.message, true); return undefined; }
        await toast(ctx, 'نُسخت الحملة كمسودة جديدة.'); return await goCampaign(ctx, uid, r.data.campaign.id);
      }
      if (act === 'qt') {
        const c = await cdb.getCampaign(uid, id); if (!c.ok) return await goCampaign(ctx, uid, id);
        const r = await cdb.setTemplate(uid, id, Number(c.data.is_template) !== 1); if (!r.ok) { await toast(ctx, r.message, true); return undefined; }
        return await manageHome(ctx, uid, id);
      }
      if (act === 'qp' || act === 'qa') {
        const r = await cdb.transition(uid, id, act === 'qp' ? 'paused' : 'published');
        if (!r.ok) { await toast(ctx, r.code === 'invalid_transition' ? 'لا يمكن تغيير الحالة من وضعها الحالي.' : r.message, true); return await manageHome(ctx, uid, id); }
        await toast(ctx, act === 'qp' ? 'أُوقفت الحملة.' : 'فُعّلت الحملة.'); return await manageHome(ctx, uid, id);
      }
      if (act === 'qo') { const page = Number(a[1] === undefined ? 0 : a[1]); if (!Number.isInteger(page) || page < 0 || page > 99999) return bad(ctx); return await postsList(ctx, uid, id, page); }
      if (act === 'qv') return await postView(ctx, uid, id);
      if (act === 'qe') return await withLock(ctx, id, () => updatePost(ctx, uid, id));
      if (act === 'qb') return await withLock(ctx, id, () => toggleButtons(ctx, uid, id));
      if (act === 'qx') return await askDeletePost(ctx, uid, id);
      if (act === 'qy') return await withLock(ctx, id, () => doDeletePost(ctx, uid, id));
      if (act === 'qd') {
        const c = await cdb.getCampaign(uid, id); if (!c.ok) return await goCampaign(ctx, uid, id);
        const p = await mdb.listPosts(uid, id, { limit: 1 });
        return await show(ctx, MUI.confirmDeleteCampaignPage({ campaign: c.data, posts: p.ok ? p.data.total : 0 }));
      }
      if (act === 'qz') {
        const c = await cdb.getCampaign(uid, id); if (!c.ok) return await goCampaign(ctx, uid, id);
        const r = await cdb.softDeleteCampaign(uid, id); if (!r.ok) { await toast(ctx, r.message, true); return undefined; }
        return await show(ctx, MUI.resultPage(['حُذف القالب: ' + c.data.name, 'الرسائل المنشورة بقيت في الوجهات ولم تُحذف.', 'أزرار التسليم فيها توقفت عن العمل.'], 'cmp:h'));
      }
      if (act === 'qq') return await republish(ctx, uid, id);
      if (act === 'cs') return await colorFlow(ctx, uid, id, a);
    } catch (e) {
      log.error('[CampaignManage] callback ' + act + ': ' + (e && e.message));
      await toast(ctx, GENERIC_ERROR, true);
    } finally { await ack(ctx); }
    return undefined;
  }

  return { handleCallback, busy };
}

module.exports = { createManage, MG_ACTS };
