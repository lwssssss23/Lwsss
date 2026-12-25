'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  handlers/campaign_interact.js — Taline Campaign Manager: التفاعلات (المرحلة 7)
 * ════════════════════════════════════════════════════════════
 *  1) إعداد الزر التفاعلي (المالك فقط، المحادثة الخاصة): السؤال والخيارات والنمط والفائزون.
 *  2) إدارة تفاعلات المنشور (المالك فقط): الأعداد، إغلاق/فتح باب المشاركة، السحب بتأكيد صريح وإعلان الفائزين في الوجهة.
 *  3) callbacks الجمهور (ci:<زر>:<خيار>): تصويت/إجابة/مشاركة في سحب. لا تتطلب أن يكون المستخدم مالكاً، وتعتمد على:
 *     - ربط الرسالة بالمنشور عبر campaign_post_messages (chat_id + message_id) فلا يُصدَّق رقم زر مزوَّر على منشور آخر،
 *     - إعداد الزر من القاعدة (لا من نص الرسالة)، وحالة الحملة (منشورة فقط)، وإغلاق باب المشاركة،
 *     - منع التكرار داخل معاملة (once/change/multi)، وتحديد معدل للضغط المتكرر، وتحديث الأعداد على الرسالة بتأخير أدنى.
 *  لا يُسرَّب معرّف داخلي أو خطأ تقني للمستخدم: الردود عربية موجزة وتفاصيل الأخطاء في السجل فقط.
 * ════════════════════════════════════════════════════════════
 */
const logger = require('../utils/logger');
const IX = require('../utils/campaign_interact_cfg');
const XUI = require('../utils/campaign_interact_ui');
const MUI = require('../utils/campaign_manage_ui');
const { reasonOf, errCode, retryAfterOf } = require('./campaign_publish');

const IX_ACTS = new Set(['xi', 'xq', 'xa', 'xr', 'xc', 'xm', 'xn', 'xk', 'xw', 'xp', 'xs', 'xl', 'xd', 'xe', 'xo', 'xu']);
const COOLDOWN_MS = 700;
const REFRESH_MS = 1500;
const OP_GAP_MS = 350;
const GENERIC_ERROR = 'حدث خطأ غير متوقع. حاول مرة أخرى.';
const DELETE_WINDOW_MS = 48 * 3600 * 1000 - 5 * 60 * 1000;
const errDesc = (e) => String((e && ((e.response && e.response.description) || e.description || e.message)) || '').replace(/\s+/g, ' ').slice(0, 200);
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const PUBLIC_TEXT = Object.freeze({
  vote: { voted: 'تم تسجيل صوتك.', changed: 'تم تغيير صوتك.', removed: 'أُلغي اختيارك.', same: 'صوتك مسجل لهذا الخيار.', already: 'سبق أن صوّتّ، ولا يمكن تغيير الصوت.' },
  quiz: { voted: 'تم تسجيل إجابتك.', already: 'سبق أن أجبت؛ الإجابة الأولى نهائية.' },
  draw: { joined: 'تمت مشاركتك في السحب.', already: 'أنت مشارك بالفعل في السحب.' },
});

function createInteract(deps = {}) {
  const cdb = deps.cdb || require('../database/campaign_db');
  const ixdb = deps.ixdb || require('../database/campaign_interact_db');
  const log = deps.log || logger;
  const h = deps.helpers || {};                    // { show, toast, authorize, setPending, clearPending, openButton }
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }));
  const timer = deps.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; });
  const cooldown = new Map();                      // userId → وقت آخر ضغطة
  const lastRefresh = new Map();                   // chat:message → { at, timer }
  const busyDraw = new Set();

  const answered = new WeakSet();
  function track(ctx) {
    if (!ctx || typeof ctx.answerCbQuery !== 'function' || ctx.__ixTracked) return;
    const orig = ctx.answerCbQuery.bind(ctx); ctx.answerCbQuery = (...a) => { answered.add(ctx); return orig(...a); }; ctx.__ixTracked = true;
  }
  const toast = (ctx, t, alert) => { if (ctx && typeof ctx === 'object') answered.add(ctx); return h.toast ? h.toast(ctx, t, alert) : Promise.resolve(); };
  const ack = (ctx) => (!ctx || typeof ctx !== 'object' || answered.has(ctx) ? Promise.resolve() : (answered.add(ctx), ctx.answerCbQuery ? Promise.resolve(ctx.answerCbQuery()).catch(() => {}) : Promise.resolve()));
  const show = (ctx, page) => h.show(ctx, page);
  const bad = (ctx) => toast(ctx, 'طلب غير صالح');

  // ───────── إعداد الزر (المالك) ─────────
  async function loadButton(uid, cid, bid) {
    const f = await cdb.getFull(uid, cid); if (!f.ok) return { ok: false, message: f.message };
    const button = f.data.buttons.find((x) => x.id === bid);
    if (!button || !IX.isInteractive(button.kind)) return { ok: false, message: 'الزر غير موجود أو ليس تفاعلياً.' };
    const cfg = await ixdb.getConfig(uid, bid); if (!cfg.ok) return { ok: false, message: cfg.message };
    return { ok: true, campaign: f.data.campaign, button, cfg: cfg.data.cfg, full: f.data };
  }
  async function settings(ctx, uid, cid, bid) {
    const L = await loadButton(uid, cid, bid); if (!L.ok) return toast(ctx, L.message, true);
    return show(ctx, XUI.settingsPage(L));
  }
  async function change(ctx, uid, cid, bid, fn) {
    const r = await ixdb.updateConfig(uid, bid, fn); if (!r.ok) { await toast(ctx, r.message, true); return undefined; }
    return settings(ctx, uid, cid, bid);
  }
  async function prompt(ctx, uid, cid, bid, kind, what) {
    const L = await loadButton(uid, cid, bid); if (!L.ok) return toast(ctx, L.message, true);
    if (what === 'a' && !L.cfg.o) return toast(ctx, 'هذا النوع بلا خيارات.', true);
    if (what === 'a' && L.cfg.o && L.cfg.o.length >= (L.button.kind === 'poll' ? IX.LIM.OPTS_POLL_MAX : IX.LIM.OPTS_CB_MAX)) return toast(ctx, 'بلغت الحد الأقصى للخيارات.', true);
    if (!h.setPending) return toast(ctx, 'الإدخال غير متاح.', true);
    h.setPending(uid, { kind, cid, bid });
    return show(ctx, XUI.promptPage({ what, campaign: L.campaign, button: L.button }));
  }
  /** نص يصل من المالك أثناء إدخال معلّق: ixq (السؤال) أو ixa (خيار جديد). */
  async function handleInput(ctx, p) {
    const uid = ctx.from && ctx.from.id; const m = ctx.message;
    if (!h.authorize || !h.authorize(ctx)) { if (h.clearPending) h.clearPending(uid); return undefined; }
    if (!m || typeof m.text !== 'string' || !m.text.trim()) { await ctx.reply('أرسل نصاً.'); return undefined; }
    const text = m.text;
    const r = await ixdb.updateConfig(uid, p.bid, (cfg, kind) => {
      if (p.kind === 'ixq') { const q = IX.cleanQ(text, IX.LIM.Q); if (!q) return { error: 'السؤال فارغ.' }; const T = require('../utils/campaign_text'); const qh = T.entitiesToHtml(text, m.entities).trim(); const rich = qh.includes('<') && T.validateHtml(qh).ok; if (rich && qh.length > 3000) return { error: 'السؤال المنسق طويل جدا.' }; return { ...cfg, q, qh: rich ? qh : '' }; }
      const max = kind === 'poll' ? IX.LIM.OPT_POLL : IX.LIM.OPT_CB; const o = IX.clean(text, max); if (!o) return { error: 'الخيار فارغ.' };
      if (!cfg.o) return { error: 'هذا النوع بلا خيارات.' };
      if (cfg.o.length >= (kind === 'poll' ? IX.LIM.OPTS_POLL_MAX : IX.LIM.OPTS_CB_MAX)) return { error: 'بلغت الحد الأقصى للخيارات.' };
      if (cfg.o.some((x) => x.toLowerCase() === o.toLowerCase())) return { error: 'هذا الخيار موجود مسبقاً.' };
      return { ...cfg, o: [...cfg.o, o] };
    });
    if (!r.ok) { await ctx.reply(r.message); return undefined; }          // يبقى الإدخال معلّقاً ليعيد المحاولة
    if (h.clearPending) h.clearPending(uid);
    const L = await loadButton(uid, p.cid, p.bid); if (!L.ok) { await ctx.reply(L.message); return undefined; }
    const page = XUI.settingsPage(L); await ctx.reply(page.text, { reply_markup: page.reply_markup });
    return undefined;
  }

  // ───────── تفاعلات المنشور (المالك) ─────────
  async function postItems(uid, target) {
    const f = await cdb.getFull(uid, target.campaign_id); if (!f.ok) return null;
    const buttons = f.data.buttons.filter((b) => IX.isInteractive(b.kind) && Number(b.enabled) === 1);
    const cfgs = await ixdb.configsFor(uid, target.campaign_id, buttons);
    const withCfg = buttons.map((b) => ({ ...b, cfg: cfgs.ok ? cfgs.data.get(b.id) : IX.parse(b.kind, '') }));
    const counts = await ixdb.countsForTarget(target.id, withCfg);
    const items = [];
    for (const b of withCfg) {
      const st = await ixdb.stateOf(uid, target.id, b.id); const w = await ixdb.winnersOf(uid, target.id, b.id);
      items.push({ button: b, cfg: b.cfg, counts: counts.get(b.id) || { byOpt: [], entries: 0 }, closed: st.ok && st.data.closed, drawn: st.ok && st.data.drawn, winners: w.ok ? w.data : [] });
    }
    return { campaign: f.data.campaign, items };
  }
  async function loadPostItem(ctx, uid, tid, bid) {
    const t = await ixdb.owned(uid, tid); if (!t) { await toast(ctx, 'المنشور غير موجود.', true); return null; }
    const P = await postItems(uid, t); if (!P) { await toast(ctx, 'الحملة غير متاحة.', true); return null; }
    const item = P.items.find((x) => x.button.id === bid); if (!item) { await toast(ctx, 'التفاعل غير موجود.', true); return null; }
    return { target: t, campaign: P.campaign, item };
  }
  async function itemView(ctx, uid, tid, bid) {
    const L = await loadPostItem(ctx, uid, tid, bid); if (!L) return undefined;
    let candidates = 0;
    if (L.item.button.kind === 'quiz' || L.item.button.kind === 'draw') { const c = await ixdb.candidates(uid, tid, bid, L.item.button.kind, L.item.cfg.c); candidates = c.ok ? c.data.length : 0; }
    return show(ctx, XUI.itemPage({ ...L, candidates, winners: L.item.winners }));
  }
  async function drawConfirm(ctx, uid, tid, bid) {
    const L = await loadPostItem(ctx, uid, tid, bid); if (!L) return undefined;
    const k = L.item.button.kind; if (k !== 'draw' && k !== 'quiz') return bad(ctx);
    if (L.item.winners.length) return itemView(ctx, uid, tid, bid);
    const c = await ixdb.candidates(uid, tid, bid, k, L.item.cfg.c); const n = c.ok ? c.data.length : 0;
    if (!n) return toast(ctx, 'لا يوجد مرشحون للسحب بعد.', true);
    return show(ctx, XUI.confirmDrawPage({ ...L, candidates: n }));
  }
  async function drawRun(ctx, uid, tid, bid) {
    const L = await loadPostItem(ctx, uid, tid, bid); if (!L) return undefined;
    const k = L.item.button.kind; if (k !== 'draw' && k !== 'quiz') return bad(ctx);
    const key = tid + ':' + bid; if (busyDraw.has(key)) return toast(ctx, 'السحب جارٍ.', true);
    busyDraw.add(key);
    try {
      const r = await ixdb.drawWinners(uid, tid, bid, { n: L.item.cfg.w, kind: k, correct: L.item.cfg.c });
      if (!r.ok) return toast(ctx, r.message, true);
      const winners = r.data.winners; const lines = ['نتيجة السحب: ' + L.item.button.label, ...winners.map((w, i) => (i + 1) + '. ' + (w.display_name || 'مشارك'))];
      if (r.data.code === 'done') lines.push('', 'سُحب سابقاً ولا يُعاد السحب.');
      else {
        await ack(ctx);
        const text = 'نتيجة السحب - ' + esc(L.item.button.label) + '\n' + winners.map((w, i) => (i + 1) + '. <a href="tg://user?id=' + w.user_id + '">' + esc(w.display_name || 'مشارك') + '</a>').join('\n');
        try { if (String(L.target.chat_id) !== '0') await ctx.telegram.sendMessage(L.target.chat_id, text, { parse_mode: 'HTML' }); if (String(L.target.chat_id) !== '0') lines.push('', 'أُعلن الفائزون في الوجهة.'); }
        catch (e) { log.error('[CampaignInteract] announce: ' + errDesc(e)); lines.push('', 'تم السحب لكن تعذّر الإعلان في الوجهة: ' + reasonOf(e)); }
        const missed = []; // p7dm
        for (const w of winners) {
          try { await ctx.telegram.sendMessage(w.user_id, 'مبروك، أنت من الفائزين في: ' + L.item.button.label + (L.target.title ? '\n' + L.target.title : '')); }
          catch (e) { missed.push(w.display_name || 'مشارك'); }
        }
        lines.push(missed.length ? 'لم تصلهم رسالة خاصة (لم يبدؤوا البوت أو حظروه): ' + missed.join('، ') : 'أُرسلت رسالة خاصة لكل فائز.');
      }
      return show(ctx, MUI.resultPage(lines, 'cmp:xs:' + tid + ':' + bid));
    } finally { busyDraw.delete(key); }
  }

  async function handleCallback(ctx, uid, act, args) {
    track(ctx);
    if (!h.authorize || !h.authorize(ctx)) { await toast(ctx, 'غير متاح'); return undefined; }
    if (!IX_ACTS.has(act)) return bad(ctx);
    const a = args || []; const first = cdb.toId(a[0]); if (!first) return bad(ctx);
    try {
      if (['xp', 'xs', 'xl', 'xd', 'xe'].includes(act)) {
        if (act === 'xp') {
          const t = await ixdb.owned(uid, first); if (!t) return await toast(ctx, 'المنشور غير موجود.', true);
          const P = await postItems(uid, t); if (!P) return await toast(ctx, 'الحملة غير متاحة.', true);
          return await show(ctx, XUI.postInteractionsPage({ campaign: P.campaign, target: t, items: P.items }));
        }
        const bid = cdb.toId(a[1]); if (!bid) return bad(ctx);
        if (act === 'xs') return await itemView(ctx, uid, first, bid);
        if (act === 'xl') {
          const L = await loadPostItem(ctx, uid, first, bid); if (!L) return undefined;
          if (L.item.button.kind === 'poll') return await bad(ctx);
          const r = await ixdb.setClosed(uid, first, bid, !L.item.closed); if (!r.ok) return await toast(ctx, r.message, true);
          await toast(ctx, r.data.closed ? 'أُغلق باب المشاركة.' : 'فُتح باب المشاركة.'); return await itemView(ctx, uid, first, bid);
        }
        if (act === 'xd') return await drawConfirm(ctx, uid, first, bid);
        return await drawRun(ctx, uid, first, bid);
      }
      const bid = cdb.toId(a[1]); if (!bid) return bad(ctx);
      if (act === 'xi') return await settings(ctx, uid, first, bid);
      if (act === 'xq') return await prompt(ctx, uid, first, bid, 'ixq', 'q');
      if (act === 'xa') return await prompt(ctx, uid, first, bid, 'ixa', 'a');
      if (act === 'xr') {
        const i = Number(a[2]); if (!Number.isInteger(i) || i < 0 || i > 20) return await bad(ctx);
        return await change(ctx, uid, first, bid, (cfg) => {
          if (!cfg.o || i >= cfg.o.length) return { error: 'الخيار غير موجود.' };
          const o = cfg.o.filter((_, k) => k !== i); const next = { ...cfg, o };
          if (typeof cfg.c === 'number') next.c = cfg.c === i ? -1 : (cfg.c > i ? cfg.c - 1 : cfg.c);
          return next;
        });
      }
      if (act === 'xc') {
        const i = Number(a[2]); if (!Number.isInteger(i) || i < 0 || i > 20) return await bad(ctx);
        return await change(ctx, uid, first, bid, (cfg, kind) => (kind !== 'quiz' ? { error: 'خاص بالمسابقة.' } : (i >= cfg.o.length ? { error: 'الخيار غير موجود.' } : { ...cfg, c: i })));
      }
      if (act === 'xm') return await change(ctx, uid, first, bid, (cfg, kind) => (kind !== 'vote' ? { error: 'خاص بالتصويت.' } : { ...cfg, m: IX.MODES[(IX.MODES.indexOf(cfg.m) + 1) % IX.MODES.length] }));
      if (act === 'xn') return await change(ctx, uid, first, bid, (cfg, kind) => (kind !== 'poll' ? { error: 'خاص بالاستطلاع.' } : { ...cfg, a: cfg.a === 1 ? 0 : 1 }));
      if (act === 'xk') return await change(ctx, uid, first, bid, (cfg, kind) => (kind !== 'poll' ? { error: 'خاص بالاستطلاع.' } : { ...cfg, x: cfg.x === 1 ? 0 : 1 }));
      if (act === 'xo') return await change(ctx, uid, first, bid, (cfg, kind) => (kind === 'vote' || kind === 'quiz' ? { ...cfg, r: ((cfg.r || 1) % 4) + 1 } : { error: 'خاص بالتصويت والمسابقة.' }));
      if (act === 'xu') {
        const i = Number(a[2]); if (!Number.isInteger(i) || i < 1 || i > 20) return await bad(ctx);
        const L = await loadButton(uid, first, bid); if (!L.ok) return await toast(ctx, L.message, true);
        if (['published', 'paused'].includes(L.campaign.status)) return await toast(ctx, 'الحملة منشورة: تغيير الترتيب يخلط الإجابات. انسخ الحملة ثم رتّب.', true);
        return await change(ctx, uid, first, bid, (cfg) => {
          if (!cfg.o || i >= cfg.o.length) return { error: 'الخيار غير موجود.' };
          const o = cfg.o.slice(); [o[i - 1], o[i]] = [o[i], o[i - 1]];
          const next = { ...cfg, o };
          if (cfg.c === i) next.c = i - 1; else if (cfg.c === i - 1) next.c = i;
          return next;
        });
      }
      if (act === 'xw') {
        return await change(ctx, uid, first, bid, (cfg, kind) => {
          if (kind !== 'quiz' && kind !== 'draw') return { error: 'خاص بالمسابقة والسحب.' };
          const steps = XUI.WINNERS_STEPS; return { ...cfg, w: steps[(steps.indexOf(cfg.w) + 1) % steps.length] };
        });
      }
    } catch (e) {
      log.error('[CampaignInteract] callback ' + act + ': ' + (e && e.message));
      await toast(ctx, GENERIC_ERROR, true);
    } finally { await ack(ctx); }
    return undefined;
  }

  // ───────── حذف رسائل الاستطلاعات مع المنشور (يُستدعى من إدارة المنشورات) ─────────
  async function deletePolls(ctx, uid, tid, chatId) {
    const out = { deleted: 0, failed: 0, tooOld: 0 };
    const r = await ixdb.listPollMessages(uid, tid); if (!r.ok) return out;
    const done = [];
    const live = r.data.filter((m) => Number(m.is_deleted) !== 1);
    for (let i = 0; i < live.length; i++) {
      const m = live[i]; const t = new Date(m.created_at).getTime();
      if (!Number.isFinite(t) || now() - t > DELETE_WINDOW_MS) { out.tooOld++; continue; }
      try { await retry(() => ctx.telegram.deleteMessage(chatId, Number(m.message_id))); done.push(Number(m.message_id)); out.deleted++; }
      catch (e) {
        if (/message to delete not found|MESSAGE_ID_INVALID/i.test(errDesc(e))) { done.push(Number(m.message_id)); out.deleted++; } else { log.error('[CampaignInteract] delete poll: ' + errDesc(e)); out.failed++; }
      }
      if (i < live.length - 1) await sleep(OP_GAP_MS);
    }
    if (done.length) await ixdb.markPollsDeleted(uid, tid, done);
    return out;
  }
  async function retry(fn) {
    for (let a = 0; ; a++) { try { return await fn(); } catch (e) { const ra = retryAfterOf(e); if (errCode(e) === 429 && ra && ra <= 60 && a < 2) { await sleep(ra * 1000 + 250); continue; } throw e; } }
  }

  // ───────── الجمهور ─────────
  function scheduleRefresh(ctx, message, button, cfg) {
    const key = message.chat.id + ':' + message.message_id; const prev = lastRefresh.get(key) || { at: 0 };
    const doRefresh = async (markup) => {
      lastRefresh.set(key, { at: now() });
      try {
        const counts = await ixdb.countsFor(button.targetId, button.id, cfg.o ? cfg.o.length : 0);
        const next = IX.refreshMarkup(markup, button, cfg, counts); if (!next) return;
        await ctx.telegram.editMessageReplyMarkup(message.chat.id, message.message_id, undefined, next);
      } catch (e) { if (!/message is not modified/i.test(errDesc(e))) log.debug && log.debug('[CampaignInteract] refresh: ' + errDesc(e)); }
    };
    if (now() - prev.at >= REFRESH_MS) return doRefresh(message.reply_markup);
    if (!prev.timer) { const t = timer(() => { const cur = lastRefresh.get(key); if (cur) cur.timer = null; return doRefresh(message.reply_markup); }, REFRESH_MS - (now() - prev.at)); lastRefresh.set(key, { at: prev.at, timer: t }); }
    return undefined;
  }

  async function handlePublicCallback(ctx) {
    const cq = ctx.callbackQuery; const answer = (text, alert) => (ctx.answerCbQuery ? ctx.answerCbQuery(String(text).slice(0, 190), alert ? { show_alert: true } : undefined).catch(() => {}) : Promise.resolve());
    const parsed = IX.parseCallback(cq && cq.data);
    if (!parsed || !cq.message || !cq.message.chat || !cq.from || !Number.isSafeInteger(cq.from.id)) return answer('غير متاح');
    const t = now(); const last = cooldown.get(cq.from.id) || 0;
    if (t - last < COOLDOWN_MS) return answer('انتظر لحظة.');
    cooldown.set(cq.from.id, t); if (cooldown.size > 5000) { for (const [k, v] of cooldown) if (t - v > 60000) cooldown.delete(k); }
    try {
      const post = await ixdb.postByMessage(cq.message.chat.id, cq.message.message_id); if (!post) return answer('هذا المنشور لم يعد متاحاً.');
      const b = await ixdb.publicButton(parsed.buttonId, post.campaign_id);
      if (!b || Number(b.is_deleted) === 1 || !IX.isCallbackKind(b.kind) || Number(b.enabled) !== 1) return answer('هذا التفاعل غير متاح.');
      if (b.status !== 'published') return answer('الحملة غير منشورة حالياً.');
      const cfg = IX.parse(b.kind, b.config); if (b.kind === 'quiz' && cfg.series) return ctx.answerCbQuery(undefined, { url: 'https://t.me/' + ctx.botInfo.username + '?start=mq_' + post.target_id + '_' + b.id }).catch(() => {});
      if (IX.problems(b.kind, cfg, b.label).length) return answer('هذا التفاعل غير متاح.');
      const name = [cq.from.first_name, cq.from.last_name].filter(Boolean).join(' ') || cq.from.username || '';
      let r;
      if (b.kind === 'draw') { if (parsed.opt !== 'j') return answer('غير متاح'); r = await ixdb.join({ targetId: post.target_id, buttonId: b.id, userId: cq.from.id, name }); }
      else {
        if (parsed.opt === 'j' || parsed.opt >= cfg.o.length) return answer('غير متاح');
        r = await ixdb.vote({ targetId: post.target_id, buttonId: b.id, userId: cq.from.id, name, opt: parsed.opt, mode: b.kind === 'quiz' ? 'once' : cfg.m, nOpts: cfg.o.length });
      }
      if (!r.ok) return answer(r.code === 'closed' ? 'أُغلق باب المشاركة.' : 'تعذّر تسجيل مشاركتك. حاول لاحقاً.', r.code === 'closed');
      await answer(PUBLIC_TEXT[b.kind][r.data.code] || 'تم.');
      if (b.kind !== 'quiz' && ['voted', 'changed', 'removed', 'joined'].includes(r.data.code)) await scheduleRefresh(ctx, cq.message, { id: b.id, kind: b.kind, label: b.label, style: b.style, targetId: post.target_id }, cfg);
    } catch (e) {
      log.error('[CampaignInteract] public: ' + (e && e.message));
      await answer('حدث خطأ. حاول لاحقاً.');
    }
    return undefined;
  }

  /** يعلّم أزرار الحملة التفاعلية بـix_ready (الإعداد مكتمل) لتعرضها صفحات المحرر بحالتها الصحيحة. */
  async function annotate(uid, cid, buttons) {
    if (!buttons.some((b) => IX.isInteractive(b.kind))) return;
    const r = await ixdb.configsFor(uid, cid, buttons);
    for (const b of buttons) if (IX.isInteractive(b.kind)) { const cfg = r.ok ? r.data.get(b.id) : null; b.ix_ready = Boolean(cfg) && IX.problems(b.kind, cfg, b.label).length === 0; }
  }

  return { handleCallback, handleInput, handlePublicCallback, deletePolls, annotate, _cooldown: cooldown };
}

let _default = null;
const instance = () => _default || (_default = createInteract({ helpers: {} }));
module.exports = { createInteract, IX_ACTS, handlePublicCallback: (ctx) => instance().handlePublicCallback(ctx), PUBLIC_TEXT };
