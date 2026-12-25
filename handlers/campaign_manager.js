'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  handlers/campaign_manager.js — Taline Campaign Manager: محرر الحملات (المرحلة 2)
 * ════════════════════════════════════════════════════════════
 *  للمالك فقط. كل callback وكل رسالة (نص/وسائط) تتحقق من: محادثة خاصة + هوية المالك. غير المالك:
 *   - callback: «غير متاح» دون أي معلومة، - رسالة/أمر: يُترك لباقي المعالجات كأن شيئاً لم يكن.
 *  الإدخال المعلّق (انتظار نص أو ملف) في الذاكرة بمهلة 30 دقيقة؛ مسودات الحملات نفسها في القاعدة، فلا يضيع منها شيء عند
 *  إعادة التشغيل (يضيع فقط «انتظار الإدخال» فيكفي الضغط على الزر مجدداً).
 *  التسجيل: register(bot) = middleware (التقاط الإدخال المعلّق) + الأمر /campaigns؛ والـcallbacks توجَّه من bot/callbacks.js ببادئة cmp:.
 * ════════════════════════════════════════════════════════════
 */
const logger = require('../utils/logger');
const T = require('../utils/campaign_text');
const UI = require('../utils/campaign_ui');
const K = require('../utils/campaign_kb');
const { createDestinations, DEST_ACTS } = require('./campaign_destinations');
const { createPublisher, PUB_ACTS } = require('./campaign_publish');
const { createManage, MG_ACTS } = require('./campaign_manage');
const { createInteract, IX_ACTS } = require('./campaign_interact');

const PENDING_TTL_MS = 30 * 60 * 1000;
const SUMMARY_DELAY_MS = 900;
const SEND_METHOD = Object.freeze({ photo: 'sendPhoto', video: 'sendVideo', document: 'sendDocument', animation: 'sendAnimation', audio: 'sendAudio' });
const GENERIC_ERROR = 'حدث خطأ غير متوقع. حاول مرة أخرى.';

/** رسالة تيليجرام → وصف وسيط قابل للحفظ (أو null). animation قبل document لأن تيليجرام يضيف الحقلين معاً لملفات GIF. */
function extractMedia(m) {
  if (!m || typeof m !== 'object') return null;
  const base = (kind, o) => (o && typeof o.file_id === 'string' && typeof o.file_unique_id === 'string'
    ? { kind, fileId: o.file_id, fileUniqueId: o.file_unique_id, fileName: o.file_name || '', mimeType: o.mime_type || '', fileSize: Number.isInteger(o.file_size) ? o.file_size : null } : null);
  if (m.animation) return base('animation', m.animation);
  if (m.video) return base('video', m.video);
  if (m.audio) return base('audio', m.audio);
  if (m.document) return base('document', m.document);
  if (Array.isArray(m.photo) && m.photo.length) {
    const best = m.photo.reduce((a, b) => ((b.file_size || 0) > (a.file_size || 0) || ((b.file_size || 0) === (a.file_size || 0) && (b.width || 0) * (b.height || 0) > (a.width || 0) * (a.height || 0)) ? b : a));
    return base('photo', best);
  }
  return null;
}

function createManager(deps = {}) {
  const cdb = deps.cdb || require('../database/campaign_db');
  const isOwnerFn = deps.isOwner || ((uid) => require('../utils/campaign_access').can(uid));
  const schedule = deps.schedule || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; });
  const cancelSchedule = deps.cancelSchedule || ((t) => clearTimeout(t));
  const now = deps.now || Date.now;
  const log = deps.log || logger;
  const pending = new Map(); // uid -> حالة الإدخال المعلّق

  // المالك فقط + محادثة خاصة. تُستدعى في كل callback وكل خطوة نص/وسائط (لا عند فتح اللوحة فقط).
  function authorize(ctx) {
    const uid = ctx && ctx.from && ctx.from.id;
    const chatType = (ctx && ctx.chat && ctx.chat.type) || (ctx && ctx.callbackQuery && ctx.callbackQuery.message && ctx.callbackQuery.message.chat && ctx.callbackQuery.message.chat.type);
    return typeof uid === 'number' && chatType === 'private' && isOwnerFn(uid) === true;
  }
  function clearPending(uid) { const p = pending.get(uid); if (p && p.timer) cancelSchedule(p.timer); pending.delete(uid); }
  const setPending = (uid, st) => { clearPending(uid); pending.set(uid, { ...st, expires: now() + PENDING_TTL_MS }); };

  async function show(ctx, page) {
    const extra = { reply_markup: page.reply_markup };
    if (ctx.callbackQuery) {
      try { await ctx.editMessageText(page.text, extra); return; }
      catch (e) {
        const d = String((e && (e.description || e.message)) || '');
        if (/message is not modified/i.test(d)) return;
        log.debug && log.debug('[Campaign] edit failed, sending new: ' + d.slice(0, 120));
      }
    }
    await ctx.reply(page.text, extra);
  }
  const toast = (ctx, text, alert) => (ctx.answerCbQuery ? ctx.answerCbQuery(String(text || '').slice(0, 190), alert ? { show_alert: true } : undefined).catch(() => {}) : Promise.resolve());

  // ── صفحات ──
  async function homePageFor(uid, page) {
    const p = Number.isInteger(page) && page >= 0 && page < 100000 ? page : 0;
    const r = await cdb.listCampaigns(uid, { limit: UI.PAGE_SIZE, offset: p * UI.PAGE_SIZE });
    if (!r.ok) return null;
    return UI.homePage({ rows: r.data.rows, total: r.data.total, page: p });
  }
  async function campaignPageFor(uid, id) {
    const f = await cdb.getFull(uid, id); if (!f.ok) return f;
    const post = f.data.media.filter((m) => m.button_id === null || m.button_id === undefined);
    return { ok: true, page: UI.campaignPage({ campaign: f.data.campaign, mediaCount: post.length, buttonCount: f.data.buttons.length }), full: f.data, post };
  }
  const inScope = (m, bid) => (bid ? Number(m.button_id) === Number(bid) : m.button_id === null || m.button_id === undefined);
  async function mediaPageFor(uid, id, bid) {
    const f = await cdb.getFull(uid, id); if (!f.ok) return f;
    const button = bid ? f.data.buttons.find((x) => x.id === bid) : null;
    if (bid && !button) return { ok: false, code: 'not_found', message: 'الزر غير موجود.' };
    return { ok: true, page: UI.mediaPage({ campaign: f.data.campaign, media: f.data.media, max: cdb.LIMITS.MEDIA_PER_SCOPE, button }), full: f.data, button };
  }
  async function buttonPageFor(uid, cid, bid) {
    const f = await cdb.getFull(uid, cid); if (!f.ok) return f;
    await interact.annotate(uid, cid, f.data.buttons);
    const button = f.data.buttons.find((x) => x.id === bid);
    if (!button) return { ok: false, code: 'not_found', message: 'الزر غير موجود.' };
    let stats = null;
    if (button.kind === 'deliver') { const st = await cdb.deliveryStats(uid, bid); if (st.ok) stats = st.data; }
    return { ok: true, page: UI.buttonPage({ campaign: f.data.campaign, button, media: f.data.media, stats }), full: f.data, button };
  }
  let _username = null;
  async function botUsername(ctx) {
    if (ctx.botInfo && ctx.botInfo.username) return ctx.botInfo.username;
    if (_username) return _username;
    try { const me = await ctx.telegram.getMe(); _username = me && me.username ? me.username : null; } catch (_) { /* بلا رابط */ }
    return _username;
  }
  async function showHome(ctx, page = 0) {
    const pg = await homePageFor(ctx.from.id, page);
    if (!pg) return ctx.reply(GENERIC_ERROR);
    return show(ctx, pg);
  }
  let dest = null;                                                  // وجهات النشر: يُنشأ بعد تعريف المساعدات أدناه
  async function notFoundBack(ctx, r) { await toast(ctx, (r && r.message) || 'العنصر غير موجود.', true); return showHome(ctx, 0); }

  dest = createDestinations({ cdb, log, helpers: { show, toast, setPending, clearPending }, ...(deps.dest || {}) });
  // النشر (المرحلة 5): يعيد فتح صفحة الحملة عند «رجوع للتعديل».
  async function openCampaign(ctx, uid, cid) { const r = await campaignPageFor(uid, cid); return r.ok ? show(ctx, r.page) : notFoundBack(ctx, r); }
  const pub = createPublisher({ cdb, log, helpers: { show, toast, authorize, botUsername, dest, openCampaign }, ...(deps.pub || {}) });
  const interact = createInteract({ cdb, log, helpers: { show, toast, authorize, setPending, clearPending }, ...(deps.interact || {}) });   // التفاعلات (المرحلة 7)
  const manage = createManage({ cdb, log, helpers: { show, toast, authorize, botUsername, openCampaign, openButton: (ctx, uid, cid, bid) => showButton(ctx, uid, cid, bid), pub, deletePolls: (ctx, uid, tid, chatId) => interact.deletePolls(ctx, uid, tid, chatId) }, ...(deps.manage || {}) });   // إدارة الحملات والمنشورات (المرحلة 6)

  // ── الأمر ──
  async function command(ctx, next) {
    if (!ctx.chat || ctx.chat.type !== 'private') return next && next();
    if (!authorize(ctx)) return undefined;                       // المالك فقط: صمت تام لغيره
    try { clearPending(ctx.from.id); await showHome(ctx, 0); }
    catch (e) { log.error('[Campaign] command: ' + (e && e.message)); await ctx.reply(GENERIC_ERROR).catch(() => {}); }
    return undefined;
  }

  // ── Callbacks (cmp:...) ──
  async function handleCallback(ctx, raw) {
    if (!authorize(ctx)) { await toast(ctx, 'غير متاح'); return; }
    const uid = ctx.from.id;
    const parts = String(raw || '').split(':');
    if (parts[0] !== 'cmp' || parts.length < 2 || parts.length > 5) { await toast(ctx, 'طلب غير صالح'); return; }
    const act = parts[1];
    const id = parts[2] !== undefined ? cdb.toId(parts[2]) : null;
    const arg = parts[3];
    try {
      clearPending(uid);                                          // أي ضغطة زر = تنقّل: تُنهي الإدخال المعلّق
      if (act === 'x') { await ctx.answerCbQuery().catch(() => {}); await show(ctx, { text: 'تم الإلغاء.', reply_markup: { inline_keyboard: [] } }); return; }
      if (act === 'h' || act === 'l') {
        await ctx.answerCbQuery().catch(() => {});
        const p = act === 'l' ? Number(parts[2]) : 0;
        if (act === 'l' && !(Number.isInteger(p) && p >= 0)) { await toast(ctx, 'طلب غير صالح'); return; }
        return await showHome(ctx, p);
      }
      if (act === 'n') { await ctx.answerCbQuery().catch(() => {}); setPending(uid, { kind: 'name', id: null }); return await show(ctx, UI.promptNamePage({ campaign: null })); }

      if (DEST_ACTS.has(act)) { await ctx.answerCbQuery().catch(() => {}); return await dest.handleCallback(ctx, uid, act, parts.slice(2)); }
      if (/^z[satyk]$/.test(act)) return await require('./campaign_private').handle({ cdb, show, toast, authorize, botUsername }, ctx, uid, act, parts.slice(2));
      if (PUB_ACTS.has(act)) return await pub.handleCallback(ctx, uid, act, parts.slice(2));   // يجيب عن الـcallback بنفسه (رسائل الخطأ تظهر)
      if (MG_ACTS.has(act)) return await manage.handleCallback(ctx, uid, act, parts.slice(2));
      if (IX_ACTS.has(act)) return await interact.handleCallback(ctx, uid, act, parts.slice(2));

      // ما بعده يحتاج معرّف حملة صالحاً
      if (!id) { await toast(ctx, 'طلب غير صالح'); return; }
      await ctx.answerCbQuery().catch(() => {});

      if (act === 'o') { const r = await campaignPageFor(uid, id); return r.ok ? await show(ctx, r.page) : await notFoundBack(ctx, r); }
      if (act === 'rn') {
        const c = await cdb.getCampaign(uid, id); if (!c.ok) return await notFoundBack(ctx, c);
        setPending(uid, { kind: 'name', id }); return await show(ctx, UI.promptNamePage({ campaign: c.data }));
      }
      if (act === 'e' || act === 'i' || act === 'y' || act === 'z') {
        if (!UI.FIELDS[arg]) { await toast(ctx, 'طلب غير صالح'); return; }
        const c = await cdb.getCampaign(uid, id); if (!c.ok) return await notFoundBack(ctx, c);
        const F = UI.FIELDS[arg];
        if (act === 'e') return await show(ctx, UI.fieldPage({ campaign: c.data, f: arg }));
        if (act === 'i') { setPending(uid, { kind: 'field', id, f: arg }); return await show(ctx, UI.promptFieldPage({ campaign: c.data, f: arg })); }
        if (act === 'y') return String(c.data[F.col] || '').trim() ? await show(ctx, UI.confirmClearPage({ campaign: c.data, f: arg })) : await show(ctx, UI.fieldPage({ campaign: c.data, f: arg }));
        const u = await cdb.updateCampaign(uid, id, { [F.col]: '' });  // 'z'
        if (!u.ok) { await toast(ctx, u.message, true); return; }
        await toast(ctx, 'تم المسح');
        return await show(ctx, UI.fieldPage({ campaign: u.data, f: arg }));
      }
      if (act === 'pv') return await preview(ctx, id);
      if (act[0] === 'b') return await buttonCallback(ctx, uid, act, id, parts.slice(3));
      if (['m', 'ma', 'mr', 'mx', 'my', 'ml', 'mu'].includes(act)) return await mediaScopeCallback(ctx, uid, act, id, null, arg);
      await toast(ctx, 'طلب غير صالح');
    } catch (e) {
      log.error('[Campaign] callback ' + String(raw).slice(0, 40) + ': ' + (e && e.message));
      await toast(ctx, GENERIC_ERROR, true);
    }
  }

  // ── الوسائط: نطاق المنشور (bid=null) أو محتوى زر تسليم (bid) ──
  async function mediaScopeCallback(ctx, uid, act, cid, bid, arg) {
    if (['mr', 'mx', 'my', 'mu'].includes(act) && !cdb.toId(arg)) { await toast(ctx, 'طلب غير صالح'); return undefined; }     // تحقق من المعاملات قبل أي قراءة
    if (act === 'ml') { const p0 = Number(arg === undefined ? 0 : arg); if (!(Number.isInteger(p0) && p0 >= 0 && p0 < 100000)) { await toast(ctx, 'طلب غير صالح'); return undefined; } }
    const r = await mediaPageFor(uid, cid, bid);
    if (!r.ok) return bid && r.message === 'الزر غير موجود.' ? showButtonsList(ctx, uid, cid, r.message) : notFoundBack(ctx, r);
    const { campaign, media } = r.full; const button = r.button;
    const pick = media.filter((m) => inScope(m, bid));
    const back = () => mediaPageFor(uid, cid, bid).then((x) => (x.ok ? show(ctx, x.page) : notFoundBack(ctx, x)));
    if (act === 'm') return show(ctx, r.page);
    if (act === 'ma') {
      setPending(uid, { kind: 'media', mode: 'add', id: cid, bid, added: 0, skipped: {}, timer: null });
      return show(ctx, UI.promptMediaPage({ campaign, mode: 'add', count: 0, button }));
    }
    if (act === 'ml') {
      const p = Number(arg === undefined ? 0 : arg); if (!(Number.isInteger(p) && p >= 0 && p < 100000)) { await toast(ctx, 'طلب غير صالح'); return undefined; }
      const lib = await cdb.listMediaLibrary(uid, cid, { limit: UI.LIB_PAGE_SIZE, offset: p * UI.LIB_PAGE_SIZE, ...(bid ? { buttonId: bid } : {}) });
      if (!lib.ok) { await toast(ctx, lib.message, true); return undefined; }
      return show(ctx, UI.libraryPage({ campaign, items: lib.data.rows, total: lib.data.total, page: p, button }));
    }
    const mid = cdb.toId(arg); if (!mid) { await toast(ctx, 'طلب غير صالح'); return undefined; }
    if (act === 'mu') {
      const x = await cdb.reuseMedia(uid, cid, mid, bid || undefined);
      await toast(ctx, x.ok ? 'تمت الإضافة' : x.message, !x.ok); return back();
    }
    const idx = pick.findIndex((m) => m.id === mid);
    if (idx < 0) { await toast(ctx, 'الوسيط غير موجود في هذه الحملة.', true); return show(ctx, r.page); }
    if (act === 'mr') { setPending(uid, { kind: 'media', mode: 'replace', id: cid, bid, mediaId: mid, added: 0, skipped: {}, timer: null }); return show(ctx, UI.promptMediaPage({ campaign, mode: 'replace', button })); }
    if (act === 'mx') return show(ctx, UI.confirmMediaDeletePage({ campaign, media: pick[idx], index: idx + 1, button }));
    const d = await cdb.removeMedia(uid, mid);                                  // 'my'
    await toast(ctx, d.ok ? 'تم الحذف' : d.message, !d.ok); return back();
  }

  // ── الأزرار ──
  async function showButtonsList(ctx, uid, cid, note) {
    const f = await cdb.getFull(uid, cid); if (!f.ok) return notFoundBack(ctx, f);
    await interact.annotate(uid, cid, f.data.buttons);
    if (note) await toast(ctx, note, true);
    return show(ctx, UI.buttonsPage({ campaign: f.data.campaign, buttons: f.data.buttons, media: f.data.media, max: cdb.LIMITS.BUTTONS }));
  }
  async function showButton(ctx, uid, cid, bid) {
    const r = await buttonPageFor(uid, cid, bid); return r.ok ? show(ctx, r.page) : showButtonsList(ctx, uid, cid, r.message);
  }
  async function buttonCallback(ctx, uid, act, cid, rest) {
    const f = await cdb.getFull(uid, cid); if (!f.ok) return notFoundBack(ctx, f);
    const { campaign, buttons } = f.data;
    if (act === 'bl') return showButtonsList(ctx, uid, cid);
    if (act === 'ba') {
      if (buttons.length >= cdb.LIMITS.BUTTONS) return showButtonsList(ctx, uid, cid, 'بلغت الحد الأقصى للأزرار (' + cdb.LIMITS.BUTTONS + ').');
      return show(ctx, UI.buttonKindPage({ campaign }));
    }
    if (act === 'bk') {
      const k = rest[0]; if (!['d', 'u', 'v', 'p', 'q', 'w'].includes(k)) { await toast(ctx, 'طلب غير صالح'); return undefined; }
      setPending(uid, { kind: 'blabel', id: cid, bid: null, bkind: k }); return show(ctx, UI.promptLabelPage({ campaign, button: null, kind: k }));
    }
    const bid = cdb.toId(rest[0]); if (!bid) { await toast(ctx, 'طلب غير صالح'); return undefined; }
    const button = buttons.find((b) => b.id === bid);
    if (!button) return showButtonsList(ctx, uid, cid, 'الزر غير موجود.');
    if (act === 'bm' || act === 'bma' || act === 'bmr' || act === 'bmx' || act === 'bmy' || act === 'bml' || act === 'bmu') {
      if (button.kind !== 'deliver') { await toast(ctx, 'المحتوى لأزرار التسليم فقط.', true); return showButton(ctx, uid, cid, bid); }
      return mediaScopeCallback(ctx, uid, act.slice(1), cid, bid, rest[1]);
    }
    if (act === 'bo') return showButton(ctx, uid, cid, bid);
    if (act === 'bt') { const u = await cdb.updateButton(uid, bid, { enabled: Number(button.enabled) !== 1 }); await toast(ctx, u.ok ? 'تم' : u.message, !u.ok); return showButton(ctx, uid, cid, bid); }
    if (act === 'br') { setPending(uid, { kind: 'blabel', id: cid, bid }); return show(ctx, UI.promptLabelPage({ campaign, button })); }
    if (act === 'bu') {
      if (button.kind !== 'url') { await toast(ctx, 'الرابط لأزرار الروابط فقط.', true); return undefined; }
      setPending(uid, { kind: 'burl', id: cid, bid }); return show(ctx, UI.promptUrlPage({ campaign, button }));
    }
    if (act === 'bc' || act === 'bci' || act === 'bcz') {
      if (button.kind !== 'deliver') { await toast(ctx, 'نص المحتوى لأزرار التسليم فقط.', true); return undefined; }
      if (act === 'bc') return show(ctx, UI.buttonContentPage({ campaign, button }));
      if (act === 'bci') { setPending(uid, { kind: 'bcontent', id: cid, bid }); return show(ctx, UI.promptContentPage({ campaign, button })); }
      const u = await cdb.updateButton(uid, bid, { contentText: '' });
      if (!u.ok) { await toast(ctx, u.message, true); return undefined; }
      await toast(ctx, 'تم المسح'); return show(ctx, UI.buttonContentPage({ campaign, button: u.data }));
    }
    if (act === 'bg') {
      if (button.kind !== 'deliver') { await toast(ctx, 'الرابط لأزرار التسليم فقط.', true); return undefined; }
      const t = await cdb.issueLink(uid, bid, ''); const name = await botUsername(ctx);
      const link = t.ok && name ? cdb.buildDeepLink(name, t.data.token) : null;
      return show(ctx, UI.buttonLinkPage({ campaign, button, link, status: campaign.status }));
    }
    if (act === 'bv') {
      const dir = rest[1]; if (!['l', 'r', 'u', 'd', 'n'].includes(dir)) { await toast(ctx, 'طلب غير صالح'); return undefined; }
      const r = await cdb.nudgeButton(uid, bid, dir);
      await toast(ctx, r.ok ? 'تم' : r.message, !r.ok); return showButton(ctx, uid, cid, bid);
    }
    if (act === 'bx') return show(ctx, UI.confirmButtonDeletePage({ campaign, button }));
    if (act === 'by') { const d = await cdb.removeButton(uid, bid); await toast(ctx, d.ok ? 'تم الحذف' : d.message, !d.ok); return showButtonsList(ctx, uid, cid); }
    await toast(ctx, 'طلب غير صالح'); return undefined;
  }

  // ── المعاينة: النص/التعليق كما سيُنشر + الوسيط الأول (المعاينة الكاملة بالأزرار والوجهات في مرحلة النشر) ──
  async function preview(ctx, id) {
    const uid = ctx.from.id;
    const f = await cdb.getFull(uid, id); if (!f.ok) return notFoundBack(ctx, f);
    const post = f.data.media.filter((m) => m.button_id === null || m.button_id === undefined);
    const { text, afterText } = T.composePost(f.data.campaign);
    const lim = T.checkPostLimits({ campaign: f.data.campaign, hasMedia: post.length > 0 });
    const problems = [...lim.problems, ...K.checkKeyboardLimits(f.data.buttons)];
    if (!text && !post.length) { await toast(ctx, 'لا يوجد محتوى للمعاينة.', true); return undefined; }
    if (problems.length) { await ctx.reply('لا يمكن إرسال المعاينة:\n' + problems.join('\n')); return undefined; }
    const bad = ['title', 'body', 'description', 'text_before_buttons', 'text_after_buttons'].find((k) => String(f.data.campaign[k] || '').trim() && !T.validateHtml(f.data.campaign[k]).ok);
    if (bad) { await ctx.reply('تنسيق ' + (Object.values(UI.FIELDS).find((x) => x.col === bad).label) + ' غير صالح. أعد إدخاله.'); return undefined; }
    let markup = null; let skipped = [];
    try {
      const btns = f.data.buttons;
      if (btns.some((b) => Number(b.enabled) === 1 && K.VISIBLE_KINDS.includes(b.kind))) {
        const name = await botUsername(ctx); const tokens = new Map();
        for (const b of btns) if (b.kind === 'deliver' && Number(b.enabled) === 1) { const t = await cdb.issueLink(uid, b.id, ''); if (t.ok) tokens.set(b.id, t.data.token); }
        const kbd = K.buildInlineKeyboard(btns, { tokenFor: (b) => tokens.get(b.id), deepLink: (tk) => (name ? cdb.buildDeepLink(name, tk) : null) });
        skipped = kbd.skipped; if (kbd.inline_keyboard.length) markup = K.markRaw({ inline_keyboard: kbd.inline_keyboard });
      }
      const extra = { parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}) };
      if (!post.length) await ctx.telegram.sendMessage(uid, text, extra);
      else {
        const m = post[0];
        await ctx.telegram[SEND_METHOD[m.kind]](uid, m.file_id, { ...(text ? { caption: text } : {}), ...extra });
      }
      if (afterText) await ctx.telegram.sendMessage(uid, afterText, { parse_mode: 'HTML' });
      if (post.length > 1) await ctx.reply('المعاينة تعرض الوسيط الأول فقط من ' + post.length + ' وسائط.');
      if (skipped.length) await ctx.reply('تعذّر رسم ' + skipped.length + ' زر تسليم لأن الرابط لم يتكوّن.');
    } catch (e) {
      log.error('[Campaign] preview: ' + (e && (e.description || e.message)));
      await ctx.reply('رفض تيليجرام المعاينة. راجع تنسيق النص أو الوسائط وأعد المحاولة.').catch(() => {});
    }
    return undefined;
  }

  // ── الإدخال المعلّق (نص/وسائط) ──
  function middleware() {
    return async (ctx, next) => {
      const m = ctx.message;
      if (!m || !ctx.from || !ctx.chat || ctx.chat.type !== 'private') return next();
      const p = pending.get(ctx.from.id);
      if (!p) return next();
      if (!authorize(ctx)) return next();                         // لا يبتلع رسائل غير المالك
      if (p.expires < now()) { clearPending(ctx.from.id); return next(); }
      if (typeof m.text === 'string' && m.text.startsWith('/')) { clearPending(ctx.from.id); return next(); }
      try { await handleInput(ctx, p); }
      catch (e) { log.error('[Campaign] input: ' + (e && e.message)); await ctx.reply(GENERIC_ERROR).catch(() => {}); }
      return undefined;
    };
  }
  async function handleInput(ctx, p) {
    const uid = ctx.from.id, m = ctx.message;
    if (p.kind === 'dadd') return dest.handleInput(ctx, p);
    if (p.kind === 'ixq' || p.kind === 'ixa') return interact.handleInput(ctx, p);
    if (p.kind === 'name') {
      if (typeof m.text !== 'string' || !m.text.trim()) { await ctx.reply('أرسل الاسم نصاً.'); return; }
      const r = p.id ? await cdb.updateCampaign(uid, p.id, { name: m.text }) : await cdb.createCampaign(uid, { name: m.text });
      if (!r.ok) { await ctx.reply(r.message); return; }       // يبقى الإدخال معلّقاً ليعيد المحاولة
      clearPending(uid);
      const pg = await campaignPageFor(uid, r.data.id); return pg.ok ? ctx.reply(pg.page.text, { reply_markup: pg.page.reply_markup }) : ctx.reply(GENERIC_ERROR);
    }
    if (p.kind === 'field') {
      if (typeof m.text !== 'string' || !m.text.trim()) { await ctx.reply('أرسل نصاً (التنسيق يُحفظ كما كتبته).'); return; }
      const html = T.entitiesToHtml(m.text, m.entities);
      const v = T.validateHtml(html);
      if (!v.ok) { await ctx.reply('تعذّر حفظ التنسيق (' + v.error + '). أعد الإرسال بتنسيق أبسط.'); return; }
      const F = UI.FIELDS[p.f];
      const r = await cdb.updateCampaign(uid, p.id, { [F.col]: html });
      if (!r.ok) { await ctx.reply(r.message); return; }
      clearPending(uid);
      return ctx.reply(UI.fieldPage({ campaign: r.data, f: p.f }).text, { reply_markup: UI.fieldPage({ campaign: r.data, f: p.f }).reply_markup });
    }
    if (p.kind === 'blabel' || p.kind === 'burl') {
      if (typeof m.text !== 'string' || !m.text.trim()) { await ctx.reply(p.kind === 'burl' ? 'أرسل الرابط نصاً.' : 'أرسل نص الزر نصاً.'); return undefined; }
      if (p.kind === 'blabel' && !p.bid && p.bkind === 'u') {                       // زر رابط جديد: النص أولاً ثم الرابط
        const lb = cdb.normalizeLabel(m.text); if (lb.error) { await ctx.reply(lb.error); return undefined; }
        setPending(uid, { kind: 'burl', id: p.id, bid: null, label: lb.value });
        const c = await cdb.getCampaign(uid, p.id); if (!c.ok) { clearPending(uid); return ctx.reply(c.message); }
        return show(ctx, UI.promptUrlPage({ campaign: c.data, button: null, label: lb.value }));
      }
      let r;
      if (p.kind === 'blabel') r = p.bid ? await cdb.updateButton(uid, p.bid, { label: m.text }) : await cdb.addButton(uid, p.id, { label: m.text, kind: { v: 'vote', p: 'poll', q: 'quiz', w: 'draw' }[p.bkind] || 'deliver' });
      else r = p.bid ? await cdb.updateButton(uid, p.bid, { url: m.text }) : await cdb.addButton(uid, p.id, { label: p.label, kind: 'url', url: m.text });
      if (!r.ok) { await ctx.reply(r.message); return undefined; }                  // يبقى الإدخال معلّقاً ليعيد المحاولة
      clearPending(uid);
      return showButton(ctx, uid, p.id, r.data.id);
    }
    if (p.kind === 'bcontent') {
      if (typeof m.text !== 'string' || !m.text.trim()) { await ctx.reply('أرسل نصاً (التنسيق يُحفظ كما كتبته).'); return undefined; }
      const html = T.entitiesToHtml(m.text, m.entities); const v = T.validateHtml(html);
      if (!v.ok) { await ctx.reply('تعذّر حفظ التنسيق (' + v.error + '). أعد الإرسال بتنسيق أبسط.'); return undefined; }
      const r = await cdb.updateButton(uid, p.bid, { contentText: html });
      if (!r.ok) { await ctx.reply(r.message); return undefined; }
      clearPending(uid);
      return show(ctx, UI.buttonContentPage({ campaign: (await cdb.getCampaign(uid, p.id)).data, button: r.data }));
    }
    if (p.kind === 'media') {
      const media = extractMedia(m);
      if (!media) { await ctx.reply('أرسل صورة أو فيديو أو ملفاً.'); return undefined; }
      if (p.mode === 'replace') {
        const r = await cdb.replaceMedia(uid, p.mediaId, media);
        if (!r.ok) { await ctx.reply(r.message); return undefined; }
        clearPending(uid);
        const pg = await mediaPageFor(uid, p.id, p.bid); return pg.ok ? ctx.reply(pg.page.text, { reply_markup: pg.page.reply_markup }) : ctx.reply(GENERIC_ERROR);
      }
      const r = await cdb.addMedia(uid, p.id, p.bid ? { ...media, buttonId: p.bid } : media);
      if (r.ok) p.added++; else p.skipped[r.code] = (p.skipped[r.code] || 0) + 1;
      if (p.timer) cancelSchedule(p.timer);
      p.timer = schedule(() => { sendSummary(ctx, uid, p).catch((e) => log.error('[Campaign] summary: ' + (e && e.message))); }, SUMMARY_DELAY_MS);
    }
    return undefined;
  }
  // رسالة تلخيص واحدة بعد انتهاء دفعة الإرسال (ألبوم من 10 صور = رسالة واحدة لا عشر)
  async function sendSummary(ctx, uid, p) {
    if (pending.get(uid) !== p) return;                           // أُلغي الإدخال أثناء الانتظار
    const added = p.added, skipped = p.skipped; p.added = 0; p.skipped = {}; p.timer = null;
    const total = await cdb.listMedia(uid, p.id);
    const n = total.ok ? total.data.filter((x) => inScope(x, p.bid)).length : 0;
    const lines = [];
    if (added) lines.push('أُضيف ' + added + ' ملف. الإجمالي في المنشور: ' + n + ' من ' + cdb.LIMITS.MEDIA_PER_SCOPE + '.');
    if (skipped.duplicate_media) lines.push('تجاهلت ' + skipped.duplicate_media + ' ملف مكرر.');
    if (skipped.limit_reached) lines.push('تجاهلت ' + skipped.limit_reached + ' ملف لبلوغ الحد الأقصى.');
    const other = Object.entries(skipped).filter(([k]) => k !== 'duplicate_media' && k !== 'limit_reached').reduce((a, [, v]) => a + v, 0);
    if (other) lines.push('تعذّرت إضافة ' + other + ' ملف.');
    if (!lines.length) return;
    await ctx.reply(lines.join('\n'), { reply_markup: UI.kb([[['تم', p.bid ? UI.cb('bm', p.id, p.bid) : UI.cb('m', p.id)]]]) });
  }

  function register(bot) {
    bot.use(dest.chatMemberMiddleware());                            // يسجّل وجهات my_chat_member ويمرّر دائماً (قبل معالجات bot/messages.js)
    bot.use(require('../utils/campaign_access').middleware());
    bot.use(require('../utils/panel_access').middleware());
    bot.use(require('./campaign_series').middleware());
    bot.use(middleware());
    if (bot.telegram) require('./campaign_private').resume(bot.telegram);
    bot.command(['campaigns', 'حملات'], command);
  }
  return { authorize, command, handleCallback, middleware, register, pending, preview, botUsername, dest, pub, manage, interact, _internals: { handleInput } };
}

const defaultManager = createManager();
module.exports = {
  createManager, extractMedia, SEND_METHOD, PENDING_TTL_MS, SUMMARY_DELAY_MS,
  command: defaultManager.command, handleCallback: defaultManager.handleCallback, middleware: defaultManager.middleware, register: defaultManager.register,
};
