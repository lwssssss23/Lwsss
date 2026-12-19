'use strict';
/* SECOPS-MANAGED:p1 */
/**
 * handlers/group_command_center.js — «🛡 مركز التحكم والأمان» (بادئة gcc_)
 * واجهة واحدة بـ6 أقسام تعيد استخدام شاشات gah_/gpx_/gsc_/gpc_/gax_/ggd_ بدل تكرارها:
 *   diag التشخيص | wall جدار الحماية | enf الرتب والإنفاذ | ai التحليل الذكي | snap اللقطات | emg الطوارئ
 * خاص فقط (كـ gsc_). الأرقام كلها من utils/sec_state (مصدر واحد).
 */
const H = { parse_mode: 'HTML', disable_web_page_preview: true };
const D = {
  kb: () => require('../utils/keyboard'), helpers: () => require('../utils/helpers'), auth: () => require('../utils/group_auth'),
  st: () => require('../utils/sec_state'), gsc: () => require('./group_security_center'), hub: () => require('./group_admin_hub'),
  db: () => require('../database/db'), log: () => require('../utils/logger'),
};
const B = (t, d) => D.kb().btn(t, d);
const build = (rows) => D.kb().build(rows);
const eos = (ctx, text, extra) => D.helpers().eos(ctx, text, extra);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const clip = (s, n) => Array.from(String(s == null ? '' : s)).slice(0, n).join('');
const logw = (m) => { try { const l = D.log(); (l.warn || l.info).call(l, '[GCC] ' + m); } catch (_) {} };
const uidOf = (ctx) => (ctx.from && ctx.from.id) || ctx.uid;
const cb = (kind, chatId, arg) => 'gcc_' + kind + (arg ? '_' + arg : '') + '_' + chatId;
const RE = /^gcc_([a-z]+)(?:_([a-z0-9]+))?_(-?\d{5,20})$/;
const TABS = ['home', 'diag', 'wall', 'enf', 'ai', 'snap', 'emg', 'stats'];
const KINDS = new Set([...TABS, 'rfh', 'dfl', 'dfv', 'emx', 'emo']);
const LBL = { anti_spam: 'السبام', anti_link: 'الروابط', anti_flood: 'الفلود', anti_duplicate: 'التكرار', anti_forward: 'التوجيه',
  anti_mention: 'المنشن', anti_words: 'الكلمات', anti_caps: 'الكابس', anti_edit: 'التعديل', anti_bot: 'البوتات',
  anti_short_link: 'المختصرة', anti_invite: 'الدعوات', anti_media: 'الوسائط', anti_file: 'الملفات', anti_raid: 'الاقتحام' };
const ICON = { ok: '✅', warn: '⚠️', bad: '❌', na: '➖' };

async function guard(ctx, chatId) {
  const a = D.auth();
  const ok = await a.isGroupAdmin(ctx, { chatId, userId: uidOf(ctx), bypass: a.BYPASS.OWNER }).catch(() => false);
  if (!ok) await ctx.answerCbQuery('🚫 ليس لديك صلاحية إدارة هذا القروب', { show_alert: true }).catch(() => {});
  return !!ok;
}
async function titleOf(chatId) {
  const r = await D.db().get('SELECT title FROM group_chats WHERE chat_id=$1', [chatId]).catch(() => null);
  return (r && r.title) || ('قروب ' + chatId);
}
const getState = (ctx, chatId, fresh) => D.st().getUnifiedSecurityState(chatId, ctx.telegram, fresh ? { fresh: true } : {});
function head(title, s, tab) {
  const f = D.st().fmt(s);
  return '🛡 <b>مركز التحكم والأمان</b>' + (tab ? ' › ' + tab : '') + '\n━━━━━━━━━━━━━━━━━━\n<b>' + esc(title) + '</b>\n' +
    '🔐 الأمان: <b>' + f.scoreTxt + '</b> ' + s.level.icon + ' ' + s.level.label + '\n🛡 الحماية: <b>' + f.protTxt + '</b> ' + f.protWord + '\n' +
    (f.capNote ? esc(f.capNote) + '\n' : '');
}
const nav = (chatId, tab) => [B('🔄 تحديث', cb('rfh', chatId, tab)), B('🏠 المركز', cb('home', chatId))];
const grid = (btns) => { const r = []; for (let i = 0; i < btns.length; i += 2) r.push(btns.slice(i, i + 2)); return r; };
const send = (ctx, text, rows) => eos(ctx, text, { ...H, ...build(rows) });

// ═══════════════ الشاشات ═══════════════
async function showHome(ctx, chatId, fresh) {
  const [s, title] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId)]);
  let t = head(title, s) + '\n';
  const top = s.gaps.slice(0, 3);
  t += top.length ? '<b>أهم الثغرات:</b>\n' + top.map(g => '• ' + esc(g.label) + ' (−' + g.impact + ')').join('\n') : '✅ لا ثغرات ظاهرة في الفحص.';
  const rows = grid([B('🩺 التشخيص والأوضاع', cb('diag', chatId)), B('🧱 جدار الحماية', cb('wall', chatId)),
    B('👮 الرتب والإنفاذ', cb('enf', chatId)), B('🤖 التحليل الذكي', cb('ai', chatId)),
    B('💾 اللقطات والنسخ', cb('snap', chatId)), B('🚨 الطوارئ', cb('emg', chatId))]);
  rows.push([B('🔄 تحديث', cb('rfh', chatId, 'home')), B('◀️ رجوع', 'gp_view_' + chatId)]);
  return send(ctx, t, rows);
}
async function showDiag(ctx, chatId, fresh) {
  const [s, title] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId)]);
  let t = head(title, s, 'التشخيص') + '\n';
  const caps = s.recommendations.filter(r => r.key.indexOf('cap_') === 0);
  if (caps.length) t += caps.map(r => '🔧 ' + esc(r.text)).join('\n') + '\n\n';
  t += s.gaps.length ? '<b>الثغرات (الأثر على الدرجة):</b>\n' + s.gaps.slice(0, 7).map(g => (ICON[g.status] || '•') + ' ' + esc(g.label) + (g.note ? ' — ' + esc(g.note) : '') + ' (−' + g.impact + ')').join('\n') : '✅ لا ثغرات.';
  if (s.unknown.length) t += '\n\n➖ <i>غير متحقَّق منها (تُحسب 0): ' + s.unknown.length + '</i>';
  const fixes = []; for (const g of s.gaps) if (g.fix && !fixes.includes(g.fix)) fixes.push(g.fix);
  const fixLbl = (k) => { try { return D.gsc()._pure.FIXES[k].label; } catch (_) { return k; } };
  const rows = grid(fixes.slice(0, 4).map(f => B('🔧 ' + fixLbl(f), 'gsc_fx_' + f + '_' + chatId)));
  if (fixes.length > 1) rows.push([B('🔧 إصلاح الكل (' + fixes.length + ')', 'gsc_fx_all_' + chatId)]);
  rows.push(...grid([B('📋 التقرير الموحّد', 'gsc_rep_' + chatId), B('🎛 أوضاع جاهزة', 'gsc_pst_' + chatId),
    B('🔍 فحص وإصلاح', 'gsc_aud_' + chatId), B('🩺 صحة القروب', 'gah_health_' + chatId), B('📖 الدليل', 'gsc_gd_' + chatId)]), nav(chatId, 'diag'));
  return send(ctx, t, rows);
}
async function showWall(ctx, chatId, fresh) {
  const [s, title] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId)]);
  let t = head(title, s, 'جدار الحماية') + '\n';
  const cells = s.protections.map(p => (!p.on ? '⚪' : p.effective === false ? '⚠️' : '🟢') + ' ' + (LBL[p.key] || p.key));
  for (let i = 0; i < cells.length; i += 3) t += cells.slice(i, i + 3).join(' · ') + '\n';
  if (s.protections.some(p => p.on && p.effective === false)) t += '\n⚠️ <i>مضبوطة لكن البوت لا يملك صلاحية إنفاذها.</i>';
  const rows = grid([B('🛡 مفاتيح الحماية', 'gpx_prot_' + chatId), B('🔒 أقفال الوسائط', 'gpx_locks_' + chatId),
    B('⚖️ سلّم العقوبات', 'gpx_punish_' + chatId), B('🚷 الكلمات المحظورة', 'gpx_words_' + chatId),
    B('✅ التحقق من الأعضاء', 'gpx_verifycfg_' + chatId), B('🔐 قفل الدردشة', 'gah_lock_' + chatId),
    B('🚨 مكافحة الاقتحام', 'gpc_raid_' + chatId), B('🎚 التحكم المتقدم', 'gax_home_' + chatId),
    B('👁 الحارس والرادار', 'ggd_home_' + chatId)]);
  rows.push(nav(chatId, 'wall'));
  return send(ctx, t, rows);
}
async function showEnf(ctx, chatId, fresh) {
  const [s, title] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId)]);
  const w = s.items.find(i => i.key === 'warns'), a = s.items.find(i => i.key === 'admins');
  let t = head(title, s, 'الرتب والإنفاذ') + '\n⚠️ حد التحذيرات: <b>' + esc((w && w.note) || '—') + '</b>' + (a && a.note ? '\n👮 نظافة المشرفين: ' + esc(a.note) : '');
  const rows = grid([B('👮 المشرفون', 'gah_admins_' + chatId), B('🎭 الرتب المخصصة', 'gpx_roles_' + chatId),
    B('🚫 المحظورون', 'gah_bans_' + chatId), B('⚠️ التحذيرات', 'gah_warns_' + chatId),
    B('⚙️ حد التحذيرات', 'gah_wcfg_' + chatId), B('⚡ إجراء على عضو', 'gah_target_' + chatId),
    B('📢 إعلان', 'gah_ann_' + chatId), B('🔗 روابط الدعوة', 'gah_inv_' + chatId),
    B('🧰 الأدوات', 'gah_tools_' + chatId), B('ℹ️ بيانات القروب', 'gah_info_' + chatId),
    B('🏛 الإدارة الاحترافية', 'gpc_home_' + chatId)]);
  rows.push(nav(chatId, 'enf'));
  return send(ctx, t, rows);
}
async function showAi(ctx, chatId, fresh) {
  const [s, title] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId)]);
  const t = head(title, s, 'التحليل الذكي') + '\n🤖 ملخّص ذكي لنشاط الحماية والمخالفات الأخيرة بالذكاء الاصطناعي.';
  return send(ctx, t, [[B('🤖 حلّل الآن', 'gpx_aisummary_' + chatId)], [B('📈 إحصائيات الحماية', 'gpx_stats_' + chatId)], nav(chatId, 'ai')]);
}
const fmtTime = (d) => { const t = new Date(d); return isNaN(t) ? '' : t.toISOString().slice(5, 16).replace('T', ' '); };
async function snapsOf(chatId, n) { const S = D.gsc()._snap; return S ? S.snapList(chatId, n) : null; }
async function showSnap(ctx, chatId, fresh) {
  const [s, title, list] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId), snapsOf(chatId, 5).catch(() => null)]);
  let t = head(title, s, 'اللقطات والنسخ') + '\n';
  t += list === null ? '⚠️ ميزة اللقطات غير متاحة حالياً.' : list.length ? '<b>آخر اللقطات:</b>\n' + list.map(r => '• ' + esc(clip(r.label, 24)) + ' (' + fmtTime(r.created_at) + ')').join('\n') : 'لا توجد لقطات بعد.';
  const rows = grid([B('💾 حفظ لقطة الآن', 'gsc_snm_' + chatId), B('📂 اللقطات والاستعادة', 'gsc_snp_' + chatId),
    B('📋 نسخ لقروب آخر', 'gsc_cl_' + chatId), B('🔍 مقارنة قبل/بعد', cb('dfl', chatId))]);
  rows.push(nav(chatId, 'snap'));
  return send(ctx, t, rows);
}
async function showDiffList(ctx, chatId) {
  const list = await snapsOf(chatId, 6).catch(() => null);
  if (!list || !list.length) return send(ctx, '🔍 <b>المقارنة</b>\n\nلا توجد لقطات للمقارنة. احفظ لقطة أولاً.', [[B('💾 حفظ لقطة الآن', 'gsc_snm_' + chatId)], [B('◀️ رجوع', cb('snap', chatId))]]);
  const rows = list.map(r => [B('🔍 ' + clip(r.label, 18) + ' (' + fmtTime(r.created_at) + ')', cb('dfv', chatId, String(r.id)))]);
  rows.push([B('◀️ رجوع', cb('snap', chatId))]);
  return send(ctx, '🔍 <b>قارن اللقطة بالوضع الحالي</b>\nاختر لقطة لترى ما سيتغيّر لو استُعيدت:', rows);
}
function labelFor(group, key) {
  if (group === 'prot' && LBL[key]) return LBL[key];
  try { const L = D.gsc()._pure.LABELS, g = L && L[group]; if (g && typeof g === 'object' && g[key]) return g[key]; if (typeof g === 'string') return g; } catch (_) {}
  return key;
}
const fv = (v) => v === null || v === undefined ? '—' : v === true ? 'مفعّل' : v === false ? 'معطّل' : typeof v === 'object' ? clip(JSON.stringify(v), 28) : String(v);
async function showDiffView(ctx, chatId, id) {
  const G = D.gsc(), S = G._snap, snap = S && await S.snapGet(parseInt(id), chatId).catch(() => null);
  if (!snap || !G._pure.validSnap(snap.snap)) return send(ctx, '⚠️ اللقطة غير موجودة أو تالفة.', [[B('◀️ رجوع', cb('dfl', chatId))]]);
  const cur = G._pure.extractSnap(await G._io.readState(chatId, ctx.telegram, { fresh: true }));
  const diffs = D.st().diffSnapshots(cur, snap.snap);
  let t = '🔍 <b>قبل ← بعد</b> (لو استُعيدت «' + esc(clip(snap.label, 24)) + '»)\n━━━━━━━━━━━━━━━━━━\n';
  t += diffs.length ? diffs.slice(0, 15).map(d => '• ' + esc(labelFor(d.group, d.key)) + ': ' + esc(fv(d.from)) + ' ← <b>' + esc(fv(d.to)) + '</b>').join('\n') + (diffs.length > 15 ? '\n… و' + (diffs.length - 15) + ' أخرى' : '') : '✅ لا فرق: الوضع الحالي مطابق للّقطة.';
  const rows = diffs.length ? [[B('♻️ متابعة الاستعادة (بمعاينة)', 'gsc_snr_' + snap.id + '_' + chatId)]] : [];
  rows.push([B('◀️ رجوع', cb('dfl', chatId))]);
  return send(ctx, t, rows);
}
async function showEmg(ctx, chatId, note) {
  const [s, title, cfg] = await Promise.all([getState(ctx, chatId), titleOf(chatId), D.hub().cfgGet(chatId).catch(() => null)]);
  const on = !!(cfg && cfg.emergency);
  let t = head(title, s, 'الطوارئ') + '\n' + (on ? '🚨 <b>وضع الطوارئ مفعّل الآن.</b>' : '🚨 يقفل القروب فوراً ويُخطر المشرفين.\nتُحفظ لقطة تلقائية بإعداداتك قبل التنفيذ.');
  if (note) t += '\n\n' + esc(note);
  return send(ctx, t, [[on ? B('🔓 إنهاء الطوارئ', cb('emo', chatId)) : B('🚨 تفعيل الطوارئ الآن', cb('emx', chatId))], [B('🏠 المركز', cb('home', chatId))]]);
}
async function emgRun(ctx, chatId, on) {
  let note = '';
  if (on) {
    try {
      const G = D.gsc(), st = await G._io.readState(chatId, ctx.telegram, { fresh: true });
      await G._snap.snapSave(chatId, 'قبل الطوارئ', G._pure.extractSnap(st), uidOf(ctx));
      note = '💾 حُفظت لقطة تلقائية قبل التنفيذ.';
    } catch (e) { logw('emergency snapshot failed: ' + (e && e.message)); note = '⚠️ تعذّر حفظ اللقطة التلقائية؛ تابعتُ التفعيل.'; }
  }
  await D.hub().handleCallback(ctx, 'gah_' + (on ? 'emgon_' : 'emgoff_') + chatId);
  D.st().invalidate(chatId);
  return showEmg(ctx, chatId, note);
}
async function showStats(ctx, chatId) {
  return send(ctx, '📊 <b>الإحصائيات والسجل</b>\n━━━━━━━━━━━━━━━━━━\nسجل النشاط وإحصائيات الأعضاء والحماية في مكان واحد.',
    [[B('📋 السجل', 'gp_logs_' + chatId), B('📊 إحصائيات الأعضاء', 'grp_stats_' + chatId)], [B('📈 إحصائيات الحماية', 'gpx_stats_' + chatId)], [B('◀️ رجوع', 'gp_view_' + chatId)]]);
}
const SHOW = { home: showHome, diag: showDiag, wall: showWall, enf: showEnf, ai: showAi, snap: showSnap, emg: (c, i) => showEmg(c, i), stats: showStats };
const showTab = (ctx, chatId, tab, fresh) => SHOW[tab](ctx, chatId, fresh);

async function handleCallback(ctx, data) {
  const m = RE.exec(data || ''); if (!m) return false;
  const kind = m[1], arg = m[2] || '', chatId = m[3];
  if (!KINDS.has(kind)) return false;
  if (kind === 'rfh' && !TABS.includes(arg)) return false;
  if (kind === 'dfv' && !/^\d{1,12}$/.test(arg)) return false;
  if (!(await guard(ctx, chatId))) return true;
  ctx.answerCbQuery().catch(() => {});
  try {
    if (SHOW[kind]) return await showTab(ctx, chatId, kind);
    if (kind === 'rfh') return await showTab(ctx, chatId, arg, true);
    if (kind === 'dfl') return await showDiffList(ctx, chatId);
    if (kind === 'dfv') return await showDiffView(ctx, chatId, arg);
    return await emgRun(ctx, chatId, kind === 'emx');
  } catch (e) {
    logw(kind + ' failed: ' + (e && e.message));
    return send(ctx, '⚠️ تعذّر عرض هذه الشاشة. حاول لاحقاً.', [[B('🏠 المركز', cb('home', chatId))]]).catch(() => {});
  }
}

// ── توافق خلفي: الصفحات الرئيسية القديمة تُحوَّل لتبويبها (خاص + مشرف فقط، وإلا يعمل المعالج القديم) ──
const COMPAT_TAB = { gp_roles: 'enf', gpx_home: 'wall', gsc_home: 'diag' };
async function compat(ctx, data) {
  try {
    const m = /^(gp_roles|gpx_home|gsc_home)_(-?\d{5,20})$/.exec(data || '');
    if (!m || !ctx || !ctx.chat || ctx.chat.type !== 'private') return false;
    const a = D.auth();
    const ok = await a.isGroupAdmin(ctx, { chatId: m[2], userId: uidOf(ctx), bypass: a.BYPASS.OWNER }).catch(() => false);
    if (!ok) return false;
    ctx.answerCbQuery().catch(() => {});
    await showTab(ctx, m[2], COMPAT_TAB[m[1]]);
    return true;
  } catch (e) { logw('compat fallback: ' + (e && e.message)); return false; }
}

// ── بطاقة القروب: يستبدل أزرار الإدارة/الحماية/الأمان/السجل/الإحصائيات بزرّين ──
const OLD_BTN = /^(gp_roles_|gpx_home_|gsc_home_|gp_logs_|grp_stats_)/;
function patchRows(rows, chatId) {
  let removed = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const keep = rows[i].filter(b => !(b && OLD_BTN.test(String(b.callback_data || ''))));
    removed += rows[i].length - keep.length;
    if (keep.length) rows[i] = keep; else rows.splice(i, 1);
  }
  if (!removed) return rows;
  if (rows.length > 1 && rows[0].length === 1 && rows[1].length === 1) rows.splice(0, 2, [rows[0][0], rows[1][0]]);
  let at = rows.findIndex(r => r.some(b => /^gp_settings_/.test(String(b.callback_data || ''))));
  if (at < 0) at = rows.length;
  rows.splice(at, 0, [B('🛡 مركز التحكم والأمان', cb('home', chatId))], [B('📊 الإحصائيات والسجل', cb('stats', chatId))]);
  return rows;
}

module.exports = { handleCallback, compat, patchRows, showTab, TABS, KINDS, COMPAT_TAB, _setDeps: (o) => { for (const k of Object.keys(o)) { const v = o[k]; D[k] = typeof v === 'function' ? v : () => v; } } };
