'use strict';
/**
 * 🛡 handlers/group_security_center.js — «مركز الأمان والحماية» (بادئة gsc_) — المدخل الموحّد
 * يجمع في زر واحد: 🔐 الأمان (فحص/قوالب/نسخ) + 👁 الحارس والرادار (ggd_) + 🏛 الإدارة الاحترافية (gpc_)
 * إضافات v2: تقرير موحّد، دليل مبسّط، شرح «لماذا؟» لكل فحص، اتجاه الدرجة، خطوة مقترحة.
 * 🔐 درجة أمان لكل قروب (0-100) + 🔍 تدقيق بإصلاح بنقرة + 🎛 قوالب أمان (متساهل/متوازن/صارم/حصار)
 * 💾 نسخ احتياطي واستعادة (تراجع فوري) + 📋 نسخ الإعدادات لقروب آخر + 🌐 لوحة أمان عامة للمالك + تعميم قالب.
 * لا يعدّل أي منطق حماية موجود؛ يقرأ ويكتب في نفس الإعدادات (group_protection / gax_cfg / gpc_cfg / gah_cfg).
 * كل الاعتمادات ثقيلة تُحمَّل كسولاً، والمنطق الصافي (_pure) قابل للاختبار بلا قاعدة بيانات ولا telegraf.
 */
const fs = require('fs'), path = require('path');
const H = { parse_mode: 'HTML', disable_web_page_preview: true };
const esc = (t) => String(t == null ? '' : t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const clip = (s, n) => Array.from(String(s == null ? '' : s)).slice(0, n).join('');
const TZ = 'Africa/Algiers';

const lz = {
  db: () => require('../database/db'),
  gdb: () => require('../database/group_pro_db'),
  prot: () => require('./group_protection'),
  hub: () => require('./group_admin_hub'),
  gax: () => require('./group_control'),
  gpc: () => require('./group_pro_center'),
  kb: () => require('../utils/keyboard'),
  helpers: () => require('../utils/helpers'),
  auth: () => require('../utils/group_auth'),
  logger: () => { try { return require('../utils/logger'); } catch (_) { return console; } },
};
const B = (t, d) => lz.kb().btn(t, d);
const kbBuild = (rows) => lz.kb().build(rows);
const eos = (ctx, text, extra) => lz.helpers().eos(ctx, text, extra);
const logErr = (m) => { try { lz.logger().error(m); } catch (_) {} };

// ═══════════════ ثوابت ═══════════════
const PERM_KEYS = ['can_send_messages', 'can_send_audios', 'can_send_documents', 'can_send_photos', 'can_send_videos',
  'can_send_video_notes', 'can_send_voice_notes', 'can_send_polls', 'can_send_other_messages', 'can_add_web_page_previews',
  'can_change_info', 'can_invite_users', 'can_pin_messages', 'can_manage_topics'];
const DEFAULT_LADDER = Object.freeze({ '1': 'warn', '2': 'warn', '3': 'mute_60', '4': 'mute_1440', '5': 'ban' });
const GAX_KEYS = ['slow_sec', 'quar_min', 'anti_bot', 'del_service'];
const GPC_KEYS = ['raid_on', 'raid_limit', 'raid_action'];
const GAX_DEF = { slow_sec: 0, quar_min: 0, anti_bot: false, del_service: false };
const GPC_DEF = { raid_on: false, raid_limit: 10, raid_action: 'alert' };
const SNAP_KEEP = 8;
const MANAGED_PERMS = ['can_change_info', 'can_pin_messages', 'can_send_polls'];
const CHAT_RE = /^-?\d{5,20}$/;

const LABELS = {
  prot: {
    anti_spam: 'منع السبام', anti_link: 'منع الروابط', anti_flood: 'منع الفلود', anti_forward: 'منع التحويل',
    anti_mention: 'منع المنشن الجماعي', anti_words: 'الكلمات المحظورة', anti_caps: 'منع الكابس',
    anti_duplicate: 'منع التكرار', anti_short_link: 'منع الروابط المختصرة', anti_invite: 'منع روابط الدعوة',
    anti_media: 'منع الوسائط', anti_file: 'منع الملفات', verify_enabled: 'التحقق من الأعضاء الجدد',
    verify_timeout: 'مهلة التحقق (د)', log_enabled: 'السجلات', punish_ladder: 'سلّم العقوبات',
    violation_window_hours: 'نافذة المخالفات (س)',
  },
  gax: { slow_sec: 'الوضع البطيء (ث)', quar_min: 'حجر الجدد (د)', anti_bot: 'منع إضافة البوتات', del_service: 'حذف رسائل الانضمام' },
  gpc: { raid_on: 'مكافحة الاقتحام', raid_limit: 'حد الاقتحام (عضو/دقيقة)', raid_action: 'إجراء الاقتحام' },
  maxWarns: 'حد التحذيرات',
  perms: { can_change_info: 'تعديل بيانات القروب للأعضاء', can_pin_messages: 'تثبيت الرسائل للأعضاء', can_send_polls: 'إرسال استطلاعات للأعضاء' },
};

// ═══════════════ المنطق الصافي ═══════════════
const pick = (o, ks) => { const r = {}; for (const k of ks) if (o && o[k] !== undefined) r[k] = o[k]; return r; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const asBool = (v) => v === true || v === 1 || v === 't' || v === 'true';

// st = { prot, gax, gpc, maxWarns, locks, tg|null }
// tg = { bot:{status,can_*}|null, perms|null, lockActive, admins:[]|null }
const CHECKS = [
  { key: 'bot', label: 'صلاحيات البوت', weight: 15, tg: true, fix: null, ev(st) {
    const b = st.tg && st.tg.bot; if (!st.tg) return null;
    if (!b || b.status !== 'administrator') return { s: 'bad', note: 'البوت ليس مشرفاً' };
    const miss = ['can_delete_messages', 'can_restrict_members', 'can_pin_messages', 'can_invite_users'].filter(k => b[k] !== true).length;
    return miss ? { s: 'warn', note: 'ينقصه ' + miss + ' صلاحية' } : { s: 'ok' };
  } },
  { key: 'verify', label: 'التحقق من الأعضاء الجدد', weight: 10, fix: 'verify', ev(st) {
    return st.prot.verify_enabled ? { s: 'ok' } : { s: 'bad' };
  } },
  { key: 'raid', label: 'مكافحة الاقتحام', weight: 10, fix: 'raid', ev(st) {
    return (asBool(st.gpc.raid_on) || st.prot.anti_raid) ? { s: 'ok' } : { s: 'bad' };
  } },
  { key: 'links', label: 'حماية الروابط', weight: 8, fix: 'links', ev(st) {
    const p = st.prot;
    if (p.anti_link || (p.anti_invite && p.anti_short_link)) return { s: 'ok' };
    return (p.anti_invite || p.anti_short_link) ? { s: 'warn', note: 'جزئية' } : { s: 'bad' };
  } },
  { key: 'flood', label: 'منع الفلود والسبام', weight: 8, fix: 'flood', ev(st) {
    const p = st.prot;
    if (p.anti_flood && p.anti_spam) return { s: 'ok' };
    return (p.anti_flood || p.anti_spam) ? { s: 'warn', note: 'جزئية' } : { s: 'bad' };
  } },
  { key: 'mention', label: 'منع المنشن الجماعي', weight: 4, fix: 'mention', ev(st) { return st.prot.anti_mention ? { s: 'ok' } : { s: 'bad' }; } },
  { key: 'ladder', label: 'سلّم العقوبات', weight: 6, fix: 'ladder', ev(st) {
    const l = st.prot.punish_ladder;
    if (!l || typeof l !== 'object') return { s: 'bad' };
    const vals = Object.values(l).map(String);
    const hard = vals.some(v => v === 'ban' || v === 'kick');
    if (vals.length >= 2 && hard) return { s: 'ok' };
    return vals.length ? { s: 'warn', note: hard ? 'قصير' : 'بلا حظر نهائي' } : { s: 'bad' };
  } },
  { key: 'warns', label: 'حد التحذيرات', weight: 5, fix: 'warns', ev(st) {
    const n = Number(st.maxWarns) || 3;
    return n >= 2 && n <= 5 ? { s: 'ok', note: String(n) } : { s: 'warn', note: String(n) };
  } },
  { key: 'quar', label: 'حجر الأعضاء الجدد', weight: 7, fix: 'quar', ev(st) { return Number(st.gax.quar_min) > 0 ? { s: 'ok', note: st.gax.quar_min + 'د' } : { s: 'bad' }; } },
  { key: 'antibot', label: 'منع إضافة البوتات', weight: 5, fix: 'antibot', ev(st) { return (asBool(st.gax.anti_bot) || st.prot.anti_bot) ? { s: 'ok' } : { s: 'bad' }; } },
  { key: 'svc', label: 'حذف رسائل الانضمام', weight: 3, fix: 'svc', ev(st) { return asBool(st.gax.del_service) ? { s: 'ok' } : { s: 'bad' }; } },
  { key: 'perms', label: 'صلاحيات الأعضاء الافتراضية', weight: 10, tg: true, fix: 'perms', ev(st) {
    if (!st.tg) return null;
    const p = st.tg.perms;
    if (!p) return { s: 'na', note: 'تعذّر القراءة' };
    if (st.tg.lockActive) return { s: 'na', note: 'القروب مقفل حالياً' };
    if (p.can_change_info || p.can_pin_messages) return { s: 'bad', note: 'الأعضاء يعدّلون/يثبّتون' };
    return p.can_send_polls ? { s: 'warn', note: 'الاستطلاعات مسموحة' } : { s: 'ok' };
  } },
  { key: 'admins', label: 'نظافة المشرفين', weight: 5, tg: true, fix: null, ev(st) {
    if (!st.tg) return null;
    const a = st.tg.admins; if (!Array.isArray(a)) return { s: 'na', note: 'تعذّر القراءة' };
    const n = a.filter(x => x && x.user && !x.user.is_bot && x.status !== 'creator' && x.can_promote_members).length;
    if (n <= 2) return { s: 'ok', note: n + ' يرقّون' };
    return n <= 4 ? { s: 'warn', note: n + ' مشرفين يرقّون' } : { s: 'bad', note: n + ' مشرفين يرقّون' };
  } },
  { key: 'log', label: 'تسجيل الأحداث', weight: 2, fix: 'log', ev(st) { return st.prot.log_enabled !== false ? { s: 'ok' } : { s: 'bad' }; } },
  { key: 'words', label: 'الكلمات المحظورة', weight: 2, fix: null, ev(st) { return st.prot.anti_words ? { s: 'ok' } : { s: 'bad' }; } },
];

function gradeOf(score) {
  if (score >= 85) return { icon: '🟢', label: 'قوي' };
  if (score >= 65) return { icon: '🟡', label: 'جيد' };
  if (score >= 40) return { icon: '🟠', label: 'متوسط' };
  return { icon: '🔴', label: 'ضعيف' };
}
const VAL = { ok: 1, warn: 0.5, bad: 0 };

function evaluate(st) {
  const items = []; let got = 0, tot = 0;
  for (const c of CHECKS) {
    let r = null;
    try { r = c.ev(st); } catch (_) { r = null; }
    if (!r) r = { s: 'na', note: 'يتطلب فحص تيليجرام' };
    items.push({ key: c.key, label: c.label, weight: c.weight, fix: c.fix, s: r.s, note: r.note || '' });
    if (r.s !== 'na') { tot += c.weight; got += c.weight * VAL[r.s]; }
  }
  const score = tot ? Math.round(100 * got / tot) : 0;
  return { score, grade: gradeOf(score), items, partial: !st.tg };
}
const ICON = { ok: '✅', warn: '⚠️', bad: '❌', na: '➖' };
const bar = (score, n = 10) => { const f = Math.round(Math.max(0, Math.min(100, score)) / 100 * n); return '▰'.repeat(f) + '▱'.repeat(n - f); };
const topIssues = (ev, n = 3) => ev.items.filter(i => i.s === 'bad' || i.s === 'warn')
  .sort((a, b) => b.weight * (1 - VAL[b.s]) - a.weight * (1 - VAL[a.s])).slice(0, n);

// ── الخطط: كائن { prot, gax, gpc, maxWarns, perms, locks } ──
const FIXES = {
  verify: { label: 'التحقق من الأعضاء', plan: (st) => ({ prot: { verify_enabled: true, verify_timeout: Number(st.prot.verify_timeout) || 5 } }), note: 'العضو الجديد يُقيَّد حتى يضغط زر التحقق، وإلا يُطرد بعد انتهاء المهلة.' },
  raid: { label: 'مكافحة الاقتحام', plan: () => ({ gpc: { raid_on: true, raid_limit: 10, raid_action: 'alert' } }), note: 'تنبيه المشرفين عند انضمام 10 أعضاء خلال دقيقة.' },
  links: { label: 'حماية الروابط', plan: () => ({ prot: { anti_invite: true, anti_short_link: true } }) },
  flood: { label: 'الفلود والسبام', plan: () => ({ prot: { anti_flood: true, anti_spam: true, anti_duplicate: true } }) },
  mention: { label: 'منع المنشن', plan: () => ({ prot: { anti_mention: true } }) },
  ladder: { label: 'سلّم العقوبات', plan: () => ({ prot: { punish_ladder: { ...DEFAULT_LADDER }, violation_window_hours: 24 } }) },
  warns: { label: 'حد التحذيرات', plan: () => ({ maxWarns: 3 }) },
  quar: { label: 'حجر الجدد', plan: () => ({ gax: { quar_min: 10 } }), note: 'العضو الجديد لا يكتب 10 دقائق بعد انضمامه.' },
  antibot: { label: 'منع البوتات', plan: () => ({ gax: { anti_bot: true } }) },
  svc: { label: 'رسائل الانضمام', plan: () => ({ gax: { del_service: true } }) },
  perms: { label: 'تقييد الصلاحيات', plan: () => ({ perms: { can_change_info: false, can_pin_messages: false, can_send_polls: false } }), note: 'يمنع الأعضاء من تعديل القروب والتثبيت والاستطلاعات (المشرفون غير متأثرين).' },
  log: { label: 'السجلات', plan: () => ({ prot: { log_enabled: true } }) },
};

const ON_KEYS = ['anti_spam', 'anti_flood', 'anti_duplicate', 'anti_link', 'anti_invite', 'anti_short_link', 'anti_forward', 'anti_mention', 'anti_caps', 'anti_media', 'anti_file', 'anti_words', 'verify_enabled'];
const profile = (on, extra) => { const o = {}; for (const k of ON_KEYS) o[k] = on.includes(k); return { ...o, log_enabled: true, ...extra }; };
const BAL = ['anti_spam', 'anti_flood', 'anti_duplicate', 'anti_invite', 'anti_short_link', 'anti_mention', 'verify_enabled'];
const STR = [...BAL, 'anti_link', 'anti_forward', 'anti_caps', 'anti_words'];
const SIE = [...STR, 'anti_media', 'anti_file'];
const PRESETS = {
  relaxed: { icon: '🌿', name: 'متساهل', desc: 'حماية أساسية بأقل تدخل: سبام وفلود وروابط الدعوة فقط.',
    plan: { prot: profile(['anti_spam', 'anti_flood', 'anti_invite'], { punish_ladder: { ...DEFAULT_LADDER } }), gax: { anti_bot: true, del_service: false, quar_min: 0, slow_sec: 0 }, gpc: { raid_on: true, raid_limit: 15, raid_action: 'alert' }, maxWarns: 4 } },
  balanced: { icon: '⚖️', name: 'متوازن', desc: 'الموصى به: تحقق من الجدد + حجر 5 د + روابط الدعوة والمختصرة + منع البوتات.',
    plan: { prot: profile(BAL, { verify_timeout: 10, punish_ladder: { ...DEFAULT_LADDER } }), gax: { anti_bot: true, del_service: true, quar_min: 5, slow_sec: 0 }, gpc: { raid_on: true, raid_limit: 10, raid_action: 'alert' }, maxWarns: 3, perms: { can_change_info: false, can_pin_messages: false } } },
  strict: { icon: '🔒', name: 'صارم', desc: 'يمنع كل الروابط والتحويل والكابس، حجر 15 د، قفل تلقائي عند الاقتحام، وعقوبات أسرع.',
    plan: { prot: profile(STR, { verify_timeout: 5, punish_ladder: { '1': 'warn', '2': 'mute_60', '3': 'mute_1440', '4': 'ban' } }), gax: { anti_bot: true, del_service: true, quar_min: 15, slow_sec: 0 }, gpc: { raid_on: true, raid_limit: 7, raid_action: 'lock' }, maxWarns: 3, perms: { can_change_info: false, can_pin_messages: false, can_send_polls: false } } },
  siege: { icon: '🚨', name: 'حصار (مؤقت)', desc: 'أقصى حماية وقت الهجوم: يمنع الوسائط والملفات، وضع بطيء 10ث، حجر ساعة. ارجع لـ«متوازن» بعد انتهاء الخطر.',
    plan: { prot: profile(SIE, { verify_timeout: 3, punish_ladder: { '1': 'mute_60', '2': 'ban' } }), gax: { anti_bot: true, del_service: true, quar_min: 60, slow_sec: 10 }, gpc: { raid_on: true, raid_limit: 5, raid_action: 'lock' }, maxWarns: 2, perms: { can_change_info: false, can_pin_messages: false, can_send_polls: false } } },
};

function mergePlans(...ps) {
  const out = {};
  for (const p of ps) {
    if (!p) continue;
    for (const k of ['prot', 'gax', 'gpc', 'perms', 'locks']) if (p[k]) out[k] = { ...(out[k] || {}), ...p[k] };
    if (p.maxWarns !== undefined) out.maxWarns = p.maxWarns;
  }
  return out;
}
const dropPerms = (p) => { const o = { ...p }; delete o.perms; return o; };

// ── v2: شروح مبسّطة، اتجاه الدرجة، خطوة مقترحة ──
const WHY = {
  bot: 'البوت يجب أن يكون مشرفاً بصلاحيتي الحذف والتقييد، وبدونهما لا تعمل أي حماية.',
  verify: 'يطلب من العضو الجديد ضغط زر للتأكد أنه إنسان، فيمنع الحسابات الآلية.',
  raid: 'ينبّهك (أو يقفل القروب) عندما يدخل عدد كبير من الأعضاء بسرعة، وهي علامة هجوم.',
  links: 'يحذف روابط الدعوة والروابط المختصرة التي يستعملها المعلنون والمحتالون.',
  flood: 'يمنع من يرسل رسائل كثيرة أو مكررة بسرعة.',
  mention: 'يمنع الإشارة لعدد كبير من الأعضاء في رسالة واحدة.',
  ladder: 'يحدد ما يحدث عند تكرار المخالفة: تحذير ثم كتم ثم حظر.',
  warns: 'عدد التحذيرات قبل تطبيق العقوبة. الموصى به من 2 إلى 5.',
  quar: 'العضو الجديد لا يكتب لدقائق، فلا يستطيع الإضرار قبل أن تراه.',
  antibot: 'يمنع إضافة بوتات غريبة إلى القروب.',
  svc: 'يحذف رسائل «فلان انضم/غادر» لتبقى المحادثة نظيفة.',
  perms: 'يمنع الأعضاء العاديين من تعديل بيانات القروب وتثبيت الرسائل.',
  admins: 'كثرة المشرفين القادرين على ترقية غيرهم تزيد خطر الاختراق. الأفضل اثنان أو أقل.',
  log: 'يحفظ سجلاً بالإجراءات لتعرف من فعل ماذا.',
  words: 'يحذف الرسائل التي تحوي كلمات تحددها أنت من قائمة الكلمات المحظورة.',
};
const SPARK = '▁▂▃▄▅▆▇█';
const spark = (arr) => arr.map(v => SPARK[Math.min(7, Math.max(0, Math.floor(Number(v) / 12.5)))]).join('');
const RADAR = { off: '⚪ متوقف', alert: '🟠 تنبيه فقط', strict: '🔴 طرد تلقائي' };
function nextStep(ev, x) {
  const id = x.chatId, bot = ev.items.find(i => i.key === 'bot');
  if (x.emergency) return { text: '🚨 وضع الطوارئ مفعّل. أنهِه من الإدارة الاحترافية عند زوال الخطر.', btn: { t: '🏛 الإدارة الاحترافية', d: 'gpc_home_' + id } };
  if (bot && bot.s === 'bad') return { text: 'اجعل البوت مشرفاً بصلاحيتي الحذف والتقييد، فبدونهما لا تعمل الحماية.', btn: null };
  if (ev.score < 65) return { text: 'طبّق قالب «متوازن» للوصول إلى حماية جيدة بنقرتين.', btn: { t: '⚖️ معاينة قالب متوازن', d: 'gsc_pv_balanced_' + id } };
  const g = x.ggd;
  if (x.ggdAvail && g && !g.guard_on && !g.admin_watch && (g.radar_mode || 'off') === 'off') return { text: 'فعّل «الحارس والرادار» ليراقب تغيّر الإعدادات والمشرفين والحسابات المشبوهة.', btn: { t: '👁 افتح الحارس والرادار', d: 'ggd_home_' + id } };
  const fx = ev.items.filter(i => i.fix && (i.s === 'bad' || i.s === 'warn')).length;
  if (fx) return { text: 'أصلح ' + fx + ' ثغرة متبقية بنقرة واحدة.', btn: { t: '🔧 معاينة الإصلاح', d: 'gsc_fx_all_' + id } };
  return { text: '✅ كل شيء على ما يرام. راجع التقرير الموحّد من وقت لآخر.', btn: null };
}

function extractSnap(st) {
  return { v: 1, prot: { ...st.prot }, gax: pick({ ...GAX_DEF, ...st.gax }, GAX_KEYS), gpc: pick({ ...GPC_DEF, ...st.gpc }, GPC_KEYS), maxWarns: Number(st.maxWarns) || 3, locks: { ...(st.locks || {}) },
    ...(st.tg && st.tg.perms ? { perms: pick(st.tg.perms, MANAGED_PERMS) } : {}) };
}
function validSnap(s) {
  return !!s && typeof s === 'object' && s.v === 1 && s.prot && typeof s.prot === 'object' && !Array.isArray(s.prot)
    && s.gax && typeof s.gax === 'object' && s.gpc && typeof s.gpc === 'object' && Number.isFinite(Number(s.maxWarns));
}
function planFromSnap(s) {
  const gax = pick(s.gax, GAX_KEYS), gpc = pick(s.gpc, GPC_KEYS);
  if (gax.quar_min !== undefined) gax.quar_min = Math.max(0, parseInt(gax.quar_min) || 0);
  if (gax.slow_sec !== undefined) gax.slow_sec = Math.max(0, parseInt(gax.slow_sec) || 0);
  return { prot: { ...s.prot }, gax, gpc, maxWarns: Math.min(10, Math.max(2, parseInt(s.maxWarns) || 3)), ...(s.locks && Object.keys(s.locks).length ? { locks: { ...s.locks } } : {}),
    ...(s.perms && typeof s.perms === 'object' && Object.keys(pick(s.perms, MANAGED_PERMS)).length ? { perms: Object.fromEntries(Object.entries(pick(s.perms, MANAGED_PERMS)).map(([k, v]) => [k, !!v])) } : {}) };
}

function fmtVal(kind, key, v) {
  if (key === 'punish_ladder') return 'محدَّث';
  if (kind === 'perms') return v ? '🔓 مسموح' : '🔒 ممنوع';
  if (key === 'raid_action') return v === 'lock' ? 'قفل' : 'تنبيه';
  if (typeof v === 'boolean') return v ? '✅' : '⬜';
  if (kind === 'prot' && (key === 'verify_timeout' || key === 'violation_window_hours')) return String(v);
  if (typeof v === 'number') return v === 0 && /_(sec|min)$/.test(key) ? 'معطّل' : String(v);
  return String(v);
}
function curOf(st, kind, key) {
  if (kind === 'prot') return st.prot[key];
  if (kind === 'gax') return key in (st.gax || {}) ? st.gax[key] : GAX_DEF[key];
  if (kind === 'gpc') return key in (st.gpc || {}) ? st.gpc[key] : GPC_DEF[key];
  if (kind === 'perms') return st.tg && st.tg.perms ? !!st.tg.perms[key] : undefined;
  return undefined;
}
// يعيد [{label, from, to}] للتغييرات الفعلية فقط
function diffPlan(st, plan) {
  const out = [];
  for (const kind of ['prot', 'gax', 'gpc', 'perms']) {
    for (const [k, v] of Object.entries(plan[kind] || {})) {
      const cur = curOf(st, kind, k);
      const nv = (kind === 'gax' && /_(sec|min)$/.test(k)) ? Math.max(0, parseInt(v) || 0) : v;
      if (kind === 'perms' && cur === undefined) { out.push({ label: LABELS.perms[k] || k, from: '؟', to: fmtVal(kind, k, nv) }); continue; }
      const cv = (kind === 'gax' || kind === 'gpc') && typeof nv === 'boolean' ? asBool(cur) : cur;
      if (same(cv, nv)) continue;
      out.push({ label: (LABELS[kind] || {})[k] || k, from: fmtVal(kind, k, cv), to: fmtVal(kind, k, nv) });
    }
  }
  if (plan.maxWarns !== undefined && Number(st.maxWarns) !== Number(plan.maxWarns)) out.push({ label: LABELS.maxWarns, from: String(st.maxWarns), to: String(plan.maxWarns) });
  if (plan.locks) {
    const ch = Object.entries(plan.locks).filter(([k, v]) => !!(st.locks || {})[k] !== !!v).length;
    if (ch) out.push({ label: 'أقفال الوسائط', from: '—', to: ch + ' تغيير' });
  }
  return out;
}

// ═══════════════ الإدخال/الإخراج ═══════════════
const timeFmt = (d) => { try { return new Intl.DateTimeFormat('ar-DZ-u-nu-latn', { timeZone: TZ, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(d)); } catch (_) { return String(d); } };

let _snapReady = null;
const snapEnsure = () => _snapReady || (_snapReady = lz.db().run('CREATE TABLE IF NOT EXISTS gsc_snapshots(id SERIAL PRIMARY KEY, chat_id BIGINT NOT NULL, label TEXT, data TEXT NOT NULL, by_id BIGINT, created_at TIMESTAMPTZ DEFAULT NOW())').catch(e => { _snapReady = null; throw e; }));
async function snapSave(chatId, label, data, byId) {
  await snapEnsure();
  const r = await lz.db().get('INSERT INTO gsc_snapshots(chat_id,label,data,by_id) VALUES($1,$2,$3,$4) RETURNING id', [chatId, String(label).slice(0, 80), JSON.stringify(data), byId || null]);
  await lz.db().run('DELETE FROM gsc_snapshots WHERE chat_id=$1 AND id NOT IN (SELECT id FROM gsc_snapshots WHERE chat_id=$1 ORDER BY id DESC LIMIT ' + SNAP_KEEP + ')', [chatId]).catch(() => {});
  return r && r.id;
}
async function snapList(chatId, limit) { await snapEnsure(); return lz.db().all('SELECT id,label,created_at,data FROM gsc_snapshots WHERE chat_id=$1 ORDER BY id DESC LIMIT ' + (parseInt(limit) || 6), [chatId]); }
async function snapGet(id, chatId) {
  await snapEnsure();
  const r = await lz.db().get('SELECT id,label,created_at,data FROM gsc_snapshots WHERE id=$1 AND chat_id=$2', [id, chatId]);
  if (!r) return null;
  try { return { ...r, snap: JSON.parse(r.data) }; } catch (_) { return null; }
}

async function readGax(chatId, fresh) { const g = lz.gax(); if (g._cfg) return g._cfg(chatId, fresh); return (await lz.db().get('SELECT * FROM gax_cfg WHERE chat_id=$1', [chatId]).catch(() => null)) || { ...GAX_DEF }; }
async function readGpc(chatId, fresh) { const g = lz.gpc(); if (g._cfg) return g._cfg(chatId, fresh); return (await lz.db().get('SELECT * FROM gpc_cfg WHERE chat_id=$1', [chatId]).catch(() => null)) || { ...GPC_DEF }; }
async function upsertCfg(table, chatId, f) {
  const ks = Object.keys(f); if (!ks.length) return;
  await lz.db().run(`INSERT INTO ${table}(chat_id,${ks.join(',')}) VALUES($1,${ks.map((_, i) => '$' + (i + 2)).join(',')}) ON CONFLICT(chat_id) DO UPDATE SET ${ks.map((k, i) => k + '=$' + (i + 2)).join(',')}, updated_at=NOW()`, [chatId, ...ks.map(k => f[k])]);
}
async function writeGax(chatId, f) { const g = lz.gax(); if (g._setCfg) return g._setCfg(chatId, f); await readGax(chatId, true); return upsertCfg('gax_cfg', chatId, f); }
async function writeGpc(chatId, f) { const g = lz.gpc(); if (g._setCfg) return g._setCfg(chatId, f); await readGpc(chatId, true); return upsertCfg('gpc_cfg', chatId, f); }

const hasMod = (n) => { try { return fs.existsSync(path.join(__dirname, n + '.js')); } catch (_) { return false; } };
let _logReady = null;
const logEnsure = () => _logReady || (_logReady = lz.db().run('CREATE TABLE IF NOT EXISTS gsc_score_log(id SERIAL PRIMARY KEY, chat_id BIGINT NOT NULL, score INT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW())').catch(e => { _logReady = null; throw e; }));
async function trendOf(chatId, score) {
  try {
    await logEnsure(); const db = lz.db();
    const last = await db.get('SELECT created_at FROM gsc_score_log WHERE chat_id=$1 ORDER BY id DESC LIMIT 1', [chatId]);
    if (!last || Date.now() - new Date(last.created_at).getTime() > 6 * 3600e3) {
      await db.run('INSERT INTO gsc_score_log(chat_id,score) VALUES($1,$2)', [chatId, score]);
      await db.run('DELETE FROM gsc_score_log WHERE chat_id=$1 AND id NOT IN (SELECT id FROM gsc_score_log WHERE chat_id=$1 ORDER BY id DESC LIMIT 30)', [chatId]).catch(() => {});
    }
    const rows = await db.all('SELECT score FROM gsc_score_log WHERE chat_id=$1 ORDER BY id DESC LIMIT 7', [chatId]);
    const h = (rows || []).map(r => Number(r.score)).reverse();
    if (h.length) h[h.length - 1] = score;
    return h;
  } catch (_) { return []; }
}
async function readExtras(chatId) {
  const o = { ggdAvail: hasMod('group_guardian'), gpcAvail: hasMod('group_pro_center'), ggd: null, n: {}, emergency: false };
  const db = lz.db();
  if (o.ggdAvail) {
    o.ggd = (await db.get('SELECT * FROM ggd_cfg WHERE chat_id=$1', [chatId]).catch(() => null)) || { guard_on: false, admin_watch: false, radar_mode: 'off', radar_thr: 60 };
    const rows = await db.all("SELECT kind, COUNT(*)::int AS n FROM ggd_events WHERE chat_id=$1 AND created_at > NOW() - INTERVAL '24 hours' GROUP BY kind", [chatId]).catch(() => []);
    for (const r of rows || []) o.n[r.kind] = r.n;
  }
  try { const g = await lz.hub().cfgGet(chatId); o.emergency = !!(g && g.emergency); } catch (_) {}
  return o;
}
const raidTxt = (st) => asBool(st.gpc.raid_on) ? `🟢 ${st.gpc.raid_action === 'lock' ? 'قفل' : 'تنبيه'} عند ${st.gpc.raid_limit} عضو/دقيقة` : (st.prot.anti_raid ? '🟢 مفعّلة' : '⚪ متوقفة');
const deltaTxt = (h) => { if (h.length < 2) return ''; const d = h[h.length - 1] - h[h.length - 2]; return d > 0 ? ` ▲ +${d}` : d < 0 ? ` ▼ ${d}` : ' ثابتة'; };

let _me = null;
async function botIdOf(T) { if (!_me) _me = await T.getMe(); return _me.id; }
async function readTg(T, chatId) {
  const [chat, admins, bot] = await Promise.all([
    T.getChat(chatId).catch(() => null),
    T.getChatAdministrators(chatId).catch(() => null),
    botIdOf(T).then(id => T.getChatMember(chatId, id)).catch(() => null),
  ]);
  const perms = chat && chat.permissions ? chat.permissions : null;
  return { bot, perms, lockActive: !!(perms && perms.can_send_messages === false), admins, title: chat && chat.title };
}
async function readState(chatId, T, opts) {
  const withTg = !(opts && opts.tg === false) && !!T;
  const [prot, gax, gpc, maxWarns, locks, tg] = await Promise.all([
    lz.gdb().getRawSettings(chatId),
    readGax(chatId, !!(opts && opts.fresh)).catch(() => ({ ...GAX_DEF })),
    readGpc(chatId, !!(opts && opts.fresh)).catch(() => ({ ...GPC_DEF })),
    lz.hub().getMaxWarns(chatId).catch(() => 3),
    lz.gdb().getLocks(chatId).catch(() => ({})),
    withTg ? readTg(T, chatId) : Promise.resolve(null),
  ]);
  return { prot, gax: gax || { ...GAX_DEF }, gpc: gpc || { ...GPC_DEF }, maxWarns, locks, tg };
}

// يطبّق الخطة؛ يرجع { done:[], failed:[[label,err]], skipped:[] }
async function applyPlan(chatId, T, plan) {
  const rep = { done: [], failed: [], skipped: [] };
  const step = async (label, fn) => { try { await fn(); rep.done.push(label); } catch (e) { rep.failed.push([label, String((e && (e.description || e.message)) || e).slice(0, 120)]); } };
  if (plan.prot && Object.keys(plan.prot).length) await step('الحماية', () => lz.prot().updateSettings(chatId, plan.prot));
  if (plan.locks && Object.keys(plan.locks).length) await step('أقفال الوسائط', async () => { for (const [k, v] of Object.entries(plan.locks)) await lz.gdb().setLock(chatId, k, v); try { lz.prot().clearLocksCache(chatId); } catch (_) {} });
  if (plan.gax && Object.keys(plan.gax).length) await step('التحكم المتقدم', () => writeGax(chatId, plan.gax));
  if (plan.gpc && Object.keys(plan.gpc).length) await step('مكافحة الاقتحام', () => writeGpc(chatId, plan.gpc));
  if (plan.maxWarns !== undefined) await step('حد التحذيرات', () => lz.hub().cfgSet(chatId, { max_warns: plan.maxWarns }));
  if (plan.perms && Object.keys(plan.perms).length) {
    if (!T) rep.skipped.push('صلاحيات الأعضاء');
    else {
      try {
        const chat = await T.getChat(chatId); const cur = (chat && chat.permissions) || {};
        if (cur.can_send_messages === false) rep.skipped.push('صلاحيات الأعضاء (القروب مقفل حالياً)');
        else {
          const next = {}; for (const k of PERM_KEYS) if (cur[k] !== undefined) next[k] = !!cur[k];
          await T.setChatPermissions(chatId, { ...next, ...plan.perms }); rep.done.push('صلاحيات الأعضاء');
        }
      } catch (e) { rep.failed.push(['صلاحيات الأعضاء', String(e.description || e.message || e).slice(0, 120)]); }
    }
  }
  return rep;
}

const audit = (ctx, chatId, d) => { try { lz.gdb().addLog(chatId, 'settings', ctx.from.id, ctx.from.first_name || '', null, '', d).catch(() => {}); } catch (_) {} };
const uidOf = (ctx) => Number(ctx.uid || (ctx.from && ctx.from.id));
const isOwner = (ctx) => uidOf(ctx) === parseInt(process.env.OWNER_ID);
async function guard(ctx, chatId, fresh) {
  const a = lz.auth();
  const ok = await a.isGroupAdmin(ctx, { chatId, userId: uidOf(ctx), bypass: a.BYPASS.OWNER, ...(fresh ? { fresh: true } : {}) }).catch(() => false);
  if (!ok) await ctx.answerCbQuery('🚫 ليس لديك صلاحية إدارة هذا القروب', { show_alert: true }).catch(() => {});
  return ok;
}
async function ownerOnly(ctx) { if (isOwner(ctx)) return true; await ctx.answerCbQuery('🚫 هذا القسم لمالك البوت فقط', { show_alert: true }).catch(() => {}); return false; }
async function titleOf(chatId) { const r = await lz.db().get('SELECT title FROM group_chats WHERE chat_id=$1', [chatId]).catch(() => null); return (r && r.title) || ('قروب ' + chatId); }

function reportText(rep) {
  let t = '';
  if (rep.done.length) t += '✅ طُبّق: ' + rep.done.join('، ') + '\n';
  if (rep.skipped.length) t += '⏭ تُخطّي: ' + rep.skipped.map(esc).join('، ') + '\n';
  if (rep.failed.length) t += '❌ فشل: ' + rep.failed.map(f => esc(f[0]) + ' (' + esc(f[1]) + ')').join('، ') + '\n';
  return t || 'لا شيء للتطبيق.\n';
}
const nav = (chatId, back) => [...(back ? [B('◀️ رجوع', back)] : []), B('🛡 مركز الأمان', 'gsc_home_' + chatId)];
const lines = (arr, max) => arr.slice(0, max).map(d => `• ${esc(d.label)}: ${esc(d.from)} ← <b>${esc(d.to)}</b>`).join('\n') + (arr.length > max ? `\n… و${arr.length - max} أخرى` : '');

// ═══════════════ الشاشات ═══════════════
async function showHome(ctx, chatId) {
  const st = await readState(chatId, ctx.telegram, { fresh: true }), ev = evaluate(st);
  const [x, title0] = await Promise.all([readExtras(chatId), (st.tg && st.tg.title) ? Promise.resolve(st.tg.title) : titleOf(chatId)]);
  const hist = await trendOf(chatId, ev.score), ns = nextStep(ev, { ...x, chatId });
  const n24 = Object.values(x.n).reduce((a, b) => a + b, 0);
  let t = `🛡 <b>مركز الأمان والحماية</b>\n${esc(clip(title0, 30))}\n━━━━━━━━━━━━━━━━━━\n`;
  t += `🔐 درجة الأمان: <b>${ev.score}/100</b> ${ev.grade.icon} ${ev.grade.label}\n${bar(ev.score)}${hist.length >= 2 ? '  ' + spark(hist) + deltaTxt(hist) : ''}\n\n`;
  t += '📍 <b>الحالة الآن</b>\n';
  t += `• 🚨 مكافحة الاقتحام: ${raidTxt(st)}\n`;
  if (x.ggd) t += `• 👁 الحارس: ${x.ggd.guard_on ? '🟢 يعمل' : '⚪ متوقف'} · 🕵️ الرادار: ${RADAR[x.ggd.radar_mode] || RADAR.off}\n`;
  if (x.emergency) t += '• 🚨 <b>وضع الطوارئ مفعّل</b>\n';
  if (n24) t += `• 🔔 آخر 24 ساعة: ${n24} تنبيه من الحارس\n`;
  t += `\n💡 <b>الخطوة المقترحة:</b> ${esc(ns.text)}`;
  const rows = [];
  if (ns.btn) rows.push([B(ns.btn.t, ns.btn.d)]);
  rows.push([B('🔍 فحص وإصلاح', 'gsc_aud_' + chatId), B('🎛 قوالب جاهزة', 'gsc_pst_' + chatId)]);
  rows.push([B('💾 نسخ احتياطي', 'gsc_snp_' + chatId), B('📋 نسخ لقروب آخر', 'gsc_cl_' + chatId)]);
  const mid = [];
  if (x.ggdAvail) mid.push(B('👁 الحارس والرادار' + (n24 ? ` (${n24})` : ''), 'ggd_home_' + chatId));
  if (x.gpcAvail) mid.push(B('🏛 الإدارة الاحترافية', 'gpc_home_' + chatId));
  if (mid.length) rows.push(mid);
  rows.push([B('📊 التقرير الموحّد', 'gsc_rep_' + chatId), B('📖 الدليل', 'gsc_gd_' + chatId)]);
  if (isOwner(ctx)) rows.push([B('🌐 لوحة الأمان العامة', 'gsc_global')]);
  rows.push([B('🔄 تحديث', 'gsc_home_' + chatId), B('◀️ رجوع', 'gp_view_' + chatId)]);
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}

async function showReport(ctx, chatId) {
  const st = await readState(chatId, ctx.telegram, { fresh: true }), ev = evaluate(st), x = await readExtras(chatId);
  const hist = await trendOf(chatId, ev.score), title = (st.tg && st.tg.title) || await titleOf(chatId);
  const c = (k) => ev.items.filter(i => i.s === k).length;
  let t = `📊 <b>التقرير الموحّد</b>\n${esc(clip(title, 30))}\n━━━━━━━━━━━━━━━━━━\n`;
  t += `🔐 <b>الأمان:</b> ${ev.score}/100 ${ev.grade.icon}${hist.length >= 2 ? '  ' + spark(hist) + deltaTxt(hist) : ''}\n   ✅ ${c('ok')} سليم · ⚠️ ${c('warn')} جزئي · ❌ ${c('bad')} ناقص\n\n`;
  if (x.ggd) {
    t += '👁 <b>الحارس والرادار</b>\n';
    t += `• حارس الإعدادات: ${x.ggd.guard_on ? '🟢 يعمل' : '⚪ متوقف'}${x.n.guard ? ' · ' + x.n.guard + ' انحراف' : ''}\n`;
    t += `• مراقبة المشرفين والبوت: ${x.ggd.admin_watch ? '🟢 تعمل' : '⚪ متوقفة'}${(x.n.admin || x.n.bot) ? ' · ' + ((x.n.admin || 0) + (x.n.bot || 0)) + ' حدث' : ''}\n`;
    t += `• رادار الأعضاء: ${RADAR[x.ggd.radar_mode] || RADAR.off}${x.n.radar ? ' · ' + x.n.radar + ' مرصود' : ''}\n\n`;
  }
  t += '🏛 <b>الإدارة</b>\n';
  t += `• مكافحة الاقتحام: ${raidTxt(st)}\n`;
  t += `• حجر الجدد: ${Number(st.gax.quar_min) > 0 ? st.gax.quar_min + ' دقيقة' : '⚪ متوقف'}\n`;
  t += `• الوضع البطيء: ${Number(st.gax.slow_sec) > 0 ? st.gax.slow_sec + ' ثانية' : '⚪ متوقف'}\n`;
  t += `• حد التحذيرات: ${st.maxWarns}\n`;
  t += `• وضع الطوارئ: ${x.emergency ? '🔴 مفعّل' : '⚪ غير مفعّل'}\n`;
  t += '\n<i>التقرير يجمع الحالة من الأقسام الثلاثة دون تغيير أي إعداد.</i>';
  return eos(ctx, t, { ...H, ...kbBuild([[B('🔍 فحص وإصلاح', 'gsc_aud_' + chatId), B('🔄 تحديث', 'gsc_rep_' + chatId)], [B('◀️ مركز الأمان', 'gsc_home_' + chatId)]]) });
}

async function showGuide(ctx, chatId) {
  const t = '📖 <b>دليل مركز الأمان والحماية</b>\n━━━━━━━━━━━━━━━━━━\n' +
    '🔐 <b>الأمان</b>\n• <b>فحص وإصلاح:</b> يقيس أمان قروبك من 100 ويصلح الثغرات بنقرة.\n• <b>قوالب جاهزة:</b> إعداد كامل (متساهل · متوازن · صارم · حصار) مع معاينة قبل التطبيق.\n• <b>نسخ احتياطي:</b> يحفظ إعداداتك ويعيدها بنقرة، ويمكن نسخها إلى قروب آخر.\n\n' +
    '👁 <b>الحارس والرادار</b>\nيراقب تلقائياً: تغيّر إعدادات الحماية، ترقية المشرفين أو إزالتهم، والحسابات المشبوهة عند الانضمام، ويرسل لك تنبيهاً.\n\n' +
    '🏛 <b>الإدارة الاحترافية</b>\nأدوات الإدارة اليومية: الطوارئ، القفل والفتح، عقوبات الأعضاء، التواصل، التقارير والسجلات.\n\n' +
    '🧭 <b>ترتيب مقترح للبداية</b>\n1) طبّق قالب «متوازن».\n2) فعّل «الحارس والرادار».\n3) راجع الدرجة من «فحص وإصلاح».\n\n' +
    '↩️ كل تغيير تُحفظ قبله نسخة تلقائية، ويمكنك التراجع منها.';
  return eos(ctx, t, { ...H, ...kbBuild([[B('🔍 ما معنى كل فحص؟', 'gsc_why_' + chatId)], [B('◀️ مركز الأمان', 'gsc_home_' + chatId)]]) });
}

async function showWhy(ctx, chatId) {
  let t = '📖 <b>ما معنى كل فحص؟</b>\n━━━━━━━━━━━━━━━━━━\n';
  t += CHECKS.map(c => `<b>${esc(c.label)}</b> (${c.weight})\n${esc(WHY[c.key] || '')}`).join('\n\n');
  t += '\n\n<i>الرقم بين القوسين هو وزن الفحص من 100.</i>';
  return eos(ctx, t, { ...H, ...kbBuild([[B('🔍 فحص وإصلاح', 'gsc_aud_' + chatId)], [B('◀️ مركز الأمان', 'gsc_home_' + chatId)]]) });
}

async function showAudit(ctx, chatId) {
  const st = await readState(chatId, ctx.telegram, { fresh: true }), ev = evaluate(st);
  let t = `🔍 <b>التدقيق الأمني</b> — ${ev.score}/100 ${ev.grade.icon}\n━━━━━━━━━━━━━━━━━━\n`;
  t += ev.items.map(i => `${ICON[i.s]} ${esc(i.label)}${i.note ? ' <i>(' + esc(i.note) + ')</i>' : ''}`).join('\n');
  const fixable = ev.items.filter(i => i.fix && (i.s === 'bad' || i.s === 'warn'));
  const rows = [];
  for (let i = 0; i < fixable.length; i += 2) rows.push(fixable.slice(i, i + 2).map(f => B('🔧 ' + FIXES[f.fix].label, `gsc_fx_${f.fix}_${chatId}`)));
  if (fixable.length > 1) rows.push([B(`🔧 إصلاح الكل (${fixable.length})`, 'gsc_fx_all_' + chatId)]);
  if (!fixable.length) t += '\n\n✅ لا يوجد ما يمكن إصلاحه تلقائياً.';
  rows.push([B('📖 ما معنى كل فحص؟', 'gsc_why_' + chatId)]);
  rows.push(nav(chatId));
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}

function fixPlanFor(st, key) {
  if (key === 'all') {
    const ev = evaluate(st);
    const ks = ev.items.filter(i => i.fix && (i.s === 'bad' || i.s === 'warn')).map(i => i.fix);
    return { keys: ks, plan: mergePlans(...ks.map(k => FIXES[k].plan(st))) };
  }
  if (!FIXES[key]) return null;
  return { keys: [key], plan: FIXES[key].plan(st) };
}
async function previewFix(ctx, chatId, key) {
  const st = await readState(chatId, ctx.telegram, { fresh: true }), fp = fixPlanFor(st, key);
  if (!fp) return ctx.answerCbQuery('❌ إصلاح غير معروف', { show_alert: true }).catch(() => {});
  const d = diffPlan(st, fp.plan);
  let t = `🔧 <b>معاينة الإصلاح</b>\n━━━━━━━━━━━━━━━━━━\n`;
  t += d.length ? lines(d, 14) : '✅ مطبّق مسبقاً، لا تغييرات.';
  const whys = fp.keys.map(k => WHY[k]).filter(Boolean).slice(0, 4);
  if (whys.length) t += '\n\n❓ <b>لماذا؟</b>\n' + whys.map(esc).join('\n');
  const notes = fp.keys.map(k => FIXES[k].note).filter(Boolean);
  if (notes.length) t += '\n\nℹ️ ' + notes.map(esc).join('\nℹ️ ');
  if (d.length) t += '\n\n💾 تُحفظ نسخة تلقائية قبل التطبيق ويمكنك التراجع.';
  const rows = d.length ? [[B('✅ تطبيق', `gsc_fa_${key}_${chatId}`), B('❌ إلغاء', 'gsc_aud_' + chatId)]] : [nav(chatId, 'gsc_aud_' + chatId)];
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function commit(ctx, chatId, label, plan, st) {
  const sid = await snapSave(chatId, 'قبل: ' + label, extractSnap(st), uidOf(ctx)).catch(e => { logErr('[GSC] snap: ' + e.message); return null; });
  if (!sid) return { sid: null, rep: null };
  const rep = await applyPlan(chatId, ctx.telegram, plan);
  audit(ctx, chatId, '🛡 مركز الأمان: ' + label + ' (' + rep.done.length + ' ✔ / ' + rep.failed.length + ' ✖)');
  return { sid, rep };
}
async function applyFix(ctx, chatId, key) {
  const st = await readState(chatId, ctx.telegram, { fresh: true }), fp = fixPlanFor(st, key);
  if (!fp) return ctx.answerCbQuery('❌ إصلاح غير معروف', { show_alert: true }).catch(() => {});
  const label = key === 'all' ? 'إصلاح الكل' : 'إصلاح ' + FIXES[key].label;
  const { sid, rep } = await commit(ctx, chatId, label, fp.plan, st);
  if (!sid) return ctx.answerCbQuery('❌ تعذّر حفظ النسخة الاحتياطية، لم يُطبَّق شيء', { show_alert: true }).catch(() => {});
  const ev = evaluate(await readState(chatId, ctx.telegram, { fresh: true }));
  const rows = [[B('↩️ تراجع', `gsc_snx_${sid}_${chatId}`), B('🔍 التدقيق', 'gsc_aud_' + chatId)], nav(chatId)];
  return eos(ctx, `${rep.failed.length ? '⚠️' : '✅'} <b>${esc(label)}</b>\n━━━━━━━━━━━━━━━━━━\n${reportText(rep)}\n🔐 الدرجة الآن: <b>${ev.score}/100</b> ${ev.grade.icon}`, { ...H, ...kbBuild(rows) });
}

async function showPresets(ctx, chatId) {
  const st = await readState(chatId, ctx.telegram, { fresh: true });
  let t = '🎛 <b>قوالب الأمان</b>\n━━━━━━━━━━━━━━━━━━\n';
  const rows = [];
  for (const [k, p] of Object.entries(PRESETS)) {
    const d = diffPlan(st, p.plan);
    t += `${p.icon} <b>${p.name}</b> — ${esc(p.desc)}\n   ${d.length ? 'يغيّر ' + d.length + ' إعداد' : '✅ مطابق الآن'}\n`;
    rows.push([B(`${p.icon} ${p.name}`, `gsc_pv_${k}_${chatId}`)]);
  }
  t += '\n💾 قبل أي تطبيق تُحفظ نسخة تلقائية ويمكنك التراجع.';
  rows.push(nav(chatId));
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function previewPreset(ctx, chatId, key) {
  const p = PRESETS[key]; if (!p) return ctx.answerCbQuery('❌ قالب غير معروف', { show_alert: true }).catch(() => {});
  const st = await readState(chatId, ctx.telegram, { fresh: true }), d = diffPlan(st, p.plan);
  let t = `${p.icon} <b>قالب «${p.name}»</b>\n━━━━━━━━━━━━━━━━━━\n${esc(p.desc)}\n\n`;
  t += d.length ? `<b>التغييرات (${d.length}):</b>\n` + lines(d, 16) : '✅ إعدادات القروب مطابقة لهذا القالب مسبقاً.';
  if (p.plan.prot.verify_enabled) t += '\n\nℹ️ التحقق: العضو غير المتحقق يُطرد بعد ' + p.plan.prot.verify_timeout + ' د.';
  const rows = d.length ? [[B('✅ تطبيق القالب', `gsc_pa_${key}_${chatId}`), B('❌ إلغاء', 'gsc_pst_' + chatId)]] : [nav(chatId, 'gsc_pst_' + chatId)];
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function applyPreset(ctx, chatId, key) {
  const p = PRESETS[key]; if (!p) return ctx.answerCbQuery('❌ قالب غير معروف', { show_alert: true }).catch(() => {});
  const st = await readState(chatId, ctx.telegram, { fresh: true });
  const { sid, rep } = await commit(ctx, chatId, 'قالب ' + p.name, p.plan, st);
  if (!sid) return ctx.answerCbQuery('❌ تعذّر حفظ النسخة الاحتياطية، لم يُطبَّق شيء', { show_alert: true }).catch(() => {});
  const ev = evaluate(await readState(chatId, ctx.telegram, { fresh: true }));
  const rows = [[B('↩️ تراجع', `gsc_snx_${sid}_${chatId}`)], nav(chatId, 'gsc_pst_' + chatId)];
  return eos(ctx, `${rep.failed.length ? '⚠️' : '✅'} <b>طُبّق قالب «${p.name}»</b>\n━━━━━━━━━━━━━━━━━━\n${reportText(rep)}\n🔐 الدرجة الآن: <b>${ev.score}/100</b> ${ev.grade.icon}`, { ...H, ...kbBuild(rows) });
}

async function showSnaps(ctx, chatId) {
  const list = await snapList(chatId, 6);
  let t = '💾 <b>النسخ الاحتياطي</b>\n━━━━━━━━━━━━━━━━━━\n';
  t += list.length ? list.map((r, i) => `${i + 1}. ${esc(r.label)} · ${timeFmt(r.created_at)}`).join('\n') : '_لا نسخ بعد_';
  t += `\n\nتحفظ آخر ${SNAP_KEEP} نسخ. الاستعادة تعيد إعدادات الحماية والاقتحام والحجر وحد التحذيرات والأقفال وصلاحيات الأعضاء (تعديل/تثبيت/استطلاعات) إن كانت محفوظة بالنسخة.`;
  const rows = [[B('💾 احفظ نسخة الآن', 'gsc_snm_' + chatId)]];
  for (const r of list.slice(0, 5)) rows.push([B(`↩️ استعادة: ${clip(r.label, 18)} (${timeFmt(r.created_at)})`, `gsc_snr_${r.id}_${chatId}`)]);
  rows.push(nav(chatId));
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function saveSnapNow(ctx, chatId) {
  const st = await readState(chatId, ctx.telegram, { fresh: true });
  const id = await snapSave(chatId, 'نسخة يدوية', extractSnap(st), uidOf(ctx));
  if (!id) return ctx.answerCbQuery('❌ تعذّر الحفظ', { show_alert: true }).catch(() => {});
  audit(ctx, chatId, '💾 مركز الأمان: حفظ نسخة احتياطية #' + id);
  await ctx.answerCbQuery('✅ تم حفظ النسخة').catch(() => {});
  return showSnaps(ctx, chatId);
}
async function confirmRestore(ctx, chatId, id) {
  const row = await snapGet(id, chatId);
  if (!row || !validSnap(row.snap)) return ctx.answerCbQuery('❌ النسخة غير موجودة أو تالفة', { show_alert: true }).catch(() => {});
  const st = await readState(chatId, ctx.telegram, { fresh: true }), d = diffPlan(st, planFromSnap(row.snap));
  let t = `↩️ <b>استعادة نسخة</b>\n${esc(row.label)} · ${timeFmt(row.created_at)}\n━━━━━━━━━━━━━━━━━━\n`;
  t += d.length ? `<b>التغييرات (${d.length}):</b>\n` + lines(d, 16) : '✅ الإعدادات الحالية مطابقة لهذه النسخة.';
  const rows = d.length ? [[B('✅ استعادة', `gsc_snx_${id}_${chatId}`), B('❌ إلغاء', 'gsc_snp_' + chatId)]] : [nav(chatId, 'gsc_snp_' + chatId)];
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function doRestore(ctx, chatId, id) {
  const row = await snapGet(id, chatId);
  if (!row || !validSnap(row.snap)) return ctx.answerCbQuery('❌ النسخة غير موجودة أو تالفة', { show_alert: true }).catch(() => {});
  const st = await readState(chatId, ctx.telegram, { fresh: true });
  const sid = await snapSave(chatId, 'قبل الاستعادة #' + id, extractSnap(st), uidOf(ctx)).catch(() => null);
  if (!sid) return ctx.answerCbQuery('❌ تعذّر حفظ نسخة الأمان، لم يُطبَّق شيء', { show_alert: true }).catch(() => {});
  const rep = await applyPlan(chatId, ctx.telegram, planFromSnap(row.snap));
  audit(ctx, chatId, '↩️ مركز الأمان: استعادة النسخة #' + id);
  const rows = [[B('↩️ تراجع عن الاستعادة', `gsc_snx_${sid}_${chatId}`)], nav(chatId, 'gsc_snp_' + chatId)];
  return eos(ctx, `${rep.failed.length ? '⚠️' : '✅'} <b>تمت الاستعادة</b>\n━━━━━━━━━━━━━━━━━━\n${reportText(rep)}`, { ...H, ...kbBuild(rows) });
}

// ── نسخ الإعدادات إلى قروب آخر ──
async function pickTargets(ctx, srcId) {
  const gs = await lz.db().all('SELECT chat_id, title FROM group_chats WHERE is_active!=0 ORDER BY title').catch(() => []);
  const cand = gs.filter(g => String(g.chat_id) !== String(srcId)).slice(0, 30);
  if (isOwner(ctx)) return cand;
  const a = lz.auth();
  const oks = await Promise.all(cand.map(g => a.isGroupAdmin(ctx, { chatId: g.chat_id, userId: uidOf(ctx), bypass: a.BYPASS.OWNER }).catch(() => false)));
  return cand.filter((_, i) => oks[i]);
}
async function showClone(ctx, chatId) {
  const tg = await pickTargets(ctx, chatId);
  let t = '📋 <b>نسخ الإعدادات لقروب آخر</b>\n━━━━━━━━━━━━━━━━━━\nيُنسخ: الحماية، الاقتحام، الحجر، الوضع البطيء، حد التحذيرات، أقفال الوسائط.\nلا يُنسخ: الترحيب والقواعد والرتب.\n';
  const rows = [];
  if (!tg.length) t += '\n_لا توجد قروبات أخرى تديرها._';
  else { t += '\nاختر القروب الهدف:'; const bs = tg.map(g => B('👥 ' + clip(g.title || g.chat_id, 18), `gsc_clp_${g.chat_id}_${chatId}`)); for (let i = 0; i < bs.length; i += 2) rows.push(bs.slice(i, i + 2)); }
  rows.push(nav(chatId));
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function previewClone(ctx, tgt, src) {
  if (!(await guard(ctx, tgt))) return;
  const [sSt, tSt] = await Promise.all([readState(src, ctx.telegram, { tg: false, fresh: true }), readState(tgt, ctx.telegram, { tg: false, fresh: true })]);
  const plan = planFromSnap(extractSnap(sSt)), d = diffPlan(tSt, plan);
  let t = `📋 <b>نسخ الإعدادات</b>\nمن: ${esc(clip(await titleOf(src), 22))}\nإلى: ${esc(clip(await titleOf(tgt), 22))}\n━━━━━━━━━━━━━━━━━━\n`;
  t += d.length ? `<b>التغييرات في الهدف (${d.length}):</b>\n` + lines(d, 14) + '\n\n💾 تُحفظ نسخة تلقائية للهدف ويمكن التراجع.' : '✅ الهدف مطابق مسبقاً.';
  const rows = d.length ? [[B('✅ نسخ الآن', `gsc_clc_${tgt}_${src}`), B('❌ إلغاء', 'gsc_cl_' + src)]] : [nav(src, 'gsc_cl_' + src)];
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function doClone(ctx, tgt, src) {
  if (!(await guard(ctx, tgt, true))) return;
  const [sSt, tSt] = await Promise.all([readState(src, ctx.telegram, { tg: false, fresh: true }), readState(tgt, ctx.telegram, { tg: false, fresh: true })]);
  const sid = await snapSave(tgt, 'قبل النسخ من قروب آخر', extractSnap(tSt), uidOf(ctx)).catch(() => null);
  if (!sid) return ctx.answerCbQuery('❌ تعذّر حفظ نسخة الأمان، لم يُطبَّق شيء', { show_alert: true }).catch(() => {});
  const rep = await applyPlan(tgt, ctx.telegram, planFromSnap(extractSnap(sSt)));
  audit(ctx, tgt, '📋 مركز الأمان: نسخ إعدادات من القروب ' + src);
  const rows = [[B('↩️ تراجع', `gsc_snx_${sid}_${tgt}`)], nav(src, 'gsc_cl_' + src)];
  return eos(ctx, `${rep.failed.length ? '⚠️' : '✅'} <b>تم النسخ</b>\n━━━━━━━━━━━━━━━━━━\n${reportText(rep)}\nللتراجع افتح مركز أمان الهدف ← النسخ الاحتياطي.`, { ...H, ...kbBuild(rows) });
}

// ── لوحة الأمان العامة (مالك البوت) ──
async function activeGroups(limit) { return lz.db().all('SELECT chat_id, title FROM group_chats WHERE is_active!=0 ORDER BY title').then(r => r.slice(0, limit || 40)).catch(() => []); }
async function scoreAll(groups) {
  const out = [];
  for (let i = 0; i < groups.length; i += 8) {
    const part = await Promise.all(groups.slice(i, i + 8).map(async g => {
      try { return { g, ev: evaluate(await readState(g.chat_id, null, { tg: false })) }; } catch (_) { return null; }
    }));
    out.push(...part.filter(Boolean));
  }
  return out;
}
async function quickScore(chatId) {
  try { const ev = evaluate(await readState(chatId, null, { tg: false })); return { score: ev.score, grade: ev.grade }; } catch (_) { return null; }
}
async function showGlobal(ctx) {
  const res = (await scoreAll(await activeGroups(40))).sort((a, b) => a.ev.score - b.ev.score);
  let t = '🌐 <b>لوحة الأمان العامة</b>\n━━━━━━━━━━━━━━━━━━\n';
  const rows = [];
  if (!res.length) t += '_لا قروبات_';
  else {
    const avg = Math.round(res.reduce((s, r) => s + r.ev.score, 0) / res.length);
    t += `👥 ${res.length} قروب · المتوسط: <b>${avg}/100</b> ${gradeOf(avg).icon}\n\n<b>الأضعف أولاً:</b>\n`;
    t += res.slice(0, 12).map(r => `${r.ev.grade.icon} ${r.ev.score} · ${esc(clip(r.g.title || r.g.chat_id, 22))}`).join('\n');
    t += '\n\n<i>الدرجة من إعدادات البوت فقط؛ افتح القروب لفحص صلاحيات البوت والأعضاء.</i>';
    const bs = res.slice(0, 6).map(r => B(`${r.ev.grade.icon} ${r.ev.score} ${clip(r.g.title || r.g.chat_id, 12)}`, 'gsc_home_' + r.g.chat_id));
    for (let i = 0; i < bs.length; i += 2) rows.push(bs.slice(i, i + 2));
  }
  rows.push([B('🎛 تعميم قالب على كل القروبات', 'gsc_bk')]);
  rows.push([B('◀️ رجوع', 'gp_panel')]);
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function showBulkPick(ctx) {
  let t = '🎛 <b>تعميم قالب على كل القروبات</b>\n━━━━━━━━━━━━━━━━━━\n⚠️ يُطبَّق على كل القروبات النشطة (إعدادات البوت فقط، دون صلاحيات تيليجرام).\nتُحفظ نسخة تلقائية لكل قروب للتراجع من مركز أمانه.\n\n';
  const rows = [];
  for (const [k, p] of Object.entries(PRESETS)) { t += `${p.icon} <b>${p.name}</b> — ${esc(p.desc)}\n`; rows.push([B(`${p.icon} ${p.name}`, 'gsc_bkv_' + k)]); }
  rows.push([B('◀️ رجوع', 'gsc_global')]);
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}
async function confirmBulk(ctx, key) {
  const p = PRESETS[key]; if (!p) return ctx.answerCbQuery('❌ قالب غير معروف', { show_alert: true }).catch(() => {});
  const n = (await activeGroups(200)).length;
  const t = `🎛 <b>تعميم «${p.name}»</b>\n━━━━━━━━━━━━━━━━━━\nسيُطبَّق على <b>${n}</b> قروب.\n${esc(p.desc)}\n\nهل أنت متأكد؟`;
  return eos(ctx, t, { ...H, ...kbBuild([[B('✅ نعم، عمّم', 'gsc_bka_' + key), B('❌ إلغاء', 'gsc_bk')]]) });
}
async function doBulk(ctx, key) {
  const p = PRESETS[key]; if (!p) return ctx.answerCbQuery('❌ قالب غير معروف', { show_alert: true }).catch(() => {});
  await ctx.answerCbQuery('⏳ جارٍ التطبيق…').catch(() => {});
  const plan = dropPerms(p.plan), groups = await activeGroups(200);
  let ok = 0, bad = 0;
  for (const g of groups) {
    try {
      const st = await readState(g.chat_id, null, { tg: false, fresh: true });
      const sid = await snapSave(g.chat_id, 'قبل تعميم ' + p.name, extractSnap(st), uidOf(ctx)).catch(() => null);
      if (!sid) { bad++; continue; }
      const rep = await applyPlan(g.chat_id, null, plan);
      if (rep.failed.length) bad++; else ok++;
      audit(ctx, g.chat_id, '🎛 مركز الأمان: تعميم قالب ' + p.name);
    } catch (e) { bad++; logErr('[GSC] bulk ' + g.chat_id + ': ' + e.message); }
    await sleep(80);
  }
  return eos(ctx, `${bad ? '⚠️' : '✅'} <b>تم التعميم</b>\n━━━━━━━━━━━━━━━━━━\nقالب «${p.name}»: نجح <b>${ok}</b> · تعذّر <b>${bad}</b>\nللتراجع افتح مركز أمان القروب ← النسخ الاحتياطي.`, { ...H, ...kbBuild([[B('🌐 اللوحة العامة', 'gsc_global')]]) });
}

// ═══════════════ الموزّع ═══════════════
async function handleCallback(ctx, data) {
  const m = /^gsc_([a-z]+)(?:_(.+))?$/.exec(String(data || ''));
  if (!m) return false;
  const kind = m[1], parts = m[2] ? m[2].split('_') : [];
  const last = parts[parts.length - 1];
  try {
    if (kind === 'global') { if (!(await ownerOnly(ctx))) return; return await showGlobal(ctx); }
    if (kind === 'bk') { if (!(await ownerOnly(ctx))) return; return await showBulkPick(ctx); }
    if (kind === 'bkv' || kind === 'bka') {
      if (!(await ownerOnly(ctx))) return;
      return await (kind === 'bkv' ? confirmBulk : doBulk)(ctx, parts[0]);
    }
    if (kind === 'clp' || kind === 'clc') {
      if (parts.length !== 2 || !CHAT_RE.test(parts[0]) || !CHAT_RE.test(parts[1])) return false;
      if (!(await guard(ctx, parts[1], kind === 'clc'))) return;
      return await (kind === 'clp' ? previewClone : doClone)(ctx, parts[0], parts[1]);
    }
    if (!CHAT_RE.test(last || '')) return false;
    const chatId = last, write = ['fa', 'pa', 'snm', 'snx'].includes(kind);
    if (!(await guard(ctx, chatId, write))) return;
    switch (kind) {
      case 'home': return await showHome(ctx, chatId);
      case 'aud': return await showAudit(ctx, chatId);
      case 'rep': return await showReport(ctx, chatId);
      case 'gd': return await showGuide(ctx, chatId);
      case 'why': return await showWhy(ctx, chatId);
      case 'fx': return await previewFix(ctx, chatId, parts[0]);
      case 'fa': return await applyFix(ctx, chatId, parts[0]);
      case 'pst': return await showPresets(ctx, chatId);
      case 'pv': return await previewPreset(ctx, chatId, parts[0]);
      case 'pa': return await applyPreset(ctx, chatId, parts[0]);
      case 'snp': return await showSnaps(ctx, chatId);
      case 'snm': return await saveSnapNow(ctx, chatId);
      case 'snr': return /^\d+$/.test(parts[0]) ? await confirmRestore(ctx, chatId, parseInt(parts[0])) : false;
      case 'snx': return /^\d+$/.test(parts[0]) ? await doRestore(ctx, chatId, parseInt(parts[0])) : false;
      case 'cl': return await showClone(ctx, chatId);
      default: return false;
    }
  } catch (e) {
    logErr('[GSC] ' + kind + ': ' + (e && e.message));
    return ctx.answerCbQuery('❌ حدث خطأ، حاول مرة أخرى', { show_alert: true }).catch(() => {});
  }
}

module.exports = {
  handleCallback, showHome, quickScore,
  _pure: { WHY, spark, nextStep, CHECKS, FIXES, PRESETS, evaluate, gradeOf, diffPlan, mergePlans, extractSnap, validSnap, planFromSnap, fixPlanFor, topIssues, dropPerms, bar },
  _io: { applyPlan, readState },
};
module.exports._snap = { snapSave, snapList, snapGet }; // SECOPS-P1:exports
module.exports._pure.LABELS = LABELS;
