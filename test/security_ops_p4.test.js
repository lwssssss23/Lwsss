'use strict';
/* SECOPS-MANAGED:p4 */
// المرحلة 4: إنفاذ أذكى — التقاط الأوامر اليدوية، سمعة الأعضاء، لوحة المالك — بوحدات مزيّفة.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const CTX = require('../utils/sec_ctx'), LED = require('../utils/sec_ledger'), WATCH = require('../utils/sec_tgwatch'), REP = require('../utils/sec_reputation');
const CHAT = '-1001234567890';
const ledger = (now) => { LED._reset(); const db = { rows: [], run: async (q, p) => { db.rows.push(p); } }; LED._setDeps({ db: () => db, now: now || (() => Date.now()), log: () => ({ info() {}, warn() {} }) }); return db; };
const as = (actor, over, fn) => CTX.run(Object.assign({ from: { id: actor }, message: { text: '/x' } }, over), fn);
const types = async (db) => { await LED.flush(); const o = []; for (const p of db.rows) for (let i = 0; i < p.length; i += 11) o.push(p[i + 5]); return o; };

test('السياق: مصدر الإجراء لوحة/أمر/نظام', async () => {
  const get = (c) => CTX.run(c, async () => CTX.current().source);
  assert.equal(await get({ from: { id: 1 }, callbackQuery: {} }), 'panel'); assert.equal(await get({ from: { id: 1 }, message: {} }), 'command'); assert.equal(await get({ from: { id: 1 } }), 'system');
});
test('السجل: إزالة التكرار خلال 5 ثوانٍ فقط ولنفس الإجراء', async () => {
  let t = 1000; const db = ledger(() => t); const rec = (type, tgt) => LED.record({ chat_id: CHAT, actor_id: 1, action_type: type, target_id: tgt || 9 });
  assert.equal(rec('ban'), true); assert.equal(rec('ban'), false); assert.equal(rec('kick'), false, 'حظر ثم طرد = نفس الحدث'); assert.equal(rec('mute'), true); assert.equal(rec('mute'), false); assert.equal(rec('ban', 10), true);
  t += 6000; assert.equal(rec('ban'), true, 'بعد 5 ثوانٍ حدث جديد'); assert.equal(LED.record({ chat_id: CHAT, action_type: 'warn', target_id: 9 }), true); assert.equal(LED.record({ chat_id: CHAT, action_type: 'warn', target_id: 9 }), true, 'التحذير غير مشمول');
});
test('السجل: حظر يتبعه فك حظر فوري = طرد (قبل الإرسال فقط)', async () => {
  const db = ledger(); LED.record({ chat_id: CHAT, actor_id: 1, action_type: 'ban', target_id: 9, after_state: { kind: 'member', status: 'kicked' } });
  assert.equal(LED.convertRecent(CHAT, 9, 'ban', 'kick'), true); assert.deepEqual(await types(db), ['kick']); assert.equal(LED.convertRecent(CHAT, 9, 'ban', 'kick'), false);
});
test('tgwatch: يلتقط حظر وكتم المشرف اليدوي، ويتجاهل غيرهما', async () => {
  const db = ledger(); const O = (m, p, r) => as(7, {}, async () => WATCH.observe(m, Object.assign({ chat_id: CHAT, user_id: 9 }, p), r === undefined ? true : r));
  assert.equal(await O('banChatMember', {}), true); assert.equal(await O('restrictChatMember', { user_id: 10, permissions: { can_send_messages: false }, until_date: 123 }), true);
  assert.equal(await O('restrictChatMember', { user_id: 11, permissions: { can_send_messages: true } }), false, 'فك كتم'); assert.equal(await O('sendMessage', {}), false); assert.equal(await O('banChatMember', { user_id: 12 }, false), false);
  assert.equal(await as(7, {}, async () => WATCH.observe('banChatMember', { chat_id: CHAT, user_id: 7 }, true)), false, 'لا يسجّل إجراءً على صاحب الرسالة نفسه (الإنفاذ الآلي)');
  assert.equal(WATCH.observe('banChatMember', { chat_id: CHAT, user_id: 9 }, true), false, 'بلا سياق/مهام خلفية');
  assert.equal(await as(7, { message: undefined }, async () => WATCH.observe('banChatMember', { chat_id: CHAT, user_id: 13 }, true)), false, 'تحديث نظام');
  assert.equal(await as(7, {}, async () => CTX.suppress(async () => WATCH.observe('banChatMember', { chat_id: CHAT, user_id: 14 }, true))), false, 'أثناء التراجع');
  assert.deepEqual(await types(db), ['ban', 'mute']);
});
test('tgwatch: /kick (حظر ثم فك) يُسجَّل طرداً، ولا يرمي عند الخلل', async () => {
  const db = ledger(); await as(7, {}, async () => { WATCH.observe('banChatMember', { chat_id: CHAT, user_id: 9 }, true); WATCH.observe('unbanChatMember', { chat_id: CHAT, user_id: 9, only_if_banned: true }, true); });
  assert.deepEqual(await types(db), ['kick']); assert.equal(WATCH.observe('banChatMember', null, true), false); WATCH._setDeps({ led: () => { throw new Error('x'); } });
  assert.equal(await as(7, {}, async () => WATCH.observe('banChatMember', { chat_id: CHAT, user_id: 1 }, true)), false);
});
// ───────── السمعة ─────────
test('السمعة: الخصومات والسقوف وعدم العدّ المزدوج والمستويات', () => {
  const S = REP.scoreFacts; assert.equal(S({}).score, 100); assert.equal(S({}).level.key, 'trusted');
  assert.equal(S({ v7: 2, v30: 2 }).score, 100 - 2 * REP.W.v7, 'الأسبوعي ضمن الشهري لا يُعدّ مرتين');
  assert.equal(S({ v7: 3, v30: 5 }).score, 100 - 3 * REP.W.v7 - 2 * REP.W.v30); assert.equal(S({ v7: 99, v30: 99 }).score, 100 - REP.W.v7Cap - 0, 'سقف الأسبوعي');
  assert.equal(S({ banned: true }).score, 75); assert.equal(S({ net: 'confirmed' }).level.key, 'normal'); assert.equal(S({ net: 'confirmed', banned: true, v7: 4, warns: 2 }).level.key, 'risk');
  assert.equal(S({ v7: 99, v30: 999, warns: 99, banned: true, kicks30: 99, mutes30: 99, cross: 99, net: 'confirmed' }).score, 0);
  const r = S({ warns: 2, v7: 1 }); assert.equal(r.reasons[0].penalty >= r.reasons[1].penalty, true); assert.ok(r.reasons.every(x => /[\u0600-\u06ff]/.test(x.text)));
});
test('السمعة: riskiest تجمع الحقائق من الجداول وتُرتّب الأخطر أولاً', async () => {
  const q = []; REP._setDeps({ db: () => ({ all: async (sql, p) => { q.push(sql); if (/GROUP BY user_id ORDER BY/.test(sql)) return [{ user_id: '1' }, { user_id: '2' }];
    if (/FROM group_violations WHERE chat_id=\$1 AND user_id/.test(sql)) return [{ user_id: '1', v7: '5', v30: '8' }, { user_id: '2', v7: '1', v30: '1' }];
    if (/group_warns/.test(sql)) return [{ user_id: '1', c: '2' }]; if (/group_bans/.test(sql)) return [{ user_id: '1' }]; if (/sec_audit_ledger/.test(sql)) return [{ target_id: '1', action_type: 'kick', c: '1' }];
    if (/chat_id <> \$1/.test(sql)) return [{ user_id: '1', c: '2' }]; if (/group_members/.test(sql)) return [{ user_id: '1', username: 'bad', first_name: 'سيئ' }]; if (/sec_threat_entries/.test(sql)) return [{ fingerprint: '1', status: 'watch' }]; return []; } }) });
  const l = await REP.riskiest(CHAT, 8); assert.deepEqual(l.map(x => x.user_id), ['1', '2']); assert.ok(l[0].score < l[1].score); assert.equal(l[0].name, 'سيئ'); assert.equal(l[1].name, '2');
  assert.deepEqual(l[0].facts, { v7: 5, v30: 8, warns: 2, banned: true, kicks30: 1, mutes30: 0, cross: 2, net: 'watch' });
  assert.ok(q.every(s => !/\$[0-9]+\s*\|\|/.test(s)), 'لا دمج نصوص في SQL'); REP._setDeps({ db: () => ({ all: async () => [] }) }); assert.deepEqual(await REP.riskiest(CHAT), []);
});
// ───────── الواجهة ─────────
const C = require('../handlers/group_command_center');
function ui(over) {
  const env = Object.assign({ owner: '5', uid: 5, type: 'private', chats: [{ chat_id: '-1001', title: 'أ' }, { chat_id: '-1002', title: 'ب' }, { chat_id: '-1003', title: 'ج' }] }, over || {}); env.sent = []; env.alerts = [];
  const ctx = { chat: { type: env.type }, from: { id: env.uid }, telegram: {}, answerCbQuery: async (t, o) => { env.alerts.push([t, o]); } };
  const state = (score, verified) => ({ score, level: { icon: '🟡', label: 'جيد' }, verified, activeProtections: 3, totalProtections: 15 });
  C._setDeps({ kb: { btn: (t, d) => ({ text: t, callback_data: d }), build: (r) => ({ reply_markup: { inline_keyboard: r } }) }, helpers: { eos: async (c, t, e) => { env.sent.push({ t, d: e.reply_markup.inline_keyboard.flat().map(b => b.callback_data) }); } },
    auth: { isGroupAdmin: async () => true, BYPASS: { OWNER: 1 } }, owner: () => env.owner, log: { info() {}, warn() {} }, db: { get: async () => ({ title: 'قروب' }), all: async () => env.chats },
    st: { overviewState: async (c) => state(c === '-1001' ? 40 : 80, c !== '-1003'), invalidate() {}, fmt: require('../utils/sec_state').fmt, getUnifiedSecurityState: async () => require('../utils/sec_state').computeUnified({ prot: {}, gax: {}, gpc: {}, tg: null }) },
    rep: { riskiest: async () => [{ user_id: '77', name: 'مخالف', username: 'bad', score: 30, level: { icon: '🔴', label: 'خطِر' }, facts: { v7: 4, warns: 2 }, reasons: [] }],
      memberReport: async () => ({ user_id: '77', name: 'مخالف', username: 'bad', score: 30, level: { icon: '🔴', label: 'خطِر' }, reasons: [{ penalty: 24, text: 'مخالفات آخر 7 أيام: 4' }] }) } });
  env.ctx = ctx; return env;
}
test('الواجهة: سمعة الأعضاء والتفاصيل وزر بطاقة العضو القائمة', async () => {
  const env = ui(); await C.handleCallback(env.ctx, 'gcc_rep_' + CHAT); await C.handleCallback(env.ctx, 'gcc_repu_77_' + CHAT);
  assert.ok(env.sent[0].t.includes('مخالف') && env.sent[0].d.includes('gcc_repu_77_' + CHAT)); assert.ok(env.sent[1].t.includes('30/100') && env.sent[1].d.includes('gah_user_77_' + CHAT));
  for (const m of env.sent) for (const d of m.d) assert.ok(Buffer.byteLength(d) <= 64, d);
  await C.handleCallback(env.ctx, 'gcc_enf_' + CHAT); assert.ok(env.sent.at(-1).d.includes('gcc_rep_' + CHAT)); for (const bad of ['gcc_repu_x_' + CHAT, 'gcc_repu_' + CHAT]) assert.equal(await C.handleCallback(env.ctx, bad), false);
});
test('الواجهة: لوحة المالك للمالك فقط، وتحويل gsc_global، والمتوسط وغير المتحقَّق', async () => {
  let env = ui(); await C.handleCallback(env.ctx, 'gcc_glob'); const t = env.sent[0].t; assert.ok(t.includes('<b>3</b>') && t.includes('<b>67/100</b>') && t.includes('1 قروب غير متحقَّق'));
  assert.ok(t.indexOf('40') < t.indexOf('80'), 'الأضعف أولاً'); assert.ok(env.sent[0].d.includes('gcc_home_-1001') && env.sent[0].d.includes('gp_panel'));
  env = ui({ uid: 6 }); await C.handleCallback(env.ctx, 'gcc_glob'); assert.equal(env.sent.length, 0); assert.equal(env.alerts[0][1].show_alert, true);
  env = ui(); await C.route(env.ctx, 'gsc_global', 'group_security_center'); assert.ok(env.sent[0].t.includes('لوحة المالك'));
  const old = []; env = ui({ uid: 6 }); C._setDeps({ old: () => (m) => ({ handleCallback: async (c, d) => { old.push([m, d]); } }) }); await C.route(env.ctx, 'gsc_global', 'group_security_center'); assert.deepEqual(old, [['group_security_center', 'gsc_global']]);
  env = ui(); await C.handleCallback(env.ctx, 'gcc_home_' + CHAT); assert.ok(env.sent[0].d.includes('gcc_glob')); env = ui({ uid: 6 }); await C.handleCallback(env.ctx, 'gcc_home_' + CHAT); assert.ok(!env.sent[0].d.includes('gcc_glob'));
});
test('التوصيل: index.js وcallbacks.js', () => {
  const i = read('index.js'), c = read('bot/callbacks.js');
  assert.ok(i.indexOf('SECOPS-P4:watch') > i.indexOf("require('./utils/private_tools').record(method")); assert.ok(c.indexOf("{ p: 'gsc_global',") > 0 && c.indexOf("{ p: 'gsc_global',") < c.indexOf("{ p: 'gp_',"));
});
