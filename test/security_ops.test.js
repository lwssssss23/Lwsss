'use strict';
/* SECOPS-MANAGED:p1 */
// اختبارات «مركز التحكم والأمان» — بلا telegraf/express/pg/قاعدة بيانات (وحدات مزيّفة).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const S = require('../utils/sec_state');
const G = require('../handlers/group_security_center');
const CHAT = '-1001234567890';

const GOOD_TG = () => ({ bot: { status: 'administrator', can_delete_messages: true, can_restrict_members: true, can_pin_messages: true, can_invite_users: true }, perms: {}, lockActive: false, admins: [] });
const baseState = (over) => Object.assign({
  prot: { anti_spam: true, anti_link: true, anti_flood: true, anti_mention: true, anti_words: true, anti_bot: true, anti_raid: true, verify_enabled: true, log_enabled: true, punish_ladder: { 1: 'warn', 2: 'mute_60', 3: 'ban' } },
  gax: { quar_min: 10, anti_bot: true, del_service: true, slow_sec: 0 }, gpc: { raid_on: true, raid_limit: 10 }, maxWarns: 3, locks: {}, tg: GOOD_TG(),
}, over || {});
const withBot = (b) => baseState({ tg: Object.assign(GOOD_TG(), { bot: Object.assign({}, GOOD_TG().bot, b) }) });

// ───────── 1) المصدر الموحّد ─────────
test('الأوزان: مجموعها 100 ومفاتيحها = مفاتيح CHECKS', () => {
  assert.equal(Object.values(S.WEIGHTS).reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(Object.keys(S.WEIGHTS).sort(), G._pure.CHECKS.map(c => c.key).sort());
  assert.equal(S.PROTECTION_KEYS.length, 15);
});
test('التناقض القديم: 7/15 بلا قراءة تيليجرام لم يعد 100', () => {
  const r = S.computeUnified(baseState({ tg: null }));
  assert.equal(r.configuredProtections, 7); assert.equal(r.verified, false);
  assert.ok(r.score <= S.CAPS.UNVERIFIED); assert.equal(r.cap.reason, 'unverified');
});
test('حالة كاملة متحقَّق منها = 100 بلا سقف', () => {
  const r = S.computeUnified(baseState());
  assert.equal(r.score, 100); assert.equal(r.cap, null); assert.equal(r.verified, true);
});
test('سقوف صلاحيات البوت', () => {
  assert.equal(S.computeUnified(withBot({ status: 'member' })).score <= S.CAPS.BOT_NOT_ADMIN, true);
  const nd = S.computeUnified(withBot({ can_delete_messages: false })); assert.equal(nd.cap.reason, 'no_delete'); assert.ok(nd.score <= S.CAPS.NO_DELETE);
  const nr = S.computeUnified(withBot({ can_restrict_members: false })); assert.equal(nr.cap.reason, 'no_restrict'); assert.ok(nr.score <= S.CAPS.NO_RESTRICT);
  assert.ok(nd.rawScore > nd.score, 'الدرجة الخام أعلى من المسقوفة');
});
test('قفل القروب لا يخفض الدرجة (الأعضاء مقيَّدون أصلاً)', () => {
  const r = S.computeUnified(baseState({ tg: Object.assign(GOOD_TG(), { lockActive: true, perms: { can_send_messages: false } }) }));
  assert.equal(r.score, 100);
});
test('الفعّالة مقابل المضبوطة', () => {
  const r = S.computeUnified(withBot({ can_delete_messages: false }));
  assert.equal(r.configuredProtections, 7); assert.equal(r.effectiveKnown, true);
  assert.equal(r.protections.find(p => p.key === 'anti_spam').effective, false);
  assert.equal(r.protections.find(p => p.key === 'anti_bot').effective, true);
  assert.ok(r.activeProtections < r.configuredProtections);
});
test('الحتمية: نفس المدخلات تعطي نفس الأرقام', () => {
  const a = S.computeUnified(baseState()), b = S.computeUnified(baseState());
  delete a.at; delete b.at; assert.deepEqual(a, b);
});
test('الثغرات مرتّبة بالأثر والتوصيات تبدأ بسبب السقف', () => {
  const r = S.computeUnified(withBot({ can_delete_messages: false }));
  for (let i = 1; i < r.gaps.length; i++) assert.ok(r.gaps[i - 1].impact >= r.gaps[i].impact);
  assert.equal(r.recommendations[0].key, 'cap_no_delete');
});
test('الكاش: TTL، تحديث قسري بحد أدنى، إبطال، ودمج الطلبات المتزامنة', async () => {
  S._clear(); let n = 0, t = 1000; const deps = { now: () => t, readState: async () => { n++; return baseState(); } };
  await S.getUnifiedSecurityState(CHAT, null, { deps }); await S.getUnifiedSecurityState(CHAT, null, { deps }); assert.equal(n, 1);
  t += 5000; await S.getUnifiedSecurityState(CHAT, null, { deps, fresh: true }); assert.equal(n, 1, 'fresh قبل الحد الأدنى يرجع الكاش');
  t += 6000; await S.getUnifiedSecurityState(CHAT, null, { deps, fresh: true }); assert.equal(n, 2);
  t += S.CACHE_TTL_MS + 1; await S.getUnifiedSecurityState(CHAT, null, { deps }); assert.equal(n, 3);
  S.invalidate(CHAT); await S.getUnifiedSecurityState(CHAT, null, { deps }); assert.equal(n, 4);
  S._clear(); n = 0; await Promise.all([1, 2, 3].map(() => S.getUnifiedSecurityState(CHAT, null, { deps }))); assert.equal(n, 1);
});
test('headerText يرجع نصاً فارغاً عند الفشل ولا يرمي', async () => {
  S._clear(); assert.equal(await S.headerText(CHAT, null, { deps: { readState: async () => { throw new Error('x'); } } }), '');
});
test('diffSnapshots: المتغيّر فقط', () => {
  const d = S.diffSnapshots({ prot: { a: 1, b: 2 }, maxWarns: 3 }, { prot: { a: 1, b: 3, c: true }, maxWarns: 4 });
  assert.deepEqual(d.map(x => x.key).sort(), ['b', 'c', 'maxWarns']);
  assert.equal(d.find(x => x.key === 'c').from, null);
  assert.deepEqual(S.diffSnapshots({ prot: { a: 1 } }, { prot: { a: 1 } }), []);
});

// ───────── 2) الهجرة والنسخ الاحتياطي (ثابتة) ─────────
const M = require('../database/security_ops_db');
test('الهجرة إضافية فقط وبلا CASCADE وبقيود JSONB', () => {
  const st = M.buildStatements(), all = st.join('\n');
  for (const s of st) assert.match(s.trim(), /^(CREATE TABLE IF NOT EXISTS sec_|CREATE INDEX IF NOT EXISTS idx_sec_)/);
  assert.doesNotMatch(all, /\b(DROP|ALTER|DELETE|TRUNCATE|UPDATE)\b/i); assert.doesNotMatch(all, /ON DELETE CASCADE/i);
  assert.equal((all.match(/jsonb_typeof\(/g) || []).length, 3);
  assert.match(all, /action_mode IN \('enforce','shadow','undo'\)/); assert.match(all, /kind IN \('user','domain','text_hash'\)/);
  assert.match(all, /status IN \('watch','confirmed','dismissed'\)/); assert.match(all, /UNIQUE \(kind, fingerprint\)/);
  assert.equal((all.match(/REFERENCES (\w+)/g) || []).join(), 'REFERENCES sec_threat_entries');
  assert.equal((all.match(/WHERE /g) || []).length, 4, 'أربعة فهارس جزئية');
  for (const t of M.SEC_TABLES) assert.equal((all.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + t + ' '), 'g') || []).length, 1);
});
test('migrate تنفّذ كل العبارات عبر db.run', async () => {
  const ids = ['../database/db', '../utils/logger'].map(p => require.resolve(p)), saved = ids.map(i => require.cache[i]), ran = [];
  require.cache[ids[0]] = { id: ids[0], filename: ids[0], loaded: true, exports: { run: async (s) => { ran.push(s); } } };
  require.cache[ids[1]] = { id: ids[1], filename: ids[1], loaded: true, exports: { info() {}, error() {}, warn() {} } };
  try { await M.migrate(); } finally { ids.forEach((i, k) => { if (saved[k]) require.cache[i] = saved[k]; else delete require.cache[i]; }); }
  assert.equal(ran.length, M.buildStatements().length);
});
test('الإقلاع: الهجرة تُستدعى بعد campaign_manage ولا تُسقط البوت', () => {
  const s = read('index.js'), a = s.indexOf("campaign_manage_db').migrate()"), b = s.indexOf("security_ops_db').migrate()");
  assert.ok(a > 0 && b > a);
  assert.match(s.slice(b, b + 220), /\.catch\(\(e\) => logger\.error\('\[SecOpsDB\]/);
});
test('ALL_TABLES: الجداول الأربعة بالترتيب (الأب قبل الابن) بلا تكرار', () => {
  const blk = read('utils/backup_full.js').match(/const ALL_TABLES = \[([\s\S]*?)\n\];/)[1].replace(/\/\/.*$/gm, '');
  const names = [...blk.matchAll(/'([a-z0-9_]+)'/g)].map(m => m[1]);
  assert.equal(new Set(names).size, names.length);
  const pos = M.SEC_TABLES.map(t => names.indexOf(t)); assert.ok(pos.every(p => p >= 0)); assert.deepEqual([...pos].sort((x, y) => x - y), pos);
  for (const t of ['gah_cfg', 'gax_cfg', 'gpc_cfg', 'ggd_cfg', 'ggd_events', 'gsc_snapshots', 'gsc_score_log']) assert.ok(names.includes(t), t);
});
test('exportAll يُسقط الإشارات اليتيمة', async () => {
  const dbp = require.resolve('../database/db'), bp = require.resolve('../utils/backup_full'), saved = require.cache[dbp];
  const rows = { sec_threat_entries: [{ id: '1' }], sec_threat_sightings: [{ id: '1', threat_id: '1' }, { id: '2', threat_id: '99' }] };
  require.cache[dbp] = { id: dbp, filename: dbp, loaded: true, exports: { all: async (q) => rows[q.replace('SELECT * FROM ', '')] || [], run: async () => {}, getPg: () => null } };
  delete require.cache[bp];
  try { const out = await require('../utils/backup_full').exportAll(); assert.deepEqual(out.tables.sec_threat_sightings.map(r => r.id), ['1']); }
  finally { delete require.cache[bp]; if (saved) require.cache[dbp] = saved; else delete require.cache[dbp]; }
});

// ───────── 3) مركز التحكم ─────────
const C = require('../handlers/group_command_center');
let SEQ = 0;
function mkEnv(over) {
  const env = Object.assign({ admin: true, st: baseState(), cfg: { emergency: false }, snaps: [], order: [], snapFail: false, type: 'private' }, over || {});
  env.sent = []; env.alerts = [];
  env.ctx = { chat: { type: env.type }, from: { id: 1000 + (++SEQ) }, telegram: {}, answerCbQuery: async (t, o) => { env.alerts.push([t, o]); } };
  const gsc = { _pure: G._pure, _io: { readState: async () => env.st },
    _snap: { snapList: async () => env.snaps, snapGet: async (id) => env.snaps.find(s => s.id === id) || null,
      snapSave: async (c, l, d) => { env.order.push('snap'); if (env.snapFail) throw new Error('db'); } } };
  C._setDeps({ kb: { btn: (t, d) => ({ text: t, callback_data: d }), build: (rows) => ({ reply_markup: { inline_keyboard: rows } }) },
    helpers: { eos: async (c, text, extra) => { env.sent.push({ text, rows: (extra.reply_markup || {}).inline_keyboard || [] }); } },
    auth: { isGroupAdmin: async () => env.admin, BYPASS: { OWNER: 1 } },
    st: Object.assign({}, S, { getUnifiedSecurityState: async () => S.computeUnified(env.st), invalidate() {} }),
    gsc, hub: { cfgGet: async () => env.cfg, handleCallback: async (c, d) => { env.order.push(d); } },
    db: { get: async () => ({ title: 'قروب <تجريبي>' }) }, log: { info() {}, warn() {} } });
  return env;
}
const cbs = (env) => env.sent.flatMap(m => m.rows.flat().map(b => b.callback_data));
const TABS = ['home', 'diag', 'wall', 'enf', 'ai', 'snap', 'emg', 'stats'];

test('كل شاشة تُعرض وكل callback ≤ 64 بايت', async () => {
  const env = mkEnv({ snaps: [{ id: 12, label: 'لقطة', created_at: new Date(), snap: G._pure.extractSnap(baseState()) }] });
  for (const t of TABS) await C.handleCallback(env.ctx, 'gcc_' + t + '_' + CHAT);
  for (const d of ['gcc_dfl_', 'gcc_dfv_12_', 'gcc_rfh_diag_']) await C.handleCallback(env.ctx, d + CHAT);
  assert.equal(env.sent.length, TABS.length + 3);
  const all = cbs(env); assert.ok(all.length > 40);
  for (const d of all) assert.ok(Buffer.byteLength(d) <= 64, d);
  assert.ok(Buffer.byteLength('gcc_dfv_999999999999_-' + '1'.repeat(19)) <= 64);
  assert.ok(env.sent[0].text.includes('قروب &lt;تجريبي&gt;'), 'اسم القروب يُهرَّب');
});
test('الأرقام نفسها في بطاقة القروب والمركز وكل التبويبات', async () => {
  const env = mkEnv(); S._clear();
  const h = await S.headerText(CHAT, null, { deps: { readState: async () => env.st } });
  const r = S.computeUnified(env.st), f = S.fmt(r);
  assert.ok(h.includes('*' + f.scoreTxt + '*') && h.includes('*' + f.protTxt + '*'));
  for (const t of ['home', 'diag', 'wall', 'enf', 'ai', 'snap', 'emg']) await C.handleCallback(env.ctx, 'gcc_' + t + '_' + CHAT);
  for (const m of env.sent) assert.ok(m.text.includes('<b>' + f.scoreTxt + '</b>') && m.text.includes('<b>' + f.protTxt + '</b>'));
});
test('غير المشرف: لا شاشة ويظهر تنبيه', async () => {
  const env = mkEnv({ admin: false });
  assert.equal(await C.handleCallback(env.ctx, 'gcc_home_' + CHAT), true);
  assert.equal(env.sent.length, 0); assert.equal(env.alerts[0][1].show_alert, true);
});
test('بيانات فاسدة تُرفض', async () => {
  const env = mkEnv();
  for (const d of ['gcc_home_abc', 'gcc_dfv_x_-100123456', 'gcc_rfh_zzz_-100123456', 'gcc_evil_-100123456', 'gcc_home_-1', 'x', '']) assert.equal(await C.handleCallback(env.ctx, d), false, d);
  assert.equal(env.sent.length, 0);
});
test('التوافق الخلفي: كل صفحة رئيسية قديمة تُحوَّل لتبويبها الافتراضي', async () => {
  const TXT = { enf: 'الرتب والإنفاذ', wall: 'جدار الحماية', diag: 'التشخيص', stats: 'الإحصائيات والسجل' };
  assert.equal(Object.keys(C.COMPAT).length, 11);
  for (const [old, [tab]] of Object.entries(C.COMPAT)) {
    const env = mkEnv(); assert.equal(await C.compat(env.ctx, old + '_' + CHAT), true, old); assert.ok(env.sent[0].text.includes(TXT[tab]), old);
  }
});
test('الرجوع يعيدك للتبويب الذي جئتَ منه (لا لصفحة أخرى)', async () => {
  for (const [from, old, txt] of [['ai', 'gpx_home_', 'التحليل الذكي'], ['stats', 'gpc_m_rep_', 'الإحصائيات والسجل'], ['snap', 'gsc_home_', 'اللقطات والنسخ'],
    ['enf', 'gah_home_', 'الرتب والإنفاذ'], ['wall', 'gax_home_', 'جدار الحماية'], ['diag', 'gpc_home_', 'التشخيص']]) {
    const env = mkEnv(); await C.handleCallback(env.ctx, 'gcc_' + from + '_' + CHAT); env.sent.length = 0;
    assert.equal(await C.compat(env.ctx, old + CHAT), true); assert.ok(env.sent[0].text.includes(txt), from + ' ← ' + old);
  }
  const a = mkEnv(); await C.handleCallback(a.ctx, 'gcc_ai_' + CHAT); const b = mkEnv(); await C.compat(b.ctx, 'gpx_home_' + CHAT);
  assert.ok(b.sent[0].text.includes('جدار الحماية'), 'مستخدم آخر لا يتأثر بمصدر غيره');
});
test('لا ميزة مكرَّرة بين التبويبات ولا روابط لقوائم القوائم', async () => {
  const env = mkEnv({ snaps: [] }); const seen = new Map();
  for (const t of ['diag', 'wall', 'enf', 'ai', 'snap', 'emg', 'stats']) {
    env.sent.length = 0; await C.handleCallback(env.ctx, 'gcc_' + t + '_' + CHAT);
    for (const d of cbs(env)) { if (/^(gcc_|gp_view_)/.test(d)) continue; assert.ok(!seen.has(d), d + ' مكرَّر في ' + t + ' و' + seen.get(d)); seen.set(d, t); }
  }
  for (const bad of ['gpc_home_', 'gax_home_', 'gah_home_', 'gpx_home_', 'gsc_home_', 'gp_roles_', 'gpc_m_']) assert.ok(![...seen.keys()].some(d => d.startsWith(bad)), bad);
  assert.ok(seen.size >= 40, 'عدد الميزات القابلة للوصول: ' + seen.size);
});
test('route: التحويل أولاً ثم المعالج القديم عند التعذّر', async () => {
  const calls = []; const env = mkEnv(); C._setDeps({ old: () => (m) => ({ handleCallback: async (c, d) => { calls.push([m, d]); } }) });
  await C.route(env.ctx, 'gah_home_' + CHAT, 'group_admin_hub'); assert.equal(calls.length, 0);
  const g = mkEnv({ type: 'supergroup' }); C._setDeps({ old: () => (m) => ({ handleCallback: async (c, d) => { calls.push([m, d]); } }) });
  await C.route(g.ctx, 'gah_home_' + CHAT, 'group_admin_hub'); assert.deepEqual(calls, [['group_admin_hub', 'gah_home_' + CHAT]]);
});
test('التوافق الخلفي: القروب/غير المشرف/الفشل يمرّون للمعالج القديم', async () => {
  assert.equal(await C.compat(mkEnv({ type: 'supergroup' }).ctx, 'gpx_home_' + CHAT), false);
  assert.equal(await C.compat(mkEnv({ admin: false }).ctx, 'gsc_home_' + CHAT), false);
  const env = mkEnv(); C._setDeps({ db: { get: async () => { throw new Error('boom'); } }, st: { getUnifiedSecurityState: async () => { throw new Error('boom'); } } });
  assert.equal(await C.compat(env.ctx, 'gp_roles_' + CHAT), false);
  assert.equal(await C.compat(mkEnv().ctx, 'gah_admins_' + CHAT), false);
});
test('بطاقة القروب: دمج الأزرار القديمة وحفظ الباقي', () => {
  mkEnv(); const b = (t, d) => ({ text: t, callback_data: d });
  const rows = [[b('أ', 'grp_main_' + CHAT), b('ب', 'gp_roles_' + CHAT)], [b('ج', 'gp_logs_' + CHAT), b('د', 'grp_stats_' + CHAT)],
    [b('هـ', 'gp_msgone_' + CHAT), b('و', 'gpx_home_' + CHAT)], [b('ز', 'gsc_home_' + CHAT)], [b('ح', 'gp_settings_' + CHAT)]];
  const flat = C.patchRows(rows, CHAT).flat().map(x => x.callback_data);
  for (const d of ['gp_roles_', 'gpx_home_', 'gsc_home_', 'gp_logs_', 'grp_stats_']) assert.ok(!flat.some(x => x.startsWith(d)), d);
  for (const d of ['grp_main_', 'gp_msgone_', 'gp_settings_', 'gcc_home_', 'gcc_stats_']) assert.ok(flat.some(x => x.startsWith(d)), d);
  const same = [[b('أ', 'grp_main_1')]]; assert.deepEqual(C.patchRows(same, CHAT), [[b('أ', 'grp_main_1')]]);
});
test('الطوارئ: لقطة تلقائية قبل التنفيذ، وفشلها لا يمنع التفعيل', async () => {
  let env = mkEnv(); await C.handleCallback(env.ctx, 'gcc_emx_' + CHAT);
  assert.deepEqual(env.order, ['snap', 'gah_emgon_' + CHAT]); assert.ok(env.sent[0].text.includes('لقطة تلقائية'));
  env = mkEnv({ snapFail: true }); await C.handleCallback(env.ctx, 'gcc_emx_' + CHAT);
  assert.deepEqual(env.order, ['snap', 'gah_emgon_' + CHAT]); assert.ok(env.sent[0].text.includes('تعذّر حفظ'));
  env = mkEnv({ cfg: { emergency: true } }); await C.handleCallback(env.ctx, 'gcc_emo_' + CHAT);
  assert.deepEqual(env.order, ['gah_emgoff_' + CHAT]);
});
test('مقارنة قبل/بعد: تعرض المتغيّر فقط وتقبل لقطة سليمة فقط', async () => {
  const snap = G._pure.extractSnap(baseState()); snap.prot.anti_link = false;
  const env = mkEnv({ snaps: [{ id: 5, label: 'قديمة', created_at: new Date(), snap }, { id: 6, label: 'تالفة', created_at: new Date(), snap: { v: 9 } }] });
  await C.handleCallback(env.ctx, 'gcc_dfv_5_' + CHAT); const m = env.sent[0];
  assert.ok(m.text.includes('الروابط') && m.text.includes('مفعّل') && m.text.includes('معطّل')); assert.equal((m.text.match(/•/g) || []).length, 1);
  assert.ok(cbs(env).includes('gsc_snr_5_' + CHAT));
  await C.handleCallback(env.ctx, 'gcc_dfv_6_' + CHAT); assert.ok(env.sent[1].text.includes('تالفة'));
  await C.handleCallback(env.ctx, 'gcc_dfv_77_' + CHAT); assert.ok(env.sent[2].text.includes('غير موجودة'));
});
test('فشل داخلي لا يكسر: رسالة آمنة بلا تسريب', async () => {
  const env = mkEnv(); C._setDeps({ st: { getUnifiedSecurityState: async () => { throw new Error('SECRET-DB-PASSWORD'); } } });
  assert.equal(await C.handleCallback(env.ctx, 'gcc_home_' + CHAT).then(() => true), true);
  assert.ok(env.sent.length === 1 && !env.sent[0].text.includes('SECRET'));
});

// ───────── 4) التوصيل (ثابت) ─────────
test('callbacks.js: gcc_ مسجَّلة، والتحويلات قبل المعالجات العامة، والقديمة باقية، وgcc_ خاص فقط', () => {
  const s = read('bot/callbacks.js'), at = (x) => s.indexOf(x);
  assert.ok(at("{ p: 'gcc_',") > at("{ p: 'gsc_',"));
  assert.ok(at("{ p: 'gp_roles_',") > 0 && at("{ p: 'gp_roles_',") < at("{ p: 'gp_',"));
  assert.ok(at("{ p: 'gpx_home_',") > 0 && at("{ p: 'gpx_home_',") < at("{ p: 'gpx_',"));
  assert.ok(at("{ p: 'gsc_home_',") > 0 && at("{ p: 'gsc_home_',") < at("{ p: 'gsc_',"));
  for (const p of ['gah_home_', 'gax_home_', 'gpc_home_', 'gpc_m_']) assert.ok(at("{ p: '" + p + "',") > 0 && at("{ p: '" + p + "',") < at("{ p: 'gp_',"), p);
  for (const p of ['gp_', 'gpx_', 'gah_', 'gsc_', 'gax_', 'gpc_']) assert.ok(at("{ p: '" + p + "',") > 0, p);
  assert.doesNotMatch(s.split('\n').find(l => l.includes('const _grpOk')), /gcc_/);
});
test('group_panel.js: العلامات موجودة والأسطر القديمة سليمة', () => {
  const s = read('handlers/group_panel.js');
  for (const m of ['SECOPS-P1:header', 'SECOPS-P1:header-end', 'SECOPS-P1:rows', 'quickScore(chatId); if (qs)', '  if (protSettings) {']) assert.ok(s.includes(m), m);
  assert.ok(s.indexOf('SECOPS-P1:header') < s.indexOf('  if (protSettings) {') && s.indexOf('quickScore(chatId); if (qs)') < s.indexOf('SECOPS-P1:header-end'));
});
test('group_security_center.js يصدّر _snap و_pure.LABELS', () => {
  assert.equal(typeof G._snap.snapSave, 'function'); assert.equal(typeof G._snap.snapList, 'function'); assert.equal(typeof G._snap.snapGet, 'function');
  assert.ok(G._pure.LABELS && G._pure.LABELS.prot);
});
