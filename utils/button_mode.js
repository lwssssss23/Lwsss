'use strict';
// ══════════════════════════════════════════════════════════════════════
//  ⚙️ طريقة عرض الأزرار — Inline Keyboard / Reply Keyboard
//
//  وحدة واحدة تتولى كل شيء، فلا تُعدَّل القوائم نفسها (كلها تُبنى inline كما كانت):
//   1) نقطة التحويل الوحيدة: طبقة الإرسال (Telegram.callApi). في وضع Reply تُحوَّل
//      لوحة inline في المحادثات الخاصة إلى لوحة كتابة، ويُحفظ لكل محادثة «نص الزر → callback_data».
//   2) ضغطة زر Reply تصلنا كنص: يُحوَّل إلى تحديث callback_query اصطناعي ويُمرَّر إلى
//      bot.handleUpdate نفسه، فيمرّ بنفس الوسائط (auth/RBAC/rateLimit) وبنفس معالج الأزرار الكبير.
//   3) تعديل رسالة عبر ضغطة Reply لا معنى له (لا رسالة بوت لتُعدَّل): يُحوَّل إلى رسالة جديدة.
//   4) الوضع محفوظ في PostgreSQL (جدول settings، المفتاح button_mode) ويبقى بعد إعادة التشغيل.
//
//  حدود مقصودة (يشرحها قسم لوحة الإدارة):
//   • Reply يُطبَّق على المحادثات الخاصة فقط؛ لوحة الكتابة في القروب تظهر لكل الأعضاء.
//   • لوحة فيها زر رابط/web_app/switch_inline لا تُحوَّل (Reply لا يدعمها) فتبقى inline.
// ══════════════════════════════════════════════════════════════════════

const MODE_KEY = 'button_mode';
const MODES = Object.freeze({ INLINE: 'inline', REPLY: 'reply' });
const SYN = 'rk:';                       // بادئة معرّف الضغطة الاصطناعية
const MAP_PREFIX = 'rkmap:';             // مفتاح settings لخريطة محادثة
const STYLES = Object.freeze(['danger', 'success', 'primary']);
const MAX_BUTTONS = 100;                 // نفس حدّ inline: فوقه تبقى اللوحة inline
const MAX_CHATS_IN_MEMORY = 5000;
const MAX_SYNTHETIC = 2000;
const SYNTHETIC_TTL_MS = 30 * 60 * 1000;
const REFRESH_MS = 30 * 1000;

const SEND_METHODS = new Set([
  'sendMessage', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendAudio', 'sendVoice', 'sendAnimation',
  'sendVideoNote', 'sendSticker', 'sendPoll', 'sendLocation', 'sendContact', 'sendDice', 'copyMessage',
]);
// أزرار inline لا مقابل لها في لوحة الكتابة
const NON_CONVERTIBLE = ['url', 'web_app', 'login_url', 'switch_inline_query', 'switch_inline_query_current_chat',
  'switch_inline_query_chosen_chat', 'callback_game', 'pay', 'copy_text'];

const LAYOUT_KEY = 'button_layout';
const LAYOUTS = Object.freeze({ GRID2: 'grid2', ASIS: 'asis' });
const GRID_MAX_LABEL = 24;               // أطول نص (بالأحرف) يُجمَّع مع زر آخر في صف واحد
const EDIT_METHODS = new Set(['editMessageText', 'editMessageCaption', 'editMessageReplyMarkup']);
const NAV_RE = /^(?:◀️|🏠|⬅️|↩️|🔙)|رجوع|الرئيسية/;   // أزرار تنقل: لا تُدمَج مع غيرها

const labelLen = t => Array.from(String(t == null ? '' : t)).length;
// زر يصلح للتجميع في شبكة: غير ملوّن، غير تنقل، نصه ليس طويلاً
const isPackable = b => !!b && typeof b === 'object' && !b.style
  && !NAV_RE.test(String(b.text == null ? '' : b.text).trim()) && labelLen(b.text) <= GRID_MAX_LABEL;

/**
 * شبكة 2×2: كل أزرار منفردة متتالية صالحة للتجميع تُرتَّب زوجين في كل صف.
 * تبقى كما هي: الصفوف التي فيها زران فأكثر، أزرار التنقل (رجوع/الرئيسية)، الأزرار الملوّنة، والنصوص الطويلة.
 * لا تغيّر ترتيب الأزرار ولا بياناتها، ولا تعدّل المدخل.
 */
function layoutGrid(rows) {
  if (!Array.isArray(rows)) return rows;
  const out = []; let buf = [], changed = false;
  const flush = () => { if (buf.length > 1) changed = true; for (let i = 0; i < buf.length; i += 2) out.push(buf.slice(i, i + 2)); buf = []; };
  for (const row of rows) {
    if (Array.isArray(row) && row.length === 1 && isPackable(row[0])) buf.push(row[0]);
    else { flush(); out.push(row); }
  }
  flush();
  return changed ? out : rows;          // لم يتغير شيء: يُعاد المدخل نفسه (فلا يُعاد بناء الطلب)
}

const isPrivateChatId = id => {
  if (typeof id === 'number') return id > 0;
  if (typeof id === 'string' && /^-?\d+$/.test(id)) return Number(id) > 0;
  return false;
};

/** يحوّل inline_keyboard إلى {markup, map, rows}، أو null إن تعذّر (فتبقى inline). */
function toReplyMarkup(markup) {
  const rows0 = markup && markup.inline_keyboard;
  if (!Array.isArray(rows0) || !rows0.length) return null;
  const map = new Map();
  const out = [];
  let total = 0;
  for (const row of rows0) {
    if (!Array.isArray(row)) return null;
    const r = [];
    for (const b of row) {
      if (!b || typeof b !== 'object') return null;
      if (NON_CONVERTIBLE.some(k => b[k] !== undefined && b[k] !== null && b[k] !== false)) return null;
      if (typeof b.callback_data !== 'string' || !b.callback_data) return null;
      let label = String(b.text == null ? '' : b.text).trim();
      if (!label) return null;
      // نصّان متطابقان بوجهتين مختلفتين في لوحة واحدة: نميّز الثاني بترقيم مرئي (حتى لا يلتبس الضغط)
      if (map.has(label) && map.get(label) !== b.callback_data) {
        let k = 2; while (map.has(label + ' (' + k + ')')) k++;
        label = label + ' (' + k + ')';
      }
      map.set(label, b.callback_data);
      const kb = { text: label };
      if (STYLES.includes(b.style)) kb.style = b.style;        // يدعمه KeyboardButton (Bot API 9.4): يبقى اللون
      r.push(kb);
      total++;
    }
    if (r.length) out.push(r);
  }
  if (!total || total > MAX_BUTTONS) return null;
  return { markup: { keyboard: out, resize_keyboard: true, is_persistent: true }, map, rows: rows0 };
}

function createButtonMode(deps = {}) {
  const log = deps.log || (() => {});
  const timers = deps.timers || { setTimeout, setInterval };
  const state = {
    mode: MODES.INLINE,
    layout: LAYOUTS.GRID2,
    loaded: false,
    maps: new Map(),            // chatId -> { m: Map(label->data), rows, active }
    noRec: new Set(),           // محادثات تأكدنا أنه لا سجل لها في القاعدة
    cleared: new Set(),         // محادثات تأكدنا أنه لا لوحة كتابة عالقة فيها
    synthetic: new Map(),       // `${chat}:${msg}` -> وقت
    persistTimers: new Map(),
    refreshTimer: null,
  };
  const db = () => deps.db || require('../database/db');
  const now = () => (deps.now ? deps.now() : Date.now());

  // ───────────── الوضع (PostgreSQL) ─────────────
  const normalizeMode = v => (v === MODES.REPLY ? MODES.REPLY : MODES.INLINE);
  const normalizeLayout = v => (v === LAYOUTS.ASIS ? LAYOUTS.ASIS : LAYOUTS.GRID2);
  const getLayout = () => state.layout;
  const getMode = () => state.mode;
  const isReply = () => state.mode === MODES.REPLY;

  async function refreshMode() {
    const v = await db().getSetting(MODE_KEY);
    const m = normalizeMode(v);
    if (m !== state.mode) { state.mode = m; state.cleared.clear(); }
    try { state.layout = normalizeLayout(await db().getSetting(LAYOUT_KEY)); } catch (_) { /* يبقى التخطيط الحالي */ }
    state.loaded = true;
    return state.mode;
  }
  async function init() {
    for (let i = 0; i < 3; i++) {
      try { await refreshMode(); break; } catch (e) { log('[ButtonMode] init: ' + e.message); await new Promise(r => timers.setTimeout(r, 500 * (i + 1))); }
    }
    if (!state.refreshTimer) {
      state.refreshTimer = timers.setInterval(() => { refreshMode().catch(() => {}); }, REFRESH_MS);
      if (state.refreshTimer && state.refreshTimer.unref) state.refreshTimer.unref();
    }
    return state.mode;
  }
  async function setMode(mode) {
    if (mode !== MODES.INLINE && mode !== MODES.REPLY) throw new TypeError('button_mode: وضع غير معروف: ' + mode);
    await db().setSetting(MODE_KEY, mode);          // لو فشل الحفظ يُرمى الخطأ ويبقى الوضع القديم
    state.mode = mode; state.cleared.clear(); state.loaded = true;
    return mode;
  }

  async function setLayout(layout) {
    if (layout !== LAYOUTS.GRID2 && layout !== LAYOUTS.ASIS) throw new TypeError('button_layout: تخطيط غير معروف: ' + layout);
    await db().setSetting(LAYOUT_KEY, layout);       // لو فشل الحفظ يُرمى الخطأ ويبقى التخطيط القديم
    state.layout = layout;
    return layout;
  }

  // ───────────── خرائط الأزرار لكل محادثة ─────────────
  function remember(chatId, map, rows) {
    const k = String(chatId);
    state.maps.delete(k);
    state.maps.set(k, { m: map, rows, active: true });
    if (state.maps.size > MAX_CHATS_IN_MEMORY) state.maps.delete(state.maps.keys().next().value);
    state.noRec.delete(k); state.cleared.delete(k);
    persist(k);
  }
  function persist(k) {
    if (state.persistTimers.has(k)) return;
    const t = timers.setTimeout(async () => {
      state.persistTimers.delete(k);
      const rec = state.maps.get(k);
      if (!rec) return;
      try { await db().setSetting(MAP_PREFIX + k, JSON.stringify({ a: rec.active ? 1 : 0, m: Object.fromEntries(rec.m) })); }
      catch (e) { log('[ButtonMode] persist: ' + e.message); }
    }, deps.persistDelayMs === undefined ? 400 : deps.persistDelayMs);
    if (t && t.unref) t.unref();
    state.persistTimers.set(k, t);
  }
  async function loadRec(chatId) {
    const k = String(chatId);
    if (state.maps.has(k)) return state.maps.get(k);
    if (state.noRec.has(k)) return null;
    let raw = null;
    try { raw = await db().getSetting(MAP_PREFIX + k); } catch (e) { log('[ButtonMode] load: ' + e.message); return null; }
    if (!raw) { state.noRec.add(k); return null; }
    try {
      const j = JSON.parse(raw);
      const rec = { m: new Map(Object.entries(j.m || {})), rows: null, active: !!j.a };
      state.maps.set(k, rec);
      return rec;
    } catch (_) { state.noRec.add(k); return null; }
  }
  async function lookup(chatId, text) {
    const rec = await loadRec(chatId);
    if (!rec) return null;
    const d = rec.m.get(String(text).trim());
    return typeof d === 'string' ? d : null;
  }

  // ───────────── رسائل الضغطات الاصطناعية ─────────────
  function markSynthetic(chatId, msgId) {
    const t = now();
    state.synthetic.set(chatId + ':' + msgId, t);
    if (state.synthetic.size > MAX_SYNTHETIC) {
      for (const [k, v] of state.synthetic) { if (t - v > SYNTHETIC_TTL_MS || state.synthetic.size > MAX_SYNTHETIC) state.synthetic.delete(k); else break; }
    }
  }
  function isSynthetic(chatId, msgId) {
    const t = state.synthetic.get(chatId + ':' + msgId);
    return t !== undefined && now() - t <= SYNTHETIC_TTL_MS;
  }
  const parseSynId = id => {
    const m = /^rk:(-?\d+):(\d+)$/.exec(String(id || ''));
    return m ? { chatId: Number(m[1]), msgId: Number(m[2]) } : null;
  };

  // ───────────── تحويل الرسائل الصادرة (نقطة واحدة) ─────────────
  function parseMarkup(rm) {
    if (typeof rm === 'string') { try { return JSON.parse(rm); } catch (_) { return null; } }
    return rm && typeof rm === 'object' ? rm : null;
  }
  // يحوّل حمولة إرسال: يعيد {...payload, reply_markup: لوحة كتابة} أو null
  function convertPayload(payload) {
    const rm = parseMarkup(payload.reply_markup);
    if (!rm || !Array.isArray(rm.inline_keyboard)) return null;
    const conv = toReplyMarkup(rm);
    if (!conv) return null;
    remember(payload.chat_id, conv.map, conv.rows);
    return { ...payload, reply_markup: conv.markup };
  }
  async function removeStaleKeyboard(telegram, orig, chatId) {
    const k = String(chatId);
    if (state.cleared.has(k)) return;
    const rec = await loadRec(chatId);
    state.cleared.add(k);
    if (!rec || !rec.active) return;
    rec.active = false; persist(k);
    try {
      const m = await orig.call(telegram, 'sendMessage', { chat_id: chatId, text: '⌨️', reply_markup: { remove_keyboard: true } });
      if (m && m.message_id) orig.call(telegram, 'deleteMessage', { chat_id: chatId, message_id: m.message_id }).catch(() => {});
    } catch (e) { log('[ButtonMode] remove kb: ' + e.message); }
  }

  /**
   * تُستدعى من Telegram.callApi قبل كل طلب. تعيد:
   *   null            → نفّذ الطلب كما هو
   *   {method,payload}→ نفّذ هذا بدلاً منه
   *   {result}        → لا تُنفّذ شيئاً وأعد هذه النتيجة
   * أي خطأ داخلي يعيد null (لا يجوز أن تتعطل الرسائل بسبب هذه الميزة).
   */
  async function beforeCall(telegram, orig, method, payload0) {
    try {
      if (!payload0 || typeof payload0 !== 'object') return null;
      // شبكة 2×2 (المحادثات الخاصة فقط، في الوضعين): تُعاد صياغة الصفوف قبل أي تحويل آخر
      const payload = applyLayout(method, payload0);
      const plan = await route(telegram, orig, method, payload);
      if (plan) return plan;
      return payload !== payload0 ? { method, payload } : null;
    } catch (e) { log('[ButtonMode] beforeCall: ' + e.message); return null; }
  }
  function applyLayout(method, payload) {
    if (state.layout !== LAYOUTS.GRID2 || !(SEND_METHODS.has(method) || EDIT_METHODS.has(method))) return payload;
    if (payload.inline_message_id || !isPrivateChatId(payload.chat_id)) return payload;
    const rm = parseMarkup(payload.reply_markup);
    if (!rm || !Array.isArray(rm.inline_keyboard)) return payload;
    if (rm[Symbol.for('taline.raw')]) return payload;                // ✅ معاينة/منشور بترتيب حرفي (Campaign Manager): بلا شبكة 2×2
    const rows = layoutGrid(rm.inline_keyboard);
    return rows === rm.inline_keyboard ? payload : { ...payload, reply_markup: { ...rm, inline_keyboard: rows } };
  }
  async function route(telegram, orig, method, payload) {
    try {
      if (!payload || typeof payload !== 'object') return null;

      // ضغطة اصطناعية: لا معنى لـ answerCallbackQuery عند تيليجرام
      if (method === 'answerCallbackQuery') {
        const syn = parseSynId(payload.callback_query_id);
        if (!syn) return null;
        if (payload.text) return { method: 'sendMessage', payload: { chat_id: syn.chatId, text: (payload.show_alert ? '⚠️ ' : '') + payload.text } };
        return { result: true };
      }

      // تعديل رسالة هي نفسها ضغطة Reply اصطناعية: لا رسالة بوت لتُعدَّل → رسالة جديدة
      if ((method === 'editMessageText' || method === 'editMessageCaption' || method === 'editMessageReplyMarkup')
          && !payload.inline_message_id && isSynthetic(payload.chat_id, payload.message_id)) {
        const base = { chat_id: payload.chat_id };
        if (method === 'editMessageReplyMarkup') {
          const rm = parseMarkup(payload.reply_markup);
          if (!rm || !Array.isArray(rm.inline_keyboard) || !rm.inline_keyboard.length) return { result: true };   // إزالة أزرار: لا شيء لإزالته
          const p = { ...base, text: '⌨️', reply_markup: rm };
          return { method: 'sendMessage', payload: isReply() ? (convertPayload(p) || p) : p };
        }
        const p = { ...base, text: method === 'editMessageText' ? payload.text : payload.caption };
        for (const key of ['parse_mode', 'entities', 'disable_web_page_preview', 'link_preview_options', 'reply_markup']) if (payload[key] !== undefined) p[key] = payload[key];
        return { method: 'sendMessage', payload: (isReply() && convertPayload(p)) || p };
      }

      if (SEND_METHODS.has(method) && isPrivateChatId(payload.chat_id)) {
        if (isReply()) { const c = convertPayload(payload); return c ? { method, payload: c } : null; }
        await removeStaleKeyboard(telegram, orig, payload.chat_id);     // رجعنا inline: أزل لوحة الكتابة العالقة مرة واحدة
      }
      return null;
    } catch (e) { log('[ButtonMode] beforeCall: ' + e.message); return null; }
  }

  // ───────────── ضغطة Reply (نص) → callback_query اصطناعي ─────────────
  function textMiddleware(bot) {
    return async (ctx, next) => {
      const m = ctx.message;
      if (!m || typeof m.text !== 'string' || !m.from || !m.chat || m.chat.type !== 'private' || m.text.startsWith('/')) return next();
      let data = null;
      try { data = await lookup(m.chat.id, m.text); } catch (_) { data = null; }
      if (!data) return next();
      markSynthetic(m.chat.id, m.message_id);
      const rec = state.maps.get(String(m.chat.id));
      const message = { ...m };
      if (rec && rec.rows) message.reply_markup = { inline_keyboard: rec.rows };   // لمعالجات تقرأ لوحة الرسالة الأصلية
      await bot.handleUpdate({
        update_id: ctx.update && ctx.update.update_id,
        callback_query: { id: SYN + m.chat.id + ':' + m.message_id, from: m.from, message, chat_instance: 'rk', data },
      });
    };
  }

  // ───────────── لوحة الإدارة ─────────────
  const LABELS = { [MODES.INLINE]: 'Inline Keyboard', [MODES.REPLY]: 'Reply Keyboard' };
  function panel() {
    const cur = state.mode;
    const text = '⚙️ *طريقة عرض الأزرار*\n━━━━━━━━━━━━━━━━━━━━\n\n' +
      'الوضع الحالي: *' + LABELS[cur] + '*\n\n' +
      '• *Inline Keyboard*: الأزرار تظهر أسفل رسائل البوت.\n' +
      '• *Reply Keyboard*: الأزرار تظهر في لوحة الكتابة.\n\n' +
      'تخطيط الأزرار: *' + (state.layout === LAYOUTS.GRID2 ? 'شبكة 2×2' : 'صف واحد لكل زر') + '*\n\n' +
      'يُطبَّق فوراً على كل المستخدمين ويبقى بعد إعادة تشغيل البوت.\n' +
      'ملاحظة: Reply للمحادثات الخاصة فقط، والقروبات تبقى Inline. والقوائم التي فيها روابط تبقى Inline.';
    const mark = m => (cur === m ? '✅ ' : '');
    return {
      text,
      extra: {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [
          [{ text: mark(MODES.INLINE) + 'Inline Keyboard', callback_data: 'btnmode_set_inline' }],
          [{ text: mark(MODES.REPLY) + 'Reply Keyboard', callback_data: 'btnmode_set_reply' }],
          [{ text: '🔲 شبكة 2×2: ' + (state.layout === LAYOUTS.GRID2 ? '✅ مفعّلة' : '⬜ معطّلة'), callback_data: 'btnmode_layout_toggle' }],
          [{ text: '◀️ رجوع', callback_data: 'mg_menu' }],
        ] },
      },
    };
  }
  async function handleAdminCallback(ctx, data) {
    const answer = (t, alert) => ctx.answerCbQuery(t, alert ? { show_alert: true } : undefined).catch(() => {});
    if (!(ctx.isOwner || ctx.isAdmin)) return answer('🚫', true);
    if (data === 'btnmode_set_inline' || data === 'btnmode_set_reply') {
      const target = data === 'btnmode_set_reply' ? MODES.REPLY : MODES.INLINE;
      try { await setMode(target); }
      catch (e) { log('[ButtonMode] set: ' + e.message); return answer('⚠️ تعذّر حفظ الوضع، حاول لاحقاً', true); }
      await answer('✅ تم التحويل إلى ' + LABELS[target]);
    } else if (data === 'btnmode_layout_toggle') {
      const next = state.layout === LAYOUTS.GRID2 ? LAYOUTS.ASIS : LAYOUTS.GRID2;
      try { await setLayout(next); }
      catch (e) { log('[ButtonMode] layout: ' + e.message); return answer('⚠️ تعذّر حفظ التخطيط، حاول لاحقاً', true); }
      await answer(next === LAYOUTS.GRID2 ? '✅ شبكة 2×2 مفعّلة' : '✅ عاد صف واحد لكل زر');
    } else if (data === 'btnmode_open') {
      await answer();
    } else { return answer(); }
    const p = panel();
    try { await ctx.editMessageText(p.text, p.extra); }
    catch (e) { if (!/not modified/i.test(e.message || '')) await ctx.reply(p.text, p.extra).catch(() => {}); }
  }

  return {
    MODES, getMode, isReply, setMode, getLayout, setLayout, init, refreshMode,
    beforeCall, textMiddleware, handleAdminCallback, panel, lookup, toReplyMarkup,
    _state: state, _remember: remember, _markSynthetic: markSynthetic, _isSynthetic: isSynthetic,
  };
}

module.exports = { createButtonMode, toReplyMarkup, layoutGrid, MODES, LAYOUTS, MODE_KEY, LAYOUT_KEY, MAP_PREFIX, SYN, ...createButtonMode({ log: m => { try { require('./logger').error(m); } catch (_) { console.error(m); } } }) };
