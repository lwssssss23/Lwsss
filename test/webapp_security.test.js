'use strict';
// يشغّل routes/api.js ووسيط البوت الحقيقيين مع بدائل لـ express وقاعدة البيانات وRedis
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const Module = require('module');

process.env.BOT_TOKEN = '123:TEST';
process.env.OWNER_ID = '1';

const users = new Map(); // id -> is_banned
const admins = new Map(); // id -> permissions
const redis = new Map(); // يحاكي Upstash
const norm = s => s.replace(/\s+/g, ' ');
const db = {
  get: async (sql, [id] = []) => {
    const q = norm(sql); id = Number(id);
    if (q.includes('FROM users')) return users.has(id) ? { is_banned: users.get(id) } : undefined;
    if (q.includes('FROM admins')) return admins.has(id) ? { permissions: admins.get(id), 1: 1 } : undefined;
  },
  run: async (sql, p = []) => {
    const q = norm(sql);
    if (q.startsWith('UPDATE users SET is_banned')) users.set(Number(p[1]), p[0]);
    if (q.startsWith('DELETE FROM admins')) admins.delete(Number(p[0]));
    if (q.startsWith('INSERT INTO admins')) admins.set(Number(p[0]), p[2]);
  },
  all: async () => [],
  getSetting: async () => null,
};

const routes = [], global_ = [];
const router = {
  use: fn => { if (fn.length < 4) global_.push(fn); }, // معالج الأخطاء (4 وسائط) لا يُشغَّل هنا
  get: (p, ...h) => routes.push(['GET', p, h]),
  post: (p, ...h) => routes.push(['POST', p, h]),
  put: (p, ...h) => routes.push(['PUT', p, h]),
  delete: (p, ...h) => routes.push(['DELETE', p, h]),
};
const multer = () => ({ single: () => (req, res, next) => next() });
multer.memoryStorage = () => ({});

const file = rel => path.join(__dirname, '..', rel + '.js');
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const stubs = new Map([
  [file('database/db'), db],
  [file('database/content'), { getSpecs: async () => [] }],
  [file('database/files'), {}],
  [file('database/interactions'), {}],
  [file('database/points'), { checkDailyLogin: async () => {} }],
  [file('handlers/group'), { smartSearch: async () => [] }],
  [file('handlers/start'), {}],
  [file('utils/channelGuard'), {}],
  [file('utils/logger'), quiet],
  [file('utils/redisClient'), {
    getRedisClient: () => ({ get: async k => redis.get(k) ?? null, set: async (k, v) => redis.set(k, v) }),
  }],
  [file('routes/security_ops_routes'), { mount() {} }],
]);
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'express') return { Router: () => router };
  if (request === 'multer') return multer;
  if (request.startsWith('.')) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (stubs.has(resolved)) return stubs.get(resolved);
  }
  return load.apply(this, arguments);
};

require('../routes/api');
const { authMiddleware } = require('../middlewares/auth');

function initData(id) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) });
  const check = [...p.keys()].sort().map(k => `${k}=${p.get(k)}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.BOT_TOKEN).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

let ip = 0;
async function call(method, route, uid, { params = {}, body = {}, raw } = {}) {
  const found = routes.find(r => r[0] === method && r[1] === route);
  assert.ok(found, 'route ' + route);
  const req = { headers: { 'x-init-data': raw ?? initData(uid) }, params, body, query: {}, ip: 'ip' + ip++ };
  const out = { status: 200, body: null };
  let done = false;
  const res = {
    status(c) { out.status = c; return res; },
    json(b) { out.body = b; done = true; return res; },
    set() { return res; },
  };
  for (const h of [...global_, ...found[2]]) {
    let next = false;
    await h(req, res, err => { if (err) throw err; next = true; });
    if (done || !next) break;
  }
  return out;
}

async function botSees(uid) {
  const ctx = { from: { id: uid }, chat: { type: 'group' }, replies: [], passed: false, reply: async t => ctx.replies.push(t) };
  await authMiddleware(ctx, async () => { ctx.passed = true; });
  return ctx;
}

test('initData مزوّر مرفوض', async () => {
  const r = await call('GET', '/specialties', 0, { raw: 'user=%7B%22id%22%3A1%7D&hash=00' });
  assert.strictEqual(r.status, 401);
});

test('المحظور مرفوض، والمالك والمشرف مستثنيان كما في البوت', async () => {
  users.set(10, 1); users.set(1, 1); users.set(20, 1); admins.set(20, 'upload');
  assert.strictEqual((await call('GET', '/specialties', 10)).status, 403);
  assert.strictEqual((await call('GET', '/specialties', 1)).status, 200);
  assert.strictEqual((await call('GET', '/specialties', 20)).status, 200);
  assert.strictEqual((await call('GET', '/specialties', 11)).status, 200);
});

test('الحظر ورفعه من التطبيق يسريان فوراً في البوت', async () => {
  users.set(30, 0);
  assert.ok((await botSees(30)).passed); // يملأ كاش البوت وRedis بـ 0
  await call('POST', '/admin/ban/:id', 1, { params: { id: '30' }, body: { ban: true } });
  assert.strictEqual((await botSees(30)).passed, false);
  assert.strictEqual((await call('GET', '/specialties', 30)).status, 403);
  assert.strictEqual(redis.get('ban_30'), 1);
  await call('POST', '/admin/ban/:id', 1, { params: { id: '30' }, body: { ban: false } });
  assert.ok((await botSees(30)).passed);
  assert.strictEqual(redis.get('ban_30'), 0);
});

test('إزالة المشرف تسحب صلاحيته فوراً من الـAPI والبوت', async () => {
  admins.set(40, 'ban_users'); users.set(41, 0);
  const ban = () => call('POST', '/admin/ban/:id', 40, { params: { id: '41' }, body: { ban: false } });
  assert.strictEqual((await ban()).status, 200);
  assert.strictEqual((await botSees(40)).isAdmin, true);
  await call('POST', '/admin/removeadmin/:id', 1, { params: { id: '40' } });
  assert.strictEqual((await ban()).status, 403);
  assert.strictEqual((await botSees(40)).isAdmin, false);
});
