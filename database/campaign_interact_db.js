'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  database/campaign_interact_db.js — Taline Campaign Manager: التفاعلات (المرحلة 7)
 * ════════════════════════════════════════════════════════════
 *  ستة جداول إضافية (IF NOT EXISTS)، مفاتيحها الأجنبية بين جداول campaign_* فقط:
 *   - campaign_interactions       : إعداد زر تفاعلي (JSON) لكل زر.
 *   - campaign_interaction_state  : حالة (مغلق/سُحب) لكل (منشور، زر). صفها يُقفل (FOR UPDATE) لتسلسل كل التصويتات على المنشور الواحد.
 *   - campaign_votes              : أصوات التصويت والمسابقة. UNIQUE(منشور، زر، مستخدم، خيار).
 *   - campaign_draw_entries       : المشاركون في السحب. UNIQUE(منشور، زر، مستخدم) = مشاركة واحدة.
 *   - campaign_draw_winners       : الفائزون. UNIQUE(منشور، زر، مستخدم)؛ والسحب مرة واحدة لكل (منشور، زر).
 *   - campaign_poll_messages      : رسائل الاستطلاعات الأصلية المنشورة (للحذف مع المنشور).
 *  منع التكرار: نمط once/change/multi يُطبَّق داخل معاملة تقفل حالة (منشور، زر)، فلا يتجاوزه ضغطان متزامنان.
 *  دوال الجمهور (vote/join/postByMessage/publicButton/countsFor) لا تتحقق من المالك عمداً (المستخدم العادي يصوّت)،
 *  ودوال المالك (config/close/draw/polls...) تتحقق من OWNER_ID وتربط كل استعلام بالمالك.
 */
const crypto = require('crypto');
const logger = require('../utils/logger');
const IX = require('../utils/campaign_interact_cfg');

const MIGRATION_LOCK_KEY = 7301005;
const INTERACT_TABLES = ['campaign_interactions', 'campaign_interaction_state', 'campaign_votes', 'campaign_draw_entries', 'campaign_draw_winners', 'campaign_poll_messages'];
const TOUCH_SQL = `UPDATE campaigns SET version = version + 1, updated_at = NOW(),
                   status = CASE WHEN status = 'ready' THEN 'draft' ELSE status END WHERE id = $1`;
const MESSAGES = Object.freeze({
  not_owner: 'هذه العملية للمالك فقط.', invalid_id: 'معرّف غير صالح.', not_found: 'العنصر غير موجود أو محذوف.', invalid: 'قيمة غير صالحة.',
  no_candidates: 'لا يوجد مرشحون للسحب.', closed: 'أُغلق باب المشاركة.',
});
const fail = (code, message, extra) => ({ ok: false, code, message: message || MESSAGES[code] || MESSAGES.invalid, ...(extra || {}) });
const okr = (data, extra) => ({ ok: true, data, ...(extra || {}) });
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const INT4_MAX = 2147483647;
function toId(v) { const n = typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : v; return isInt(n) && n > 0 && n <= INT4_MAX ? n : null; }
const toUserId = (v) => { const n = typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : v; return Number.isSafeInteger(n) && n > 0 ? n : null; };
const cleanName = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>&]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
const OWNED_TARGET_SQL = `SELECT t.id, t.campaign_id, t.chat_id, t.title, t.kind FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id WHERE t.id = $1 AND r.owner_id = $2 AND t.status IN ('sent','partial','unknown')`;
const LOCK_TARGET_SQL = 'SELECT t.id FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id WHERE t.id = $1 AND r.owner_id = $2 FOR UPDATE';

function buildStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS campaign_interactions (
       button_id  INTEGER PRIMARY KEY REFERENCES campaign_buttons(id) ON DELETE CASCADE,
       config     TEXT NOT NULL DEFAULT '{}',
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE TABLE IF NOT EXISTS campaign_interaction_state (
       target_id INTEGER NOT NULL REFERENCES campaign_publish_targets(id) ON DELETE CASCADE,
       button_id INTEGER NOT NULL,
       closed    SMALLINT NOT NULL DEFAULT 0,
       drawn_at  TIMESTAMPTZ,
       PRIMARY KEY (target_id, button_id)
     )`,
    `CREATE TABLE IF NOT EXISTS campaign_votes (
       id           BIGSERIAL PRIMARY KEY,
       target_id    INTEGER NOT NULL REFERENCES campaign_publish_targets(id) ON DELETE CASCADE,
       button_id    INTEGER NOT NULL,
       user_id      BIGINT NOT NULL,
       opt          SMALLINT NOT NULL,
       display_name TEXT NOT NULL DEFAULT '',
       created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ux_campaign_votes UNIQUE (target_id, button_id, user_id, opt)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_votes_post ON campaign_votes (target_id, button_id)`,
    `CREATE TABLE IF NOT EXISTS campaign_draw_entries (
       id           BIGSERIAL PRIMARY KEY,
       target_id    INTEGER NOT NULL REFERENCES campaign_publish_targets(id) ON DELETE CASCADE,
       button_id    INTEGER NOT NULL,
       user_id      BIGINT NOT NULL,
       display_name TEXT NOT NULL DEFAULT '',
       joined_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ux_campaign_draw_entries UNIQUE (target_id, button_id, user_id)
     )`,
    `CREATE TABLE IF NOT EXISTS campaign_draw_winners (
       id           BIGSERIAL PRIMARY KEY,
       target_id    INTEGER NOT NULL REFERENCES campaign_publish_targets(id) ON DELETE CASCADE,
       button_id    INTEGER NOT NULL,
       user_id      BIGINT NOT NULL,
       display_name TEXT NOT NULL DEFAULT '',
       drawn_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ux_campaign_draw_winners UNIQUE (target_id, button_id, user_id)
     )`,
    `CREATE TABLE IF NOT EXISTS campaign_poll_messages (
       id         BIGSERIAL PRIMARY KEY,
       target_id  INTEGER NOT NULL REFERENCES campaign_publish_targets(id) ON DELETE CASCADE,
       button_id  INTEGER NOT NULL,
       chat_id    BIGINT NOT NULL,
       message_id BIGINT NOT NULL,
       is_deleted SMALLINT NOT NULL DEFAULT 0,
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ux_campaign_poll_messages UNIQUE (chat_id, message_id)
     )`,
  ];
}

async function migrate() {
  const { getPg } = require('./db');
  const pg = getPg(); if (!pg) return false;
  const client = await pg.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    for (const sql of buildStatements()) await client.query(sql);
    await client.query('COMMIT');
    logger.info('✅ [CampaignInteractDB] schema ready (' + INTERACT_TABLES.length + ' tables)');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* تجاهل */ }
    throw e;
  } finally { client.release(); }
}

function createInteractDb(deps = {}) {
  const dbm = () => deps.db || require('./db');
  const ownerEnv = () => (deps.ownerId !== undefined ? deps.ownerId : process.env.OWNER_ID);
  const rand = deps.rand || ((max) => crypto.randomInt(max));
  function denyUnlessOwner(uid) {
    const o = String(ownerEnv() == null ? '' : ownerEnv()).trim(); const u = String(uid == null ? '' : uid);
    if (!/^[1-9]\d{0,19}$/.test(o) || !/^[1-9]\d{0,19}$/.test(u) || o !== u) return fail('not_owner');
    return null;
  }
  async function tx(fn) {
    const pg = dbm().getPg(); if (!pg) throw new Error('campaign_interact_db: لا اتصال قاعدة بيانات');
    const client = await pg.connect(); let finished = false;
    try {
      await client.query('BEGIN');
      const q = async (sql, params) => (await client.query(sql, params || [])).rows;
      const res = await fn(q);
      if (res && res.ok === false && !res.commit) { await client.query('ROLLBACK'); finished = true; return res; }
      await client.query('COMMIT'); finished = true;
      if (res && res.commit) { const { commit, ...rest } = res; return rest; }
      return res;
    } catch (e) {
      if (!finished) { try { await client.query('ROLLBACK'); } catch (_) { /* منتهية */ } }
      throw e;
    } finally { client.release(); }
  }

  // ───────── إعداد الأزرار (المالك) ─────────
  /** Map(buttonId → إعداد مطبَّع) لأزرار الحملة التفاعلية؛ يلزم kinds من الأزرار نفسها لأن التطبيع يعتمد النوع. */
  async function configsFor(uid, campaignId, buttons) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const cid = toId(campaignId); if (!cid) return fail('invalid_id');
    const rows = await dbm().all(`SELECT i.button_id, i.config FROM campaign_interactions i JOIN campaign_buttons b ON b.id = i.button_id JOIN campaigns c ON c.id = b.campaign_id
      WHERE b.campaign_id = $1 AND c.owner_id = $2 AND c.is_deleted = 0`, [cid, String(uid)]);
    const raw = new Map(rows.map((r) => [r.button_id, r.config]));
    const out = new Map();
    for (const b of buttons || []) if (IX.isInteractive(b.kind)) out.set(b.id, IX.parse(b.kind, raw.get(b.id)));
    return okr(out);
  }
  async function getConfig(uid, buttonId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const bid = toId(buttonId); if (!bid) return fail('invalid_id');
    const r = (await dbm().all(`SELECT b.kind, i.config FROM campaign_buttons b JOIN campaigns c ON c.id = b.campaign_id LEFT JOIN campaign_interactions i ON i.button_id = b.id
      WHERE b.id = $1 AND c.owner_id = $2 AND c.is_deleted = 0`, [bid, String(uid)]))[0];
    if (!r || !IX.isInteractive(r.kind)) return fail('not_found', 'الزر غير موجود أو ليس تفاعلياً.');
    return okr({ kind: r.kind, cfg: IX.parse(r.kind, r.config) });
  }
  /** تعديل ذرّي للإعداد: fn(cfg, kind) تعيد إعداداً جديداً أو {error}. تعديل الإعداد تعديل محتوى: يرفع إصدار الحملة ويعيد الجاهزة مسودة. */
  async function updateConfig(uid, buttonId, fn) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const bid = toId(buttonId); if (!bid) return fail('invalid_id');
    const pre = (await dbm().all('SELECT campaign_id, kind FROM campaign_buttons WHERE id = $1', [bid]))[0];
    if (!pre || !IX.isInteractive(pre.kind)) return fail('not_found', 'الزر غير موجود أو ليس تفاعلياً.');
    return tx(async (q) => {
      const c = (await q('SELECT * FROM campaigns WHERE id = $1 AND owner_id = $2 AND is_deleted = 0 FOR UPDATE', [pre.campaign_id, String(uid)]))[0];
      if (!c) return fail('not_found', 'الحملة غير موجودة أو محذوفة.');
      const cur = (await q('SELECT config FROM campaign_interactions WHERE button_id = $1', [bid]))[0];
      const before = IX.parse(pre.kind, cur && cur.config);
      const next = fn({ ...before, o: before.o ? before.o.slice() : undefined }, pre.kind);
      if (!next || next.error) return fail('invalid', (next && next.error) || MESSAGES.invalid);
      const json = IX.serialize(pre.kind, next);
      if (json.length > IX.LIM.JSON) return fail('invalid', 'الإعداد أطول من المسموح.');
      if (cur && cur.config === json) return okr({ cfg: IX.parse(pre.kind, json), kind: pre.kind, unchanged: true });
      await q('INSERT INTO campaign_interactions (button_id, config) VALUES ($1,$2) ON CONFLICT (button_id) DO UPDATE SET config = EXCLUDED.config, updated_at = NOW()', [bid, json]);
      await q(TOUCH_SQL, [c.id]);
      return okr({ cfg: IX.parse(pre.kind, json), kind: pre.kind, unchanged: false });
    });
  }

  // ───────── الجمهور ─────────
  const postByMessage = async (chatId, messageId) => {
    if (!/^-?\d{1,20}$/.test(String(chatId)) || !Number.isSafeInteger(messageId) || messageId <= 0) return null;
    return (await dbm().all('SELECT m.target_id, m.campaign_id FROM campaign_post_messages m WHERE m.chat_id = $1 AND m.message_id = $2 AND m.is_deleted = 0', [String(chatId), messageId]))[0] || null;
  };
  const publicButton = async (buttonId, campaignId) => {
    const bid = toId(buttonId), cid = toId(campaignId); if (!bid || !cid) return null;
    return (await dbm().all(`SELECT b.id, b.kind, b.label, b.enabled, b.style, c.status, c.is_deleted, i.config FROM campaign_buttons b JOIN campaigns c ON c.id = b.campaign_id
      LEFT JOIN campaign_interactions i ON i.button_id = b.id WHERE b.id = $1 AND b.campaign_id = $2`, [bid, cid]))[0] || null;
  };
  const toCounts = (rows, entries, n) => { const byOpt = Array.from({ length: n }, () => 0); for (const r of rows) if (r.opt >= 0 && r.opt < n) byOpt[r.opt] = r.n; return { byOpt, entries: entries || 0 }; };
  async function countsFor(targetId, buttonId, nOpts) {
    const tid = toId(targetId), bid = toId(buttonId); if (!tid || !bid) return { byOpt: [], entries: 0 };
    const v = await dbm().all('SELECT opt, COUNT(*)::int AS n FROM campaign_votes WHERE target_id = $1 AND button_id = $2 GROUP BY opt', [tid, bid]);
    const e = await dbm().get('SELECT COUNT(*)::int AS n FROM campaign_draw_entries WHERE target_id = $1 AND button_id = $2', [tid, bid]);
    return toCounts(v, e ? e.n : 0, nOpts || 0);
  }
  /** أعداد كل أزرار المنشور (لتحديث لوحته): Map(buttonId → {byOpt:[], entries}). byOpt بطول الخيارات المعروفة من buttons. */
  async function countsForTarget(targetId, buttons) {
    const tid = toId(targetId); const out = new Map(); if (!tid) return out;
    const v = await dbm().all('SELECT button_id, opt, COUNT(*)::int AS n FROM campaign_votes WHERE target_id = $1 GROUP BY button_id, opt', [tid]);
    const e = await dbm().all('SELECT button_id, COUNT(*)::int AS n FROM campaign_draw_entries WHERE target_id = $1 GROUP BY button_id', [tid]);
    for (const b of buttons || []) {
      const n = b.cfg && b.cfg.o ? b.cfg.o.length : 0;
      out.set(b.id, toCounts(v.filter((r) => r.button_id === b.id), (e.find((r) => r.button_id === b.id) || {}).n, n));
    }
    return out;
  }
  const lockState = async (q, tid, bid) => {
    await q('INSERT INTO campaign_interaction_state (target_id, button_id) VALUES ($1,$2) ON CONFLICT (target_id, button_id) DO NOTHING', [tid, bid]);
    return (await q('SELECT closed, drawn_at FROM campaign_interaction_state WHERE target_id = $1 AND button_id = $2 FOR UPDATE', [tid, bid]))[0];
  };
  /** تصويت/إجابة. mode: once|change|multi. يعيد code: voted|changed|removed|same|already|closed. */
  async function vote({ targetId, buttonId, userId, name, opt, mode, nOpts }) {
    const tid = toId(targetId), bid = toId(buttonId), uid = toUserId(userId);
    if (!tid || !bid || !uid || !IX.MODES.includes(mode) || !isInt(opt) || opt < 0 || opt >= nOpts || nOpts > IX.LIM.OPTS_CB_MAX) return fail('invalid');
    const nm = cleanName(name);
    return tx(async (q) => {
      const st = await lockState(q, tid, bid);
      if (st && Number(st.closed) === 1) return fail('closed', undefined, { code: 'closed' });
      const mine = (await q('SELECT opt FROM campaign_votes WHERE target_id = $1 AND button_id = $2 AND user_id = $3', [tid, bid, uid])).map((r) => r.opt);
      let code;
      if (mode === 'once') {
        if (mine.length) code = 'already';
        else { await q('INSERT INTO campaign_votes (target_id, button_id, user_id, opt, display_name) VALUES ($1,$2,$3,$4,$5)', [tid, bid, uid, opt, nm]); code = 'voted'; }
      } else if (mode === 'change') {
        if (mine.length === 1 && mine[0] === opt) code = 'same';
        else {
          if (mine.length) await q('DELETE FROM campaign_votes WHERE target_id = $1 AND button_id = $2 AND user_id = $3', [tid, bid, uid]);
          await q('INSERT INTO campaign_votes (target_id, button_id, user_id, opt, display_name) VALUES ($1,$2,$3,$4,$5)', [tid, bid, uid, opt, nm]);
          code = mine.length ? 'changed' : 'voted';
        }
      } else if (mine.includes(opt)) { await q('DELETE FROM campaign_votes WHERE target_id = $1 AND button_id = $2 AND user_id = $3 AND opt = $4', [tid, bid, uid, opt]); code = 'removed'; }
      else { await q('INSERT INTO campaign_votes (target_id, button_id, user_id, opt, display_name) VALUES ($1,$2,$3,$4,$5)', [tid, bid, uid, opt, nm]); code = 'voted'; }
      const rows = await q('SELECT opt, COUNT(*)::int AS n FROM campaign_votes WHERE target_id = $1 AND button_id = $2 GROUP BY opt', [tid, bid]);
      return okr({ code, mine: code === 'already' ? mine : undefined, counts: toCounts(rows, 0, nOpts) });
    });
  }
  async function join({ targetId, buttonId, userId, name }) {
    const tid = toId(targetId), bid = toId(buttonId), uid = toUserId(userId); if (!tid || !bid || !uid) return fail('invalid');
    const nm = cleanName(name);
    return tx(async (q) => {
      const st = await lockState(q, tid, bid);
      if (st && Number(st.closed) === 1) return fail('closed', undefined, { code: 'closed' });
      const has = (await q('SELECT 1 AS x FROM campaign_draw_entries WHERE target_id = $1 AND button_id = $2 AND user_id = $3', [tid, bid, uid]))[0];
      let code = 'already';
      if (!has) { await q('INSERT INTO campaign_draw_entries (target_id, button_id, user_id, display_name) VALUES ($1,$2,$3,$4)', [tid, bid, uid, nm]); code = 'joined'; }
      const n = (await q('SELECT COUNT(*)::int AS n FROM campaign_draw_entries WHERE target_id = $1 AND button_id = $2', [tid, bid]))[0].n;
      return okr({ code, counts: { byOpt: [], entries: n } });
    });
  }

  // ───────── إدارة المالك: حالة وسحب ─────────
  const owned = async (uid, tid) => { const r = (await dbm().all(OWNED_TARGET_SQL, [tid, String(uid)]))[0]; return r || null; };
  async function stateOf(uid, targetId, buttonId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId), bid = toId(buttonId); if (!tid || !bid) return fail('invalid_id');
    const t = await owned(uid, tid); if (!t) return fail('not_found');
    const s = (await dbm().all('SELECT closed, drawn_at FROM campaign_interaction_state WHERE target_id = $1 AND button_id = $2', [tid, bid]))[0];
    return okr({ target: t, closed: s ? Number(s.closed) === 1 : false, drawn: Boolean(s && s.drawn_at) });
  }
  async function setClosed(uid, targetId, buttonId, closed) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId), bid = toId(buttonId); if (!tid || !bid) return fail('invalid_id');
    const t = await owned(uid, tid); if (!t) return fail('not_found');
    const r = await dbm().all('INSERT INTO campaign_interaction_state (target_id, button_id, closed) VALUES ($1,$2,$3) ON CONFLICT (target_id, button_id) DO UPDATE SET closed = EXCLUDED.closed RETURNING closed', [tid, bid, closed ? 1 : 0]);
    return okr({ closed: Number(r[0].closed) === 1 });
  }
  const candidatesQ = async (q, tid, bid, kind, correct) => (kind === 'quiz'
    ? q('SELECT user_id, MIN(display_name) AS display_name FROM campaign_votes WHERE target_id = $1 AND button_id = $2 AND opt = $3 GROUP BY user_id ORDER BY MIN(id)', [tid, bid, correct])
    : q('SELECT user_id, display_name FROM campaign_draw_entries WHERE target_id = $1 AND button_id = $2 ORDER BY id', [tid, bid]));
  async function candidates(uid, targetId, buttonId, kind, correct) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId), bid = toId(buttonId); if (!tid || !bid || !['draw', 'quiz'].includes(kind)) return fail('invalid');
    if (!(await owned(uid, tid))) return fail('not_found');
    return okr(await candidatesQ((s, p) => dbm().all(s, p), tid, bid, kind, correct));
  }
  async function winnersOf(uid, targetId, buttonId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId), bid = toId(buttonId); if (!tid || !bid) return fail('invalid_id');
    if (!(await owned(uid, tid))) return fail('not_found');
    return okr(await dbm().all('SELECT user_id, display_name FROM campaign_draw_winners WHERE target_id = $1 AND button_id = $2 ORDER BY id', [tid, bid]));
  }
  /** سحب الفائزين مرة واحدة لكل (منشور، زر): قرعة بلا تكرار من المرشحين، ثم إغلاق الباب. إعادة الاستدعاء تعيد الفائزين السابقين. */
  async function drawWinners(uid, targetId, buttonId, { n, kind, correct }) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId), bid = toId(buttonId);
    if (!tid || !bid || !['draw', 'quiz'].includes(kind) || !isInt(n) || n < 1 || n > IX.LIM.W_MAX) return fail('invalid');
    return tx(async (q) => {
      const lock = (await q(LOCK_TARGET_SQL, [tid, String(uid)]))[0]; if (!lock) return fail('not_found');
      await lockState(q, tid, bid);
      const prev = await q('SELECT user_id, display_name FROM campaign_draw_winners WHERE target_id = $1 AND button_id = $2 ORDER BY id', [tid, bid]);
      if (prev.length) return okr({ code: 'done', winners: prev });
      const pool = (await candidatesQ(q, tid, bid, kind, correct)).slice();
      if (!pool.length) return fail('no_candidates');
      const take = Math.min(n, pool.length); const winners = [];
      for (let i = 0; i < take; i++) { const j = i + rand(pool.length - i); [pool[i], pool[j]] = [pool[j], pool[i]]; winners.push(pool[i]); }
      for (const w of winners) await q('INSERT INTO campaign_draw_winners (target_id, button_id, user_id, display_name) VALUES ($1,$2,$3,$4)', [tid, bid, w.user_id, w.display_name]);
      await q('UPDATE campaign_interaction_state SET closed = 1, drawn_at = NOW() WHERE target_id = $1 AND button_id = $2', [tid, bid]);
      return okr({ code: 'drawn', winners: winners.map((w) => ({ user_id: w.user_id, display_name: w.display_name })) });
    });
  }

  // ───────── رسائل الاستطلاعات ─────────
  async function addPollMessage(uid, targetId, { buttonId, messageId }) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId), bid = toId(buttonId); if (!tid || !bid || !Number.isSafeInteger(messageId) || messageId <= 0) return fail('invalid');
    const rows = await dbm().all(`INSERT INTO campaign_poll_messages (target_id, button_id, chat_id, message_id) SELECT t.id, $2, t.chat_id, $3 FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id
      WHERE t.id = $1 AND r.owner_id = $4 ON CONFLICT (chat_id, message_id) DO NOTHING RETURNING id`, [tid, bid, messageId, String(uid)]);
    return okr({ inserted: rows.length });
  }
  async function listPollMessages(uid, targetId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId); if (!tid) return fail('invalid_id');
    return okr(await dbm().all(`SELECT p.* FROM campaign_poll_messages p JOIN campaign_publish_targets t ON t.id = p.target_id JOIN campaign_publish_runs r ON r.id = t.run_id
      WHERE p.target_id = $1 AND r.owner_id = $2 ORDER BY p.id`, [tid, String(uid)]));
  }
  async function markPollsDeleted(uid, targetId, messageIds) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const tid = toId(targetId); if (!tid) return fail('invalid_id');
    const ids = (messageIds || []).filter((x) => Number.isSafeInteger(x) && x > 0); if (!ids.length) return okr({ marked: 0 });
    const rows = await dbm().all(`UPDATE campaign_poll_messages p SET is_deleted = 1 FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id
      WHERE p.target_id = t.id AND t.id = $1 AND r.owner_id = $2 AND p.message_id = ANY($3::bigint[]) RETURNING p.message_id`, [tid, String(uid), ids]);
    return okr({ marked: rows.length });
  }

  return { configsFor, getConfig, updateConfig, postByMessage, publicButton, countsFor, countsForTarget, vote, join, stateOf, setClosed, candidates, winnersOf, drawWinners, addPollMessage, listPollMessages, markPollsDeleted, owned };
}

module.exports = { createInteractDb, migrate, buildStatements, INTERACT_TABLES, cleanName, ...createInteractDb({}) };

require('../utils/campaign_access').wrap(module.exports);
