'use strict';
/* SECOPS-MANAGED:p3 */
// المرحلة 3: شبكة التهديدات + مسارات API + تبويب Ops — بوحدات مزيّفة (بلا express/pg/telegraf).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const T = require('../utils/threat_graph'), LED = require('../utils/sec_ledger'), R = require('../routes/security_ops_routes'), RATE = require('../utils/sec_rate');
const CHAT = '-1001234567890';
const quietLog = () => ({ info() {}, warn() {}, error() {} });
const setEnv = (env) => { T._reset(); T._setDeps({ env: env || {}, now: () => Date.now(), log: quietLog, led: () => ({ record: (e) => { recs.push(e); return true; } }) }); };
const recs = [];

// ───────── التطبيع والبصمة ─────────
test('التطبيع: تشكيل/تطويل/همزات/أرقام/لاتيني/فراغات', () => {
  const n = T.normalizeText;
  assert.equal(n('  مَرْحَبـــاً   بِكُمْ  '), 'مرحبا بكم'); assert.equal(n('أإآ ؤئ ة ى'), 'ااا وي ه ي'); assert.equal(n('٠١٢٣ ۰۱۲۳ 0123'), '0123 0123 0123');
  assert.equal(n('Café ÉLÉGANT ＨＥＬＬＯ'), 'cafe elegant hello'); assert.equal(n('a\u200bb\u202ec'), 'abc'); assert.equal(n(null), '');
});
test('البصمة: السبام المموّه يعطي البصمة نفسها، والقصير لا بصمة له، ولا نص خام', () => {
  const a = T.fingerprintText('اربح الآن!! 💰 اضغط https://x.ca/a1 @bob للمزيد من المال السريع'), b = T.fingerprintText('اِرْبَحْ الان!!   💰 اضغط https://y.ru/b2 @alice للمزيد من المال السريع');
  assert.equal(a.hash, b.hash); assert.match(a.hash, /^[0-9a-f]{64}$/); assert.deepEqual(Object.keys(a.meta).sort(), ['lang', 'len', 'type']); assert.equal(T.fingerprintText('قصير'), null);
  assert.notEqual(T.fingerprintText('رسالة مختلفة تماماً عن السابقة').hash, a.hash);
});
test('النطاقات: punycode وwww وقائمة السماح', () => {
  setEnv({ THREAT_DOMAIN_ALLOW: 'ok.example' });
  assert.deepEqual(T.extractDomains('go HTTP://WWW.Scam-Site.com/x and t.me/abc, bücher.example, google.com sub.ok.example'), ['scam-site.com', 'xn--bcher-kva.example']);
});
test('الإعدادات: الافتراضي 3 وقابل للضبط لكل نوع', () => {
  setEnv({}); assert.deepEqual(T.cfg().promote, { user: 3, domain: 3, text_hash: 4 });
  setEnv({ THREAT_PROMOTE_GROUPS: '5', THREAT_PROMOTE_GROUPS_USER: '2' }); assert.deepEqual(T.cfg().promote, { user: 2, domain: 5, text_hash: 5 });
});
// ───────── الطابور والخصوصية ─────────
test('الإشارات آلية فقط وبلا نص خام وبحدود معدل', () => {
  setEnv({ THREAT_RATE_PER_CHAT: '3' });
  const ctx = { message: { text: 'ادخل رابط https://scam-site.com/win للربح السريع المضمون الآن' } };
  assert.equal(T.fromViolation(ctx, CHAT, 7, 'flood'), 0, 'نوع غير آلي'); assert.equal(T.fromViolation(ctx, CHAT, 7, 'caps'), 0);
  assert.equal(T.fromViolation(ctx, CHAT, 7, 'link'), 2); assert.equal(T.fromViolation(ctx, CHAT, 8, 'link'), 1, 'الحد لكل قروب: 3');
  const dump = JSON.stringify([...T._queue().values()]); assert.ok(!dump.includes('الربح') && !dump.includes('https://'), 'لا نص خام'); assert.ok(dump.includes('scam-site.com'));
  setEnv({ THREAT_RATE_PER_MIN: '2', THREAT_RATE_PER_CHAT: '50' }); assert.equal(T.enqueue('user', '1', 'a'), true); T.enqueue('user', '2', 'b'); assert.equal(T.enqueue('user', '3', 'c'), false);
});
// ───────── الترقية ─────────
function memStore(groups) {
  const E = new Map(), S = []; let id = 0, ops = [];
  const P = { find: async (k, f) => E.get(k + '|' + f) || null, activeCount: async () => [...E.values()].filter(e => e.status !== 'dismissed').length,
    upsert: async (k, f, meta, n) => { let e = E.get(k + '|' + f); if (!e) { e = { id: ++id, kind: k, fp: f, status: 'watch', hits: 0, groups: 1 }; E.set(k + '|' + f, e); } e.hits += n; return e; },
    recentSighting: async (i, c) => S.some(s => s.id === i && s.chat === c), addSighting: async (i, c, a) => { S.push({ id: i, chat: c, actor: a }); },
    sightings: async (i) => S.filter(s => s.id === i).map(s => ({ chat_id: s.chat, actor_id: s.actor })), groupInfo: async () => groups,
    setGroupCount: async (i, n) => { for (const e of E.values()) if (e.id === i) e.groups = n; }, promote: async (i) => { for (const e of E.values()) if (e.id === i && e.status === 'watch') { e.status = 'confirmed'; return true; } return false; } };
  return { E, S, tx: async (fn) => fn(P) };
}
const G = (o) => Object.assign({ old: true, members: 100 }, o || {});
const sig = (st, chat, creator, over) => T.recordSignal(st, Object.assign({ kind: 'user', fp: '42', chatId: chat, creator, hits: 1, meta: {} }, over || {}), T.cfg());
test('الترقية بعد بلوغ عدد القروبات المختلفة', async () => {
  setEnv({}); const st = memStore({ a: G(), b: G(), c: G() });
  assert.equal((await sig(st, 'a', 1)).status, 'watch'); assert.equal((await sig(st, 'b', 2)).status, 'watch'); const r = await sig(st, 'c', 3); assert.equal(r.promoted, true); assert.equal(r.groups, 3);
});
test('لا ترقية: نفس القروب، نفس المُنشئ، قروب جديد/صغير', async () => {
  setEnv({}); let st = memStore({ a: G(), b: G(), c: G() });
  await sig(st, 'a', 1); assert.equal((await sig(st, 'a', 1)).dup, true); await sig(st, 'b', 1); const r = await sig(st, 'c', 1); assert.equal(r.groups, 1, 'ثلاثة قروبات لمنشئ واحد = 1'); assert.equal(r.status, 'watch');
  st = memStore({ a: G(), b: G({ old: false }), c: G({ members: 5 }), d: G() }); await sig(st, 'a', 1); await sig(st, 'b', 2); await sig(st, 'c', 3); const r2 = await sig(st, 'd', 4);
  assert.equal(r2.groups, 2); assert.equal(r2.status, 'watch');
});
test('dismissed لا يُرقّى ثانية، وعتبة النوع، والسقف', async () => {
  setEnv({}); let st = memStore({ a: G(), b: G(), c: G(), d: G() }); await sig(st, 'a', 1); st.E.get('user|42').status = 'dismissed';
  await sig(st, 'b', 2); await sig(st, 'c', 3); const r = await sig(st, 'd', 4); assert.equal(r.status, 'dismissed'); assert.ok(!r.promoted);
  setEnv({ THREAT_PROMOTE_GROUPS_HASH: '2' }); st = memStore({ a: G(), b: G() }); await sig(st, 'a', 1, { kind: 'text_hash', fp: 'h' }); assert.equal((await sig(st, 'b', 2, { kind: 'text_hash', fp: 'h' })).promoted, true);
  setEnv({ THREAT_MAX_ENTRIES: '1' }); st = memStore({ a: G() }); await sig(st, 'a', 1, { fp: '1' }); assert.equal((await sig(st, 'a', 1, { fp: '2' })).skipped, 'cap');
});
test('pgStore: معاملة BEGIN/COMMIT وترقية مشروطة بـ status=watch وUPSERT بقفل الصف', async () => {
  const log = []; const client = { query: async (q, p) => { log.push(q.replace(/\s+/g, ' ').trim()); if (/^SELECT id FROM sec_threat_entries/.test(q)) return { rows: [] }; if (/COUNT\(\*\) AS c FROM sec_threat_entries/.test(q)) return { rows: [{ c: '0' }] };
      if (/^INSERT INTO sec_threat_entries/.test(q)) return { rows: [{ id: 9, status: 'watch' }] }; if (/FROM sec_threat_sightings WHERE threat_id/.test(q) && /LIMIT 1/.test(q)) return { rows: [] };
      if (/SELECT DISTINCT chat_id/.test(q)) return { rows: [{ chat_id: '1', actor_id: '5' }, { chat_id: '2', actor_id: '6' }, { chat_id: '3', actor_id: '7' }] };
      if (/FROM group_chats gc/.test(q)) return { rows: [1, 2, 3].map(c => ({ chat_id: String(c), old: true, members: '50' })) }; if (/^UPDATE sec_threat_entries SET status='confirmed'/.test(q)) return { rows: [{ id: 9 }] }; return { rows: [] }; }, release() {} };
  setEnv({}); T._setDeps({ db: () => ({ getPg: () => ({ connect: async () => client }) }) });
  const r = await T.recordSignal(T.pgStore(), { kind: 'user', fp: '42', chatId: '3', creator: 7, hits: 2, meta: {} }, T.cfg());
  assert.equal(r.promoted, true); assert.equal(log[0], 'BEGIN'); assert.equal(log.at(-1), 'COMMIT');
  assert.ok(log.some(q => /ON CONFLICT \(kind, fingerprint\) DO UPDATE SET hit_count = sec_threat_entries\.hit_count \+ \$4/.test(q))); assert.ok(log.some(q => /status='confirmed'.*AND status='watch'/.test(q)));
});
// ───────── التطبيق على القروب ─────────
const cctx = (txt, over) => { const calls = []; const c = Object.assign({ message: { text: txt }, isOwner: false, isAdmin: false, deleteMessage: async () => calls.push('delete'),
  telegram: { restrictChatMember: async (c1, u, o) => calls.push(['restrict', u, o.permissions.can_send_messages, !!o.until_date]), banChatMember: async () => calls.push('BAN') } }, over || {}); c.calls = calls; return c; };
function withConfirmed(rows) { setEnv({ OWNER_ID: '1' }); recs.length = 0; T._setDeps({ db: () => ({ all: async () => rows }) }); }
test('check: خلاصة مطفأة افتراضياً، والمؤكَّد يُقيَّد ولا يُحظر، والمحتوى يُحذف فقط', async () => {
  withConfirmed([{ kind: 'user', fingerprint: '42' }, { kind: 'domain', fingerprint: 'scam-site.com' }]); const kit = { isAdmin: async () => false };
  let c = cctx('hi'); assert.equal(await T.check(c, CHAT, 42, {}, kit), false); assert.deepEqual(c.calls, []);
  c = cctx('hi'); assert.equal(await T.check(c, CHAT, 42, { threat_feed_enabled: true }, kit), true); assert.deepEqual(c.calls, ['delete', ['restrict', 42, false, true]]); assert.ok(!c.calls.includes('BAN')); assert.equal(recs[0].action_type, 'mute');
  T._reset(); withConfirmed([{ kind: 'domain', fingerprint: 'scam-site.com' }]); c = cctx('زر https://scam-site.com/x الآن'); assert.equal(await T.check(c, CHAT, 99, { threat_feed_enabled: true }, kit), true); assert.deepEqual(c.calls, ['delete']);
  c = cctx('نص عادي بلا روابط'); assert.equal(await T.check(c, CHAT, 99, { threat_feed_enabled: true }, kit), false);
});
test('check: لا يمسّ المالك ولا المشرفين', async () => {
  withConfirmed([{ kind: 'user', fingerprint: '1' }, { kind: 'user', fingerprint: '42' }]); const on = { threat_feed_enabled: true };
  let c = cctx('x'); assert.equal(await T.check(c, CHAT, 1, on, { isAdmin: async () => false }), false);
  c = cctx('x', { isAdmin: true }); assert.equal(await T.check(c, CHAT, 42, on, { isAdmin: async () => false }), false);
  c = cctx('x'); assert.equal(await T.check(c, CHAT, 42, on, { isAdmin: async () => true }), false); assert.deepEqual(c.calls, []);
});
test('التنظيف: الأبناء قبل الآباء، وlا حذف للمتجاهَل', async () => {
  const q = []; setEnv({}); T._setDeps({ db: () => ({ run: async (s) => { q.push(s.replace(/\s+/g, ' ')); } }) }); await T.cleanup();
  assert.equal(q.length, 5); assert.match(q[0], /^DELETE FROM sec_threat_sightings/); assert.match(q[1], /^DELETE FROM sec_threat_entries/); assert.match(q[2], /^DELETE FROM sec_threat_sightings/); assert.match(q[3], /^DELETE FROM sec_threat_entries/);
  assert.ok(q.every(s => !/dismissed/.test(s))); assert.ok(/status='watch'/.test(q[1]) && /status='confirmed'/.test(q[3]));
});
test('setStatus: يتحقق ويسجّل في السجل (قروب 0)', async () => {
  setEnv({}); recs.length = 0; T._setDeps({ db: () => ({ get: async (s) => (/SELECT status/.test(s) ? { status: 'watch' } : { id: 3, kind: 'user', fingerprint: '42', status: 'dismissed' }) }) });
  await assert.rejects(T.setStatus(3, 'evil', 1)); const r = await T.setStatus(3, 'dismissed', 9); assert.equal(r.status, 'dismissed');
  assert.equal(recs[0].chat_id, 0); assert.equal(recs[0].actor_id, 9); assert.deepEqual([recs[0].before_state.status, recs[0].after_state.status], ['watch', 'dismissed']);
});
// ───────── مسارات API ─────────
const OWNER = 1, ADMIN = 2;
function api(over) {
  const calls = { plan: 0, exec: 0 }; RATE._clear(); R._clear();
  const rows = [{ chat_id: CHAT, title: 'قروب أ' }, { chat_id: '-1009999999999', title: 'قروب ب' }];
  R._setDeps({ owner: () => String(OWNER), tg: () => ({}), log: quietLog,
    ga: () => ({ isGroupAdminById: async (t, c, u) => u === ADMIN && c === CHAT }),
    db: () => ({ all: async () => rows, get: async () => ({ c: '4' }) }),
    st: () => ({ overviewState: async (c) => ({ score: c === CHAT ? 60 : 80, level: { label: 'جيد' }, verified: false, activeProtections: 5, totalProtections: 15 }), invalidate() {}, diffSnapshots: () => [{ group: 'prot', key: 'a', from: 1, to: 2 }] }),
    led: () => ({ timeline: async () => [{ created_at: new Date(), rule_key: 'prot:link', action_type: 'delete_message', action_mode: 'enforce', target_id: 5 }, { created_at: new Date(), rule_key: 'prot:link', action_type: 'delete_message', action_mode: 'enforce', target_id: 6 }] }),
    un: () => ({ plan: async () => { calls.plan++; return { counts: { revert: 1, conflict: 0, irreversible: 0 }, items: [{ id: 1 }] }; }, execute: async () => { calls.exec++; return { counts: { revert: 1 }, applied: [1], failed: [], raced: [], items: [] }; } }),
    th: () => ({ STATUSES: T.STATUSES, KINDS: T.KINDS, list: async () => [{ id: '3', kind: 'text_hash', fingerprint: 'a'.repeat(64), status: 'watch', hit_count: 2, group_count: 1, sample_meta: {}, last_seen: new Date() }], setStatus: async (id) => (id === 3 ? { id: 3, status: 'confirmed' } : null) }),
    gsc: () => ({ _snap: { snapList: async () => [{ id: '4', label: 'ل', created_at: new Date(), data: 'x' }], snapGet: async (id) => (id < 100 ? { label: 'x', snap: { v: 1 } } : null) }, _pure: { validSnap: () => true } }) });
  return calls;
}
const run = (name, uid, o) => R.H[name]({ uid, params: {}, query: {}, body: {}, ...o });
test('API: تصفية القروبات حسب الصلاحية ومتوسط الدرجة', async () => {
  api(); let r = await run('overview', OWNER); assert.equal(r.body.groupCount, 2); assert.equal(r.body.avgScore, 70); assert.equal(r.body.hourly.length, 24); assert.equal(r.body.groups[0].score, 60);
  r = await run('overview', ADMIN); assert.equal(r.body.groupCount, 1); assert.equal(r.body.groups[0].chat_id, CHAT);
});
test('API: 400 للمعاملات الفاسدة و403 لغير المصرَّح', async () => {
  api(); const P = (o) => ({ params: { chatId: CHAT }, ...o });
  for (const [n, o] of [['timeline', P({ query: { hours: '0' } })], ['timeline', P({ query: { hours: 'x' } })], ['timeline', P({ query: { mode: 'evil' } })], ['timeline', P({ query: { limit: '999' } })], ['timeline', { params: { chatId: 'abc' } }],
    ['diff', P({ query: { from: '1' } })], ['diff', P({ query: { from: '1; DROP', to: '2' } })], ['undo', P({ body: { minutes: 0 } })], ['undo', P({ body: { minutes: 5000 } })], ['undo', P({ body: { dryRun: 'false' } })], ['undo', P({ body: { minutes: '10' } })],
    ['threats', { query: { status: 'x' } }], ['threats', { query: { kind: 'x' } }], ['threats', { query: { limit: '0' } }], ['threats', { query: { offset: '-1' } }]]) assert.equal((await run(n, ADMIN, o)).status, 400, n + JSON.stringify(o));
  assert.equal((await run('timeline', 3, P())).status, 403); assert.equal((await run('undo', 3, P({ body: {} }))).status, 403); assert.equal((await run('timeline', ADMIN, { params: { chatId: '-1009999999999' } })).status, 403);
  assert.equal((await run('threatStatus', ADMIN, { params: { id: '3' }, body: { status: 'confirmed' } })).status, 403);
});
test('API: التراجع Dry-Run افتراضي ولا ينفّذ، والتنفيذ يتطلب dryRun=false وبحدّ معدل', async () => {
  const calls = api(); const P = (b) => ({ params: { chatId: CHAT }, body: b });
  let r = await run('undo', ADMIN, P({})); assert.equal(r.body.dryRun, true); assert.equal(calls.exec, 0); r = await run('undo', ADMIN, P({ dryRun: true, minutes: 30 })); assert.equal(r.body.minutes, 30); assert.equal(calls.exec, 0);
  r = await run('undo', ADMIN, P({ dryRun: false })); assert.equal(r.body.applied, 1); assert.equal(calls.exec, 1);
  for (let i = 0; i < 4; i++) await run('undo', ADMIN, P({ dryRun: false })); assert.equal((await run('undo', ADMIN, P({ dryRun: false }))).status, 429);
});
test('API: الخط الزمني مجمّع، والفرق، والتهديدات، وحالة التهديد للمالك فقط', async () => {
  api(); let r = await run('timeline', ADMIN, { params: { chatId: CHAT } }); assert.equal(r.body.items.length, 1); assert.equal(r.body.items[0].count, 2); assert.equal(r.body.items[0].targets, 2);
  r = await run('diff', ADMIN, { params: { chatId: CHAT }, query: { from: '1', to: '2' } }); assert.equal(r.body.changes.length, 1); assert.equal((await run('diff', ADMIN, { params: { chatId: CHAT }, query: { from: '1', to: '500' } })).status, 404);
  r = await run('snapshots', ADMIN, { params: { chatId: CHAT } }); assert.deepEqual(Object.keys(r.body.items[0]).sort(), ['created_at', 'id', 'label']);
  r = await run('threats', ADMIN, { query: { status: 'all' } }); assert.equal(r.body.items[0].fingerprint.length, 12);
  assert.equal((await run('threatStatus', OWNER, { params: { id: '3' }, body: { status: 'confirmed' } })).status, 200); assert.equal((await run('threatStatus', OWNER, { params: { id: '3' }, body: { status: 'bad' } })).status, 400);
  assert.equal((await run('threatStatus', OWNER, { params: { id: '77' }, body: { status: 'watch' } })).status, 404);
});
test('API: خطأ داخلي → 500 عامة بلا تسريب، والتسجيل يضع المسارات السبعة بصلاحياتها', async () => {
  api(); R._setDeps({ led: () => ({ timeline: async () => { throw new Error('SECRET pg password'); } }) }); let out; const res = { status(c) { out = { c }; return this; }, json(b) { out.b = b; } };
  await R.send(R.H.timeline)({ tgUser: { id: ADMIN }, params: { chatId: CHAT }, query: {}, body: {} }, res); assert.equal(out.c, 500); assert.ok(!JSON.stringify(out.b).includes('SECRET'));
  const reg = []; const router = { get: (...a) => reg.push(['get', ...a]), post: (...a) => reg.push(['post', ...a]) }; const auth = () => {}, perm = (p) => 'perm:' + p, owner = () => 'owner';
  R.mount(router, { auth, requirePerm: perm, requireOwner: owner }); assert.equal(reg.length, 7);
  for (const r of reg) assert.ok(r[2] === auth && (r[3] === 'perm:manage_groups' || r[3] === 'owner'), r[1]);
  assert.equal(reg.find(r => r[1].endsWith('/status'))[3], 'owner');
});
// ───────── التوصيل (ثابت) ─────────
test('التوصيل: api.js وindex.html وgroup_protection وindex.js والواجهة بلا innerHTML', () => {
  const a = read('routes/api.js'), g = read('handlers/group_protection.js'), h = read('public/admin/index.html'), o = read('public/admin/ops.js');
  assert.ok(a.indexOf('SECOPS-P3:routes') > 0 && a.indexOf('SECOPS-P3:routes') < a.lastIndexOf('module.exports = router;'));
  assert.ok(g.indexOf('SECOPS-P3:check') > g.indexOf('SECOPS-P2:shadow') && g.indexOf('SECOPS-P3:check') < g.indexOf('if (!anyLock && !anyProtectionEnabled(settings)) return false;') && g.indexOf('SECOPS-P3:feed') > g.indexOf('SECOPS-P2:viol'));
  assert.ok(read('index.js').indexOf('SECOPS-P3:start') > read('index.js').indexOf('SECOPS-P2:start'));
  for (const m of ['SECOPS-P3:nav', 'SECOPS-P3:script', 'SECOPS-P3:tab', 'SECOPS-P3:load']) assert.ok(h.includes(m), m);
  assert.ok(!/innerHTML|outerHTML|document\.write|insertAdjacentHTML/.test(o)); assert.ok(h.includes("onclick=\"T('stats')\"") && h.includes("loadTop();"));
});
// ───────── واجهة تيليجرام: شبكة التهديدات ─────────
test('الواجهة: شاشة شبكة التهديدات والتبديل', async () => {
  const C = require('../handlers/group_command_center'), sent = [], upd = [];
  C._setDeps({ kb: { btn: (t, d) => ({ text: t, callback_data: d }), build: (r) => ({ reply_markup: { inline_keyboard: r } }) }, helpers: { eos: async (c, t, e) => { sent.push({ t, d: e.reply_markup.inline_keyboard.flat().map(b => b.callback_data) }); } },
    auth: { isGroupAdmin: async () => true, BYPASS: { OWNER: 1 } }, db: { get: async () => ({ c: 7 }) }, log: quietLog(), prot: { getSettings: async () => ({ threat_feed_enabled: !!upd.length }), updateSettings: async (c, p) => { upd.push(p); }, clearSettingsCache() {} } });
  const ctx = { chat: { type: 'private' }, from: { id: 5 }, telegram: {}, answerCbQuery: async () => {} };
  await C.handleCallback(ctx, 'gcc_thr_' + CHAT); assert.ok(sent[0].t.includes('مطفأة') && sent[0].t.includes('<b>7</b>') && sent[0].d.includes('gcc_tho_' + CHAT));
  await C.handleCallback(ctx, 'gcc_tho_' + CHAT); assert.deepEqual(upd, [{ threat_feed_enabled: true }]); assert.ok(sent[1].d.includes('gcc_thx_' + CHAT));
  for (const m of sent) for (const d of m.d) assert.ok(Buffer.byteLength(d) <= 64);
});
