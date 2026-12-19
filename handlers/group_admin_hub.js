'use strict';
/**
 * 👮 handlers/group_admin_hub.js — v2 «مركز الإدارة المتقدم» (بادئة gah_)
 * لوحة حيّة + قفل (كامل/نص فقط/مؤقت يعود تلقائياً بنفس الصلاحيات السابقة) + 🚨 وضع الطوارئ
 * + إجراءات على أي عضو + 📣 إعلانات (تثبيت/صامت/للمشرفين) + 🔗 روابط دعوة + 📊 إحصاءات الإدارة
 * + 📋 سجل بفلاتر + 🩺 فحص صلاحيات البوت + 🧰 أدوات جماعية + ⚙️ حد التحذيرات + ✏️ بيانات القروب.
 */
const { get, all, run } = require('../database/db');
const db = require('../database/group_pro_db');
const roles = require('./group_roles');
const logger = require('../utils/logger');
const { build: kbBuild, btn: kbBtn } = require('../utils/keyboard');
const { eos } = require('../utils/helpers');
const { setState, delState } = require('../utils/stateManager');

const H = { parse_mode: 'HTML', disable_web_page_preview: true };
const esc = (t) => String(t == null ? '' : t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const nm = (u) => esc([u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.username || String(u?.id || ''));
const num = (x) => parseInt(x?.c ?? x ?? 0) || 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const bar = (p, n = 10) => { p = Math.max(0, Math.min(1, p || 0)); const f = Math.round(p * n); return '▰'.repeat(f) + '▱'.repeat(n - f); };
const fdt = (d) => { try { return new Date(d).toLocaleString('en-GB', { timeZone: 'Africa/Algiers', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', ''); } catch (_) { return '—'; } };
const B = kbBtn;
const ACTION_PERM = { warn: 'warn', clearwarns: 'warn', mute: 'mute', unmute: 'mute', kick: 'ban', ban: 'ban', unban: 'ban', promote: 'roles', demote: 'roles', role: 'roles', unrole: 'roles' };

// ───────────── تخزين الإعدادات وحالة القفل ─────────────
let _ready = null;
const ensure = () => _ready || (_ready = run('CREATE TABLE IF NOT EXISTS gah_cfg(chat_id BIGINT PRIMARY KEY, max_warns INT DEFAULT 3, snap TEXT, lock_mode TEXT, lock_until TIMESTAMPTZ, emergency BOOLEAN DEFAULT false, updated_at TIMESTAMPTZ DEFAULT NOW())').catch(e => { _ready = null; throw e; }));
const wcache = new Map();
async function cfgGet(chatId) { await ensure().catch(() => {}); return get('SELECT * FROM gah_cfg WHERE chat_id=$1', [chatId]).catch(() => null); }
async function cfgSet(chatId, f) {
  await ensure();
  const ks = Object.keys(f);
  try { await require('../utils/sec_ledger').recordCfg('gah_cfg', chatId, f); } catch (_) {} // SECOPS-P2:cfg
  await run(`INSERT INTO gah_cfg(chat_id,${ks.join(',')}) VALUES($1,${ks.map((_, i) => '$' + (i + 2)).join(',')}) ON CONFLICT(chat_id) DO UPDATE SET ${ks.map((k, i) => k + '=$' + (i + 2)).join(',')}, updated_at=NOW()`, [chatId, ...ks.map(k => f[k])]);
  wcache.delete(String(chatId));
}
async function getMaxWarns(chatId) {
  const k = String(chatId), c = wcache.get(k);
  if (c && Date.now() - c.t < 30000) return c.v;
  const r = await cfgGet(chatId);
  const v = Math.min(10, Math.max(2, parseInt(r?.max_warns) || 3));
  wcache.set(k, { v, t: Date.now() });
  return v;
}

const PERM_KEYS = ['can_send_messages', 'can_send_audios', 'can_send_documents', 'can_send_photos', 'can_send_videos', 'can_send_video_notes', 'can_send_voice_notes', 'can_send_polls', 'can_send_other_messages', 'can_add_web_page_previews', 'can_invite_users', 'can_change_info', 'can_pin_messages'];
const pick = (p) => Object.fromEntries(PERM_KEYS.filter(k => p && typeof p[k] === 'boolean').map(k => [k, p[k]]));
const OPEN = { can_send_messages: true, can_send_audios: true, can_send_documents: true, can_send_photos: true, can_send_videos: true, can_send_video_notes: true, can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true, can_add_web_page_previews: true, can_invite_users: true };
const NOMEDIA = { ...OPEN, can_send_audios: false, can_send_documents: false, can_send_photos: false, can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false };
const CLOSED = Object.fromEntries(Object.keys(OPEN).map(k => [k, false]));

async function applyLock(T, chatId, mode, untilMs, emergency) {
  const cur = await cfgGet(chatId);
  let snap = cur && cur.lock_mode && cur.lock_mode !== 'open' ? cur.snap : null;
  if (!snap) { const g = await T.getChat(chatId).catch(() => null); const sp = pick(g?.permissions || OPEN); snap = JSON.stringify(sp.can_send_messages === false ? OPEN : sp); }
  await T.setChatPermissions(chatId, mode === 'text' ? NOMEDIA : CLOSED);
  await cfgSet(chatId, { snap, lock_mode: mode, lock_until: untilMs ? new Date(untilMs) : null, emergency: !!emergency });
}
async function releaseLock(T, chatId) {
  const cur = await cfgGet(chatId);
  let perms = OPEN;
  try { const s = cur && cur.snap ? JSON.parse(cur.snap) : null; if (s && Object.keys(s).length && s.can_send_messages !== false) perms = { ...OPEN, ...s }; } catch (_) {}
  await T.setChatPermissions(chatId, perms);
  await cfgSet(chatId, { snap: null, lock_mode: 'open', lock_until: null, emergency: false });
}
let _timer = null;
function init(bot) {
  ensure().catch(() => {});
  if (_timer || !bot) return;
  _timer = setInterval(async () => {
    try {
      const rows = await all('SELECT chat_id FROM gah_cfg WHERE lock_until IS NOT NULL AND lock_until <= NOW()').catch(() => []);
      for (const r of rows) {
        try { await releaseLock(bot.telegram, r.chat_id); bot.telegram.sendMessage(r.chat_id, '🔓 انتهى القفل المؤقت — تم فتح الدردشة.').catch(() => {}); }
        catch (e) { logger.error('[GAH] auto-unlock ' + r.chat_id + ': ' + e.message); await cfgSet(r.chat_id, { lock_until: null }).catch(() => {}); }
      }
    } catch (_) {}
  }, 20000);
  if (_timer.unref) _timer.unref();
}

// ───────────── صلاحيات ومساعدات ─────────────
async function allowed(ctx, chatId, perm) {
  if (ctx.isOwner) return true;
  try { const m = await ctx.telegram.getChatMember(chatId, ctx.from.id); if (['administrator', 'creator'].includes(m?.status)) return true; } catch (_) {}
  return roles.hasPerm(ctx, chatId, ctx.from.id, perm);
}
const deny = (ctx, msg) => ctx.answerCbQuery(msg || '🚫 لا تملك هذه الصلاحية', { show_alert: true }).catch(() => {});
const tgMember = (ctx, chatId, uid) => ctx.telegram.getChatMember(chatId, uid).catch(() => null);
async function userInfo(ctx, chatId, uid) {
  const m = await tgMember(ctx, chatId, uid);
  if (m && m.user) return { user: m.user, status: m.status, m };
  const r = await get('SELECT first_name, username FROM group_members WHERE chat_id=$1 AND user_id=$2', [chatId, uid]).catch(() => null)
    || await get('SELECT first_name, username FROM users WHERE id=$1', [uid]).catch(() => null);
  return { user: { id: uid, first_name: r?.first_name || '', username: r?.username || '' }, status: m ? m.status : 'unknown', m: null };
}
const STATUS_AR = { creator: '👑 مالك', administrator: '🛡 مشرف', member: '👤 عضو', restricted: '🔇 مقيَّد', left: '🚪 غادر', kicked: '⛔ محظور', unknown: '❔ غير معروف' };
const TYPE_AR = { warn: '⚠️ تحذيرات', mute: '🔇 كتم', ban: '⛔ حظر', kick: '👢 طرد', role_change: '🎭 رتب', lock: '🔒 قفل', announce: '📣 إعلانات', invite: '🔗 روابط', settings: '⚙️ إعدادات' };
let _me = null;
async function botRights(T, chatId) {
  try {
    if (!_me) _me = await T.getMe();
    const m = await T.getChatMember(chatId, _me.id);
    return { status: m.status, m };
  } catch (_) { return { status: 'unknown', m: null }; }
}
const RIGHTS = [['can_delete_messages', '🗑 حذف الرسائل'], ['can_restrict_members', '🚫 تقييد وحظر الأعضاء'], ['can_pin_messages', '📌 تثبيت الرسائل'], ['can_invite_users', '🔗 روابط الدعوة'], ['can_change_info', '✏️ تعديل بيانات القروب'], ['can_promote_members', '⬆️ ترقية المشرفين']];

// ───────────── الشاشة الرئيسية ─────────────
async function showHub(ctx, chatId) {
  try { const pc = require('./group_pro_center'); if (pc.showMain) return await pc.showMain(ctx, chatId); } catch (e) { logger.error('[GAH] showMain: ' + e.message); }
  const T = ctx.telegram;
  const [rl, bans, warns, g, cfg, acts, admins, br, mw] = await Promise.all([
    db.listRoles(chatId).catch(() => []),
    get('SELECT COUNT(*) AS c FROM group_bans WHERE chat_id=$1', [chatId]).catch(() => null),
    get('SELECT COUNT(DISTINCT user_id) AS c FROM group_warns WHERE chat_id=$1', [chatId]).catch(() => null),
    T.getChat(chatId).catch(() => null),
    cfgGet(chatId),
    get("SELECT COUNT(*) AS c FROM group_logs WHERE chat_id=$1 AND created_at > NOW() - INTERVAL '24 hours'", [chatId]).catch(() => null),
    T.getChatAdministrators(chatId).catch(() => []),
    botRights(T, chatId),
    getMaxWarns(chatId),
  ]);
  const locked = g?.permissions ? g.permissions.can_send_messages === false : null;
  let lockTxt = locked === null ? '❔ غير معروف' : (locked ? '🔒 <b>مقفلة</b>' : (g.permissions.can_send_photos === false ? '🖼 <b>نص فقط</b>' : '🔓 <b>مفتوحة</b>'));
  if (cfg?.lock_until) lockTxt += ` (تُفتح بعد ${Math.max(1, Math.ceil((new Date(cfg.lock_until) - Date.now()) / 60000))} د)`;
  if (cfg?.emergency) lockTxt = '🚨 <b>وضع الطوارئ</b> مفعّل';
  const miss = RIGHTS.filter(([k]) => br.status === 'administrator' && br.m && br.m[k] === false).length;
  const health = br.status !== 'administrator' ? '❌ البوت ليس مشرفاً' : (miss ? `⚠️ ينقصه ${miss} صلاحية` : '✅ كل الصلاحيات');
  let t = '👮 <b>مركز الإدارة</b>\n━━━━━━━━━━━━━━━━━━\n';
  t += `🛡 المشرفون: <b>${admins.length}</b>   🎭 الرتب: <b>${rl.length}</b>\n`;
  t += `🚫 المحظورون: <b>${num(bans)}</b>   ⚠️ عليهم تحذير: <b>${num(warns)}</b>\n`;
  t += `⚡ إجراءات آخر 24س: <b>${num(acts)}</b>   🎚 حد التحذيرات: <b>${mw}</b>\n`;
  t += `💬 الدردشة: ${lockTxt}\n🩺 البوت: ${health}\n\nاختر ما تريد:`;
  const rows = [
    [B(cfg?.emergency ? '✅ إنهاء الطوارئ' : '🚨 وضع الطوارئ', cfg?.emergency ? 'gah_emgoff_' + chatId : 'gah_emg_' + chatId), B('🔒 القفل والفتح', 'gah_lock_' + chatId)],
    [B('⚡ إجراء على عضو', 'gah_target_' + chatId), B('🛡 المشرفون', 'gah_admins_' + chatId)],
    [B('🚫 المحظورون', 'gah_bans_' + chatId), B('⚠️ المحذَّرون', 'gah_warns_' + chatId)],
    [B('📣 إعلان', 'gah_ann_' + chatId), B('🔗 روابط الدعوة', 'gah_inv_' + chatId)],
    [B('📊 نشاط الإدارة', 'gah_stats_d7_' + chatId), B('📋 سجل الإدارة', 'gah_logs_a_0_' + chatId)],
    [B('🎭 الرتب والصلاحيات', 'gpx_roles_' + chatId), B('⚙️ حد التحذيرات', 'gah_wcfg_' + chatId)],
    [B('🧰 أدوات جماعية', 'gah_tools_' + chatId), B('✏️ بيانات القروب', 'gah_info_' + chatId)],
    [B('🩺 فحص البوت', 'gah_health_' + chatId), B('👥 الأعضاء', 'grp_main_' + chatId)],
    [B('🧩 تحكم متقدم', 'gax_home_' + chatId)],
    [B('◀️ رجوع', 'gp_view_' + chatId)],
  ];
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}

async function showAdmins(ctx, chatId) {
  const admins = await ctx.telegram.getChatAdministrators(chatId).catch(() => []);
  const rl = await db.listRoles(chatId).catch(() => []);
  const rmap = new Map(rl.map(r => [String(r.user_id), r.role_key]));
  const rows = admins.filter(a => !a.user.is_bot).slice(0, 40).map(a => {
    const r = rmap.get(String(a.user.id));
    const full = [a.user.first_name, a.user.last_name].filter(Boolean).join(' ') || a.user.username || a.user.id;
    return [B((a.status === 'creator' ? '👑 ' : '🛡 ') + String(full).slice(0, 22) + (r ? ' · ' + roles.ROLE_LABELS[r] : ''), 'gah_user_' + a.user.id + '_' + chatId)];
  });
  const n = rows.length;
  rows.push([B('◀️ رجوع', 'gah_home_' + chatId)]);
  return eos(ctx, '🛡 <b>مشرفو القروب</b> (' + n + ')\n\nاضغط على أي مشرف لعرض صلاحياته ونشاطه.', { ...H, ...kbBuild(rows) });
}

// ───────────── بطاقة العضو/المشرف ─────────────
async function showUserCard(ctx, chatId, uid) {
  const { user, status, m } = await userInfo(ctx, chatId, uid);
  const mw = await getMaxWarns(chatId);
  const [w, role, ban, acts] = await Promise.all([
    get('SELECT COUNT(*) AS c FROM group_warns WHERE chat_id=$1 AND user_id=$2', [chatId, uid]).catch(() => null),
    db.getRole(chatId, uid).catch(() => null),
    get('SELECT reason FROM group_bans WHERE chat_id=$1 AND user_id=$2 ORDER BY id DESC LIMIT 1', [chatId, uid]).catch(() => null),
    status === 'administrator' || status === 'creator' ? get("SELECT COUNT(*) AS c FROM group_logs WHERE chat_id=$1 AND actor_id=$2 AND created_at > NOW() - INTERVAL '7 days'", [chatId, uid]).catch(() => null) : Promise.resolve(null),
  ]);
  let t = '👤 <b>' + nm(user) + '</b>\n━━━━━━━━━━━━━━━━━━\n';
  t += '🆔 <code>' + uid + '</code>' + (user.username ? '  @' + esc(user.username) : '') + '\n';
  t += '📌 الحالة: ' + (STATUS_AR[status] || status) + (m && m.custom_title ? ' · «' + esc(m.custom_title) + '»' : '') + '\n';
  t += '🎭 رتبة البوت: ' + (role ? roles.roleLabel(role) : '—') + '\n';
  t += '⚠️ التحذيرات: <b>' + num(w) + '/' + mw + '</b>\n';
  if (acts) t += '⚡ إجراءاته آخر 7 أيام: <b>' + num(acts) + '</b>\n';
  if (status === 'administrator' && m) t += '🔑 ' + RIGHTS.map(([k, l]) => (m[k] ? '✅' : '❌') + l.split(' ')[0]).join(' ') + '\n';
  if (ban) t += '⛔ سبب الحظر: ' + esc(ban.reason || '—') + '\n';
  const a = (k, label) => B(label, 'gah_act_' + k + '_' + uid + '_' + chatId);
  const rows = [
    [a('warn', '⚠️ تحذير'), a('clearwarns', '♻️ مسح التحذيرات')],
    [a('mute10', '🔇 10د'), a('mute60', '🔇 ساعة'), a('mute1440', '🔇 يوم')],
    [a('mutep', '🔇 كتم دائم'), a('unmute', '🔊 فك الكتم')],
    [a('kick', '👢 طرد'), a('ban', '⛔ حظر'), a('unban', '✅ فك حظر')],
  ];
  if (status === 'administrator') rows.push([a('demote', '⬇️ تنزيل من الإشراف')]);
  else if (status === 'member' || status === 'restricted') rows.push([a('promote', '⬆️ ترقية لمشرف')]);
  rows.push([B('🎭 تعيين رتبة', 'gah_roles_' + uid + '_' + chatId)]);
  if (role) rows.push([a('unrole', '🗑 إزالة رتبة البوت')]);
  rows.push([B('◀️ رجوع', 'gah_home_' + chatId)]);
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function showRolePick(ctx, chatId, uid) {
  const rows = roles.ROLE_ORDER.map(k => [B(roles.ROLE_LABELS[k], 'gah_act_role:' + k + '_' + uid + '_' + chatId)]);
  rows.push([B('◀️ رجوع', 'gah_user_' + uid + '_' + chatId)]);
  return eos(ctx, '🎭 <b>اختر الرتبة:</b>', { ...H, ...kbBuild(rows) });
}

// ───────────── تنفيذ الإجراءات ─────────────
async function doAction(ctx, chatId, uid, act) {
  const [kind, arg] = act.split(':');
  const key = kind.startsWith('mute') ? 'mute' : kind;
  if (!(await allowed(ctx, chatId, ACTION_PERM[key] || 'ban'))) return deny(ctx);
  if (String(uid) === String(ctx.from.id) && key !== 'role') return deny(ctx, '❌ لا يمكنك تنفيذ هذا على نفسك');
  const me = await ctx.telegram.getMe().catch(() => null);
  if (me && String(uid) === String(me.id)) return deny(ctx, '❌ هذا البوت نفسه');
  const info = await userInfo(ctx, chatId, uid);
  const prot = String(uid) === String(process.env.OWNER_ID || '') || ['creator', 'administrator'].includes(info.status);
  if (['warn', 'mute', 'kick', 'ban'].includes(key) && prot) return deny(ctx, '❌ لا يمكن تنفيذ إجراء عقابي على مشرف/مالك');
  const T = ctx.telegram, by = ctx.from.id, tname = [info.user.first_name, info.user.last_name].filter(Boolean).join(' ') || info.user.username || '';
  const log = (type, d) => db.addLog(chatId, type, by, ctx.from.first_name || '', uid, tname, d).catch(() => {});
  let note = '✅ تم';
  try {
    if (key === 'warn') {
      await run('INSERT INTO group_warns(chat_id,user_id,warned_by,reason,created_at) VALUES($1,$2,$3,$4,CURRENT_TIMESTAMP)', [chatId, uid, by, 'من مركز الإدارة']);
      const c = num(await get('SELECT COUNT(*) AS c FROM group_warns WHERE chat_id=$1 AND user_id=$2', [chatId, uid])), mw = await getMaxWarns(chatId);
      note = '⚠️ تحذير ' + c + '/' + mw;
      if (c >= mw) {
        await T.banChatMember(chatId, uid);
        await run('INSERT INTO group_bans(chat_id,user_id,banned_by,reason) VALUES($1,$2,$3,$4) ON CONFLICT(chat_id,user_id) DO UPDATE SET reason=$4, banned_by=$3', [chatId, uid, by, 'بلوغ حد التحذيرات']).catch(() => {});
        await run('DELETE FROM group_warns WHERE chat_id=$1 AND user_id=$2', [chatId, uid]).catch(() => {});
        note += ' — ⛔ حظر تلقائي';
      }
      await log('warn', 'تحذير (' + c + '/' + mw + ')');
    } else if (key === 'clearwarns') {
      await run('DELETE FROM group_warns WHERE chat_id=$1 AND user_id=$2', [chatId, uid]); await log('warn', 'مسح التحذيرات'); note = '♻️ مُسحت التحذيرات';
    } else if (key === 'mute') {
      const min = kind === 'mutep' ? 0 : parseInt(kind.replace('mute', '')) || 60;
      await T.restrictChatMember(chatId, uid, { permissions: { can_send_messages: false }, ...(min ? { until_date: Math.floor(Date.now() / 1000) + min * 60 } : {}) });
      await log('mute', min ? 'كتم ' + min + ' دقيقة' : 'كتم دائم'); note = min ? '🔇 كتم ' + min + ' د' : '🔇 كتم دائم';
    } else if (key === 'unmute') {
      await T.restrictChatMember(chatId, uid, { permissions: OPEN }); await log('mute', 'فك الكتم'); note = '🔊 فُكّ الكتم';
    } else if (key === 'kick') {
      await T.banChatMember(chatId, uid); await T.unbanChatMember(chatId, uid, { only_if_banned: true }); await log('kick', 'طرد'); note = '👢 تم الطرد';
    } else if (key === 'ban') {
      await T.banChatMember(chatId, uid);
      await run('INSERT INTO group_bans(chat_id,user_id,banned_by,reason) VALUES($1,$2,$3,$4) ON CONFLICT(chat_id,user_id) DO UPDATE SET reason=$4, banned_by=$3', [chatId, uid, by, 'من مركز الإدارة']).catch(() => {});
      await log('ban', 'حظر'); note = '⛔ تم الحظر';
    } else if (key === 'unban') {
      await T.unbanChatMember(chatId, uid, { only_if_banned: true });
      await run('DELETE FROM group_bans WHERE chat_id=$1 AND user_id=$2', [chatId, uid]).catch(() => {}); await log('ban', 'فك الحظر'); note = '✅ فُكّ الحظر';
    } else if (key === 'promote' || key === 'demote') {
      const on = key === 'promote';
      if (on && !ctx.isOwner) { const m2 = await tgMember(ctx, chatId, ctx.from.id); if (m2?.status !== 'creator') return deny(ctx, '❌ الترقية لمالك القروب أو مالك البوت فقط'); }
      await T.promoteChatMember(chatId, uid, { can_delete_messages: on, can_restrict_members: on, can_pin_messages: on, can_invite_users: on, can_manage_chat: on });
      await log('role_change', on ? 'ترقية لمشرف' : 'تنزيل من الإشراف'); note = on ? '⬆️ تمت الترقية' : '⬇️ تم التنزيل';
    } else if (key === 'role') {
      if (!roles.ROLE_ORDER.includes(arg)) return deny(ctx, '❌ رتبة غير معروفة');
      await db.setRole(chatId, uid, arg, by); roles.clearRoleCache(chatId, uid);
      await log('role_change', 'تعيين رتبة: ' + roles.ROLE_LABELS[arg]); note = '🎭 ' + roles.ROLE_LABELS[arg];
    } else if (key === 'unrole') {
      await db.removeRole(chatId, uid); roles.clearRoleCache(chatId, uid); await log('role_change', 'إزالة رتبة'); note = '🗑 أُزيلت الرتبة';
    }
  } catch (e) { return tgErr(ctx, e); }
  await ctx.answerCbQuery(note).catch(() => {});
  return showUserCard(ctx, chatId, uid);
}
function tgErr(ctx, e) {
  let h = e.description || e.message || '';
  if (/not enough rights|CHAT_ADMIN_REQUIRED|have no rights/i.test(h)) h = 'البوت يحتاج هذه الصلاحية في القروب (افتح 🩺 فحص البوت)';
  else if (/administrator of the chat/i.test(h)) h = 'لا يمكن تطبيقه على مشرف';
  return ctx.answerCbQuery('❌ ' + String(h).slice(0, 180), { show_alert: true }).catch(() => {});
}

// ───────────── المحظورون / المحذَّرون ─────────────
async function showBans(ctx, chatId) {
  const list = await all('SELECT user_id, reason FROM group_bans WHERE chat_id=$1 ORDER BY id DESC LIMIT 15', [chatId]).catch(() => []);
  const rows = [];
  for (const b of list) {
    const r = await get('SELECT first_name, username FROM group_members WHERE chat_id=$1 AND user_id=$2', [chatId, b.user_id]).catch(() => null);
    rows.push([B('✅ فك: ' + String(r?.first_name || r?.username || b.user_id).slice(0, 24), 'gah_act_unban_' + b.user_id + '_' + chatId)]);
  }
  rows.push([B('◀️ رجوع', 'gah_home_' + chatId)]);
  return eos(ctx, list.length ? '🚫 <b>آخر المحظورين</b> (' + list.length + ')\nاضغط لفك الحظر مباشرة.' : '🚫 لا يوجد محظورون مسجّلون.', { ...H, ...kbBuild(rows) });
}
async function showWarnList(ctx, chatId) {
  const list = await all('SELECT user_id, COUNT(*) AS c FROM group_warns WHERE chat_id=$1 GROUP BY user_id ORDER BY c DESC LIMIT 15', [chatId]).catch(() => []);
  const rows = [];
  for (const w of list) {
    const r = await get('SELECT first_name, username FROM group_members WHERE chat_id=$1 AND user_id=$2', [chatId, w.user_id]).catch(() => null);
    rows.push([B('⚠️ ' + w.c + ' · ' + String(r?.first_name || r?.username || w.user_id).slice(0, 24), 'gah_user_' + w.user_id + '_' + chatId)]);
  }
  rows.push([B('◀️ رجوع', 'gah_home_' + chatId)]);
  return eos(ctx, list.length ? '⚠️ <b>الأعضاء المحذَّرون</b>\nاضغط لفتح بطاقة العضو.' : '⚠️ لا يوجد أعضاء عليهم تحذيرات.', { ...H, ...kbBuild(rows) });
}

// ───────────── القفل والطوارئ ─────────────
async function showLock(ctx, chatId) {
  const [g, cfg] = await Promise.all([ctx.telegram.getChat(chatId).catch(() => null), cfgGet(chatId)]);
  const p = g?.permissions || {};
  let st = p.can_send_messages === false ? '🔒 مقفلة بالكامل' : (p.can_send_photos === false ? '🖼 نص فقط (الوسائط مقفلة)' : '🔓 مفتوحة');
  if (cfg?.lock_until) st += `\n⏱ تُفتح تلقائياً بعد <b>${Math.max(1, Math.ceil((new Date(cfg.lock_until) - Date.now()) / 60000))}</b> دقيقة`;
  const rows = [
    [B('🔒 قفل كامل', 'gah_lk_all_' + chatId), B('🖼 نص فقط', 'gah_lk_text_' + chatId)],
    [B('⏱ قفل 15د', 'gah_lk_m15_' + chatId), B('⏱ قفل ساعة', 'gah_lk_m60_' + chatId), B('⏱ قفل 8س', 'gah_lk_m480_' + chatId)],
    [B('🔓 فتح (إرجاع الصلاحيات السابقة)', 'gah_lk_open_' + chatId)],
    [B('◀️ رجوع', 'gah_home_' + chatId)],
  ];
  return eos(ctx, '🔒 <b>القفل والفتح</b>\n━━━━━━━━━━━━━━━━━━\nالحالة: <b>' + st + '</b>\n\n<i>القفل المؤقت يُفتح تلقائياً، والفتح يُرجع صلاحيات الأعضاء كما كانت قبل القفل. المشرفون غير متأثرين.</i>', { ...H, ...kbBuild(rows) });
}
async function doLock(ctx, chatId, mode) {
  if (!(await allowed(ctx, chatId, 'lock'))) return deny(ctx);
  const T = ctx.telegram;
  try {
    if (mode === 'open') await releaseLock(T, chatId);
    else if (/^m\d+$/.test(mode)) await applyLock(T, chatId, 'all', Date.now() + parseInt(mode.slice(1)) * 60000, false);
    else await applyLock(T, chatId, mode === 'text' ? 'text' : 'all', null, false);
    db.addLog(chatId, 'lock', ctx.from.id, ctx.from.first_name || '', null, '', 'وضع الدردشة: ' + mode).catch(() => {});
  } catch (e) { return tgErr(ctx, e); }
  return showLock(ctx, chatId);
}
async function adminIds(T, chatId) { return (await T.getChatAdministrators(chatId).catch(() => [])).filter(a => !a.user.is_bot).map(a => a.user.id); }
async function emergency(ctx, chatId, on) {
  if (!(await allowed(ctx, chatId, 'lock'))) return deny(ctx);
  const T = ctx.telegram, who = ctx.from.first_name || '';
  try {
    if (on) await applyLock(T, chatId, 'all', null, true); else await releaseLock(T, chatId);
    T.sendMessage(chatId, on ? '🚨 <b>وضع الطوارئ:</b> الدردشة مقفلة مؤقتاً من قِبل الإدارة.' : '✅ انتهى وضع الطوارئ — تم فتح الدردشة.', { parse_mode: 'HTML' }).catch(() => {});
    db.addLog(chatId, 'lock', ctx.from.id, ctx.from.first_name || '', null, '', on ? '🚨 تفعيل وضع الطوارئ' : '✅ إنهاء وضع الطوارئ').catch(() => {});
    for (const id of await adminIds(T, chatId)) if (String(id) !== String(ctx.from.id)) { T.sendMessage(id, (on ? '🚨 فعّل ' : '✅ أنهى ') + who + ' وضع الطوارئ في القروب.').catch(() => {}); await sleep(40); }
  } catch (e) { return tgErr(ctx, e); }
  return showHub(ctx, chatId);
}
function emergencyConfirm(ctx, chatId) {
  return eos(ctx, '🚨 <b>وضع الطوارئ</b>\n\nيُقفل القروب بالكامل فوراً (لا أحد غير المشرفين يكتب)، ويصل إشعار لكل المشرفين، ويُحفظ كل شيء ليعود كما كان عند الإنهاء.\n\nتأكيد التفعيل؟', { ...H, ...kbBuild([[B('🚨 نعم، فعّل الآن', 'gah_emgon_' + chatId)], [B('❌ إلغاء', 'gah_home_' + chatId)]]) });
}

// ───────────── حد التحذيرات ─────────────
async function showWarnCfg(ctx, chatId) {
  const mw = await getMaxWarns(chatId);
  return eos(ctx, '⚙️ <b>حد التحذيرات</b>\n━━━━━━━━━━━━━━━━━━\nعدد التحذيرات قبل الحظر التلقائي: <b>' + mw + '</b>\n\n<i>يُطبَّق على أمر /warn ولوحات الإدارة والأعضاء. يُمسح عدّاد العضو بعد الحظر.</i>',
    { ...H, ...kbBuild([[B('➖', 'gah_wmax_m_' + chatId), B(String(mw), 'gah_noop_' + chatId), B('➕', 'gah_wmax_p_' + chatId)], [B('↩️ الافتراضي (3)', 'gah_wmax_r_' + chatId)], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}
async function changeWarnCfg(ctx, chatId, op) {
  if (!(await allowed(ctx, chatId, 'roles'))) return deny(ctx);
  const cur = await getMaxWarns(chatId);
  const v = op === 'p' ? Math.min(10, cur + 1) : op === 'm' ? Math.max(2, cur - 1) : 3;
  await cfgSet(chatId, { max_warns: v }).catch(() => {});
  db.addLog(chatId, 'settings', ctx.from.id, ctx.from.first_name || '', null, '', 'حد التحذيرات: ' + v).catch(() => {});
  return showWarnCfg(ctx, chatId);
}

// ───────────── 📣 الإعلانات ─────────────
const annPrefs = new Map();
const prefs = (uid) => { let p = annPrefs.get(String(uid)); if (!p) annPrefs.set(String(uid), (p = { pin: false, silent: false, tgt: 'group' })); return p; };
async function showAnn(ctx, chatId) {
  const p = prefs(ctx.from.id);
  const onoff = (v) => (v ? '✅' : '⬜');
  return eos(ctx, '📣 <b>إعلان</b>\n━━━━━━━━━━━━━━━━━━\nأرسل أي رسالة (نص/صورة/فيديو/ملف/ستيكر…) فتُنسخ كما هي بتنسيقها.\n\n🎯 الوجهة: <b>' + (p.tgt === 'group' ? 'القروب' : 'مشرفو القروب (خاص)') + '</b>\n📌 تثبيت: <b>' + (p.pin ? 'نعم' : 'لا') + '</b>   🔕 صامت: <b>' + (p.silent ? 'نعم' : 'لا') + '</b>',
    { ...H, ...kbBuild([
      [B(onoff(p.pin) + ' 📌 تثبيت', 'gah_annset_pin_' + chatId), B(onoff(p.silent) + ' 🔕 صامت', 'gah_annset_silent_' + chatId)],
      [B(p.tgt === 'group' ? '🎯 الوجهة: القروب' : '🎯 الوجهة: المشرفون', 'gah_annset_tgt_' + chatId)],
      [B('✍️ اكتب الإعلان الآن', 'gah_annw_' + chatId)], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}
async function annSend(ctx, state) {
  const chatId = state.chatId, T = ctx.telegram, p = prefs(ctx.from.id);
  if (!(await allowed(ctx, chatId, 'broadcast'))) return ctx.reply('🚫 لا تملك صلاحية الإعلانات.').catch(() => {});
  const mid = ctx.message.message_id, from = ctx.chat.id;
  let res = '';
  try {
    if (p.tgt === 'admins') {
      let ok = 0; for (const id of await adminIds(T, chatId)) { try { await T.copyMessage(id, from, mid); ok++; } catch (_) {} await sleep(50); }
      res = '✅ وصل الإعلان إلى <b>' + ok + '</b> من المشرفين.';
    } else {
      const r = await T.copyMessage(chatId, from, mid, { disable_notification: p.silent });
      res = '✅ تم نشر الإعلان في القروب.';
      if (p.pin) {
        if (!(await allowed(ctx, chatId, 'pin'))) res += '\n⚠️ لا تملك صلاحية التثبيت.';
        else try { await T.pinChatMessage(chatId, r.message_id, { disable_notification: p.silent }); res += '\n📌 تم التثبيت.'; } catch (e) { res += '\n⚠️ تعذّر التثبيت (يحتاج البوت صلاحية تثبيت الرسائل).'; }
      }
    }
    db.addLog(chatId, 'announce', ctx.from.id, ctx.from.first_name || '', null, '', 'إعلان → ' + (p.tgt === 'group' ? 'القروب' : 'المشرفين')).catch(() => {});
  } catch (e) { res = '❌ تعذّر الإرسال: ' + esc(String(e.description || e.message).slice(0, 120)); }
  return ctx.reply(res, { ...H, ...kbBuild([[B('◀️ مركز الإدارة', 'gah_home_' + chatId)]]) }).catch(() => {});
}

// ───────────── 🔗 روابط الدعوة ─────────────
async function showInv(ctx, chatId) {
  return eos(ctx, '🔗 <b>روابط الدعوة</b>\n━━━━━━━━━━━━━━━━━━\nأنشئ رابطاً جديداً بالنوع الذي تريد (يحتاج البوت صلاحية دعوة المستخدمين).',
    { ...H, ...kbBuild([[B('♾ رابط عادي', 'gah_invk_perm_' + chatId), B('⏳ صالح 24 ساعة', 'gah_invk_h24_' + chatId)], [B('1️⃣ لمرة واحدة', 'gah_invk_one_' + chatId), B('👥 حتى 50 عضو', 'gah_invk_m50_' + chatId)], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}
async function makeInv(ctx, chatId, kind) {
  if (!(await allowed(ctx, chatId, 'roles'))) return deny(ctx);
  const o = { name: 'مركز الإدارة' };
  if (kind === 'h24') o.expire_date = Math.floor(Date.now() / 1000) + 86400;
  if (kind === 'one') o.member_limit = 1;
  if (kind === 'm50') o.member_limit = 50;
  try {
    const l = await ctx.telegram.createChatInviteLink(chatId, o);
    db.addLog(chatId, 'invite', ctx.from.id, ctx.from.first_name || '', null, '', 'رابط دعوة: ' + kind).catch(() => {});
    return eos(ctx, '🔗 <b>تم إنشاء الرابط</b>\n\n<code>' + esc(l.invite_link) + '</code>\n\n' + ({ perm: '♾ بلا حد', h24: '⏳ صالح 24 ساعة', one: '1️⃣ يصلح لدخول واحد', m50: '👥 حتى 50 عضو' }[kind] || ''), { ...H, ...kbBuild([[B('🔗 رابط آخر', 'gah_inv_' + chatId)], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
  } catch (e) { return tgErr(ctx, e); }
}

// ───────────── 📊 الإحصاءات و📋 السجل ─────────────
const PER = { d1: ['24 hours', 'آخر 24 ساعة'], d7: ['7 days', 'آخر 7 أيام'], d30: ['30 days', 'آخر 30 يوماً'] };
async function showStats(ctx, chatId, per) {
  const P = PER[per] || PER.d7, iv = P[0];
  const [tot, types, actors] = await Promise.all([
    get(`SELECT COUNT(*) AS c FROM group_logs WHERE chat_id=$1 AND created_at > NOW() - INTERVAL '${iv}'`, [chatId]).catch(() => null),
    all(`SELECT log_type AS t, COUNT(*) AS c FROM group_logs WHERE chat_id=$1 AND created_at > NOW() - INTERVAL '${iv}' GROUP BY log_type ORDER BY c DESC LIMIT 8`, [chatId]).catch(() => []),
    all(`SELECT actor_id, MAX(actor_name) AS n, COUNT(*) AS c FROM group_logs WHERE chat_id=$1 AND actor_id IS NOT NULL AND created_at > NOW() - INTERVAL '${iv}' GROUP BY actor_id ORDER BY c DESC LIMIT 6`, [chatId]).catch(() => []),
  ]);
  const total = num(tot), top = Math.max(1, ...types.map(x => num(x.c)));
  let t = `📊 <b>نشاط الإدارة — ${P[1]}</b>\n━━━━━━━━━━━━━━━━━━\n⚡ إجمالي الإجراءات: <b>${total}</b>\n`;
  if (types.length) t += '\n<b>حسب النوع:</b>\n' + types.map(x => `${TYPE_AR[x.t] || esc(x.t)}  ${bar(num(x.c) / top, 8)} <b>${num(x.c)}</b>`).join('\n') + '\n';
  if (actors.length) t += '\n<b>🏆 أنشط الإداريين:</b>\n' + actors.map((x, i) => `${['🥇', '🥈', '🥉'][i] || (i + 1) + '.'} <a href="tg://user?id=${x.actor_id}">${esc(x.n || x.actor_id)}</a> — <b>${num(x.c)}</b>`).join('\n');
  if (!total) t += '\nلا توجد إجراءات مسجّلة في هذه الفترة.';
  const chip = (k, l) => B((k === per ? '✅ ' : '') + l, `gah_stats_${k}_${chatId}`);
  return eos(ctx, t, { ...H, ...kbBuild([[chip('d1', '24س'), chip('d7', '7 أيام'), chip('d30', '30 يوم')], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}
const LCODE = { a: null, w: 'warn', m: 'mute', b: 'ban', k: 'kick', r: 'role_change', l: 'lock' };
const LNAME = { a: 'الكل', w: '⚠️', m: '🔇', b: '⛔', k: '👢', r: '🎭', l: '🔒' };
async function showLogs(ctx, chatId, code, page) {
  code = LCODE[code] !== undefined ? code : 'a'; page = Math.max(0, parseInt(page) || 0);
  const ty = LCODE[code], PS = 8;
  const rows = await all(`SELECT log_type, actor_name, target_name, details, created_at FROM group_logs WHERE chat_id=$1${ty ? ' AND log_type=$2' : ''} ORDER BY id DESC LIMIT ${PS + 1} OFFSET ${page * PS}`, ty ? [chatId, ty] : [chatId]).catch(() => []);
  const more = rows.length > PS, show = rows.slice(0, PS);
  let t = `📋 <b>سجل الإدارة</b> — ${LNAME[code]}\n━━━━━━━━━━━━━━━━━━\n`;
  t += show.length ? show.map(r => `• <code>${fdt(r.created_at)}</code> ${(TYPE_AR[r.log_type] || '').split(' ')[0]} ${esc(r.actor_name || '')}${r.target_name ? ' ← ' + esc(r.target_name) : ''}\n   ${esc(String(r.details || '').slice(0, 80))}`).join('\n') : 'لا توجد سجلات.';
  const chips = Object.keys(LCODE).map(k => B((k === code ? '✅' : '') + LNAME[k], `gah_logs_${k}_0_${chatId}`));
  const nav = []; if (page > 0) nav.push(B('◀ الأحدث', `gah_logs_${code}_${page - 1}_${chatId}`)); if (more) nav.push(B('الأقدم ▶', `gah_logs_${code}_${page + 1}_${chatId}`));
  return eos(ctx, t, { ...H, ...kbBuild([chips.slice(0, 4), chips.slice(4), ...(nav.length ? [nav] : []), [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}

// ───────────── 🩺 فحص البوت ─────────────
async function showHealth(ctx, chatId) {
  const br = await botRights(ctx.telegram, chatId);
  let t = '🩺 <b>فحص صلاحيات البوت</b>\n━━━━━━━━━━━━━━━━━━\n';
  if (br.status !== 'administrator') t += '❌ البوت <b>ليس مشرفاً</b> في هذا القروب — معظم الميزات لن تعمل. ارفعه مشرفاً من إعدادات القروب.';
  else {
    t += RIGHTS.map(([k, l]) => (br.m[k] ? '✅ ' : '❌ ') + l).join('\n');
    const miss = RIGHTS.filter(([k]) => !br.m[k]);
    t += miss.length ? '\n\n⚠️ فعّل الصلاحيات الناقصة من: إعدادات القروب ← المشرفون ← البوت.' : '\n\n✅ البوت يملك كل ما يحتاجه.';
  }
  return eos(ctx, t, { ...H, ...kbBuild([[B('🔄 إعادة الفحص', 'gah_health_' + chatId)], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}

// ───────────── 🧰 أدوات جماعية ─────────────
async function showTools(ctx, chatId) {
  return eos(ctx, '🧰 <b>أدوات جماعية</b>\n━━━━━━━━━━━━━━━━━━\nتنفّذ على كل القروب دفعة واحدة، وكلها تطلب تأكيداً.', { ...H, ...kbBuild([[B('♻️ مسح تحذيرات الجميع', 'gah_tl_cw_' + chatId)], [B('✅ فك حظر المسجّلين', 'gah_tl_ub_' + chatId)], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}
async function toolConfirm(ctx, chatId, tool) {
  if (!(await allowed(ctx, chatId, 'roles'))) return deny(ctx);
  const n = tool === 'cw' ? num(await get('SELECT COUNT(DISTINCT user_id) AS c FROM group_warns WHERE chat_id=$1', [chatId]).catch(() => null)) : num(await get('SELECT COUNT(*) AS c FROM group_bans WHERE chat_id=$1', [chatId]).catch(() => null));
  if (!n) return eos(ctx, 'ℹ️ لا يوجد ما يُنفَّذ عليه حالياً.', { ...H, ...kbBuild([[B('◀️ رجوع', 'gah_tools_' + chatId)]]) });
  return eos(ctx, (tool === 'cw' ? '♻️ سيُمسح تحذير <b>' + n + '</b> عضو.' : '✅ سيُفكّ حظر <b>' + Math.min(n, 100) + '</b> عضو' + (n > 100 ? ' (دفعة 100 من ' + n + ')' : '') + '.') + '\n\nتأكيد؟', { ...H, ...kbBuild([[B('✅ نعم، نفّذ', 'gah_tg_' + tool + '_' + chatId)], [B('❌ إلغاء', 'gah_tools_' + chatId)]]) });
}
async function toolRun(ctx, chatId, tool) {
  if (!(await allowed(ctx, chatId, 'roles'))) return deny(ctx);
  let msg;
  try {
    if (tool === 'cw') { await run('DELETE FROM group_warns WHERE chat_id=$1', [chatId]); msg = '♻️ تم مسح كل التحذيرات.'; }
    else {
      const list = await all('SELECT user_id FROM group_bans WHERE chat_id=$1 ORDER BY id LIMIT 100', [chatId]).catch(() => []);
      let ok = 0;
      for (const r of list) { try { await ctx.telegram.unbanChatMember(chatId, r.user_id, { only_if_banned: true }); await run('DELETE FROM group_bans WHERE chat_id=$1 AND user_id=$2', [chatId, r.user_id]); ok++; } catch (_) {} await sleep(60); }
      msg = '✅ فُكّ حظر ' + ok + ' من ' + list.length + '.';
    }
    db.addLog(chatId, 'settings', ctx.from.id, ctx.from.first_name || '', null, '', msg).catch(() => {});
  } catch (e) { return tgErr(ctx, e); }
  return eos(ctx, msg, { ...H, ...kbBuild([[B('🧰 الأدوات', 'gah_tools_' + chatId)], [B('◀️ مركز الإدارة', 'gah_home_' + chatId)]]) });
}

// ───────────── ✏️ بيانات القروب ─────────────
async function showInfo(ctx, chatId) {
  const [g, cnt] = await Promise.all([ctx.telegram.getChat(chatId).catch(() => null), ctx.telegram.getChatMembersCount(chatId).catch(() => 0)]);
  const t = '✏️ <b>بيانات القروب</b>\n━━━━━━━━━━━━━━━━━━\n🏷 الاسم: <b>' + esc(g?.title || '—') + '</b>\n📝 الوصف: ' + esc(g?.description ? String(g.description).slice(0, 300) : '—') + '\n👥 الأعضاء: <b>' + cnt + '</b>' + (g?.username ? '\n🔗 @' + esc(g.username) : '');
  return eos(ctx, t, { ...H, ...kbBuild([[B('🏷 تعديل الاسم', 'gah_ititle_' + chatId), B('📝 تعديل الوصف', 'gah_idesc_' + chatId)], [B('◀️ رجوع', 'gah_home_' + chatId)]]) });
}

// ───────────── الراوتر ─────────────
async function handleCallback(ctx, data) {
  const m = data.match(/^gah_([a-z0-9]+)_(.+)$/);
  if (!m) return false;
  const kind = m[1], parts = m[2].split('_'), chatId = parts[parts.length - 1];
  if (kind === 'noop') return ctx.answerCbQuery().catch(() => {});
  if (!/^-?\d+$/.test(chatId)) return false;
  if (!(await allowed(ctx, chatId, 'logs'))) return deny(ctx, '🚫 ليس لديك صلاحية إدارة هذا القروب');
  ctx.answerCbQuery().catch(() => {});
  switch (kind) {
    case 'home': return showHub(ctx, chatId);
    case 'admins': return showAdmins(ctx, chatId);
    case 'bans': return showBans(ctx, chatId);
    case 'warns': return showWarnList(ctx, chatId);
    case 'lock': return showLock(ctx, chatId);
    case 'lk': return doLock(ctx, chatId, parts[0]);
    case 'emg': return (await allowed(ctx, chatId, 'lock')) ? emergencyConfirm(ctx, chatId) : deny(ctx);
    case 'emgon': return emergency(ctx, chatId, true);
    case 'emgoff': return emergency(ctx, chatId, false);
    case 'user': return showUserCard(ctx, chatId, parts[0]);
    case 'roles': return showRolePick(ctx, chatId, parts[0]);
    case 'act': return doAction(ctx, chatId, parts[parts.length - 2], parts.slice(0, parts.length - 2).join('_'));
    case 'target':
      await setState(ctx.from.id, { type: 'gah_target', chatId });
      return eos(ctx, '⚡ <b>إجراء على عضو</b>\n\nأرسل الآن <b>ID</b> العضو أو <b>@username</b> (أو حوّل رسالة منه).\n<i>/cancel للإلغاء</i>', { ...H, ...kbBuild([[B('❌ إلغاء', 'gah_home_' + chatId)]]) });
    case 'wcfg': return showWarnCfg(ctx, chatId);
    case 'wmax': return changeWarnCfg(ctx, chatId, parts[0]);
    case 'ann': return (await allowed(ctx, chatId, 'broadcast')) ? showAnn(ctx, chatId) : deny(ctx);
    case 'annset': { const p = prefs(ctx.from.id); const k = parts[0]; if (k === 'tgt') p.tgt = p.tgt === 'group' ? 'admins' : 'group'; else if (k === 'pin' || k === 'silent') p[k] = !p[k]; return showAnn(ctx, chatId); }
    case 'annw':
      if (!(await allowed(ctx, chatId, 'broadcast'))) return deny(ctx);
      await setState(ctx.from.id, { type: 'gah_ann', chatId });
      return eos(ctx, '✍️ أرسل الآن الإعلان (أي نوع رسالة).\n<i>/cancel للإلغاء</i>', { ...H, ...kbBuild([[B('❌ إلغاء', 'gah_ann_' + chatId)]]) });
    case 'inv': return showInv(ctx, chatId);
    case 'invk': return makeInv(ctx, chatId, parts[0]);
    case 'stats': return showStats(ctx, chatId, parts[0]);
    case 'logs': return showLogs(ctx, chatId, parts[0], parts[1]);
    case 'health': return showHealth(ctx, chatId);
    case 'tools': return showTools(ctx, chatId);
    case 'tl': return toolConfirm(ctx, chatId, parts[0]);
    case 'tg': return toolRun(ctx, chatId, parts[0]);
    case 'info': return showInfo(ctx, chatId);
    case 'ititle': case 'idesc':
      if (!(await allowed(ctx, chatId, 'roles'))) return deny(ctx);
      await setState(ctx.from.id, { type: kind === 'ititle' ? 'gah_title' : 'gah_desc', chatId });
      return eos(ctx, kind === 'ititle' ? '🏷 أرسل الاسم الجديد للقروب (حتى 128 حرفاً).\n<i>/cancel للإلغاء</i>' : '📝 أرسل الوصف الجديد (حتى 255 حرفاً).\n<i>/cancel للإلغاء</i>', { ...H, ...kbBuild([[B('❌ إلغاء', 'gah_info_' + chatId)]]) });
    default: return false;
  }
}

async function handleText(ctx, txt, state) {
  const chatId = state.chatId, t = (txt || '').trim();
  if (state.type === 'gah_ann') {
    await delState(ctx.from.id);
    if (t === '/cancel') return showAnn(ctx, chatId);
    return annSend(ctx, state);
  }
  if (state.type === 'gah_title' || state.type === 'gah_desc') {
    await delState(ctx.from.id);
    if (t === '/cancel') return showInfo(ctx, chatId);
    if (!(await allowed(ctx, chatId, 'roles'))) return ctx.reply('🚫 لا تملك هذه الصلاحية.').catch(() => {});
    try {
      if (state.type === 'gah_title') await ctx.telegram.setChatTitle(chatId, t.slice(0, 128)); else await ctx.telegram.setChatDescription(chatId, t.slice(0, 255));
      db.addLog(chatId, 'settings', ctx.from.id, ctx.from.first_name || '', null, '', state.type === 'gah_title' ? 'تعديل اسم القروب' : 'تعديل وصف القروب').catch(() => {});
      await ctx.reply('✅ تم التحديث.').catch(() => {});
    } catch (e) { await ctx.reply('❌ تعذّر: ' + String(e.description || e.message).slice(0, 150) + '\n(يحتاج البوت صلاحية تعديل بيانات القروب)').catch(() => {}); }
    return showInfo(ctx, chatId);
  }
  if (state.type !== 'gah_target') return false;
  if (t === '/cancel') { await delState(ctx.from.id); return showHub(ctx, chatId); }
  let uid = null;
  const fwd = ctx.message?.forward_from || ctx.message?.forward_origin?.sender_user;
  if (fwd) uid = fwd.id;
  else if (/^-?\d{5,}$/.test(t)) uid = t;
  else if (/^@?[A-Za-z0-9_]{4,32}$/.test(t)) {
    const u = t.replace('@', '');
    const r = await get('SELECT user_id FROM group_members WHERE chat_id=$1 AND LOWER(username)=LOWER($2) LIMIT 1', [chatId, u]).catch(() => null)
      || await get('SELECT id AS user_id FROM users WHERE LOWER(username)=LOWER($1) LIMIT 1', [u]).catch(() => null);
    if (r) uid = r.user_id;
  }
  if (!uid) return ctx.reply('⚠️ لم أجد العضو. أرسل ID رقمي أو @username لعضو سبق ظهوره في القروب، أو /cancel').catch(() => {});
  await delState(ctx.from.id);
  return showUserCard(ctx, chatId, uid);
}

module.exports = { showHub, showUserCard, handleCallback, handleText, getMaxWarns, init, applyLock, releaseLock, cfgGet, cfgSet };
