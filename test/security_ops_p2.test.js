'use strict';
/* SECOPS-MANAGED:p4 */
// المرحلة 2: السجل + Shadow + Undo — بوحدات مزيّفة (بلا telegraf/pg).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const CTX = require('../utils/sec_ctx'), LED = require('../utils/sec_ledger'), SH = require('../utils/sec_shadow'), UN = require('../utils/sec_undo');
const CHAT = '-1001234567890';
const mkDb = (over) => { const w = { all: [], run: [], get: [] }; const db = Object.assign({
  all: async (q, p) => { w.all.push([q, p]); return []; }, run: async (q, p) => { w.run.push([q, p]); }, get: async (q, p) => { w.get.push([q, p]); return null; } }, over || {}); db.w = w; return db; };
const useLedger = (db, extra) => { LED._reset(); LED._setDeps(Object.assign({ db: () => db, now: () => Date.now(), log: () => ({ info() {}, warn() {} }) }, extra || {})); };

// ───────── السجل ─────────
test('record: رفض المدخلات الفاسدة، والمصفوفات، وسقف الحجم', async () => {
  const db = mkDb(); useLedger(db);
  assert.equal(LED.record({ chat_id: 'abc', action_type: 'x' }), false); assert.equal(LED.record({ chat_id: CHAT, action_type: 'x', action_mode: 'zzz' }), false);
  assert.equal(LED.record({ chat_id: CHAT, action_type: 'x', before_state: ['a'], after_state: { a: 1 } }), true);
  LED.record({ chat_id: CHAT, action_type: 'big', after_state: { v: 'x'.repeat(20000) } });
  await LED.flush(); const rows = db.w.run[0][1];
  assert.equal(rows[8], null, 'المصفوفة لا تُخزَّن'); assert.ok(JSON.parse(rows[9 + 11]).keys && JSON.parse(rows[9 + 11])._truncated);
});
test('record: الفاعل من السياق، وsuppress يمنع الالتقاط، والدمج والسقف', async () => {
  const db = mkDb(); useLedger(db);
  await CTX.run({ from: { id: 77 }, callbackQuery: {} }, async () => { LED.record({ chat_id: CHAT, action_type: 'a' }); });
  await CTX.run({ from: { id: 77 } }, async () => { await CTX.suppress(async () => { assert.equal(LED.record({ chat_id: CHAT, action_type: 'b' }), false); }); });
  for (let i = 0; i < 5; i++) LED.record({ chat_id: CHAT, action_mode: 'shadow', rule_key: 'prot:link', action_type: 'delete_message', target_id: 5, coalesce: true });
  for (let i = 0; i < 40; i++) LED.record({ chat_id: CHAT, action_mode: 'shadow', rule_key: 'prot:link', action_type: 'delete_message', target_id: 100 + i, coalesce: true });
  await LED.flush(); const p = db.w.run[0][1];
  assert.equal(p[1], 77); assert.equal(p[2], 'panel');
  assert.equal(JSON.parse(p[9 + 11]).hits, 5, 'الدمج'); assert.ok(LED._state().dropped > 0, 'سقف المعدل');
  assert.equal((db.w.run[0][0].match(/\(\$/g) || []).length, 31, 'a + 30 صفاً مدموجاً/محدوداً بالسقف');
});
test('flush: فشل القاعدة لا يرمي، والدفعات 100 صف', async () => {
  const db = mkDb({ run: async () => { throw new Error('db down'); } }); useLedger(db);
  LED.record({ chat_id: CHAT, action_type: 'x' }); assert.equal(await LED.flush(), 0);
  const ok = mkDb(); useLedger(ok); for (let i = 0; i < 230; i++) LED.record({ chat_id: CHAT, action_type: 'x' }); await LED.flush(); assert.equal(ok.w.run.length, 3);
});
test('الالتقاط: الإعدادات/القفل/الإعداد/المخالفات/سجل اللوحة', async () => {
  const db = mkDb({ get: async () => ({ v: 0, max_warns: 3 }) }); useLedger(db);
  assert.equal(LED.recordSettings(CHAT, 'group_protection', { anti_link: false, x: 1 }, { anti_link: true, x: 1, nope: 2 }), true);
  assert.equal(LED.recordSettings(CHAT, 'group_protection', { a: 1 }, { a: 1 }), false);
  assert.equal(await LED.recordLock(CHAT, 'photo', 1), true); assert.equal(await LED.recordLock(CHAT, 'photo', 0), false); assert.equal(await LED.recordLock(CHAT, 'evil', 1), false);
  assert.equal(await LED.recordCfg('gah_cfg', CHAT, { max_warns: 5 }), true); assert.equal(await LED.recordCfg('gah_cfg', CHAT, { emergency: true }), true);
  LED.recordViolation(CHAT, 9, 'link', 'mute_60', 3); LED.recordViolation(CHAT, 9, 'link', 'ban', 4); LED.recordViolation(CHAT, 10, 'link', 'kick', 4); LED.recordViolation(CHAT, 9, 'link', 'warn', 1); LED.recordViolation(CHAT, 9, 'link', 'none', 1);
  assert.equal(LED.recordFromLog(CHAT, 'mute', 1, 12, 'كتم 30 دقيقة'), true); assert.equal(LED.recordFromLog(CHAT, 'mute', 1, 9, 'فك الكتم'), false);
  assert.equal(LED.recordFromLog(CHAT, 'settings', 1, 9, 'x'), false); assert.equal(LED.recordFromLog(CHAT, 'ban', 1, 13, 'حظر'), true);
  await LED.flush(); const types = []; const v = db.w.run[0][1]; for (let i = 0; i < v.length; i += 11) types.push(v[i + 5]);
  assert.deepEqual(types, ['settings_change', 'lock_change', 'cfg_change', 'cfg_change_unsafe', 'mute', 'ban', 'kick', 'warn', 'delete_message', 'mute', 'ban']);
});
test('الاستعلامات: recent تأخذ enforce وغير المُتراجَع فقط', async () => {
  const db = mkDb(); useLedger(db); await LED.recent(CHAT, 10); assert.match(db.w.all[0][0], /action_mode='enforce' AND undone=0/);
});

// ───────── Shadow ─────────
const boom = () => { throw new Error('ENFORCEMENT CALLED'); };
const mkCtx = (text) => ({ message: { text }, deleteMessage: boom, reply: boom, telegram: new Proxy({}, { get: () => boom }) });
const kit = (admin) => ({ isAdmin: async () => !!admin, locks: (l) => (l.photo ? 'lock_photo' : null), wouldAction: async () => 'mute_60',
  checks: { link: (k, t, n, s) => (s.anti_link && /http/.test(t) ? 'link' : null), caps: (k, t, n, s) => (s.anti_caps && /^[A-Z ]+$/.test(t) ? 'caps' : null) } });
const useShadow = (rows) => { const db = mkDb({ all: async () => rows }); SH._setDeps({ db: () => db, led: () => LED, now: () => Date.now() }); SH._clear(); useLedger(db); return db; };
test('Shadow: يسجّل ولا يستدعي أي دالة إنفاذ', async () => {
  const db = useShadow([{ rule_key: 'prot:link', expires_at: new Date(Date.now() + 3600e3) }]);
  const r = await SH.scan(mkCtx('see http://x.y'), CHAT, 5, { anti_link: false }, {}, kit()); assert.equal(r.rule, 'prot:link'); assert.equal(r.would, 'delete_message+mute_60');
  await LED.flush(); const v = db.w.run[0][1]; assert.equal(v[3], 'shadow'); assert.equal(v[4], 'prot:link'); assert.equal(v[6], 5);
});
test('Shadow: لا يؤثر على غير المفعّل بالظل أو المفعّل فعلياً أو المشرف أو المنتهي', async () => {
  useShadow([{ rule_key: 'prot:link', expires_at: new Date(Date.now() + 3600e3) }]);
  assert.equal(await SH.scan(mkCtx('HELLO WORLD'), CHAT, 5, { anti_caps: false }, {}, kit()), null, 'caps ليست بالظل');
  assert.equal(await SH.scan(mkCtx('http://x'), CHAT, 5, { anti_link: true }, {}, kit()), null, 'القاعدة الحقيقية مفعّلة');
  assert.equal(await SH.scan(mkCtx('http://x'), CHAT, 5, { anti_link: false }, {}, kit(true)), null, 'المشرف مستثنى');
  useShadow([{ rule_key: 'prot:link', expires_at: new Date(Date.now() - 1000) }]);
  assert.equal(await SH.scan(mkCtx('http://x'), CHAT, 5, { anti_link: false }, {}, kit()), null, 'منتهي');
});
test('Shadow: القفل بالظل، وbad rule/hours مرفوضة، وبدء/تفعيل/إلغاء', async () => {
  useShadow([{ rule_key: 'lock:photo', expires_at: new Date(Date.now() + 3600e3) }]);
  assert.ok(await SH.scan(mkCtx(''), CHAT, 5, {}, { photo: 0 }, kit())); assert.equal(await SH.scan(mkCtx(''), CHAT, 5, {}, { photo: 1 }, kit()), null);
  const db = useShadow([]); await assert.rejects(SH.start(CHAT, 'nope', 24, 1)); await assert.rejects(SH.start(CHAT, 'link', 12, 1));
  await SH.start(CHAT, 'link', 48, 1); assert.match(db.w.run[0][0], /make_interval\(hours/); assert.deepEqual([db.w.run[0][1][1], db.w.run[0][1][2]], ['prot:link', 48]);
  const calls = []; SH._setDeps({ prot: () => ({ updateSettings: async (c, p) => calls.push(['u', p]), clearSettingsCache() {}, clearLocksCache() {} }), gdb: () => ({ setLock: async (c, t, v) => calls.push(['l', t, v]) }) });
  await SH.promote(CHAT, 'link'); await SH.promote(CHAT, 'lkphoto'); assert.deepEqual(calls, [['u', { anti_link: true }], ['l', 'photo', true]]);
  assert.ok(db.w.run.some(x => /DELETE FROM sec_shadow_rules/.test(x[0])));
});

// ───────── Undo ─────────
const row = (id, type, b, a, extra) => Object.assign({ id, action_type: type, rule_key: 'x', target_id: null, created_at: new Date(), before_state: b, after_state: a }, extra || {});
const S = (v, t) => ({ kind: 'settings', table: 'group_protection', values: v });
function undoEnv(rows, cur, over) {
  const env = { applied: [], claimed: new Set(), recs: [], rows, cur }; useLedger(mkDb());
  LED.recent = async () => rows; LED.flush = async () => 0; LED.record = (e) => { env.recs.push(e); return true; };
  UN._setDeps({ led: () => LED, ctx: () => CTX, sleep: async () => {} });
  env.opts = Object.assign({ readers: { settings: async () => env.cur, lock: async () => 1, cfg: async () => ({}), warns: async () => 2, member: async () => env.member || null },
    claim: async (c, ids) => { const got = new Set(); for (const i of ids) if (!env.claimed.has(String(i))) { env.claimed.add(String(i)); got.add(String(i)); } return got; },
    apply: async (r) => { env.applied.push([r.id, CTX.current().suppress]); }, unclaim: async (c, ids) => { ids.forEach(i => env.claimed.delete(String(i))); }, pause: 0 }, over || {});
  return env;
}
test('Undo: المعاينة لا تغيّر شيئاً وتفرز القابل/التعارض/غير القابل', async () => {
  const env = undoEnv([row(3, 'delete_message', null, { kind: 'message' }), row(2, 'settings_change', { kind: 'settings', values: { anti_link: false } }, S({ anti_link: true })), row(1, 'settings_change', { kind: 'settings', values: { anti_caps: false } }, S({ anti_caps: true }))],
    { anti_link: true, anti_caps: false });
  const p = await UN.plan(CHAT, env.opts); assert.deepEqual(p.counts, { revert: 1, conflict: 1, irreversible: 1 });
  assert.equal(p.items.find(i => i.id === 1).reason, 'تغيّر «anti_caps» بعد هذا الإجراء'); assert.equal(env.applied.length, 0); assert.equal(env.claimed.size, 0);
});
test('Undo: سلسلة تغييرات لنفس المفتاح تُعكس بالأحدث أولاً', async () => {
  const env = undoEnv([row(2, 'settings_change', { kind: 'settings', values: { n: 2 } }, S({ n: 3 })), row(1, 'settings_change', { kind: 'settings', values: { n: 1 } }, S({ n: 2 }))], { n: 3 });
  const r = await UN.execute(CHAT, 7, env.opts); assert.deepEqual(r.applied, [2, 1]); assert.deepEqual(env.applied.map(a => a[0]), [2, 1]);
  assert.ok(env.applied.every(a => a[1] === true), 'التطبيق داخل suppress'); assert.equal(env.recs.length, 2); assert.equal(env.recs[0].action_mode, 'undo'); assert.equal(env.recs[0].action_type, 'undo:settings_change');
});
test('Undo: لا تراجع مزدوج ولا تحت التزامن', async () => {
  const env = undoEnv([row(1, 'settings_change', { kind: 'settings', values: { a: 1 } }, S({ a: 2 })), row(2, 'settings_change', { kind: 'settings', values: { b: 1 } }, S({ b: 2 }))], { a: 2, b: 2 });
  const [x, y] = await Promise.all([UN.execute(CHAT, 7, env.opts), UN.execute(CHAT, 8, env.opts)]);
  assert.equal(x.applied.length + y.applied.length, 2); assert.equal(x.raced.length + y.raced.length, 2); assert.equal(new Set(env.applied.map(a => a[0])).size, 2);
  const again = await UN.execute(CHAT, 7, env.opts); assert.equal(again.applied.length, 0);
});
test('Undo: الأعضاء — الكتم/الحظر بفحص الحالة الحالية', async () => {
  const mute = row(2, 'mute', { kind: 'member', status: 'member' }, { kind: 'member', status: 'restricted' }, { target_id: 9 }), ban = row(1, 'ban', { kind: 'member', status: 'member' }, { kind: 'member', status: 'kicked' }, { target_id: 8 });
  let env = undoEnv([mute], {}); env.member = { status: 'member', send: true }; assert.equal((await UN.plan(CHAT, env.opts)).items[0].status, 'conflict');
  env = undoEnv([mute], {}); env.member = { status: 'restricted', send: false }; assert.equal((await UN.plan(CHAT, env.opts)).items[0].status, 'revert');
  env = undoEnv([ban], {}); env.member = null; assert.equal((await UN.plan(CHAT, env.opts)).items[0].status, 'conflict');
  env = undoEnv([ban], {}); env.member = { status: 'kicked' }; assert.equal((await UN.plan(CHAT, env.opts)).items[0].status, 'revert');
});
test('Undo: التطبيق الحقيقي للكتم والحظر عبر تيليجرام', async () => {
  const calls = []; const tg = { restrictChatMember: async (...a) => calls.push(['r', a[1], a[2].permissions.can_send_messages]), unbanChatMember: async (...a) => calls.push(['u', a[1], a[2]]) };
  const db = mkDb(); UN._setDeps({ db: () => db, led: () => LED, ctx: () => CTX });
  const r = (t) => ({ action_type: t, target_id: 9, before_state: {}, after_state: {} });
  const apply = async (rw) => { const m = require('../utils/sec_undo'); return m._apply(rw, CHAT, tg); };
  await apply(r('mute')); await apply(r('ban')); assert.deepEqual(calls, [['r', 9, true], ['u', 9, { only_if_banned: true }]]); assert.ok(db.w.run.some(x => /DELETE FROM group_bans/.test(x[0])));
});
test('Undo: فشل التطبيق يُرجع الحجز ويُبلَّغ', async () => {
  const env = undoEnv([row(1, 'settings_change', { kind: 'settings', values: { a: 1 } }, S({ a: 2 }))], { a: 2 }, { apply: async () => { throw new Error('tg 400'); } });
  const r = await UN.execute(CHAT, 7, env.opts); assert.equal(r.failed.length, 1); assert.equal(env.claimed.size, 0);
});
test('claim: عبارة واحدة ذرّية بشرط undone=0 وenforce فقط', async () => {
  const db = mkDb({ all: async (q, p) => { db.w.all.push([q, p]); return [{ id: '5' }]; } }); UN._setDeps({ db: () => db });
  const got = await UN.claim(CHAT, [5, 6]); assert.deepEqual([...got], ['5']); assert.match(db.w.all[0][0], /UPDATE sec_audit_ledger SET undone=1 .* AND undone=0 AND action_mode='enforce' RETURNING id/);
});

// ───────── التوصيل (ثابت) ─────────
test('الرقع: العلامات في أماكنها والأسطر القديمة سليمة', () => {
  const g = read('handlers/group_protection.js'), i = read('index.js'), d = read('database/group_pro_db.js');
  assert.ok(g.indexOf('SECOPS-P2:shadow') > g.indexOf('const [settings, locks]') && g.indexOf('SECOPS-P2:shadow') < g.indexOf('if (!anyLock && !anyProtectionEnabled(settings)) return false;'));
  assert.ok(g.indexOf('SECOPS-P2:viol') > g.indexOf("catch (_) { actionText = ''; }") && g.includes('function _secShadowKit') && g.includes('await handleViolation(ctx, chatId, uid, violation, settings);'));
  assert.ok(i.indexOf('SECOPS-P2:ctx') < i.indexOf("textMiddleware(bot)") && i.indexOf('SECOPS-P2:start') > i.indexOf("security_ops_db').migrate()"));
  for (const m of ['SECOPS-P2:settings', 'SECOPS-P2:lock', 'SECOPS-P2:log']) assert.ok(d.includes(m), m);
  for (const f of ['handlers/group_admin_hub.js', 'handlers/group_control.js', 'handlers/group_pro_center.js']) assert.ok(read(f).includes('SECOPS-P2:cfg'), f);
});
// ───────── الواجهة ─────────
const C = require('../handlers/group_command_center');
function ui(over) {
  const env = Object.assign({ admin: true, list: [], plan: { items: [], counts: { revert: 0, conflict: 0, irreversible: 0 } }, calls: [] }, over || {}); env.sent = [];
  const ctx = { chat: { type: 'private' }, from: { id: 5 }, telegram: {}, answerCbQuery: async () => {} };
  C._setDeps({ kb: { btn: (t, d) => ({ text: t, callback_data: d }), build: (r) => ({ reply_markup: { inline_keyboard: r } }) }, helpers: { eos: async (c, t, e) => { env.sent.push({ text: t, rows: e.reply_markup.inline_keyboard.flat().map(b => b.callback_data) }); } },
    auth: { isGroupAdmin: async () => env.admin, BYPASS: { OWNER: 1 } }, db: { get: async () => ({ title: 'قروب' }) }, log: { info() {}, warn() {} },
    st: { invalidate() {}, getUnifiedSecurityState: async () => require('../utils/sec_state').computeUnified({ prot: {}, gax: {}, gpc: {}, tg: null }), fmt: require('../utils/sec_state').fmt },
    sh: { RULES: SH.RULES, BY_CODE: SH.BY_CODE, list: async () => env.list, realState: async () => ({ settings: {}, locks: {} }), start: async (...a) => { env.calls.push(['start', ...a.slice(1)]); return SH.BY_CODE[a[1]]; }, promote: async (c, code) => { env.calls.push(['promote', code]); return SH.BY_CODE[code]; }, cancel: async (c, code) => { env.calls.push(['cancel', code]); return SH.BY_CODE[code]; } },
    un: { plan: async () => env.plan, execute: async () => ({ applied: [1], failed: [], raced: [], counts: { conflict: 1, irreversible: 2 } }) }, led: { timeline: async () => [{ action_mode: 'shadow', action_type: 'delete_message', created_at: new Date(), target_id: 3 }] } });
  env.ctx = ctx; return env;
}
test('الواجهة: شاشات الظل والتراجع والسجل وكل callback ≤ 64 بايت', async () => {
  const env = ui({ list: [{ rule: SH.BY_CODE.link, expires_at: new Date(Date.now() + 7200e3), hits: 4 }], plan: { items: [{ id: 1, type: 'settings_change', status: 'revert', desc: 'استعادة: a', reason: '' }, { id: 2, type: 'kick', status: 'irreversible', reason: 'x', target: 4 }], counts: { revert: 1, conflict: 0, irreversible: 1 } } });
  for (const d of ['shd', 'shn', 'shl', 'shs_link', 'udl', 'tl']) assert.notEqual(await C.handleCallback(env.ctx, 'gcc_' + d.replace(/^(\w+?)_/, '$1_') + '_' + CHAT), false, d);
  const all = env.sent.flatMap(m => m.rows); assert.ok(all.includes('gcc_sha_link_' + CHAT) && all.includes('gcc_shc_link_' + CHAT) && all.includes('gcc_udx_' + CHAT) && all.includes('gcc_shg_link24_' + CHAT));
  for (const d of all) assert.ok(Buffer.byteLength(d) <= 64, d); assert.ok(env.sent[0].text.includes('4 إجراء افتراضي'));
  assert.ok(Buffer.byteLength('gcc_shg_lksticker48_' + '-1'.padEnd(21, '1')) <= 64);
});
test('الواجهة: التفعيل الفعلي/الإلغاء/البدء والتنفيذ وحماية المدخلات', async () => {
  const env = ui(); const go = (d) => C.handleCallback(env.ctx, d + '_' + CHAT);
  await go('gcc_shg_link48'); await go('gcc_sha_words'); await go('gcc_shc_caps'); await go('gcc_udx');
  assert.deepEqual(env.calls, [['start', 'link', 48, 5], ['promote', 'words'], ['cancel', 'caps']]); assert.ok(env.sent.at(-1).text.includes('نُفِّذ: <b>1</b>'));
  for (const bad of ['gcc_shg_zzzz99', 'gcc_shg_link12', 'gcc_sha_UP', 'gcc_sha_nosuch']) { const n = env.sent.length; assert.equal(await go(bad), false, bad); assert.equal(env.sent.length, n); }
  env.admin = false; env.sent.length = 0; assert.equal(await go('gcc_udx'), true); assert.equal(env.sent.length, 0);
});
