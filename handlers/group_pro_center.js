'use strict';
/**
 * 🏛 handlers/group_pro_center.js — «المركز الاحترافي» للقروب (بادئة gpc_)
 * قائمة رئيسية منظّمة بأقسام + 📈 نشاط القروب (رسوم/ذروة) + 📅 تقرير دوري للمشرفين
 * + 🚨 مكافحة الاقتحام + 📊 استطلاع سريع + 🗒 ملاحظات إدارة داخلية.
 * يعتمد على group_admin_hub (gah_) و group_control (gax_).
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
const num = (x) => parseInt(x?.c ?? x ?? 0) || 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const bar = (p, n = 8) => { p = Math.max(0, Math.min(1, p || 0)); const f = Math.round(p * n); return '▰'.repeat(f) + '▱'.repeat(n - f); };
const TZ = 'Africa/Algiers';
function algNow(d) {
  const o = {}; new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' }).formatToParts(d || new Date()).forEach(x => { o[x.type] = x.value; });
  return { day: `${o.year}-${o.month}-${o.day}`, hour: (+o.hour) % 24, min: +o.minute, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday) };
}
const dayShift = (n) => algNow(new Date(Date.now() - n * 86400000)).day;
const WD = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const wdOf = (day) => WD[new Date(day + 'T12:00:00Z').getUTCDay()];
const hh = (h) => String(h).padStart(2, '0') + ':00';

// ───────────── التخزين ─────────────
let _ready = null;
const ensure = () => _ready || (_ready = (async () => {
  await run("CREATE TABLE IF NOT EXISTS gpc_cfg(chat_id BIGINT PRIMARY KEY, digest_mode TEXT DEFAULT 'off', digest_hour INT DEFAULT 9, last_digest TEXT, raid_on BOOLEAN DEFAULT false, raid_limit INT DEFAULT 10, raid_action TEXT DEFAULT 'alert', last_raid BIGINT DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT NOW())");
  await run('CREATE TABLE IF NOT EXISTS gpc_stats(chat_id BIGINT NOT NULL, day TEXT NOT NULL, hour INT NOT NULL, msgs INT DEFAULT 0, joins INT DEFAULT 0, leaves INT DEFAULT 0, PRIMARY KEY(chat_id,day,hour))');
  await run('CREATE TABLE IF NOT EXISTS gpc_notes(id SERIAL PRIMARY KEY, chat_id BIGINT NOT NULL, note TEXT NOT NULL, by_id BIGINT, by_name TEXT, created_at TIMESTAMPTZ DEFAULT NOW())');
})().catch(e => { _ready = null; throw e; }));
const DEF = { digest_mode: 'off', digest_hour: 9, last_digest: null, raid_on: false, raid_limit: 10, raid_action: 'alert', last_raid: 0 };
const cc = new Map();
async function getCfg(chatId, fresh) {
  const k = String(chatId), c = cc.get(k);
  if (!fresh && c && Date.now() - c.t < 30000) return c.v;
  await ensure().catch(() => {});
  const v = (await get('SELECT * FROM gpc_cfg WHERE chat_id=$1', [chatId]).catch(() => null)) || { chat_id: chatId, ...DEF };
  cc.set(k, { t: Date.now(), v });
  return v;
}
async function setCfg(chatId, f) {
  await ensure();
  const ks = Object.keys(f);
  try { await require('../utils/sec_ledger').recordCfg('gpc_cfg', chatId, f); } catch (_) {} // SECOPS-P2:cfg
  await run(`INSERT INTO gpc_cfg(chat_id,${ks.join(',')}) VALUES($1,${ks.map((_, i) => '$' + (i + 2)).join(',')}) ON CONFLICT(chat_id) DO UPDATE SET ${ks.map((k, i) => k + '=$' + (i + 2)).join(',')}, updated_at=NOW()`, [chatId, ...ks.map(k => f[k])]);
  cc.delete(String(chatId));
}
async function allowed(ctx, chatId, perm) {
  if (ctx.isOwner) return true;
  try { const m = await ctx.telegram.getChatMember(chatId, ctx.from.id); if (['administrator', 'creator'].includes(m?.status)) return true; } catch (_) {}
  return roles.hasPerm(ctx, chatId, ctx.from.id, perm);
}
const deny = (ctx, msg) => ctx.answerCbQuery(msg || '🚫 لا تملك هذه الصلاحية', { show_alert: true }).catch(() => {});
const log = (ctx, chatId, type, d) => { try { gdb().addLog(chatId, type, ctx.from.id, ctx.from.first_name || '', null, '', d).catch(() => {}); } catch (_) {} };
async function adminIds(T, chatId) { return (await T.getChatAdministrators(chatId).catch(() => [])).filter(a => !a.user.is_bot).map(a => a.user.id); }
const nav = (chatId, back) => [...(back ? [B('◀️ رجوع', back)] : []), B('🏠 الرئيسية', 'gah_home_' + chatId)];

// ───────────── العدّادات (نشاط القروب) + مكافحة الاقتحام ─────────────
const ctr = new Map(), joinWin = new Map();
function bump(chatId, f, n) { const t = algNow(), k = chatId + '|' + t.day + '|' + t.hour; let c = ctr.get(k); if (!c) ctr.set(k, (c = { m: 0, j: 0, l: 0 })); c[f] += n || 1; }
async function flushStats() {
  if (!ctr.size) return;
  const items = [...ctr.entries()]; ctr.clear();
  try {
    await ensure();
    for (const [k, c] of items) { const [chat, day, hour] = k.split('|'); await run('INSERT INTO gpc_stats(chat_id,day,hour,msgs,joins,leaves) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(chat_id,day,hour) DO UPDATE SET msgs=gpc_stats.msgs+EXCLUDED.msgs, joins=gpc_stats.joins+EXCLUDED.joins, leaves=gpc_stats.leaves+EXCLUDED.leaves', [chat, day, +hour, c.m, c.j, c.l]); }
  } catch (e) { for (const [k, c] of items) { const o = ctr.get(k) || { m: 0, j: 0, l: 0 }; ctr.set(k, { m: o.m + c.m, j: o.j + c.j, l: o.l + c.l }); } logger.error('[GPC] flush: ' + e.message); }
}
async function raidCheck(ctx, n) {
  const chatId = ctx.chat.id, cfg = await getCfg(chatId);
  if (!cfg.raid_on) return;
  const now = Date.now(); let a = joinWin.get(chatId) || [];
  for (let i = 0; i < n; i++) a.push(now);
  a = a.filter(t => now - t < 60000); joinWin.set(chatId, a);
  if (a.length < cfg.raid_limit || now - (+cfg.last_raid || 0) < 300000) return;
  await setCfg(chatId, { last_raid: now });
  const T = ctx.telegram; let act = '';
  if (cfg.raid_action === 'lock') {
    try { const hc = await hub().cfgGet(chatId); if (!(hc && hc.lock_mode && hc.lock_mode !== 'open')) { await hub().applyLock(T, chatId, 'all', now + 600000, false); act = '\n🔒 تم قفل الدردشة 10 دقائق تلقائياً.'; try { gdb().addLog(chatId, 'lock', null, 'النظام', null, '', '🚨 قفل تلقائي: اقتحام محتمل').catch(() => {}); } catch (_) {} } }
    catch (_) { act = '\n⚠️ تعذّر القفل التلقائي (تحقق من صلاحيات البوت).'; }
  }
  const txt = '🚨 <b>تنبيه اقتحام محتمل</b>\n' + esc(ctx.chat.title || '') + '\n' + a.length + ' أعضاء انضموا خلال دقيقة.' + act;
  for (const id of await adminIds(T, chatId)) { T.sendMessage(id, txt, { parse_mode: 'HTML' }).catch(() => {}); await sleep(40); }
}
function middleware() {
  return async (ctx, next) => {
    try {
      const m = ctx.message, chat = ctx.chat;
      if (m && chat && (chat.type === 'group' || chat.type === 'supergroup')) {
        if (m.new_chat_members) { const h = m.new_chat_members.filter(u => !u.is_bot).length; if (h) { bump(chat.id, 'j', h); await raidCheck(ctx, h); } }
        else if (m.left_chat_member) bump(chat.id, 'l');
        else if (m.from && !m.from.is_bot && !(m.pinned_message || m.new_chat_title || m.new_chat_photo || m.delete_chat_photo)) bump(chat.id, 'm');
      }
    } catch (e) { logger.error('[GPC] mw: ' + e.message); }
    return next();
  };
}

// ───────────── التقرير الدوري ─────────────
async function buildDigest(T, chatId, mode) {
  const w = mode === 'weekly', days = w ? 7 : 1;
  const s1 = dayShift(days), e1 = dayShift(1), s0 = dayShift(days * 2), e0 = dayShift(days + 1);
  const agg = (a, b) => get('SELECT COALESCE(SUM(msgs),0) AS m, COALESCE(SUM(joins),0) AS j, COALESCE(SUM(leaves),0) AS l FROM gpc_stats WHERE chat_id=$1 AND day>=$2 AND day<=$3', [chatId, a, b]).catch(() => null);
  const iv = w ? '7 days' : '24 hours';
  const [cur, prev, peak, types, top, warns, bans, g] = await Promise.all([
    agg(s1, e1), agg(s0, e0),
    get('SELECT hour AS h, SUM(msgs) AS m FROM gpc_stats WHERE chat_id=$1 AND day>=$2 AND day<=$3 GROUP BY hour ORDER BY m DESC LIMIT 1', [chatId, s1, e1]).catch(() => null),
    all(`SELECT log_type AS t, COUNT(*) AS c FROM group_logs WHERE chat_id=$1 AND created_at > NOW() - INTERVAL '${iv}' GROUP BY log_type ORDER BY c DESC LIMIT 5`, [chatId]).catch(() => []),
    get(`SELECT MAX(actor_name) AS n, COUNT(*) AS c FROM group_logs WHERE chat_id=$1 AND actor_id IS NOT NULL AND created_at > NOW() - INTERVAL '${iv}' GROUP BY actor_id ORDER BY c DESC LIMIT 1`, [chatId]).catch(() => null),
    get('SELECT COUNT(DISTINCT user_id) AS c FROM group_warns WHERE chat_id=$1', [chatId]).catch(() => null),
    get('SELECT COUNT(*) AS c FROM group_bans WHERE chat_id=$1', [chatId]).catch(() => null),
    T.getChat(chatId).catch(() => null),
  ]);
  const m1 = num(cur?.m), m0 = num(prev?.m), ch = m0 ? Math.round(((m1 - m0) / m0) * 100) : null;
  const TA = { warn: '⚠️', mute: '🔇', ban: '⛔', kick: '👢', role_change: '🎭', lock: '🔒', announce: '📣', invite: '🔗', settings: '⚙️' };
  const tot = types.reduce((a, x) => a + num(x.c), 0);
  let t = `📅 <b>التقرير ${w ? 'الأسبوعي' : 'اليومي'}</b> — ${esc(g?.title || '')}\n━━━━━━━━━━━━━━━━━━\n`;
  t += `💬 الرسائل: <b>${m1}</b>${ch === null ? '' : ` (${ch >= 0 ? '▲' : '▼'} ${Math.abs(ch)}%)`}\n`;
  t += `👥 انضم: <b>${num(cur?.j)}</b> · غادر: <b>${num(cur?.l)}</b>\n`;
  if (peak && num(peak.m)) t += `🔥 ذروة النشاط: <b>${hh(num(peak.h))}</b>\n`;
  t += `⚡ إجراءات الإدارة: <b>${tot}</b>${types.length ? ' — ' + types.map(x => (TA[x.t] || '•') + num(x.c)).join(' ') : ''}\n`;
  if (top && num(top.c)) t += `🏆 أنشط مشرف: <b>${esc(top.n || '')}</b> (${num(top.c)})\n`;
  t += `⚠️ محذَّرون حالياً: <b>${num(warns)}</b> · 🚫 محظورون: <b>${num(bans)}</b>`;
  return t;
}
async function sendDigest(T, chatId, mode, onlyUid) {
  const txt = await buildDigest(T, chatId, mode);
  const ids = onlyUid ? [onlyUid] : await adminIds(T, chatId);
  let ok = 0;
  for (const id of ids) { try { await T.sendMessage(id, txt, { parse_mode: 'HTML' }); ok++; } catch (_) {} await sleep(40); }
  return ok;
}
async function digestTick(bot, tOverride) {
  const rows = await all("SELECT * FROM gpc_cfg WHERE digest_mode <> 'off'").catch(() => []);
  if (!rows.length) return;
  const t = tOverride || algNow();
  for (const r of rows) {
    if (t.hour < r.digest_hour || r.last_digest === t.day) continue;
    if (r.digest_mode === 'weekly' && t.dow !== 5) continue;
    await setCfg(r.chat_id, { last_digest: t.day }).catch(() => {});
    try { await sendDigest(bot.telegram, r.chat_id, r.digest_mode, null); } catch (e) { logger.error('[GPC] digest ' + r.chat_id + ': ' + e.message); }
  }
}
let _t1 = null;
function init(bot) {
  ensure().catch(() => {});
  if (_t1 || !bot) return;
  _t1 = setInterval(() => { flushStats().catch(() => {}); }, 45000);
  const t2 = setInterval(() => { digestTick(bot).catch(() => {}); }, 60000);
  const t3 = setInterval(() => { run("DELETE FROM gpc_stats WHERE day < $1", [dayShift(60)]).catch(() => {}); }, 86400000);
  [_t1, t2, t3].forEach(x => x.unref && x.unref());
}

// ───────────── الشاشات ─────────────
async function showMain(ctx, chatId) {
  const T = ctx.telegram;
  const [g, cfg, bans, warns, admins, cnt, st, br] = await Promise.all([
    T.getChat(chatId).catch(() => null), hub().cfgGet(chatId).catch(() => null),
    get('SELECT COUNT(*) AS c FROM group_bans WHERE chat_id=$1', [chatId]).catch(() => null),
    get('SELECT COUNT(DISTINCT user_id) AS c FROM group_warns WHERE chat_id=$1', [chatId]).catch(() => null),
    T.getChatAdministrators(chatId).catch(() => []), T.getChatMembersCount(chatId).catch(() => 0),
    get('SELECT COALESCE(SUM(msgs),0) AS m, COALESCE(SUM(joins),0) AS j, COALESCE(SUM(leaves),0) AS l FROM gpc_stats WHERE chat_id=$1 AND day=$2', [chatId, algNow().day]).catch(() => null),
    (async () => { try { const me = await T.getMe(); const m = await T.getChatMember(chatId, me.id); return m.status === 'administrator' ? (m.can_delete_messages && m.can_restrict_members && m.can_pin_messages && m.can_invite_users ? '✅ ممتاز' : '⚠️ ينقصه صلاحيات') : '❌ ليس مشرفاً'; } catch (_) { return '❔'; } })(),
  ]);
  const p = g?.permissions || {};
  let lock = p.can_send_messages === false ? '🔒 مقفلة' : (p.can_send_photos === false ? '🖼 نص فقط' : '🟢 مفتوحة');
  if (cfg?.emergency) lock = '🚨 وضع الطوارئ';
  else if (cfg?.lock_until) lock += ' ⏱';
  const live = (ctr.get(chatId + '|' + algNow().day + '|' + algNow().hour) || {}).m || 0;
  let t = `🏛 <b>مركز الإدارة</b> — ${esc(g?.title || '')}\n━━━━━━━━━━━━━━━━━━\n`;
  t += `💬 الدردشة: <b>${lock}</b>   🩺 البوت: <b>${br}</b>\n`;
  t += `👥 <b>${cnt}</b> عضو · 🛡 <b>${admins.length}</b> مشرف · ⚠️ <b>${num(warns)}</b> محذَّر · 🚫 <b>${num(bans)}</b> محظور\n`;
  t += `📈 اليوم: <b>${num(st?.m) + live}</b> رسالة · <b>+${num(st?.j)}</b> انضم · <b>−${num(st?.l)}</b> غادر\n\nاختر القسم:`;
  return eos(ctx, t, { ...H, ...kbBuild([
    [B(cfg?.emergency ? '✅ إنهاء الطوارئ' : '🚨 وضع الطوارئ', cfg?.emergency ? 'gah_emgoff_' + chatId : 'gah_emg_' + chatId), B('🔒 القفل والفتح', 'gah_lock_' + chatId)],
    [B('👥 الأعضاء والعقوبات', 'gpc_m_mem_' + chatId), B('🛡 الحماية والضبط', 'gpc_m_prot_' + chatId)],
    [B('📣 التواصل', 'gpc_m_comm_' + chatId), B('📊 التقارير والسجلات', 'gpc_m_rep_' + chatId)],
    [B('⚙️ الإعدادات', 'gpc_m_set_' + chatId), B('🩺 فحص البوت', 'gah_health_' + chatId)],
    [B('🚀 مزايا خارقة', 'gsx_home_' + chatId)],
    [B('◀️ رجوع لمركز الأمان', 'gsc_home_' + chatId)]]) });
}
const MENUS = {
  mem: ['👥 <b>الأعضاء والعقوبات</b>', [['⚡ إجراء على عضو', 'gah_target_'], ['👥 لوحة الأعضاء', 'grp_main_'], ['🚫 المحظورون', 'gah_bans_'], ['⚠️ المحذَّرون', 'gah_warns_'], ['🛡 المشرفون', 'gah_admins_'], ['🏷 صلاحيات المشرفين', 'gax_adm_'], ['🧰 أدوات جماعية', 'gah_tools_']]],
  prot: ['🛡 <b>الحماية والضبط</b>', [['🎚 صلاحيات الأعضاء', 'gax_perm_'], ['🌙 القفل الليلي', 'gax_night_'], ['🐢 الوضع البطيء', 'gax_slow_'], ['🛡 حجر الجدد', 'gax_quar_'], ['🤖 حمايات إضافية', 'gax_prot_'], ['🚨 مكافحة الاقتحام', 'gpc_raid_'], ['🎚 حد التحذيرات', 'gah_wcfg_']]],
  comm: ['📣 <b>التواصل</b>', [['📣 إعلان', 'gah_ann_'], ['📊 استطلاع سريع', 'gpc_poll_'], ['🔗 روابط الدعوة', 'gah_inv_'], ['🗒 ملاحظات الإدارة', 'gpc_notes_'], ['📌 المثبّتات', 'gax_pin_']]],
  rep: ['📊 <b>التقارير والسجلات</b>', [['📈 نشاط القروب', 'gpc_act_'], ['📊 نشاط الإدارة', 'gah_stats_d7_'], ['📋 سجل الإدارة', 'gah_logs_a_0_'], ['📅 التقرير الدوري', 'gpc_digest_'], ['📤 تصدير السجل', 'gax_exp_'], ['📤 تصدير الأعضاء', 'gm_export_']]],
  set: ['⚙️ <b>الإعدادات</b>', [['🎭 الرتب والصلاحيات', 'gpx_roles_'], ['✏️ بيانات القروب', 'gah_info_'], ['🎚 حد التحذيرات', 'gah_wcfg_'], ['🧩 التحكم المتقدم', 'gax_home_']]],
};
function showMenu(ctx, chatId, cat) {
  const M = MENUS[cat]; if (!M) return showMain(ctx, chatId);
  const rows = []; for (let i = 0; i < M[1].length; i += 2) rows.push(M[1].slice(i, i + 2).map(([l, p]) => B(l, p + chatId)));
  rows.push(nav(chatId));
  return eos(ctx, M[0] + '\n━━━━━━━━━━━━━━━━━━\nاختر أداة:', { ...H, ...kbBuild(rows) });
}
async function showAct(ctx, chatId) {
  await flushStats().catch(() => {});
  const start = dayShift(6);
  const [rows, peaks, mem] = await Promise.all([
    all('SELECT day, SUM(msgs) AS m, SUM(joins) AS j, SUM(leaves) AS l FROM gpc_stats WHERE chat_id=$1 AND day>=$2 GROUP BY day ORDER BY day', [chatId, start]).catch(() => []),
    all('SELECT hour AS h, SUM(msgs) AS m FROM gpc_stats WHERE chat_id=$1 AND day>=$2 GROUP BY hour ORDER BY m DESC LIMIT 3', [chatId, start]).catch(() => []),
    get("SELECT COUNT(*) FILTER (WHERE last_active > NOW() - INTERVAL '24 hours') AS a, COUNT(*) FILTER (WHERE last_active > NOW() - INTERVAL '7 days') AS b FROM group_members WHERE chat_id=$1", [chatId]).catch(() => null),
  ]);
  const map = new Map(rows.map(r => [r.day, r])); const days = []; for (let i = 6; i >= 0; i--) days.push(dayShift(i));
  const mx = Math.max(1, ...days.map(d => num(map.get(d)?.m)));
  let tm = 0, tj = 0, tl = 0;
  const lines = days.map(d => { const r = map.get(d) || {}; tm += num(r.m); tj += num(r.j); tl += num(r.l); return `<code>${wdOf(d).padEnd(8, ' ')}</code> ${bar(num(r.m) / mx)} <b>${num(r.m)}</b>`; });
  let t = '📈 <b>نشاط القروب — آخر 7 أيام</b>\n━━━━━━━━━━━━━━━━━━\n' + lines.join('\n') + '\n━━━━━━━━━━━━━━━━━━\n';
  t += `💬 المجموع: <b>${tm}</b> (≈ ${Math.round(tm / 7)} يومياً)\n👥 انضم <b>${tj}</b> · غادر <b>${tl}</b> · صافي <b>${tj - tl >= 0 ? '+' : ''}${tj - tl}</b>\n`;
  if (peaks.length) t += '🔥 ذروة النشاط: ' + peaks.map(p => '<b>' + hh(num(p.h)) + '</b>').join(' · ') + '\n';
  t += `🟢 نشطون: <b>${num(mem?.a)}</b> خلال 24 ساعة · <b>${num(mem?.b)}</b> خلال 7 أيام`;
  if (!tm) t += '\n\n<i>يبدأ التتبّع من لحظة التثبيت؛ ستمتلئ الأرقام مع الوقت.</i>';
  return eos(ctx, t, { ...H, ...kbBuild([[B('🔄 تحديث', 'gpc_act_' + chatId)], nav(chatId, 'gpc_m_rep_' + chatId)]) });
}
async function showDigest(ctx, chatId) {
  const c = await getCfg(chatId, true);
  const md = (k, l) => B((c.digest_mode === k ? '✅ ' : '') + l, `gpc_dgm_${k}_${chatId}`);
  const hr = [6, 9, 12, 18, 21].map(h => B((c.digest_hour === h ? '✅ ' : '') + hh(h), `gpc_dgh_${h}_${chatId}`));
  return eos(ctx, '📅 <b>التقرير الدوري للمشرفين</b>\n━━━━━━━━━━━━━━━━━━\nيصل كل مشرف في الخاص ملخصٌ: الرسائل، الانضمام والمغادرة، الذروة، إجراءات الإدارة، المحذَّرون والمحظورون.\n\nالنمط: <b>' + ({ off: 'متوقف', daily: 'يومي', weekly: 'أسبوعي (الجمعة)' }[c.digest_mode] || c.digest_mode) + '</b> · الساعة: <b>' + hh(c.digest_hour) + '</b> (توقيت الجزائر)\n<i>يصل فقط لمن بدأ محادثة مع البوت.</i>',
    { ...H, ...kbBuild([[md('off', 'إيقاف'), md('daily', 'يومي'), md('weekly', 'أسبوعي')], hr.slice(0, 3), hr.slice(3), [B('📨 أرسل لي معاينة الآن', 'gpc_dgn_' + chatId)], nav(chatId, 'gpc_m_rep_' + chatId)]) });
}
async function showRaid(ctx, chatId) {
  const c = await getCfg(chatId, true);
  return eos(ctx, '🚨 <b>مكافحة الاقتحام</b>\n━━━━━━━━━━━━━━━━━━\nيرصد انضمام عدد كبير من الأعضاء خلال دقيقة واحدة (هجوم حسابات وهمية) فيُنبّه المشرفين، وإن شئت يقفل الدردشة تلقائياً 10 دقائق.\n\nالحالة: <b>' + (c.raid_on ? '✅ مفعّلة' : '⬜ متوقفة') + '</b>\nالحدّ: <b>' + c.raid_limit + '</b> عضواً/دقيقة\nالإجراء: <b>' + (c.raid_action === 'lock' ? 'تنبيه + قفل 10 دقائق' : 'تنبيه فقط') + '</b>',
    { ...H, ...kbBuild([[B(c.raid_on ? '⏸ إيقاف' : '▶️ تفعيل', 'gpc_rdon_' + chatId)], [5, 10, 20].map(n => B((c.raid_limit === n ? '✅ ' : '') + n + ' عضو', `gpc_rdl_${n}_${chatId}`)), [B(c.raid_action === 'lock' ? '🔒 الإجراء: تنبيه + قفل' : '🔔 الإجراء: تنبيه فقط', 'gpc_rda_' + chatId)], nav(chatId, 'gpc_m_prot_' + chatId)]) });
}
const pp = new Map();
const pprefs = (u) => { let p = pp.get(String(u)); if (!p) pp.set(String(u), (p = { anon: true, multi: false })); return p; };
async function showPoll(ctx, chatId) {
  const p = pprefs(ctx.from.id);
  return eos(ctx, '📊 <b>استطلاع سريع</b>\n━━━━━━━━━━━━━━━━━━\nأرسل رسالة واحدة: <b>السطر الأول = السؤال</b>، وكل سطر بعده خيار (من 2 إلى 10).\n\nمثال:\n<code>ما رأيكم بموعد الاجتماع؟\nالسبت\nالأحد\nأي يوم</code>\n\n🕶 مجهول: <b>' + (p.anon ? 'نعم' : 'لا') + '</b> · ☑️ متعدد الإجابات: <b>' + (p.multi ? 'نعم' : 'لا') + '</b>',
    { ...H, ...kbBuild([[B((p.anon ? '✅' : '⬜') + ' 🕶 مجهول', 'gpc_pls_anon_' + chatId), B((p.multi ? '✅' : '⬜') + ' ☑️ متعدد', 'gpc_pls_multi_' + chatId)], [B('✍️ اكتب الاستطلاع الآن', 'gpc_plw_' + chatId)], nav(chatId, 'gpc_m_comm_' + chatId)]) });
}
async function showNotes(ctx, chatId) {
  const rows = await all('SELECT id, note, by_name, created_at FROM gpc_notes WHERE chat_id=$1 ORDER BY id DESC LIMIT 8', [chatId]).catch(() => []);
  const d = (x) => { try { return new Date(x).toLocaleDateString('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit' }); } catch (_) { return ''; } };
  let t = '🗒 <b>ملاحظات الإدارة</b> (للمشرفين فقط)\n━━━━━━━━━━━━━━━━━━\n';
  t += rows.length ? rows.map(r => `• ${esc(String(r.note).slice(0, 220))}\n   <i>${esc(r.by_name || '')} · ${d(r.created_at)}</i>`).join('\n') : 'لا توجد ملاحظات بعد.';
  return eos(ctx, t, { ...H, ...kbBuild([[B('➕ إضافة ملاحظة', 'gpc_na_' + chatId)], ...rows.slice(0, 4).map(r => [B('🗑 حذف: ' + String(r.note).slice(0, 18), `gpc_nd_${r.id}_${chatId}`)]), nav(chatId, 'gpc_m_comm_' + chatId)]) });
}

// ───────────── الراوتر ─────────────
async function handleCallback(ctx, data) {
  const m = data.match(/^gpc_([a-z0-9]+)_(.+)$/);
  if (!m) return false;
  const kind = m[1], parts = m[2].split('_'), chatId = parts[parts.length - 1];
  if (!/^-?\d+$/.test(chatId)) return false;
  if (!(await allowed(ctx, chatId, 'logs'))) return deny(ctx, '🚫 ليس لديك صلاحية إدارة هذا القروب');
  ctx.answerCbQuery().catch(() => {});
  const needLock = () => allowed(ctx, chatId, 'lock');
  switch (kind) {
    case 'home': return showMain(ctx, chatId);
    case 'm': return showMenu(ctx, chatId, parts[0]);
    case 'act': return showAct(ctx, chatId);
    case 'digest': return showDigest(ctx, chatId);
    case 'dgm': { if (!(await needLock())) return deny(ctx); await setCfg(chatId, { digest_mode: ['off', 'daily', 'weekly'].includes(parts[0]) ? parts[0] : 'off', last_digest: null }); log(ctx, chatId, 'settings', 'التقرير الدوري: ' + parts[0]); return showDigest(ctx, chatId); }
    case 'dgh': { if (!(await needLock())) return deny(ctx); await setCfg(chatId, { digest_hour: Math.min(23, Math.max(0, +parts[0] || 9)) }); return showDigest(ctx, chatId); }
    case 'dgn': { const n = await sendDigest(ctx.telegram, chatId, (await getCfg(chatId, true)).digest_mode === 'weekly' ? 'weekly' : 'daily', ctx.from.id); return ctx.answerCbQuery(n ? '📨 أُرسلت المعاينة إلى الخاص' : '❌ ابدأ محادثة مع البوت أولاً', { show_alert: !n }).catch(() => {}); }
    case 'raid': return showRaid(ctx, chatId);
    case 'rdon': { if (!(await needLock())) return deny(ctx); const c = await getCfg(chatId, true); await setCfg(chatId, { raid_on: !c.raid_on }); log(ctx, chatId, 'settings', 'مكافحة الاقتحام: ' + (!c.raid_on ? 'تفعيل' : 'إيقاف')); return showRaid(ctx, chatId); }
    case 'rdl': { if (!(await needLock())) return deny(ctx); await setCfg(chatId, { raid_limit: [5, 10, 20].includes(+parts[0]) ? +parts[0] : 10 }); return showRaid(ctx, chatId); }
    case 'rda': { if (!(await needLock())) return deny(ctx); const c = await getCfg(chatId, true); await setCfg(chatId, { raid_action: c.raid_action === 'lock' ? 'alert' : 'lock' }); return showRaid(ctx, chatId); }
    case 'poll': return (await allowed(ctx, chatId, 'broadcast')) ? showPoll(ctx, chatId) : deny(ctx);
    case 'pls': { const p = pprefs(ctx.from.id); if (parts[0] === 'anon' || parts[0] === 'multi') p[parts[0]] = !p[parts[0]]; return showPoll(ctx, chatId); }
    case 'plw': if (!(await allowed(ctx, chatId, 'broadcast'))) return deny(ctx); await setState(ctx.from.id, { type: 'gpc_poll', chatId }); return eos(ctx, '✍️ أرسل الآن الاستطلاع (السطر الأول سؤال، وكل سطر بعده خيار).\n<i>/cancel للإلغاء</i>', { ...H, ...kbBuild([[B('❌ إلغاء', 'gpc_poll_' + chatId)]]) });
    case 'notes': return showNotes(ctx, chatId);
    case 'na': await setState(ctx.from.id, { type: 'gpc_note', chatId }); return eos(ctx, '🗒 اكتب الملاحظة (يراها المشرفون فقط).\n<i>/cancel للإلغاء</i>', { ...H, ...kbBuild([[B('❌ إلغاء', 'gpc_notes_' + chatId)]]) });
    case 'nd': await run('DELETE FROM gpc_notes WHERE id=$1 AND chat_id=$2', [parts[0], chatId]).catch(() => {}); return showNotes(ctx, chatId);
    default: return false;
  }
}
async function handleText(ctx, txt, state) {
  const t = (txt || '').trim(), chatId = state.chatId;
  if (state.type === 'gpc_poll') {
    await delState(ctx.from.id);
    if (t === '/cancel') return showPoll(ctx, chatId);
    if (!(await allowed(ctx, chatId, 'broadcast'))) return ctx.reply('🚫 لا تملك صلاحية الإعلانات.').catch(() => {});
    const lines = t.split('\n').map(x => x.trim()).filter(Boolean);
    if (lines.length < 3) return ctx.reply('⚠️ أرسل السؤال في السطر الأول ثم خيارين على الأقل (كل خيار في سطر).').catch(() => {});
    const p = pprefs(ctx.from.id);
    try {
      await ctx.telegram.sendPoll(chatId, lines[0].slice(0, 300), lines.slice(1, 11).map(o => o.slice(0, 100)), { is_anonymous: p.anon, allows_multiple_answers: p.multi });
      log(ctx, chatId, 'announce', 'استطلاع: ' + lines[0].slice(0, 60));
      await ctx.reply('✅ تم نشر الاستطلاع في القروب.', { ...H, ...kbBuild([nav(chatId, 'gpc_m_comm_' + chatId)]) }).catch(() => {});
    } catch (e) { await ctx.reply('❌ تعذّر النشر: ' + String(e.description || e.message).slice(0, 140)).catch(() => {}); }
    return;
  }
  if (state.type === 'gpc_note') {
    await delState(ctx.from.id);
    if (t === '/cancel') return showNotes(ctx, chatId);
    if (!(await allowed(ctx, chatId, 'logs'))) return ctx.reply('🚫 لا تملك هذه الصلاحية.').catch(() => {});
    await run('INSERT INTO gpc_notes(chat_id,note,by_id,by_name) VALUES($1,$2,$3,$4)', [chatId, t.slice(0, 600), ctx.from.id, ctx.from.first_name || '']).catch(() => {});
    return showNotes(ctx, chatId);
  }
  return false;
}

module.exports = { showMain, middleware, init, handleCallback, handleText, digestTick, flushStats, buildDigest, _ctr: ctr, _cfg: getCfg, _setCfg: setCfg };
