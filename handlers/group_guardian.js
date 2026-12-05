'use strict';
/**
 * 🕵️ handlers/group_guardian.js — «الحارس والرادار» (بادئة ggd_)
 * 👁 حارس الإعدادات: خط أساسي للحماية والأقفال + تنبيه فوري عند أي انحراف + استرجاع بضغطة
 * 👑 مراقبة المشرفين والبوت: ترقية/إزالة/تعديل صلاحيات مشرف + فقدان البوت لصلاحياته (مع اسم الفاعل)
 * 🕵️ رادار الأعضاء الجدد: تقييم خطورة الحساب (اسم إعلاني/رابط/بلا صورة...) → تسجيل أو تنبيه أو طرد تلقائي
 * 📓 دفتر أحداث موحّد قابل للتصفية.
 * مستقل: جداول ggd_* خاصة به، ولا يعدّل أي جدول أو سلوك قائم. كل شيء معطّل افتراضياً حتى يفعّله المشرف.
 */
const crypto = require('crypto');
const { get, all, run } = require('../database/db');
const roles = require('./group_roles');
const logger = require('../utils/logger');
const { build: kbBuild, btn: B } = require('../utils/keyboard');
const { eos } = require('../utils/helpers');
const gdb = () => require('../database/group_pro_db');
const prot = () => require('./group_protection');

const H = { parse_mode: 'HTML', disable_web_page_preview: true };
const esc = (t) => String(t == null ? '' : t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const OWNER_ID = () => parseInt(process.env.OWNER_ID || '0') || 0;
const cut = (t, n) => Array.from(String(t || '')).slice(0, n).join('');
const TZ = 'Africa/Algiers';
function fmtT(d) {
  try {
    const o = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(d)).forEach((x) => { o[x.type] = x.value; });
    return o.day + '/' + o.month + ' ' + o.hour + ':' + o.minute;
  } catch (_) { return String(d); }
}
const nm = (u) => (u ? ([u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id || '')) : '');
const ment = (id, name) => '<a href="tg://user?id=' + id + '">' + esc(cut(name || id, 30)) + '</a>';

// ───────────── التخزين ─────────────
let _ready = null;
const ensure = () => _ready || (_ready = (async () => {
  await run("CREATE TABLE IF NOT EXISTS ggd_cfg(chat_id BIGINT PRIMARY KEY, guard_on BOOLEAN DEFAULT false, baseline TEXT, baseline_at TIMESTAMPTZ, last_hash TEXT, admin_watch BOOLEAN DEFAULT false, radar_mode TEXT DEFAULT 'off', radar_thr INT DEFAULT 60, updated_at TIMESTAMPTZ DEFAULT NOW())");
  await run('CREATE TABLE IF NOT EXISTS ggd_events(id SERIAL PRIMARY KEY, chat_id BIGINT NOT NULL, kind TEXT NOT NULL, actor_id BIGINT, actor_name TEXT DEFAULT \'\', target_id BIGINT, target_name TEXT DEFAULT \'\', details TEXT DEFAULT \'\', created_at TIMESTAMPTZ DEFAULT NOW())');
  await run('CREATE INDEX IF NOT EXISTS idx_ggd_events ON ggd_events(chat_id, created_at DESC)');
  await run('CREATE TABLE IF NOT EXISTS ggd_trust(chat_id BIGINT NOT NULL, user_id BIGINT NOT NULL, PRIMARY KEY(chat_id, user_id))');
})().catch((e) => { _ready = null; throw e; }));

const DEF = { guard_on: false, baseline: null, baseline_at: null, last_hash: null, admin_watch: false, radar_mode: 'off', radar_thr: 60 };
const CFG_KEYS = Object.keys(DEF);
const cc = new Map();
async function getCfg(chatId, fresh) {
  const k = String(chatId), c = cc.get(k);
  if (!fresh && c && Date.now() - c.t < 20000) return c.v;
  await ensure().catch(() => {});
  const row = await get('SELECT * FROM ggd_cfg WHERE chat_id=$1', [chatId]).catch(() => null);
  const v = { chat_id: chatId, ...DEF, ...(row || {}) };
  cc.set(k, { t: Date.now(), v });
  return v;
}
async function setCfg(chatId, f) {
  await ensure();
  const ks = Object.keys(f).filter((k) => CFG_KEYS.includes(k));
  if (!ks.length) return;
  await run('INSERT INTO ggd_cfg(chat_id,' + ks.join(',') + ') VALUES($1,' + ks.map((_, i) => '$' + (i + 2)).join(',') + ') ON CONFLICT(chat_id) DO UPDATE SET ' + ks.map((k, i) => k + '=$' + (i + 2)).join(',') + ', updated_at=NOW()', [chatId, ...ks.map((k) => f[k])]);
  cc.delete(String(chatId));
}
async function ev(chatId, kind, actor, target, details) {
  try {
    await ensure();
    await run('INSERT INTO ggd_events(chat_id,kind,actor_id,actor_name,target_id,target_name,details) VALUES($1,$2,$3,$4,$5,$6,$7)', [chatId, kind, (actor && actor.id) || null, nm(actor), (target && target.id) || null, nm(target), String(details || '').slice(0, 400)]);
  } catch (e) { logger.error('[GGD] ev: ' + e.message); }
}
async function isTrusted(chatId, uid) { await ensure().catch(() => {}); return !!(await get('SELECT 1 AS x FROM ggd_trust WHERE chat_id=$1 AND user_id=$2', [chatId, uid]).catch(() => null)); }
async function trust(chatId, uid) { await ensure(); await run('INSERT INTO ggd_trust(chat_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [chatId, uid]); }

// ───────────── صلاحيات ─────────────
async function allowed(ctx, chatId, perm) {
  if (ctx.isOwner) return true;
  try { const m = await ctx.telegram.getChatMember(chatId, ctx.from.id); if (['administrator', 'creator'].includes(m && m.status)) return true; } catch (_) {}
  return roles.hasPerm(ctx, chatId, ctx.from.id, perm);
}
async function isTop(ctx, chatId) {
  if (ctx.isOwner) return true;
  try { const m = await ctx.telegram.getChatMember(chatId, ctx.from.id); return !!m && m.status === 'creator'; } catch (_) { return false; }
}
const deny = (ctx, msg) => ctx.answerCbQuery(msg || '🚫 لا تملك هذه الصلاحية', { show_alert: true }).catch(() => {});
const TOP_ONLY = '🔒 هذا الإجراء لمنشئ القروب ومالك البوت فقط';

// ───────────── إشعارات (للمالك + منشئ القروب فقط، بحدّ أقصى 8/ساعة لكل قروب) ─────────────
const admCache = new Map();
async function creatorId(tg, chatId) {
  const k = String(chatId), c = admCache.get(k);
  if (c && Date.now() - c.t < 600000) return c.id;
  let id = null;
  try { const a = await tg.getChatAdministrators(chatId); const cr = (a || []).find((x) => x.status === 'creator'); id = cr ? cr.user.id : null; } catch (_) {}
  admCache.set(k, { t: Date.now(), id });
  return id;
}
async function topIds(tg, chatId) { const s = new Set(); if (OWNER_ID()) s.add(OWNER_ID()); const c = await creatorId(tg, chatId); if (c) s.add(c); return [...s]; }
const dmWin = new Map();
function dmOk(chatId) {
  const k = String(chatId), now = Date.now(), w = (dmWin.get(k) || []).filter((t) => now - t < 3600000);
  if (w.length >= 8) { dmWin.set(k, w); return false; }
  w.push(now); dmWin.set(k, w); return true;
}
async function titleOf(chatId) { const r = await get('SELECT title FROM group_chats WHERE chat_id=$1', [chatId]).catch(() => null); return (r && r.title) ? cut(r.title, 28) : String(chatId); }
async function notify(tg, chatId, text, rows) {
  if (!dmOk(chatId)) return 0;
  let n = 0;
  for (const id of await topIds(tg, chatId)) { try { await tg.sendMessage(id, text, { ...H, ...(rows ? kbBuild(rows) : {}) }); n++; } catch (_) {} }
  return n;
}

// ───────────── 👁 حارس الإعدادات ─────────────
const LBL = {
  anti_spam: '🚯 مكافحة السبام', anti_link: '🔗 مكافحة الروابط', anti_flood: '🌊 مكافحة الفلود', anti_duplicate: '🔁 مكافحة التكرار', anti_forward: '↪️ مكافحة التوجيه',
  anti_mention: '📛 مكافحة المنشن', anti_words: '🚷 الكلمات المحظورة', anti_caps: '🔠 مكافحة الكابس', anti_edit: '✏️ مكافحة التعديل', anti_bot: '🤖 مكافحة البوتات',
  anti_raid: '🌊 مكافحة الاقتحام', anti_short_link: '🔗 الروابط المختصرة', anti_invite: '📨 روابط الدعوة', anti_media: '🖼 الصور والفيديو', anti_file: '📁 الملفات',
  verify_enabled: '✅ التحقق من الأعضاء', verify_timeout: '⏱ مهلة التحقق', flood_limit: 'حد الفلود', flood_window: 'نافذة الفلود', mention_limit: 'حد المنشن',
  caps_percent: 'نسبة الكابس', caps_min_len: 'طول الكابس', max_msg_len: 'أقصى طول رسالة', dup_window_sec: 'نافذة التكرار', link_whitelist: '🔗 الروابط المسموحة',
  punish_ladder: '⚖️ سلّم العقوبات', violation_window_hours: 'نافذة المخالفات', log_enabled: '📋 السجلات',
};
const LOCKAR = { sticker: 'الملصقات', gif: 'المتحركة', link: 'الروابط', forward: 'التوجيه', photo: 'الصور', video: 'الفيديو', voice: 'الصوتيات', poll: 'الاستطلاعات', file: 'الملفات', chat: 'الدردشة', invite: 'الدعوة', pin: 'التثبيت', info: 'تعديل المعلومات' };
const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
function diffStates(a, b) {
  const out = [], sa = (a && a.s) || {}, sb = (b && b.s) || {};
  for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) if (!same(sa[k], sb[k])) out.push({ k, label: LBL[k] || k, from: sa[k], to: sb[k] });
  const la = (a && a.l) || {}, lb = (b && b.l) || {};
  for (const t of new Set([...Object.keys(la), ...Object.keys(lb)])) if (!!la[t] !== !!lb[t]) out.push({ k: 'lock_' + t, label: '🔒 قفل ' + (LOCKAR[t] || t), from: !!la[t], to: !!lb[t] });
  return out;
}
const vs = (v) => (v && typeof v === 'object' ? 'معدّل' : (v === undefined || v === null ? '—' : String(v)));
const fmtD = (d) => (typeof d.to === 'boolean' ? (d.to ? '🟢 تفعيل ' : '🔴 إيقاف ') + d.label : d.label + ': ' + vs(d.from) + ' ← ' + vs(d.to));
const hashOf = (x) => crypto.createHash('sha1').update(JSON.stringify(x)).digest('hex').slice(0, 12);
async function readState(chatId) { return { s: await gdb().getRawSettings(chatId), l: await gdb().getLocks(chatId) }; }
async function applyState(chatId, st) {
  if (st.s) await prot().updateSettings(chatId, st.s);
  if (st.l) { for (const t of gdb().LOCK_TYPES) if (t in st.l) await gdb().setLock(chatId, t, !!st.l[t]); prot().clearLocksCache(chatId); }
}
const parseBase = (c) => { try { const b = JSON.parse(c.baseline || 'null'); return b && b.s && b.l ? b : null; } catch (_) { return null; } };

async function guardTick(tg) {
  await ensure();
  const rows = await all('SELECT * FROM ggd_cfg WHERE guard_on=true AND baseline IS NOT NULL').catch(() => []);
  for (const r of rows) {
    try {
      const base = parseBase(r); if (!base) continue;
      const d = diffStates(base, await readState(r.chat_id));
      if (!d.length) { if (r.last_hash) await setCfg(r.chat_id, { last_hash: null }); continue; }
      const h = hashOf(d.map((x) => [x.k, x.to]));
      if (h === r.last_hash) continue;
      await setCfg(r.chat_id, { last_hash: h });
      await ev(r.chat_id, 'guard', null, null, 'انحراف عن الخط الأساسي: ' + d.slice(0, 6).map(fmtD).join(' | '));
      const t = '👁 <b>الحارس: تغيّر في إعدادات الحماية</b>\n' + esc(await titleOf(r.chat_id)) + '\n━━━━━━━━━━━━━━━\n' + d.slice(0, 10).map((x) => '• ' + esc(fmtD(x))).join('\n') + (d.length > 10 ? '\n… و' + (d.length - 10) + ' تغييرات أخرى' : '') + '\n\nإن كان التغيير مقصوداً اعتمده، وإلا استرجع الخط الأساسي.';
      await notify(tg, r.chat_id, t, [[B('↩️ استرجاع الخط الأساسي', 'ggd_grr_' + r.chat_id), B('✅ اعتماد الوضع الحالي', 'ggd_grb_' + r.chat_id)]]);
    } catch (e) { logger.error('[GGD] guard ' + r.chat_id + ': ' + e.message); }
  }
}

// ───────────── 👑 مراقبة المشرفين والبوت ─────────────
const RIGHTS = { can_delete_messages: 'حذف الرسائل', can_restrict_members: 'تقييد الأعضاء', can_promote_members: 'إضافة مشرفين', can_invite_users: 'دعوة الأعضاء', can_pin_messages: 'تثبيت الرسائل', can_change_info: 'تغيير المعلومات', can_manage_chat: 'إدارة القروب', can_manage_video_chats: 'المحادثات الصوتية', can_manage_topics: 'المواضيع' };
const BOT_NEED = ['can_delete_messages', 'can_restrict_members', 'can_invite_users', 'can_pin_messages'];
const isAdm = (s) => s === 'administrator' || s === 'creator';
const inGrp = (s) => ['member', 'restricted', 'administrator', 'creator'].includes(s);
function rightsDiff(o, n) {
  const out = [];
  for (const k of Object.keys(RIGHTS)) { const a = !!(o && o[k]), b = !!(n && n[k]); if (a !== b) out.push((b ? '➕ ' : '➖ ') + RIGHTS[k]); }
  return out;
}
let _botId = null;
async function botIdOf(ctx) { if (_botId) return _botId; _botId = (ctx.botInfo && ctx.botInfo.id) || ((await ctx.telegram.getMe()).id); return _botId; }

async function onAdminChange(tg, cm, botId) {
  const chatId = cm.chat.id, o = cm.old_chat_member, n = cm.new_chat_member, u = n.user, actor = cm.from || null;
  const was = isAdm(o.status), now = isAdm(n.status);
  if (!was && !now) return;
  let kind = null, det = '';
  if (!was && now) { kind = '👑 ترقية مشرف'; det = rightsDiff({}, n).join('، '); } else if (was && !now) kind = '⬇️ إزالة مشرف'; else { const d = rightsDiff(o, n); if (!d.length) return; kind = '🔧 تعديل صلاحيات مشرف'; det = d.join('، '); }
  const c = await getCfg(chatId); if (!c.admin_watch) return;
  const risky = now && n.can_promote_members && u.id !== botId;
  const text = kind + ' — ' + nm(u) + (actor ? ' (بواسطة ' + nm(actor) + ')' : '') + (det ? ': ' + det : '') + (risky ? ' ⚠️ يملك صلاحية إضافة مشرفين' : '');
  await ev(chatId, 'admin', actor, u, text);
  if (actor && (actor.id === botId || actor.id === OWNER_ID() || actor.id === await creatorId(tg, chatId))) return; // فعلها صاحب الصلاحية العليا — تُسجَّل فقط
  await notify(tg, chatId, (risky ? '⚠️ ' : '👑 ') + '<b>مراقبة المشرفين</b>\n' + esc(await titleOf(chatId)) + '\n━━━━━━━━━━━━━━━\n' + kind + ': ' + ment(u.id, nm(u)) + '\n' + (actor ? 'بواسطة: ' + ment(actor.id, nm(actor)) + '\n' : '') + (det ? esc(det) + '\n' : '') + (risky ? '\n⚠️ هذا المشرف يستطيع إضافة مشرفين آخرين.' : ''));
}
async function onBotChange(tg, mc) {
  const chat = mc.chat, o = mc.old_chat_member, n = mc.new_chat_member, actor = mc.from || null;
  if (!chat || !/group/.test(chat.type) || !o || !n) return;
  const chatId = chat.id;
  let msg = null;
  if (isAdm(o.status) && !isAdm(n.status) && inGrp(n.status)) msg = 'البوت لم يعد مشرفاً — معظم الحمايات ستتوقف';
  else if (isAdm(o.status) && isAdm(n.status)) { const lost = BOT_NEED.filter((k) => o[k] && !n[k]); if (lost.length) msg = 'فقد البوت صلاحيات: ' + lost.map((k) => RIGHTS[k]).join('، '); }
  else if (inGrp(o.status) && !inGrp(n.status)) msg = 'أُخرج البوت من القروب';
  if (!msg) return;
  const c = await getCfg(chatId); if (!c.admin_watch) return;
  await ev(chatId, 'bot', actor, null, msg + (actor ? ' (بواسطة ' + nm(actor) + ')' : ''));
  await notify(tg, chatId, '🤖⚠️ <b>تنبيه البوت</b>\n' + esc(await titleOf(chatId)) + '\n━━━━━━━━━━━━━━━\n' + esc(msg) + (actor ? '\nبواسطة: ' + ment(actor.id, nm(actor)) : ''));
}

// ───────────── 🕵️ رادار الأعضاء الجدد ─────────────
const URL_RE = /(t\.me|telegram\.me|https?:|www\.|\.(com|net|org|ru|xyz|info|top|club|site|online)\b|bit\.ly|@\w{4,})/i;
const AD_RE = /(forex|crypto|bitcoin|binance|usdt|casino|1xbet|\bvip\b|porn|\bsex\b|سكس|نيك|تعارف|ربح|اربح|استثمار|تداول|واتس|whatsapp|متابعين|عروض|بنات)/i;
function scoreUser(u, hasPhoto) {
  const full = [u.first_name, u.last_name].filter(Boolean).join(' '), un = u.username || '', reasons = [];
  let s = 0;
  const add = (p, r) => { s += p; reasons.push(r); };
  if (URL_RE.test(full)) add(40, 'الاسم يحوي رابطاً/نطاقاً/يوزراً');
  if (AD_RE.test(full + ' ' + un)) add(30, 'كلمات إعلانية في الاسم');
  if (hasPhoto === false) add(15, 'بلا صورة شخصية');
  if (!un) add(8, 'بلا يوزر');
  if (un && /\d{5,}$/.test(un)) add(8, 'يوزر مولَّد برقم طويل');
  if (Array.from(full).length > 35 || (full.match(/\p{Extended_Pictographic}/gu) || []).length >= 5) add(10, 'اسم طويل/زخرفة مفرطة');
  if (/[\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\u0E00-\u0E7F]/.test(full)) add(10, 'أحرف من أبجدية غير معتادة');
  if (full && /^[^\p{L}\p{N}]+$/u.test(full)) add(10, 'اسم رموز فقط');
  if (u.is_premium) { s -= 10; reasons.push('حساب Premium (−10)'); }
  return { score: Math.max(0, Math.min(100, s)), reasons };
}
const seen = new Map();
function dup(k) { const now = Date.now(); for (const [kk, t] of seen) if (now - t > 120000) seen.delete(kk); if (seen.has(k)) return true; seen.set(k, now); return false; }
const MODES = { off: '⚪ متوقف', alert: '🟠 تنبيه فقط', strict: '🔴 طرد تلقائي' };

async function onJoin(tg, chatId, user, actor, botId) {
  if (!user || user.is_bot || user.id === botId) return;
  if (dup(chatId + ':' + user.id)) return;
  const c = await getCfg(chatId); if (!c || c.radar_mode === 'off') return;
  if (await isTrusted(chatId, user.id)) return;
  if (actor && actor.id !== user.id) { try { const m = await tg.getChatMember(chatId, actor.id); if (isAdm(m && m.status)) return; } catch (_) {} } // أضافه مشرف
  let hasPhoto = null;
  try { const p = await tg.getUserProfilePhotos(user.id, 0, 1); hasPhoto = ((p && p.total_count) || 0) > 0; } catch (_) {}
  const r = scoreUser(user, hasPhoto), thr = c.radar_thr || 60;
  if (r.score < Math.min(35, thr - 1)) return;
  const high = r.score >= thr;
  await ev(chatId, 'radar', actor && actor.id !== user.id ? actor : null, user, (high ? '🔴 ' : '🟠 ') + r.score + '/100 — ' + r.reasons.join('، '));
  if (!high) return;
  let kicked = false;
  if (c.radar_mode === 'strict') { try { await tg.banChatMember(chatId, user.id, { until_date: Math.floor(Date.now() / 1000) + 60 }); kicked = true; } catch (_) {} }
  const t = '🕵️ <b>الرادار: عضو عالي الخطورة</b>\n' + esc(await titleOf(chatId)) + '\n━━━━━━━━━━━━━━━\n👤 ' + ment(user.id, nm(user)) + ' · <code>' + user.id + '</code>\n📊 الخطورة: <b>' + r.score + '/100</b>\n' + r.reasons.map((x) => '• ' + esc(x)).join('\n') + '\n\n' + (kicked ? '🚫 طُرد تلقائياً (يستطيع الانضمام مجدداً بعد دقيقة).' : (c.radar_mode === 'strict' ? '⚠️ تعذّر الطرد التلقائي (تحقق من صلاحيات البوت).' : '⚠️ لم يُتخذ إجراء — القرار لك.'));
  const rows = kicked ? [[B('✅ موثوق (اسمح له بالعودة)', 'ggd_rdy_' + user.id + '_' + chatId)]] : [[B('🚫 طرد الآن', 'ggd_rdk_' + user.id + '_' + chatId), B('✅ موثوق', 'ggd_rdy_' + user.id + '_' + chatId)]];
  await notify(tg, chatId, t, rows);
}

// ───────────── Middleware (لا يعيق أي معالج آخر) ─────────────
function middleware() {
  return async (ctx, next) => {
    try {
      const u = ctx.update;
      if (u && u.chat_member) {
        const cm = u.chat_member;
        if (cm.chat && /group/.test(cm.chat.type) && cm.old_chat_member && cm.new_chat_member && cm.new_chat_member.user) {
          botIdOf(ctx).then((botId) => {
            const o = cm.old_chat_member.status, n = cm.new_chat_member.status, user = cm.new_chat_member.user;
            if (user.id === botId) return null;
            if (!inGrp(o) && (n === 'member' || n === 'restricted')) return onJoin(ctx.telegram, cm.chat.id, user, cm.from, botId);
            return onAdminChange(ctx.telegram, cm, botId);
          }).catch((e) => logger.error('[GGD] chat_member: ' + e.message));
        }
      } else if (u && u.my_chat_member) {
        onBotChange(ctx.telegram, u.my_chat_member).catch((e) => logger.error('[GGD] my_chat_member: ' + e.message));
      } else if (ctx.message && ctx.message.new_chat_members && ctx.chat && /group/.test(ctx.chat.type)) {
        const m = ctx.message;
        botIdOf(ctx).then((botId) => Promise.all(m.new_chat_members.map((x) => onJoin(ctx.telegram, ctx.chat.id, x, m.from, botId)))).catch((e) => logger.error('[GGD] join: ' + e.message));
      }
    } catch (_) {}
    return next();
  };
}

let _timers = null;
function init(bot) {
  ensure().catch(() => {});
  if (_timers || !bot) return;
  const t1 = setInterval(() => { guardTick(bot.telegram).catch(() => {}); }, 180000);
  const t2 = setInterval(() => { run("DELETE FROM ggd_events WHERE created_at < NOW() - INTERVAL '60 days'").catch(() => {}); }, 86400000);
  [t1, t2].forEach((x) => x.unref && x.unref());
  _timers = [t1, t2];
}

// ───────────── الشاشات ─────────────
const KINDS = { all: ['guard', 'admin', 'bot', 'radar'], guard: ['guard'], admin: ['admin', 'bot'], radar: ['radar'] };
const KICON = { guard: '👁', admin: '👑', bot: '🤖', radar: '🕵️' };
const back = (chatId, to) => [B('◀️ رجوع', to || 'ggd_home_' + chatId)];

async function showHome(ctx, chatId) {
  const [c, title, cnt] = await Promise.all([getCfg(chatId, true), titleOf(chatId), all("SELECT kind, COUNT(*)::int AS n FROM ggd_events WHERE chat_id=$1 AND created_at > NOW() - INTERVAL '24 hours' GROUP BY kind", [chatId]).catch(() => [])]);
  const n = {}; (cnt || []).forEach((r) => { n[r.kind] = r.n; });
  const t = '🕵️ <b>الحارس والرادار</b> — ' + esc(title) + '\n━━━━━━━━━━━━━━━\n' +
    '👁 حارس الإعدادات: ' + (c.guard_on ? '🟢 يعمل' : '⚪ متوقف') + (n.guard ? ' · ⚠️ ' + n.guard + ' انحراف' : '') + '\n' +
    '👑 مراقبة المشرفين والبوت: ' + (c.admin_watch ? '🟢 تعمل' : '⚪ متوقفة') + ((n.admin || n.bot) ? ' · ' + ((n.admin || 0) + (n.bot || 0)) + ' حدث' : '') + '\n' +
    '🕵️ رادار الأعضاء: ' + MODES[c.radar_mode] + (c.radar_mode !== 'off' ? ' (حد ' + c.radar_thr + ')' : '') + (n.radar ? ' · ' + n.radar + ' مرصود' : '') + '\n\n' +
    '<i>الإشعارات تصل للمالك ومنشئ القروب فقط، بحدّ أقصى 8 في الساعة.</i>';
  return eos(ctx, t, { ...H, ...kbBuild([
    [B('👁 حارس الإعدادات', 'ggd_grd_' + chatId), B('👑 المشرفون والبوت', 'ggd_adm_' + chatId)],
    [B('🕵️ رادار الأعضاء', 'ggd_rdr_' + chatId), B('📓 دفتر الأحداث', 'ggd_evt_all_0_' + chatId)],
    [B('⚡ تفعيل الوضع الموصى', 'ggd_all_' + chatId)],
    [B('◀️ رجوع لمركز الأمان', 'gsc_home_' + chatId)],
  ]) });
}

async function showGuard(ctx, chatId) {
  const c = await getCfg(chatId, true), top = await isTop(ctx, chatId), base = parseBase(c);
  const d = base ? diffStates(base, await readState(chatId)) : [];
  let t = '👁 <b>حارس الإعدادات</b>\n━━━━━━━━━━━━━━━\nيحفظ «خطاً أساسياً» لإعدادات الحماية والأقفال، ويفحصها كل 3 دقائق؛ أي تغيير عنه يصلك فوراً مع زر استرجاع.\n\nالحالة: ' + (c.guard_on ? '🟢 يعمل' : '⚪ متوقف') + '\n';
  if (base && c.baseline_at) t += '📌 الخط الأساسي: ' + fmtT(c.baseline_at) + '\n';
  if (c.guard_on) t += d.length ? '\n⚠️ <b>' + d.length + ' انحراف حالياً:</b>\n' + d.slice(0, 8).map((x) => '• ' + esc(fmtD(x))).join('\n') + (d.length > 8 ? '\n…' : '') : '\n✅ لا انحراف — كل شيء مطابق.';
  if (!top) t += '\n\n' + TOP_ONLY + ' (للتفعيل والاعتماد والاسترجاع).';
  const rows = [];
  if (top) {
    rows.push([B(c.guard_on ? '🔴 إيقاف الحارس' : '🟢 تفعيل الحارس (يعتمد الوضع الحالي)', 'ggd_gon_' + chatId)]);
    if (c.guard_on) { rows.push([B('📌 اعتماد الوضع الحالي كخط أساسي', 'ggd_grb_' + chatId)]); if (d.length) rows.push([B('↩️ استرجاع الخط الأساسي (' + d.length + ')', 'ggd_grr_' + chatId)]); }
  }
  rows.push(back(chatId));
  return eos(ctx, t, { ...H, ...kbBuild(rows) });
}

async function showAdmins(ctx, chatId) {
  const c = await getCfg(chatId, true);
  let list = [];
  try { list = await ctx.telegram.getChatAdministrators(chatId); } catch (_) {}
  const lines = list.filter((a) => !a.user.is_bot).slice(0, 15).map((a) => {
    const ic = (a.can_delete_messages ? '🗑' : '') + (a.can_restrict_members ? '🚫' : '') + (a.can_pin_messages ? '📌' : '') + (a.can_change_info ? '✏️' : '');
    const warn = a.status !== 'creator' && a.can_promote_members ? ' ⚠️' : '';
    return (a.status === 'creator' ? '👑 ' : '🛡 ') + esc(cut(nm(a.user), 22)) + ' ' + ic + warn;
  });
  const t = '👑 <b>مراقبة المشرفين والبوت</b>\n━━━━━━━━━━━━━━━\nتنبّه المالك ومنشئ القروب فور: ترقية مشرف، إزالته، تعديل صلاحياته، أو فقدان البوت لصلاحياته (مع اسم الفاعل).\n\nالحالة: ' + (c.admin_watch ? '🟢 تعمل' : '⚪ متوقفة') + '\n\n<b>خريطة المشرفين الحالية:</b>\n' + (lines.length ? lines.join('\n') : '<i>تعذّر جلب القائمة</i>') + '\n\n<i>🗑 حذف · 🚫 تقييد · 📌 تثبيت · ✏️ معلومات · ⚠️ يستطيع إضافة مشرفين</i>';
  return eos(ctx, t, { ...H, ...kbBuild([[B(c.admin_watch ? '🔴 إيقاف المراقبة' : '🟢 تفعيل المراقبة', 'ggd_awt_' + chatId)], back(chatId)]) });
}

async function showRadar(ctx, chatId) {
  const c = await getCfg(chatId, true);
  const t = '🕵️ <b>رادار الأعضاء الجدد</b>\n━━━━━━━━━━━━━━━\nيقيّم خطورة كل حساب ينضم (0–100) من: رابط/يوزر في الاسم، كلمات إعلانية، بلا صورة، بلا يوزر، يوزر مولَّد، أبجدية غريبة، زخرفة مفرطة.\n\n⚪ متوقف · 🟠 تنبيه فقط (للعالي) · 🔴 طرد تلقائي للعالي (يستطيع العودة)\nالمتوسط (35+) يُسجَّل في الدفتر فقط.\n\nالوضع: <b>' + MODES[c.radar_mode] + '</b> · الحد العالي: <b>' + c.radar_thr + '</b>\n\n💡 لا تُطرد حسابات الطلبة الجدد بلا صورة فقط: الحد 60 يتطلب عادة رابطاً أو كلمات إعلانية.';
  const mk = (m) => B((c.radar_mode === m ? '✅ ' : '') + MODES[m], 'ggd_rdm_' + m + '_' + chatId);
  const th = [50, 60, 70, 80].map((x) => B((c.radar_thr === x ? '✅ ' : '') + x, 'ggd_rdt_' + x + '_' + chatId));
  return eos(ctx, t, { ...H, ...kbBuild([[mk('off'), mk('alert'), mk('strict')], th, [B('🧪 اختبار على حسابي', 'ggd_rdx_' + chatId)], back(chatId)]) });
}

async function showEvents(ctx, chatId, filter, off) {
  const f = KINDS[filter] ? filter : 'all', o = Math.max(0, parseInt(off) || 0);
  const rows = await all('SELECT kind, details, created_at FROM ggd_events WHERE chat_id=$1 AND kind = ANY($2::text[]) ORDER BY created_at DESC, id DESC LIMIT 9 OFFSET $3', [chatId, KINDS[f], o]).catch(() => []);
  const page = rows.slice(0, 8);
  let t = '📓 <b>دفتر الأحداث</b>\n━━━━━━━━━━━━━━━\n';
  t += page.length ? page.map((r) => (KICON[r.kind] || '•') + ' <code>' + fmtT(r.created_at) + '</code> ' + esc(cut(r.details, 150))).join('\n\n') : '<i>لا أحداث بعد.</i>';
  const fb = (k, l) => B((f === k ? '✅ ' : '') + l, 'ggd_evt_' + k + '_0_' + chatId);
  const nav = [];
  if (o > 0) nav.push(B('◀️ أحدث', 'ggd_evt_' + f + '_' + Math.max(0, o - 8) + '_' + chatId));
  if (rows.length > 8) nav.push(B('أقدم ▶️', 'ggd_evt_' + f + '_' + (o + 8) + '_' + chatId));
  const kb = [[fb('all', 'الكل'), fb('guard', '👁'), fb('admin', '👑'), fb('radar', '🕵️')]];
  if (nav.length) kb.push(nav);
  kb.push(back(chatId));
  return eos(ctx, t, { ...H, ...kbBuild(kb) });
}

// ───────────── معالج الأزرار ─────────────
async function handleCallback(ctx, data) {
  const m = String(data).match(/^ggd_([a-z]+)_(.+)$/);
  if (!m) return false;
  const kind = m[1], parts = m[2].split('_'), chatId = parts[parts.length - 1], a0 = parts[0];
  if (!/^-?\d+$/.test(chatId)) return false;
  if (!(await allowed(ctx, chatId, 'logs'))) return deny(ctx, '🚫 ليس لديك صلاحية إدارة هذا القروب');
  const need = async (p) => { if (await allowed(ctx, chatId, p)) return true; await deny(ctx); return false; };
  const toast = (t) => ctx.answerCbQuery(t).catch(() => {});
  switch (kind) {
    case 'home': return showHome(ctx, chatId);
    case 'grd': return showGuard(ctx, chatId);
    case 'adm': return showAdmins(ctx, chatId);
    case 'rdr': return showRadar(ctx, chatId);
    case 'evt': return showEvents(ctx, chatId, a0, parts[1]);
    case 'gon': {
      if (!(await isTop(ctx, chatId))) return deny(ctx, TOP_ONLY);
      const c = await getCfg(chatId, true);
      if (c.guard_on) { await setCfg(chatId, { guard_on: false, last_hash: null }); await ev(chatId, 'guard', ctx.from, null, 'أُوقف حارس الإعدادات'); toast('🔴 أُوقف الحارس'); }
      else { await setCfg(chatId, { guard_on: true, baseline: JSON.stringify(await readState(chatId)), baseline_at: new Date(), last_hash: null }); await ev(chatId, 'guard', ctx.from, null, 'فُعّل الحارس واعتُمد الوضع الحالي كخط أساسي'); toast('🟢 فُعّل الحارس'); }
      return showGuard(ctx, chatId);
    }
    case 'grb': {
      if (!(await isTop(ctx, chatId))) return deny(ctx, TOP_ONLY);
      await setCfg(chatId, { guard_on: true, baseline: JSON.stringify(await readState(chatId)), baseline_at: new Date(), last_hash: null });
      await ev(chatId, 'guard', ctx.from, null, 'اعتُمد الوضع الحالي كخط أساسي جديد'); toast('📌 اعتُمد الوضع الحالي');
      return showGuard(ctx, chatId);
    }
    case 'grr': {
      if (!(await isTop(ctx, chatId))) return deny(ctx, TOP_ONLY);
      const base = parseBase(await getCfg(chatId, true));
      if (!base) return deny(ctx, 'لا يوجد خط أساسي — فعّل الحارس أولاً');
      const n = diffStates(base, await readState(chatId)).length;
      await applyState(chatId, base); await setCfg(chatId, { last_hash: null });
      await ev(chatId, 'guard', ctx.from, null, 'استُرجع الخط الأساسي (' + n + ' تغيير)'); toast('↩️ استُرجع الخط الأساسي');
      return showGuard(ctx, chatId);
    }
    case 'awt': {
      if (!(await need('protection'))) return;
      const c = await getCfg(chatId, true); await setCfg(chatId, { admin_watch: !c.admin_watch });
      await ev(chatId, 'admin', ctx.from, null, 'مراقبة المشرفين: ' + (!c.admin_watch ? 'تفعيل' : 'إيقاف'));
      return showAdmins(ctx, chatId);
    }
    case 'rdm': {
      if (!(await need('protection'))) return;
      if (!MODES[a0]) return false;
      if (a0 === 'strict' && !(await isTop(ctx, chatId))) return deny(ctx, TOP_ONLY + ' (الطرد التلقائي)');
      await setCfg(chatId, { radar_mode: a0 }); await ev(chatId, 'radar', ctx.from, null, 'وضع الرادار: ' + MODES[a0]);
      return showRadar(ctx, chatId);
    }
    case 'rdt': {
      if (!(await need('protection'))) return;
      const v = parseInt(a0); if (![50, 60, 70, 80].includes(v)) return false;
      await setCfg(chatId, { radar_thr: v }); return showRadar(ctx, chatId);
    }
    case 'rdx': {
      let hp = null; try { const p = await ctx.telegram.getUserProfilePhotos(ctx.from.id, 0, 1); hp = ((p && p.total_count) || 0) > 0; } catch (_) {}
      const r = scoreUser(ctx.from, hp);
      return ctx.answerCbQuery(('🧪 حسابك: ' + r.score + '/100\n' + (r.reasons.join('، ') || 'لا مؤشرات خطورة')).slice(0, 190), { show_alert: true }).catch(() => {});
    }
    case 'all': {
      if (!(await need('protection'))) return;
      const c = await getCfg(chatId, true), top = await isTop(ctx, chatId), f = { admin_watch: true };
      if (c.radar_mode === 'off') f.radar_mode = 'alert';
      if (top && !c.guard_on) { f.guard_on = true; f.baseline = JSON.stringify(await readState(chatId)); f.baseline_at = new Date(); f.last_hash = null; }
      await setCfg(chatId, f); await ev(chatId, 'guard', ctx.from, null, 'فُعّل الوضع الموصى' + (top ? '' : ' (بدون الحارس: يتطلب منشئ القروب)'));
      toast(top ? '⚡ فُعّل الوضع الموصى' : '⚡ فُعّل (الحارس يتطلب منشئ القروب)');
      return showHome(ctx, chatId);
    }
    case 'rdk': {
      if (!(await need('ban'))) return;
      const uid = parseInt(a0); if (!uid) return false;
      try { await ctx.telegram.banChatMember(chatId, uid, { until_date: Math.floor(Date.now() / 1000) + 60 }); } catch (e) { return deny(ctx, '❌ تعذّر الطرد: ' + String(e.message).slice(0, 80)); }
      await ev(chatId, 'radar', ctx.from, { id: uid }, 'طرد يدوي من تنبيه الرادار');
      return eos(ctx, '✅ تم طرد <code>' + uid + '</code> من تنبيه الرادار.', { ...H, ...kbBuild([[B('📓 دفتر الأحداث', 'ggd_evt_radar_0_' + chatId)]]) });
    }
    case 'rdy': {
      if (!(await need('ban'))) return;
      const uid = parseInt(a0); if (!uid) return false;
      await trust(chatId, uid); await ev(chatId, 'radar', ctx.from, { id: uid }, 'إدراج ضمن الموثوقين (يُستثنى من الرادار)');
      return eos(ctx, '✅ <code>' + uid + '</code> موثوق الآن — لن يفحصه الرادار.', { ...H, ...kbBuild([[B('🕵️ الرادار', 'ggd_rdr_' + chatId)]]) });
    }
    default: return false;
  }
}

module.exports = { middleware, init, handleCallback, guardTick, _pure: { scoreUser, diffStates, rightsDiff, fmtT, fmtD, hashOf } };
