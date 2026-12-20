'use strict';
/* SECOPS-MANAGED:p4 */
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
  sh: () => require('../utils/sec_shadow'), un: () => require('../utils/sec_undo'), led: () => require('../utils/sec_ledger'),
  prot: () => require('./group_protection'), th: () => require('../utils/threat_graph'),
  rep: () => require('../utils/sec_reputation'), owner: () => String(process.env.OWNER_ID || '0'),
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
const KINDS = new Set([...TABS, 'rfh', 'dfl', 'dfv', 'emx', 'emo', 'shd', 'shn', 'shl', 'shs', 'shg', 'sha', 'shc', 'udl', 'udx', 'tl', 'thr', 'tho', 'thx', 'rep', 'repu']);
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
  if (String(uidOf(ctx)) === D.owner()) rows.push([B('🌐 لوحة المالك', 'gcc_glob')]);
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
    B('🎚 صلاحيات الأعضاء', 'gax_perm_' + chatId), B('🌙 القفل الليلي', 'gax_night_' + chatId),
    B('🐢 الوضع البطيء', 'gax_slow_' + chatId), B('🛡 حجر الجدد', 'gax_quar_' + chatId),
    B('🤖 حمايات إضافية', 'gax_prot_' + chatId), B('🚨 مكافحة الاقتحام', 'gpc_raid_' + chatId),
    B('👁 الحارس والرادار', 'ggd_home_' + chatId), B('🕶 وضع الظل (تجربة بلا إنفاذ)', cb('shd', chatId)), B('🌐 شبكة التهديدات', cb('thr', chatId))]);
  rows.push(nav(chatId, 'wall'));
  return send(ctx, t, rows);
}
async function showEnf(ctx, chatId, fresh) {
  const [s, title] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId)]);
  const w = s.items.find(i => i.key === 'warns'), a = s.items.find(i => i.key === 'admins');
  let t = head(title, s, 'الرتب والإنفاذ') + '\n⚠️ حد التحذيرات: <b>' + esc((w && w.note) || '—') + '</b>' + (a && a.note ? '\n👮 نظافة المشرفين: ' + esc(a.note) : '');
  const rows = grid([B('⚡ إجراء على عضو', 'gah_target_' + chatId), B('👥 لوحة الأعضاء', 'grp_main_' + chatId),
    B('🛡 المشرفون', 'gah_admins_' + chatId), B('🏷 صلاحيات المشرفين', 'gax_adm_' + chatId),
    B('🎭 الرتب المخصصة', 'gpx_roles_' + chatId), B('🚫 المحظورون', 'gah_bans_' + chatId),
    B('⚠️ المحذَّرون', 'gah_warns_' + chatId), B('⚙️ حد التحذيرات', 'gah_wcfg_' + chatId),
    B('🧰 أدوات جماعية', 'gah_tools_' + chatId), B('📣 إعلان', 'gah_ann_' + chatId),
    B('📊 استطلاع سريع', 'gpc_poll_' + chatId), B('🔗 روابط الدعوة', 'gah_inv_' + chatId),
    B('🗒 ملاحظات الإدارة', 'gpc_notes_' + chatId), B('📌 المثبّتات', 'gax_pin_' + chatId),
    B('✏️ بيانات القروب', 'gah_info_' + chatId), B('🚀 مزايا إضافية', 'gsx_home_' + chatId), B('🧾 سمعة الأعضاء', cb('rep', chatId))]);
  rows.push(nav(chatId, 'enf'));
  return send(ctx, t, rows);
}
async function showAi(ctx, chatId, fresh) {
  const [s, title] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId)]);
  const t = head(title, s, 'التحليل الذكي') + '\n🤖 ملخّص ذكي لنشاط الحماية والمخالفات الأخيرة بالذكاء الاصطناعي.';
  return send(ctx, t, [[B('🤖 حلّل الآن', 'gpx_aisummary_' + chatId)], nav(chatId, 'ai')]);
}
const fmtTime = (d) => { const t = new Date(d); return isNaN(t) ? '' : t.toISOString().slice(5, 16).replace('T', ' '); };
async function snapsOf(chatId, n) { const S = D.gsc()._snap; return S ? S.snapList(chatId, n) : null; }
async function showSnap(ctx, chatId, fresh) {
  const [s, title, list] = await Promise.all([getState(ctx, chatId, fresh), titleOf(chatId), snapsOf(chatId, 5).catch(() => null)]);
  let t = head(title, s, 'اللقطات والنسخ') + '\n';
  t += list === null ? '⚠️ ميزة اللقطات غير متاحة حالياً.' : list.length ? '<b>آخر اللقطات:</b>\n' + list.map(r => '• ' + esc(clip(r.label, 24)) + ' (' + fmtTime(r.created_at) + ')').join('\n') : 'لا توجد لقطات بعد.';
  const rows = grid([B('💾 حفظ لقطة الآن', 'gsc_snm_' + chatId), B('📂 اللقطات والاستعادة', 'gsc_snp_' + chatId),
    B('📋 نسخ لقروب آخر', 'gsc_cl_' + chatId), B('🔍 مقارنة قبل/بعد', cb('dfl', chatId)), B('⏪ تراجع آخر 10 دقائق', cb('udl', chatId))]);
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
    [[B('📋 السجل', 'gp_logs_' + chatId), B('📊 إحصائيات الأعضاء', 'grp_stats_' + chatId)],
      [B('📈 إحصائيات الحماية', 'gpx_stats_' + chatId), B('📈 نشاط القروب', 'gpc_act_' + chatId)],
      [B('📊 نشاط الإدارة', 'gah_stats_d7_' + chatId), B('📋 سجل الإدارة', 'gah_logs_a_0_' + chatId)],
      [B('📅 التقرير الدوري', 'gpc_digest_' + chatId), B('📤 تصدير السجل', 'gax_exp_' + chatId)], [B('📜 سجل الإجراءات الأمنية', cb('tl', chatId))], [B('◀️ رجوع', 'gp_view_' + chatId)]]);
}
// ═══════════════ المرحلة 2: وضع الظل + التراجع + السجل ═══════════════
const left = (d) => { const m = Math.max(0, Math.round((new Date(d).getTime() - Date.now()) / 60000)); return Math.floor(m / 60) + 'س ' + (m % 60) + 'د'; };
const back = (kind, chatId) => [B('◀️ رجوع', cb(kind, chatId))];
async function showShadow(ctx, chatId, note) {
  const list = await D.sh().list(chatId);
  let t = '🕶 <b>وضع الظل</b>\n━━━━━━━━━━━━━━━━━━\nيجرّب قاعدة <b>بلا حذف ولا كتم ولا طرد</b>؛ يُسجَّل فقط ما كان سيحدث. تنتهي تلقائياً وتعود كما كانت.\n\n';
  t += list.length ? list.slice(0, 6).map(x => '• <b>' + esc(x.rule.label) + '</b> — ' + x.hits + ' إجراء افتراضي — يتبقى ' + left(x.expires_at)).join('\n') : 'لا قواعد بالظل حالياً.';
  if (note) t += '\n\n' + esc(note);
  const rows = []; for (const x of list.slice(0, 6)) rows.push([B('✅ تفعيل فعلي: ' + clip(x.rule.label, 12), cb('sha', chatId, x.rule.code)), B('❌ إلغاء', cb('shc', chatId, x.rule.code))]);
  rows.push([B('➕ قاعدة حماية', cb('shn', chatId)), B('➕ قفل', cb('shl', chatId))], back('wall', chatId));
  return send(ctx, t, rows);
}
async function showShadowPick(ctx, chatId, kind) {
  const [st, list] = await Promise.all([D.sh().realState(chatId), D.sh().list(chatId)]), busy = new Set(list.map(x => x.rule.code));
  const opts = D.sh().RULES.filter(r => r.kind === kind && !busy.has(r.code) && !(kind === 'prot' ? st.settings[r.toggle] : st.locks[r.type]));
  if (!opts.length) return send(ctx, '🕶 لا توجد قواعد متاحة (كلها مفعّلة فعلياً أو بالظل).', [back('shd', chatId)]);
  const rows = grid(opts.map(r => B(r.label, cb('shs', chatId, r.code)))); rows.push(back('shd', chatId));
  return send(ctx, '🕶 اختر ' + (kind === 'prot' ? 'القاعدة' : 'القفل') + ' لتجربته بالظل:', rows);
}
async function showShadowDur(ctx, chatId, code) {
  const r = D.sh().BY_CODE[code]; if (!r) return false;
  return send(ctx, '🕶 <b>' + esc(r.label) + '</b>\nمدة التجربة؟ لن يُحذف شيء ولن يُعاقَب أحد.', [[B('⏱ 24 ساعة', cb('shg', chatId, code + '24')), B('⏱ 48 ساعة', cb('shg', chatId, code + '48'))], back('shd', chatId)]);
}
async function showUndoPreview(ctx, chatId) {
  const p = await D.un().plan(chatId, { minutes: 10, telegram: ctx.telegram });
  const I = { revert: '↩️', conflict: '⚠️', irreversible: '🚫' };
  let t = '⏪ <b>معاينة التراجع (آخر 10 دقائق)</b>\n━━━━━━━━━━━━━━━━━━\n';
  if (!p.items.length) t += 'لا إجراءات مسجَّلة في هذه النافذة.';
  else {
    t += '↩️ قابل للتراجع: <b>' + p.counts.revert + '</b> · ⚠️ تعارض: <b>' + p.counts.conflict + '</b> · 🚫 غير قابل: <b>' + p.counts.irreversible + '</b>\n\n';
    t += p.items.slice(0, 8).map(i => I[i.status] + ' ' + esc(i.type) + (i.target ? ' #' + i.target : '') + ' — ' + esc(i.status === 'revert' ? i.desc : i.reason)).join('\n') + (p.items.length > 8 ? '\n… و' + (p.items.length - 8) + ' أخرى' : '');
    t += '\n\n<i>معاينة فقط: لم يتغيّر شيء. ما لا يُعكس (حذف رسالة/طرد) لن يُستعاد.</i>';
  }
  const rows = p.counts.revert ? [[B('✅ نفّذ التراجع (' + p.counts.revert + ')', cb('udx', chatId))]] : [];
  rows.push(back('snap', chatId)); return send(ctx, t, rows);
}
async function runUndo(ctx, chatId) {
  const r = await D.un().execute(chatId, uidOf(ctx), { minutes: 10, telegram: ctx.telegram });
  D.st().invalidate(chatId);
  let t = '⏪ <b>نتيجة التراجع</b>\n━━━━━━━━━━━━━━━━━━\n✅ نُفِّذ: <b>' + r.applied.length + '</b>';
  if (r.failed.length) t += ' · ❌ فشل: <b>' + r.failed.length + '</b>'; if (r.raced.length) t += ' · ⏭ نُفِّذ سابقاً: <b>' + r.raced.length + '</b>';
  t += '\n⚠️ تعارض (تُخطّي): <b>' + r.counts.conflict + '</b> · 🚫 غير قابل: <b>' + r.counts.irreversible + '</b>';
  return send(ctx, t, [back('snap', chatId)]);
}
async function showTimeline(ctx, chatId) {
  const rows = await D.led().timeline(chatId, { hours: 24, limit: 15 }), M = { enforce: '⚡', shadow: '🕶', undo: '⏪' };
  const t = '📜 <b>سجل الإجراءات الأمنية (24س)</b>\n━━━━━━━━━━━━━━━━━━\n' + (rows.length ? rows.map(r => M[r.action_mode] + ' ' + fmtTime(r.created_at) + ' ' + esc(r.action_type) + (r.target_id ? ' #' + r.target_id : '') + (r.undone ? ' (مُتراجَع)' : '')).join('\n') : 'لا إجراءات مسجَّلة.');
  return send(ctx, t, [back('stats', chatId)]);
}
async function showThreat(ctx, chatId, note) {
  const st = await D.prot().getSettings(chatId), on = !!(st && st.threat_feed_enabled);
  const conf = await D.db().get("SELECT COUNT(*) AS c FROM sec_threat_entries WHERE status='confirmed'").catch(() => null);
  let t = '🌐 <b>شبكة التهديدات</b>\n━━━━━━━━━━━━━━━━━━\nتهديدات (مستخدمون/روابط/رسائل مموّهة) رُصدت آلياً في عدة قروبات مستقلة.\n\n' +
    'الحالة في قروبك: <b>' + (on ? '🟢 مفعّلة' : '⚪ مطفأة') + '</b>\nتهديدات مؤكَّدة في الشبكة: <b>' + ((conf && conf.c) || 0) + '</b>\n\n' +
    '<i>عند التفعيل: يُحذف المحتوى المؤكَّد ويُقيَّد المستخدم المؤكَّد مؤقتاً (لا حظر دائم). المشرفون والمالك مستثنون. تُرسل قروبك إشارات آلية فقط، ولا تُخزَّن نصوص رسائل.</i>';
  if (note) t += '\n\n' + esc(note);
  return send(ctx, t, [[on ? B('⛔ إيقاف الخلاصة', cb('thx', chatId)) : B('✅ تفعيل الخلاصة', cb('tho', chatId))], back('wall', chatId)]);
}
async function toggleThreat(ctx, chatId, on) {
  await D.prot().updateSettings(chatId, { threat_feed_enabled: on }); D.prot().clearSettingsCache(chatId);
  return showThreat(ctx, chatId, on ? '✅ فُعِّلت خلاصة التهديدات.' : '⛔ أُوقفت الخلاصة.');
}
async function showReputation(ctx, chatId) {
  const list = await D.rep().riskiest(chatId, 8);
  let t = '🧾 <b>سمعة الأعضاء</b>\n━━━━━━━━━━━━━━━━━━\nأكثر الأعضاء مخالفةً خلال 30 يوماً (الدرجة من 100؛ الأقل أخطر). للمشرف فقط ولا إنفاذ تلقائي.\n\n';
  t += list.length ? list.map(m => m.level.icon + ' ' + esc(clip(m.name, 18)) + ' — <b>' + m.score + '</b> · 7 أيام: ' + m.facts.v7 + ' · تحذيرات: ' + m.facts.warns).join('\n') : '✅ لا مخالفات مسجَّلة خلال 30 يوماً.';
  const rows = grid(list.map(m => B(m.level.icon + ' ' + clip(m.name, 14) + ' ' + m.score, cb('repu', chatId, m.user_id)))); rows.push(back('enf', chatId));
  return send(ctx, t, rows);
}
async function showMemberRep(ctx, chatId, uid) {
  const m = await D.rep().memberReport(chatId, uid);
  let t = '🧾 <b>' + esc(clip(m.name, 24)) + '</b>' + (m.username ? ' @' + esc(m.username) : '') + '\n━━━━━━━━━━━━━━━━━━\nالسمعة: <b>' + m.score + '/100</b> ' + m.level.icon + ' ' + m.level.label + '\n\n';
  t += m.reasons.length ? m.reasons.slice(0, 7).map(r => '• −' + r.penalty + ' ' + esc(r.text)).join('\n') : '✅ لا خصومات.';
  return send(ctx, t, [[B('🪪 بطاقة العضو والإجراءات', 'gah_user_' + uid + '_' + chatId)], back('rep', chatId)]);
}
const isOwnerCtx = (ctx) => String(uidOf(ctx)) === D.owner();
async function showGlobal(ctx) {
  const chats = await D.db().all('SELECT chat_id, title FROM group_chats ORDER BY joined_at DESC LIMIT 200'), st = [];
  for (let i = 0; i < chats.length; i += 6) await Promise.all(chats.slice(i, i + 6).map(async r => { try { st.push({ id: String(r.chat_id), title: r.title, s: await D.st().overviewState(String(r.chat_id)) }); } catch (_) {} }));
  st.sort((a, b) => a.s.score - b.s.score);
  const avg = st.length ? Math.round(st.reduce((x, y) => x + y.s.score, 0) / st.length) : 0, unv = st.filter(x => !x.s.verified).length;
  let t = '🌐 <b>لوحة المالك — الأمان الموحّد</b>\n━━━━━━━━━━━━━━━━━━\nالقروبات: <b>' + st.length + '</b> · المتوسط: <b>' + avg + '/100</b>' + (unv ? '\n➖ <i>' + unv + ' قروب غير متحقَّق منه (مسقوف بـ70): افتحه لتُقرأ صلاحياته فتظهر درجته الفعلية</i>' : '') + '\n\n<b>الأضعف:</b>\n';
  t += st.slice(0, 10).map(x => x.s.level.icon + ' ' + esc(clip(x.title || x.id, 22)) + ' — <b>' + x.s.score + '</b>' + (x.s.verified ? '' : ' ➖')).join('\n');
  const rows = grid(st.slice(0, 8).map(x => B(clip(x.title || x.id, 18) + ' ' + x.s.score, cb('home', x.id)))); rows.push([B('🔄 تحديث', 'gcc_glob'), B('◀️ رجوع', 'gp_panel')]);
  return send(ctx, t, rows);
}
async function openGlobal(ctx) {
  if (!isOwnerCtx(ctx)) { await ctx.answerCbQuery('🚫 للمالك فقط', { show_alert: true }).catch(() => {}); return true; }
  ctx.answerCbQuery().catch(() => {});
  try { return await showGlobal(ctx); } catch (e) { logw('glob failed: ' + (e && e.message)); return send(ctx, '⚠️ تعذّر عرض اللوحة. حاول لاحقاً.', [[B('◀️ رجوع', 'gp_panel')]]).catch(() => {}); }
}
async function shadowAct(ctx, kind, chatId, arg) {
  const S = D.sh();
  if (kind === 'shg') { const m = /^([a-z]+)(24|48)$/.exec(arg); if (!m || !S.BY_CODE[m[1]]) return false; const r = await S.start(chatId, m[1], +m[2], uidOf(ctx)); return showShadow(ctx, chatId, '🕶 بدأ الظل: ' + r.label + ' (' + m[2] + ' ساعة)'); }
  if (!S.BY_CODE[arg]) return false;
  if (kind === 'sha') { const r = await S.promote(chatId, arg); D.st().invalidate(chatId); return showShadow(ctx, chatId, '✅ فُعِّلت فعلياً: ' + r.label + ' (قابلة للتراجع من «تراجع آخر 10 دقائق»)'); }
  const r = await S.cancel(chatId, arg); return showShadow(ctx, chatId, '❌ أُلغي الظل: ' + r.label);
}

const SHOW = { home: showHome, diag: showDiag, wall: showWall, enf: showEnf, ai: showAi, snap: showSnap, emg: (c, i) => showEmg(c, i), stats: showStats };
// ── «أين جئت؟»: زرّ الرجوع في أي شاشة قديمة يعيدك للتبويب الذي فتحتَها منه ──
const ORIGIN = new Map(), ORIGIN_TTL = 2 * 3600 * 1000;
const okey = (ctx, chatId) => uidOf(ctx) + '_' + chatId;
function setOrigin(ctx, chatId, tab) { if (ORIGIN.size > 2000) ORIGIN.delete(ORIGIN.keys().next().value); ORIGIN.set(okey(ctx, chatId), { tab, at: Date.now() }); }
function originOf(ctx, chatId, dflt) { const o = ORIGIN.get(okey(ctx, chatId)); return o && o.tab !== 'home' && Date.now() - o.at < ORIGIN_TTL ? o.tab : dflt; }
const showTab = (ctx, chatId, tab, fresh) => { setOrigin(ctx, chatId, tab); return SHOW[tab](ctx, chatId, fresh); };

async function handleCallback(ctx, data) {
  if (data === 'gcc_glob') return openGlobal(ctx);
  const m = RE.exec(data || ''); if (!m) return false;
  const kind = m[1], arg = m[2] || '', chatId = m[3];
  if (!KINDS.has(kind)) return false;
  if (kind === 'rfh' && !TABS.includes(arg)) return false;
  if (kind === 'dfv' && !/^\d{1,12}$/.test(arg)) return false;
  if (kind === 'repu' && !/^\d{1,16}$/.test(arg)) return false;
  if (['shs', 'sha', 'shc'].includes(kind) && !/^[a-z]{2,10}$/.test(arg)) return false;
  if (kind === 'shg' && !/^[a-z]{2,10}(24|48)$/.test(arg)) return false;
  if (!(await guard(ctx, chatId))) return true;
  ctx.answerCbQuery().catch(() => {});
  try {
    if (SHOW[kind]) return await showTab(ctx, chatId, kind);
    if (kind === 'rfh') return await showTab(ctx, chatId, arg, true);
    if (kind === 'dfl') return await showDiffList(ctx, chatId);
    if (kind === 'dfv') return await showDiffView(ctx, chatId, arg);
    if (kind === 'shd') return await showShadow(ctx, chatId);
    if (kind === 'shn' || kind === 'shl') return await showShadowPick(ctx, chatId, kind === 'shn' ? 'prot' : 'lock');
    if (kind === 'shs') return (await showShadowDur(ctx, chatId, arg)) !== false ? undefined : false;
    if (kind === 'shg' || kind === 'sha' || kind === 'shc') return await shadowAct(ctx, kind, chatId, arg);
    if (kind === 'udl') return await showUndoPreview(ctx, chatId);
    if (kind === 'udx') return await runUndo(ctx, chatId);
    if (kind === 'tl') return await showTimeline(ctx, chatId);
    if (kind === 'rep') return await showReputation(ctx, chatId);
    if (kind === 'repu') return await showMemberRep(ctx, chatId, arg);
    if (kind === 'thr') return await showThreat(ctx, chatId);
    if (kind === 'tho' || kind === 'thx') return await toggleThreat(ctx, chatId, kind === 'tho');
    return await emgRun(ctx, chatId, kind === 'emx');
  } catch (e) {
    logw(kind + ' failed: ' + (e && e.message));
    return send(ctx, '⚠️ تعذّر عرض هذه الشاشة. حاول لاحقاً.', [[B('🏠 المركز', cb('home', chatId))]]).catch(() => {});
  }
}

// ── توافق خلفي: كل «صفحة رئيسية/قائمة قوائم» قديمة تُحوَّل إلى التبويب الذي جئتَ منه (خاص + مشرف فقط، وإلا يعمل المعالج القديم) ──
const COMPAT = { gp_roles: ['enf', false], gpx_home: ['wall', true], gsc_home: ['diag', true], gah_home: ['enf', true], gax_home: ['wall', true],
  gpc_home: ['enf', true], gpc_m_mem: ['enf', true], gpc_m_prot: ['wall', true], gpc_m_comm: ['enf', true], gpc_m_rep: ['stats', true], gpc_m_set: ['enf', true] };
const COMPAT_RE = /^(gp_roles|gpx_home|gsc_home|gah_home|gax_home|gpc_home|gpc_m_(?:mem|prot|comm|rep|set))_(-?\d{5,20})$/;
async function compat(ctx, data) {
  try {
    const m = COMPAT_RE.exec(data || '');
    if (!m || !ctx || !ctx.chat || ctx.chat.type !== 'private') return false;
    const a = D.auth();
    const ok = await a.isGroupAdmin(ctx, { chatId: m[2], userId: uidOf(ctx), bypass: a.BYPASS.OWNER }).catch(() => false);
    if (!ok) return false;
    const [dflt, aware] = COMPAT[m[1]];
    ctx.answerCbQuery().catch(() => {});
    await showTab(ctx, m[2], aware ? originOf(ctx, m[2], dflt) : dflt);
    return true;
  } catch (e) { logw('compat fallback: ' + (e && e.message)); return false; }
}
D.old = () => (m) => require('./' + m);
async function route(ctx, data, mod) {
  if (data === 'gsc_global' && ctx && ctx.chat && ctx.chat.type === 'private' && isOwnerCtx(ctx)) return openGlobal(ctx);
  if (await compat(ctx, data)) return; return D.old()(mod).handleCallback(ctx, data); }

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

module.exports = { handleCallback, compat, route, patchRows, showTab, TABS, KINDS, COMPAT, _setDeps: (o) => { for (const k of Object.keys(o)) { const v = o[k]; D[k] = typeof v === 'function' ? v : () => v; } } };
