'use strict';
/**
 * 🧩 handlers/group_control.js — «التحكم المتقدم» بالقروب (بادئة gax_)
 * 🎚 صلاحيات الأعضاء بالتفصيل · 🌙 قفل ليلي مجدول · 🐢 وضع بطيء · 🛡 حجر الأعضاء الجدد
 * 🤖 منع إضافة البوتات · 🚪 حذف رسائل الانضمام · 🏷 صلاحيات المشرفين وألقابهم · 📌 المثبّتات · 📤 تصدير السجل
 */
const { get, all, run } = require('../database/db');
const roles = require('./group_roles');
const logger = require('../utils/logger');
const { build: kbBuild, btn: B } = require('../utils/keyboard');
const { eos } = require('../utils/helpers');
const { setState, delState } = require('../utils/stateManager');
const hub = () => require('./group_admin_hub');
const gdb = () => require('../database/group_pro_db');

const H = { parse_mode: 'HTML', disable_web_page_preview: true };
const esc = (t) => String(t == null ? '' : t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const nmOf = (u) => esc([u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.username || String(u?.id || ''));

// ───────────── الإعدادات ─────────────
let _ready = null;
const ensure = () => _ready || (_ready = run('CREATE TABLE IF NOT EXISTS gax_cfg(chat_id BIGINT PRIMARY KEY, slow_sec INT DEFAULT 0, quar_min INT DEFAULT 0, anti_bot BOOLEAN DEFAULT false, del_service BOOLEAN DEFAULT false, night_on BOOLEAN DEFAULT false, night_from INT DEFAULT 1380, night_to INT DEFAULT 360, night_active BOOLEAN DEFAULT false, night_locked BOOLEAN DEFAULT false, updated_at TIMESTAMPTZ DEFAULT NOW())').catch(e => { _ready = null; throw e; }));
const cc = new Map();
async function getCfg(chatId, fresh) {
  const k = String(chatId), c = cc.get(k);
  if (!fresh && c && Date.now() - c.t < 30000) return c.v;
  await ensure().catch(() => {});
  const v = (await get('SELECT * FROM gax_cfg WHERE chat_id=$1', [chatId]).catch(() => null)) || { chat_id: chatId, slow_sec: 0, quar_min: 0, anti_bot: false, del_service: false, night_on: false, night_from: 1380, night_to: 360, night_active: false, night_locked: false };
  cc.set(k, { t: Date.now(), v });
  return v;
}
async function setCfg(chatId, f) {
  await ensure();
  const ks = Object.keys(f);
  try { await require('../utils/sec_ledger').recordCfg('gax_cfg', chatId, f); } catch (_) {} // SECOPS-P2:cfg
  await run(`INSERT INTO gax_cfg(chat_id,${ks.join(',')}) VALUES($1,${ks.map((_, i) => '$' + (i + 2)).join(',')}) ON CONFLICT(chat_id) DO UPDATE SET ${ks.map((k, i) => k + '=$' + (i + 2)).join(',')}, updated_at=NOW()`, [chatId, ...ks.map(k => f[k])]);
  cc.delete(String(chatId));
}

// ───────────── صلاحيات ─────────────
async function allowed(ctx, chatId, perm) {
  if (ctx.isOwner) return true;
  try { const m = await ctx.telegram.getChatMember(chatId, ctx.from.id); if (['administrator', 'creator'].includes(m?.status)) return true; } catch (_) {}
  return roles.hasPerm(ctx, chatId, ctx.from.id, perm);
}
async function isTop(ctx, chatId) {
  if (ctx.isOwner) return true;
  try { const m = await ctx.telegram.getChatMember(chatId, ctx.from.id); return m?.status === 'creator'; } catch (_) { return false; }
}
const deny = (ctx, msg) => ctx.answerCbQuery(msg || '🚫 لا تملك هذه الصلاحية', { show_alert: true }).catch(() => {});
function tgErr(ctx, e, hint) {
  let h = e.description || e.message || '';
  if (/not enough rights|CHAT_ADMIN_REQUIRED|have no rights|can't remove chat owner|not enough/i.test(h)) h = hint || 'البوت يحتاج هذه الصلاحية في القروب (افتح 🩺 فحص البوت)';
  return ctx.answerCbQuery('❌ ' + String(h).slice(0, 180), { show_alert: true }).catch(() => {});
}
const log = (ctx, chatId, d) => { try { gdb().addLog(chatId, 'settings', ctx.from.id, ctx.from.first_name || '', null, '', d).catch(() => {}); } catch (_) {} };

// ───────────── الوسيط (يعمل داخل القروبات) ─────────────
const admC = new Map(), lastMsg = new Map(), lastGid = new Map(), lastNote = new Map();
let _botId = null;
async function isAdminCached(T, chatId, uid) {
  if (String(uid) === String(process.env.OWNER_ID || '')) return true;
  const k = chatId + ':' + uid, c = admC.get(k);
  if (c && Date.now() - c.t < 120000) return c.v;
  let v = false;
  try { const m = await T.getChatMember(chatId, uid); v = ['administrator', 'creator'].includes(m.status); } catch (_) {}
  admC.set(k, { t: Date.now(), v });
  return v;
}
function middleware() {
  return async (ctx, next) => {
    try {
      const m = ctx.message, chat = ctx.chat;
      if (!m || !chat || (chat.type !== 'group' && chat.type !== 'supergroup')) return next();
      const cfg = await getCfg(chat.id);
      if (!(cfg.slow_sec > 0 || cfg.quar_min > 0 || cfg.anti_bot || cfg.del_service)) return next();
      const T = ctx.telegram;
      if (m.new_chat_members) {
        if (!_botId) _botId = (await T.getMe().catch(() => null))?.id;
        for (const u of m.new_chat_members) {
          if (u.is_bot) {
            if (cfg.anti_bot && String(u.id) !== String(_botId) && m.from && !(await isAdminCached(T, chat.id, m.from.id))) {
              await T.banChatMember(chat.id, u.id).catch(() => {});
              T.sendMessage(chat.id, '🤖 تم حظر البوت «' + (u.first_name || '') + '» — إضافة البوتات للمشرفين فقط.').catch(() => {});
            }
            continue;
          }
          if (cfg.quar_min > 0 && !(await isAdminCached(T, chat.id, u.id))) await T.restrictChatMember(chat.id, u.id, { permissions: { can_send_messages: false }, until_date: Math.floor(Date.now() / 1000) + cfg.quar_min * 60 }).catch(() => {});
        }
        const r = await next();
        if (cfg.del_service) T.deleteMessage(chat.id, m.message_id).catch(() => {});
        return r;
      }
      const service = m.left_chat_member || m.new_chat_title || m.new_chat_photo || m.delete_chat_photo || m.pinned_message;
      if (service) { if (cfg.del_service) { T.deleteMessage(chat.id, m.message_id).catch(() => {}); return; } return next(); }
      if (cfg.slow_sec > 0 && m.from && !m.from.is_bot && !m.sender_chat) {
        const key = chat.id + ':' + m.from.id, now = Date.now(), last = lastMsg.get(key) || 0;
        if (m.media_group_id && lastGid.get(key) === m.media_group_id) return next();
        if (now - last < cfg.slow_sec * 1000 && !(await isAdminCached(T, chat.id, m.from.id))) {
          T.deleteMessage(chat.id, m.message_id).catch(() => {});
          if (now - (lastNote.get(key) || 0) > 30000) {
            lastNote.set(key, now);
            T.sendMessage(chat.id, '🐢 الوضع البطيء: انتظر ' + Math.ceil((cfg.slow_sec * 1000 - (now - last)) / 1000) + ' ثانية قبل رسالتك التالية.').then(x => setTimeout(() => T.deleteMessage(chat.id, x.message_id).catch(() => {}), 5000)).catch(() => {});
          }
          return;
        }
        lastMsg.set(key, now); if (m.media_group_id) lastGid.set(key, m.media_group_id);
      }
    } catch (e) { logger.error('[GAX] middleware: ' + e.message); }
    return next();
  };
}

// ───────────── القفل الليلي ─────────────
const algMin = () => { const s = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Algiers', hour: '2-digit', minute: '2-digit', hour12: false }); const [h, mi] = s.split(':').map(Number); return (h % 24) * 60 + mi; };
const inWin = (m, a, b) => (a < b ? m >= a && m < b : m >= a || m < b);
const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
async function tick(bot, nowMin) {
  const rows = await all('SELECT * FROM gax_cfg WHERE night_on=true OR night_active=true').catch(() => []);
  const m = nowMin == null ? algMin() : nowMin, T = bot.telegram;
  for (const r of rows) {
    try {
      const win = r.night_on && inWin(m, r.night_from, r.night_to);
      if (win && !r.night_active) {
        const hc = await hub().cfgGet(r.chat_id);
        const already = hc && hc.lock_mode && hc.lock_mode !== 'open';
        if (!already) { await hub().applyLock(T, r.chat_id, 'all', null, false); T.sendMessage(r.chat_id, '🌙 بدأ القفل الليلي — تُفتح الدردشة الساعة ' + hhmm(r.night_to) + '.').catch(() => {}); }
        await setCfg(r.chat_id, { night_active: true, night_locked: !already });
      } else if (!win && r.night_active) {
        if (r.night_locked) { const hc = await hub().cfgGet(r.chat_id); if (hc && hc.lock_mode && hc.lock_mode !== 'open') { await hub().releaseLock(T, r.chat_id); T.sendMessage(r.chat_id, '☀️ انتهى القفل الليلي — تم فتح الدردشة.').catch(() => {}); } }
        await setCfg(r.chat_id, { night_active: false, night_locked: false });
      }
    } catch (e) { logger.error('[GAX] night ' + r.chat_id + ': ' + e.message); await setCfg(r.chat_id, { night_active: false, night_locked: false }).catch(() => {}); }
  }
}
let _timer = null;
function init(bot) {
  ensure().catch(() => {});
  if (_timer || !bot) return;
  _timer = setInterval(() => tick(bot).catch(() => {}), 30000);
  if (_timer.unref) _timer.unref();
  const p = setInterval(() => { const lim = Date.now() - 600000; for (const [k, v] of lastMsg) if (v < lim) { lastMsg.delete(k); lastGid.delete(k); lastNote.delete(k); } }, 300000);
  if (p.unref) p.unref();
}

// ───────────── الشاشات ─────────────
const PERMS = [['can_send_messages', '💬 الرسائل'], ['can_send_photos', '🖼 الصور'], ['can_send_videos', '🎬 الفيديو'], ['can_send_audios', '🎵 الصوتيات'], ['can_send_documents', '📄 الملفات'], ['can_send_voice_notes', '🎤 الصوتيات المسجّلة'], ['can_send_video_notes', '⭕ فيديو دائري'], ['can_send_polls', '📊 الاستطلاعات'], ['can_send_other_messages', '😀 ملصقات/GIF'], ['can_add_web_page_previews', '🔗 معاينة الروابط'], ['can_invite_users', '➕ دعوة الأعضاء'], ['can_pin_messages', '📌 التثبيت'], ['can_change_info', '✏️ تغيير المعلومات']];
const onoff = (v) => (v ? '✅' : '⬜');

async function showHome(ctx, chatId) {
  const [cfg, g] = await Promise.all([getCfg(chatId, true), ctx.telegram.getChat(chatId).catch(() => null)]);
  const p = g?.permissions || {};
  const on = PERMS.filter(([k]) => p[k]).length;
  let t = '🧩 <b>تحكم متقدم</b>\n━━━━━━━━━━━━━━━━━━\n';
  t += `🎚 صلاحيات الأعضاء: <b>${on}</b> من ${PERMS.length} مفعّلة\n`;
  t += `🌙 القفل الليلي: ${cfg.night_on ? '✅ <b>' + hhmm(cfg.night_from) + ' → ' + hhmm(cfg.night_to) + '</b>' : '⬜ معطّل'}\n`;
  t += `🐢 الوضع البطيء: ${cfg.slow_sec ? '✅ كل <b>' + cfg.slow_sec + '</b> ثانية' : '⬜ معطّل'}\n`;
  t += `🛡 حجر الأعضاء الجدد: ${cfg.quar_min ? '✅ <b>' + (cfg.quar_min >= 60 ? cfg.quar_min / 60 + ' س' : cfg.quar_min + ' د') + '</b>' : '⬜ معطّل'}\n`;
  t += `🤖 منع إضافة البوتات: ${onoff(cfg.anti_bot)}   🚪 حذف رسائل الانضمام: ${onoff(cfg.del_service)}\n\nاختر ما تريد:`;
  return eos(ctx, t, { ...H, ...kbBuild([
    [B('🎚 صلاحيات الأعضاء', 'gax_perm_' + chatId), B('🌙 القفل الليلي', 'gax_night_' + chatId)],
    [B('🐢 الوضع البطيء', 'gax_slow_' + chatId), B('🛡 حجر الجدد', 'gax_quar_' + chatId)],
    [B('🤖 حمايات إضافية', 'gax_prot_' + chatId), B('🏷 المشرفون (صلاحيات/ألقاب)', 'gax_adm_' + chatId)],
    [B('📌 المثبّتات', 'gax_pin_' + chatId), B('📤 تصدير السجل', 'gax_exp_' + chatId)],
    [B('◀️ مركز الإدارة', 'gah_home_' + chatId)]]) });
}
async function showPerm(ctx, chatId) {
  const g = await ctx.telegram.getChat(chatId).catch(() => null), p = g?.permissions || {};
  const rows = [];
  for (let i = 0; i < PERMS.length; i += 2) rows.push(PERMS.slice(i, i + 2).map(([k, l], j) => B((p[k] ? '✅ ' : '❌ ') + l, 'gax_pt_' + (i + j) + '_' + chatId)));
  rows.push([B('◀️ رجوع', 'gax_home_' + chatId)]);
  return eos(ctx, '🎚 <b>صلاحيات الأعضاء</b>\n━━━━━━━━━━━━━━━━━━\nاضغط على أي صلاحية لتبديلها فوراً (تخص الأعضاء العاديين؛ المشرفون غير متأثرين).', { ...H, ...kbBuild(rows) });
}
async function togglePerm(ctx, chatId, idx) {
  if (!(await allowed(ctx, chatId, 'lock'))) return deny(ctx);
  const hc = await hub().cfgGet(chatId);
  if (hc && hc.lock_mode && hc.lock_mode !== 'open') return deny(ctx, '🔒 القروب مقفل حالياً (قفل/طوارئ/ليلي). افتحه أولاً من «القفل والفتح».');
  const ent = PERMS[idx]; if (!ent) return;
  try {
    const g = await ctx.telegram.getChat(chatId), cur = {};
    PERMS.forEach(([k]) => { if (typeof g.permissions?.[k] === 'boolean') cur[k] = g.permissions[k]; });
    cur[ent[0]] = !cur[ent[0]];
    await ctx.telegram.setChatPermissions(chatId, cur);
    log(ctx, chatId, 'صلاحية الأعضاء: ' + ent[1] + ' ← ' + (cur[ent[0]] ? 'مفعّلة' : 'مغلقة'));
  } catch (e) { return tgErr(ctx, e); }
  return showPerm(ctx, chatId);
}
async function showNight(ctx, chatId) {
  const c = await getCfg(chatId, true);
  return eos(ctx, '🌙 <b>القفل الليلي المجدول</b>\n━━━━━━━━━━━━━━━━━━\nالحالة: ' + (c.night_on ? '✅ <b>مفعّل</b>' : '⬜ معطّل') + '\n⏰ الفترة: <b>' + hhmm(c.night_from) + ' → ' + hhmm(c.night_to) + '</b> (توقيت الجزائر)\n\n<i>يُقفل القروب تلقائياً في بداية الفترة ويُفتح في نهايتها بنفس الصلاحيات السابقة. لا يتدخل إن كان القروب مقفلاً يدوياً.</i>',
    { ...H, ...kbBuild([[B(c.night_on ? '⏸ تعطيل' : '▶️ تفعيل', 'gax_nton_' + chatId)], [B('⏰ تغيير الأوقات', 'gax_ntset_' + chatId)], [B('◀️ رجوع', 'gax_home_' + chatId)]]) });
}
async function showOpts(ctx, chatId, title, body, cur, vals, fmt, key) {
  const row = vals.map(v => B((v === cur ? '✅ ' : '') + fmt(v), `gax_${key}set_${v}_${chatId}`));
  return eos(ctx, title + '\n━━━━━━━━━━━━━━━━━━\n' + body, { ...H, ...kbBuild([row.slice(0, 3), row.slice(3), [B('◀️ رجوع', 'gax_home_' + chatId)]].filter(r => r.length)) });
}
async function showProt(ctx, chatId) {
  const c = await getCfg(chatId, true);
  return eos(ctx, '🤖 <b>حمايات إضافية</b>\n━━━━━━━━━━━━━━━━━━\n🤖 <b>منع إضافة البوتات:</b> أي بوت يضيفه غير مشرف يُحظر فوراً.\n🚪 <b>حذف رسائل الانضمام والمغادرة:</b> يحذف إشعارات الخدمة (انضم/غادر/غيّر الاسم أو الصورة/ثبّت رسالة) لإبقاء القروب نظيفاً.',
    { ...H, ...kbBuild([[B(onoff(c.anti_bot) + ' منع إضافة البوتات', 'gax_prtg_bot_' + chatId)], [B(onoff(c.del_service) + ' حذف رسائل الانضمام/المغادرة', 'gax_prtg_svc_' + chatId)], [B('◀️ رجوع', 'gax_home_' + chatId)]]) });
}
const ARIGHTS = [['can_delete_messages', '🗑 حذف الرسائل'], ['can_restrict_members', '🚫 تقييد الأعضاء'], ['can_pin_messages', '📌 التثبيت'], ['can_invite_users', '🔗 الدعوة'], ['can_change_info', '✏️ تعديل المعلومات'], ['can_promote_members', '⬆️ ترقية مشرفين'], ['can_manage_video_chats', '🎙 المحادثات الصوتية']];
async function showAdmins(ctx, chatId) {
  if (!(await isTop(ctx, chatId))) return deny(ctx, '🔐 هذا القسم لمالك القروب أو مالك البوت فقط');
  const ad = (await ctx.telegram.getChatAdministrators(chatId).catch(() => [])).filter(a => !a.user.is_bot && a.status !== 'creator');
  const rows = ad.slice(0, 30).map(a => [B('🛡 ' + String([a.user.first_name, a.user.last_name].filter(Boolean).join(' ') || a.user.username || a.user.id).slice(0, 24) + (a.custom_title ? ' · ' + String(a.custom_title).slice(0, 10) : ''), 'gax_ad_' + a.user.id + '_' + chatId)]);
  rows.push([B('◀️ رجوع', 'gax_home_' + chatId)]);
  return eos(ctx, '🏷 <b>المشرفون</b> (' + ad.length + ')\n\nاختر مشرفاً لتعديل صلاحياته أو لقبه.\n<i>ملاحظة: يستطيع البوت تعديل المشرفين الذين رقّاهم هو فقط.</i>', { ...H, ...kbBuild(rows) });
}
async function showAdmin(ctx, chatId, uid) {
  if (!(await isTop(ctx, chatId))) return deny(ctx, '🔐 هذا القسم لمالك القروب أو مالك البوت فقط');
  const m = await ctx.telegram.getChatMember(chatId, uid).catch(() => null);
  if (!m || m.status !== 'administrator') return eos(ctx, 'ℹ️ هذا العضو ليس مشرفاً.', { ...H, ...kbBuild([[B('◀️ رجوع', 'gax_adm_' + chatId)]]) });
  const rows = [];
  for (let i = 0; i < ARIGHTS.length; i += 2) rows.push(ARIGHTS.slice(i, i + 2).map(([k, l], j) => B((m[k] ? '✅ ' : '❌ ') + l, `gax_adt_${i + j}_${uid}_${chatId}`)));
  rows.push([B('🏷 تعيين لقب', 'gax_adtl_' + uid + '_' + chatId)], [B('◀️ رجوع', 'gax_adm_' + chatId)]);
  return eos(ctx, '🛡 <b>' + nmOf(m.user) + '</b>\n━━━━━━━━━━━━━━━━━━\n🏷 اللقب: <b>' + esc(m.custom_title || '—') + '</b>\nاضغط على أي صلاحية لتبديلها.', { ...H, ...kbBuild(rows) });
}
async function toggleRight(ctx, chatId, uid, idx) {
  if (!(await isTop(ctx, chatId))) return deny(ctx, '🔐 لمالك القروب أو مالك البوت فقط');
  const ent = ARIGHTS[idx]; if (!ent) return;
  try {
    const m = await ctx.telegram.getChatMember(chatId, uid);
    if (m.status !== 'administrator') return deny(ctx, 'ليس مشرفاً');
    const r = { can_manage_chat: true }; ARIGHTS.forEach(([k]) => { r[k] = !!m[k]; }); r[ent[0]] = !r[ent[0]];
    await ctx.telegram.promoteChatMember(chatId, uid, r);
    log(ctx, chatId, 'صلاحية مشرف: ' + ent[1] + ' ← ' + (r[ent[0]] ? 'مفعّلة' : 'مغلقة'));
  } catch (e) { return tgErr(ctx, e, 'يستطيع البوت تعديل المشرفين الذين رقّاهم هو فقط'); }
  return showAdmin(ctx, chatId, uid);
}
async function showPin(ctx, chatId) {
  return eos(ctx, '📌 <b>المثبّتات</b>\n━━━━━━━━━━━━━━━━━━\nيحتاج البوت صلاحية تثبيت الرسائل.', { ...H, ...kbBuild([[B('📍 إلغاء تثبيت آخر رسالة', 'gax_unp_' + chatId)], [B('🗑 إلغاء تثبيت الكل', 'gax_unpc_' + chatId)], [B('◀️ رجوع', 'gax_home_' + chatId)]]) });
}
async function exportLogs(ctx, chatId) {
  await ctx.answerCbQuery('⏳ جارٍ التجهيز...').catch(() => {});
  const rows = await all('SELECT created_at, log_type, actor_name, target_name, details FROM group_logs WHERE chat_id=$1 ORDER BY id DESC LIMIT 5000', [chatId]).catch(() => []);
  const q = (s) => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
  const csv = '\ufefftime,type,actor,target,details\n' + rows.map(r => [r.created_at ? new Date(r.created_at).toISOString() : '', r.log_type, q(r.actor_name), q(r.target_name), q(r.details)].join(',')).join('\n');
  try { await ctx.telegram.sendDocument(ctx.from.id, { source: Buffer.from(csv, 'utf8'), filename: 'admin_log_' + String(chatId).replace('-', '') + '.csv' }, { caption: '📤 ' + rows.length + ' سجل' }); }
  catch (_) { return deny(ctx, '❌ تعذّر الإرسال (ابدأ محادثة مع البوت أولاً)'); }
}

// ───────────── الراوتر ─────────────
async function handleCallback(ctx, data) {
  const m = data.match(/^gax_([a-z0-9]+)_(.+)$/);
  if (!m) return false;
  const kind = m[1], parts = m[2].split('_'), chatId = parts[parts.length - 1];
  if (!/^-?\d+$/.test(chatId)) return false;
  if (!(await allowed(ctx, chatId, 'logs'))) return deny(ctx, '🚫 ليس لديك صلاحية إدارة هذا القروب');
  ctx.answerCbQuery().catch(() => {});
  const needLock = () => allowed(ctx, chatId, 'lock');
  switch (kind) {
    case 'home': return showHome(ctx, chatId);
    case 'perm': return showPerm(ctx, chatId);
    case 'pt': return togglePerm(ctx, chatId, +parts[0]);
    case 'night': return showNight(ctx, chatId);
    case 'nton': { if (!(await needLock())) return deny(ctx); const c = await getCfg(chatId, true); await setCfg(chatId, { night_on: !c.night_on }); log(ctx, chatId, 'القفل الليلي: ' + (!c.night_on ? 'تفعيل' : 'تعطيل')); return showNight(ctx, chatId); }
    case 'ntset': if (!(await needLock())) return deny(ctx); await setState(ctx.from.id, { type: 'gax_night', chatId }); return eos(ctx, '⏰ أرسل الفترة بصيغة <code>23:00 06:00</code> (من — إلى، توقيت الجزائر).\n<i>/cancel للإلغاء</i>', { ...H, ...kbBuild([[B('❌ إلغاء', 'gax_night_' + chatId)]]) });
    case 'slow': { const c = await getCfg(chatId, true); return showOpts(ctx, chatId, '🐢 <b>الوضع البطيء</b>', 'يمنع العضو العادي من إرسال رسائل أسرع من الفترة المحددة (تُحذف الرسائل المتسرّعة). المشرفون مستثنون. يحتاج البوت صلاحية حذف الرسائل.', c.slow_sec, [0, 5, 10, 30, 60, 300], v => (v === 0 ? 'إيقاف' : v >= 60 ? v / 60 + ' د' : v + ' ث'), 'sl'); }
    case 'slset': { if (!(await needLock())) return deny(ctx); await setCfg(chatId, { slow_sec: +parts[0] || 0 }); log(ctx, chatId, 'الوضع البطيء: ' + (+parts[0] || 0) + 'ث'); const c = await getCfg(chatId, true); return showOpts(ctx, chatId, '🐢 <b>الوضع البطيء</b>', 'يمنع العضو العادي من إرسال رسائل أسرع من الفترة المحددة (تُحذف الرسائل المتسرّعة). المشرفون مستثنون. يحتاج البوت صلاحية حذف الرسائل.', c.slow_sec, [0, 5, 10, 30, 60, 300], v => (v === 0 ? 'إيقاف' : v >= 60 ? v / 60 + ' د' : v + ' ث'), 'sl'); }
    case 'quar': { const c = await getCfg(chatId, true); return showOpts(ctx, chatId, '🛡 <b>حجر الأعضاء الجدد</b>', 'كل عضو جديد لا يستطيع الكتابة طوال المدة المحددة ثم يُفتح تلقائياً. يحتاج البوت صلاحية تقييد الأعضاء.', c.quar_min, [0, 5, 15, 60, 1440], v => (v === 0 ? 'إيقاف' : v >= 60 ? v / 60 + ' س' : v + ' د'), 'qr'); }
    case 'qrset': { if (!(await needLock())) return deny(ctx); await setCfg(chatId, { quar_min: +parts[0] || 0 }); log(ctx, chatId, 'حجر الجدد: ' + (+parts[0] || 0) + 'د'); const c = await getCfg(chatId, true); return showOpts(ctx, chatId, '🛡 <b>حجر الأعضاء الجدد</b>', 'كل عضو جديد لا يستطيع الكتابة طوال المدة المحددة ثم يُفتح تلقائياً. يحتاج البوت صلاحية تقييد الأعضاء.', c.quar_min, [0, 5, 15, 60, 1440], v => (v === 0 ? 'إيقاف' : v >= 60 ? v / 60 + ' س' : v + ' د'), 'qr'); }
    case 'prot': return showProt(ctx, chatId);
    case 'prtg': { if (!(await needLock())) return deny(ctx); const c = await getCfg(chatId, true); const f = parts[0] === 'bot' ? { anti_bot: !c.anti_bot } : { del_service: !c.del_service }; await setCfg(chatId, f); log(ctx, chatId, 'حماية إضافية: ' + parts[0] + ' ← ' + Object.values(f)[0]); return showProt(ctx, chatId); }
    case 'adm': return showAdmins(ctx, chatId);
    case 'ad': return showAdmin(ctx, chatId, parts[0]);
    case 'adt': return toggleRight(ctx, chatId, parts[1], +parts[0]);
    case 'adtl': if (!(await isTop(ctx, chatId))) return deny(ctx, '🔐 لمالك القروب أو مالك البوت فقط'); await setState(ctx.from.id, { type: 'gax_title', chatId, uid: parts[0] }); return eos(ctx, '🏷 أرسل اللقب الجديد (حتى 16 حرفاً، بلا إيموجي).\n<i>/cancel للإلغاء</i>', { ...H, ...kbBuild([[B('❌ إلغاء', 'gax_ad_' + parts[0] + '_' + chatId)]]) });
    case 'pin': return (await allowed(ctx, chatId, 'pin')) ? showPin(ctx, chatId) : deny(ctx);
    case 'unp': if (!(await allowed(ctx, chatId, 'pin'))) return deny(ctx); try { await ctx.telegram.unpinChatMessage(chatId); log(ctx, chatId, 'إلغاء تثبيت آخر رسالة'); } catch (e) { return tgErr(ctx, e, 'لا توجد رسالة مثبّتة أو ينقص البوت صلاحية التثبيت'); } return ctx.answerCbQuery('✅ تم').catch(() => {});
    case 'unpc': if (!(await allowed(ctx, chatId, 'pin'))) return deny(ctx); return eos(ctx, '🗑 سيُلغى تثبيت <b>كل</b> الرسائل المثبّتة. تأكيد؟', { ...H, ...kbBuild([[B('✅ نعم', 'gax_unpa_' + chatId)], [B('❌ إلغاء', 'gax_pin_' + chatId)]]) });
    case 'unpa': if (!(await allowed(ctx, chatId, 'pin'))) return deny(ctx); try { await ctx.telegram.unpinAllChatMessages(chatId); log(ctx, chatId, 'إلغاء تثبيت كل الرسائل'); } catch (e) { return tgErr(ctx, e, 'ينقص البوت صلاحية التثبيت'); } return eos(ctx, '✅ أُلغي تثبيت كل الرسائل.', { ...H, ...kbBuild([[B('◀️ رجوع', 'gax_pin_' + chatId)]]) });
    case 'exp': return exportLogs(ctx, chatId);
    default: return false;
  }
}
async function handleText(ctx, txt, state) {
  const t = (txt || '').trim(), chatId = state.chatId;
  if (state.type === 'gax_night') {
    await delState(ctx.from.id);
    if (t === '/cancel') return showNight(ctx, chatId);
    const m = t.match(/^(\d{1,2}):(\d{2})\D+(\d{1,2}):(\d{2})$/);
    if (!m || +m[1] > 23 || +m[3] > 23 || +m[2] > 59 || +m[4] > 59) return ctx.reply('⚠️ صيغة غير صحيحة. مثال: 23:00 06:00').catch(() => {});
    const a = +m[1] * 60 + +m[2], b = +m[3] * 60 + +m[4];
    if (a === b) return ctx.reply('⚠️ وقت البداية والنهاية متطابقان.').catch(() => {});
    if (!(await allowed(ctx, chatId, 'lock'))) return ctx.reply('🚫 لا تملك هذه الصلاحية.').catch(() => {});
    await setCfg(chatId, { night_from: a, night_to: b });
    log(ctx, chatId, 'فترة القفل الليلي: ' + hhmm(a) + ' → ' + hhmm(b));
    return showNight(ctx, chatId);
  }
  if (state.type === 'gax_title') {
    await delState(ctx.from.id);
    if (t === '/cancel') return showAdmin(ctx, chatId, state.uid);
    if (!(await isTop(ctx, chatId))) return ctx.reply('🔐 لمالك القروب أو مالك البوت فقط.').catch(() => {});
    try { await ctx.telegram.setChatAdministratorCustomTitle(chatId, state.uid, t.slice(0, 16)); log(ctx, chatId, 'لقب مشرف: ' + t.slice(0, 16)); await ctx.reply('✅ تم تعيين اللقب.').catch(() => {}); }
    catch (e) { await ctx.reply('❌ تعذّر: ' + String(e.description || e.message).slice(0, 140) + '\n(يعمل مع المشرفين الذين رقّاهم البوت، والإيموجي غير مسموح)').catch(() => {}); }
    return showAdmin(ctx, chatId, state.uid);
  }
  return false;
}

module.exports = { middleware, init, handleCallback, handleText, tick, _cfg: getCfg, _setCfg: setCfg };
