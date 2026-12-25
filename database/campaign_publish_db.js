'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  database/campaign_publish_db.js — Taline Campaign Manager: النشر وسجل التسليم (المرحلة 5)
 * ════════════════════════════════════════════════════════════
 *  ثلاثة جداول إضافية فقط (IF NOT EXISTS) ومفاتيحها الأجنبية بين جداول campaign_* وحدها:
 *   - campaign_publish_runs     : دفعة نشر لحملة (preview → running → done | cancelled | interrupted).
 *   - campaign_publish_targets  : نتيجة كل وجهة في الدفعة. UNIQUE(run_id, chat_id) يمنع تكرار الوجهة في الدفعة نفسها.
 *   - campaign_post_messages    : معرّفات الرسائل المنشورة فعلاً (أساس التعديل/الحذف/إعادة النشر في المرحلة 6).
 *  منع النشر المزدوج:
 *   1) فهرس فريد جزئي: دفعة واحدة فقط بحالة running لكل حملة.
 *   2) الانتقال preview → running ذرّي (UPDATE ... WHERE status = 'preview') داخل معاملة تقفل صف الحملة،
 *      فالضغط المزدوج على «تأكيد» يُنفّذ مرة واحدة فقط.
 *   3) الانتقال pending → sending لكل وجهة ذرّي أيضاً (UPDATE ... WHERE status = 'pending').
 *  المالك فقط: كل دالة عامة تتحقق من OWNER_ID قبل أي استعلام، وكل استعلام يربط الحملة بالمالك.
 *  النتائج المتوقعة تُرجَع {ok:false, code, message}؛ أخطاء القاعدة غير المتوقعة تُرمى.
 */
const logger = require('../utils/logger');

const MIGRATION_LOCK_KEY = 7301003;
const RUN_STATUSES = ['preview', 'running', 'done', 'cancelled', 'interrupted'];
const TARGET_STATUSES = ['pending', 'sending', 'sent', 'partial', 'failed', 'unknown', 'skipped'];
const MSG_ROLES = ['main', 'album', 'keyboard', 'after'];
const PREVIEW_TTL_SEC = 30 * 60;           // صلاحية التأكيد بعد المعاينة
const STALE_RUN_SEC = 5 * 60;              // دفعة running بلا نبض منذ هذه المدة وليست في هذه العملية = منقطعة
const MAX_TARGETS = 100;
const PUBLISH_TABLES = ['campaign_publish_runs', 'campaign_publish_targets', 'campaign_post_messages'];

const MESSAGES = Object.freeze({
  not_owner: 'هذه العملية للمالك فقط.',
  invalid_id: 'معرّف غير صالح.',
  not_found: 'العنصر غير موجود أو محذوف.',
  version_conflict: 'تغيّرت الحملة بعد المعاينة. أعد المعاينة.',
  invalid_status: 'حالة الحملة لا تسمح بالنشر.',
  expired: 'انتهت صلاحية المعاينة. أعد المعاينة.',
  not_preview: 'هذه الدفعة لم تعد بانتظار التأكيد.',
  busy: 'هناك عملية نشر جارية لهذه الحملة.',
  no_targets: 'لا توجد وجهات قابلة للنشر.',
  too_many: 'عدد الوجهات أكبر من الحد المسموح.',
  invalid: 'قيمة غير صالحة.',
});
const fail = (code, message, extra) => ({ ok: false, code, message: message || MESSAGES[code] || MESSAGES.invalid, ...(extra || {}) });
const okr = (data, extra) => ({ ok: true, data, ...(extra || {}) });

const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const INT4_MAX = 2147483647;
function toId(v) { const n = typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : v; return isInt(n) && n > 0 && n <= INT4_MAX ? n : null; }
const CHAT_ID_RE = /^-?\d{1,20}$/;

function buildStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS campaign_publish_runs (
       id               SERIAL PRIMARY KEY,
       campaign_id      INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
       owner_id         BIGINT NOT NULL,
       campaign_version INTEGER NOT NULL,
       status           TEXT NOT NULL DEFAULT 'preview',
       created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       started_at       TIMESTAMPTZ,
       finished_at      TIMESTAMPTZ,
       heartbeat_at     TIMESTAMPTZ,
       CONSTRAINT ck_campaign_publish_runs_status CHECK (status IN (${RUN_STATUSES.map((s) => `'${s}'`).join(',')}))
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_publish_runs_campaign ON campaign_publish_runs (campaign_id, id DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_campaign_publish_runs_running ON campaign_publish_runs (campaign_id) WHERE status = 'running'`,

    // بلا مفتاح أجنبي نحو campaign_destinations عمداً: السجل تاريخي ويبقى بعد إزالة الوجهة من القائمة.
    `CREATE TABLE IF NOT EXISTS campaign_publish_targets (
       id          SERIAL PRIMARY KEY,
       run_id      INTEGER NOT NULL REFERENCES campaign_publish_runs(id) ON DELETE CASCADE,
       campaign_id INTEGER NOT NULL,
       dest_id     INTEGER,
       chat_id     BIGINT NOT NULL,
       kind        TEXT NOT NULL,
       title       TEXT NOT NULL DEFAULT '',
       status      TEXT NOT NULL DEFAULT 'pending',
       error       TEXT NOT NULL DEFAULT '',
       started_at  TIMESTAMPTZ,
       finished_at TIMESTAMPTZ,
       CONSTRAINT ck_campaign_publish_targets_status CHECK (status IN (${TARGET_STATUSES.map((s) => `'${s}'`).join(',')})),
       CONSTRAINT ck_campaign_publish_targets_kind CHECK (kind IN ('group','channel')),
       CONSTRAINT ux_campaign_publish_targets_run_chat UNIQUE (run_id, chat_id)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_publish_targets_campaign ON campaign_publish_targets (campaign_id, chat_id, status)`,

    `CREATE TABLE IF NOT EXISTS campaign_post_messages (
       id          BIGSERIAL PRIMARY KEY,
       target_id   INTEGER NOT NULL REFERENCES campaign_publish_targets(id) ON DELETE CASCADE,
       campaign_id INTEGER NOT NULL,
       chat_id     BIGINT NOT NULL,
       message_id  BIGINT NOT NULL,
       role        TEXT NOT NULL,
       body_kind   TEXT NOT NULL,
       is_deleted  SMALLINT NOT NULL DEFAULT 0,
       created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ck_campaign_post_messages_role CHECK (role IN (${MSG_ROLES.map((s) => `'${s}'`).join(',')})),
       CONSTRAINT ck_campaign_post_messages_body CHECK (body_kind IN ('text','media')),
       CONSTRAINT ux_campaign_post_messages_chat_msg UNIQUE (chat_id, message_id)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_post_messages_target ON campaign_post_messages (target_id)`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_post_messages_campaign ON campaign_post_messages (campaign_id, chat_id)`,
  ];
}

async function migrate() {
  const { getPg } = require('./db'); // تحميل متأخر: لا آثار جانبية عند require للاختبار
  const pg = getPg();
  if (!pg) return false;
  const client = await pg.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    for (const sql of buildStatements()) await client.query(sql);
    await client.query('COMMIT');
    logger.info('✅ [CampaignPublishDB] schema ready (' + PUBLISH_TABLES.length + ' tables)');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* تجاهل */ }
    throw e;
  } finally {
    client.release();
  }
}

function createPublishDb(deps = {}) {
  const dbm = () => deps.db || require('./db');
  const ownerEnv = () => (deps.ownerId !== undefined ? deps.ownerId : process.env.OWNER_ID);
  const nowMs = deps.now || Date.now;

  // المالك فقط: OWNER_ID غير صالح أو غير مطابق = رفض (fail-closed). يعيد null عند القبول.
  function denyUnlessOwner(uid) {
    const o = String(ownerEnv() == null ? '' : ownerEnv()).trim();
    const u = String(uid == null ? '' : uid);
    if (!/^[1-9]\d{0,19}$/.test(o) || !/^[1-9]\d{0,19}$/.test(u) || o !== u) return fail('not_owner');
    return null;
  }
  async function tx(fn) {
    const pg = dbm().getPg();
    if (!pg) throw new Error('campaign_publish_db: لا اتصال قاعدة بيانات');
    const client = await pg.connect();
    let finished = false;
    try {
      await client.query('BEGIN');
      const q = async (sql, params) => (await client.query(sql, params || [])).rows;
      const res = await fn(q);
      if (res && res.ok === false && !res.commit) { await client.query('ROLLBACK'); finished = true; return res; }
      await client.query('COMMIT'); finished = true;
      if (res && res.commit) { const { commit, ...rest } = res; return rest; }   // فشل منطقي لكن كتابته (مثل إلغاء معاينة منتهية) تُثبَّت
      return res;
    } catch (e) {
      if (!finished) { try { await client.query('ROLLBACK'); } catch (_) { /* المعاملة منتهية */ } }
      throw e;
    } finally {
      client.release();
    }
  }
  const lockCampaign = (q, uid, cid) => q('SELECT id, status, version FROM campaigns WHERE id = $1 AND owner_id = $2 AND is_deleted = 0 FOR UPDATE', [cid, String(uid)]);

  /**
   * ينشئ دفعة معاينة: يقفل الحملة، يتحقق من الإصدار والحالة، يلغي أي معاينة سابقة للحملة، ويسجّل الوجهات.
   * targets: [{ destId, chatId, kind, title }] (بلا تكرار chatId). expectVersion: إصدار الحملة وقت المعاينة.
   */
  async function createRun(uid, campaignId, { version, targets } = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const cid = toId(campaignId); if (!cid) return fail('invalid_id');
    if (!isInt(version) || version < 1) return fail('invalid');
    if (!Array.isArray(targets) || !targets.length) return fail('no_targets');
    if (targets.length > MAX_TARGETS) return fail('too_many');
    const seen = new Set();
    for (const t of targets) {
      if (!t || !CHAT_ID_RE.test(String(t.chatId)) || !['group', 'channel'].includes(t.kind) || !(t.destId === null || t.destId === undefined || toId(t.destId))) return fail('invalid');
      if (seen.has(String(t.chatId))) return fail('invalid', 'وجهة مكررة.'); seen.add(String(t.chatId));
    }
    return tx(async (q) => {
      const rows = await lockCampaign(q, uid, cid);
      if (!rows[0]) return fail('not_found', 'الحملة غير موجودة أو محذوفة.');
      if (rows[0].version !== version) return fail('version_conflict');
      if (!['ready', 'published'].includes(rows[0].status)) return fail('invalid_status');
      await q(`UPDATE campaign_publish_runs SET status = 'cancelled', finished_at = NOW() WHERE campaign_id = $1 AND status = 'preview'`, [cid]);
      const run = (await q('INSERT INTO campaign_publish_runs (campaign_id, owner_id, campaign_version) VALUES ($1,$2,$3) RETURNING *', [cid, String(uid), version]))[0];
      const out = [];
      for (const t of targets) {
        const row = (await q('INSERT INTO campaign_publish_targets (run_id, campaign_id, dest_id, chat_id, kind, title) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
          [run.id, cid, t.destId ? toId(t.destId) : null, String(t.chatId), t.kind, String(t.title || '').slice(0, 255)]))[0];
        out.push(row);
      }
      return okr({ run, targets: out });
    });
  }

  /** تأكيد المعاينة: preview → running ذرّياً. يفشل إن تغيّرت الحملة أو انتهت المهلة أو كانت دفعة أخرى جارية. */
  async function claimRun(uid, runId, { ttlSec = PREVIEW_TTL_SEC } = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const rid = toId(runId); if (!rid) return fail('invalid_id');
    const pre = (await dbm().all('SELECT campaign_id FROM campaign_publish_runs WHERE id = $1 AND owner_id = $2', [rid, String(uid)]))[0];
    if (!pre) return fail('not_found');
    try {
      return await tx(async (q) => {
        const c = await lockCampaign(q, uid, pre.campaign_id);
        if (!c[0]) return fail('not_found', 'الحملة غير موجودة أو محذوفة.');
        const run = (await q('SELECT * FROM campaign_publish_runs WHERE id = $1 AND owner_id = $2 FOR UPDATE', [rid, String(uid)]))[0];
        if (!run) return fail('not_found');
        if (run.status !== 'preview') return fail('not_preview');
        const ageSec = (nowMs() - new Date(run.created_at).getTime()) / 1000;
        if (ageSec > ttlSec) { await q(`UPDATE campaign_publish_runs SET status = 'cancelled', finished_at = NOW() WHERE id = $1`, [rid]); return { ...fail('expired'), commit: true }; }
        if (c[0].version !== run.campaign_version) { await q(`UPDATE campaign_publish_runs SET status = 'cancelled', finished_at = NOW() WHERE id = $1`, [rid]); return { ...fail('version_conflict'), commit: true }; }
        if (!['ready', 'published'].includes(c[0].status)) return fail('invalid_status');
        const upd = await q(`UPDATE campaign_publish_runs SET status = 'running', started_at = NOW(), heartbeat_at = NOW() WHERE id = $1 AND status = 'preview' RETURNING *`, [rid]);
        if (!upd[0]) return fail('not_preview');
        const targets = await q(`SELECT * FROM campaign_publish_targets WHERE run_id = $1 AND status = 'pending' ORDER BY id`, [rid]);
        return okr({ run: upd[0], targets, campaignStatus: c[0].status });
      });
    } catch (e) {
      if (e && e.code === '23505' && /ux_campaign_publish_runs_running/.test(e.constraint || '')) return fail('busy');
      throw e;
    }
  }

  /** وجهة: pending → sending ذرّياً (يعيد الصف أو null إن سبقتها عملية أخرى أو لم تعد الدفعة جارية). */
  async function claimTarget(uid, targetId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(targetId); if (!id) return fail('invalid_id');
    const rows = await dbm().all(`UPDATE campaign_publish_targets t SET status = 'sending', started_at = NOW()
      FROM campaign_publish_runs r WHERE t.id = $1 AND t.status = 'pending' AND r.id = t.run_id AND r.status = 'running' AND r.owner_id = $2 RETURNING t.*`, [id, String(uid)]);
    return okr(rows[0] || null);
  }
  async function addMessage(uid, targetId, { messageId, role, bodyKind }) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(targetId); if (!id) return fail('invalid_id');
    if (!MSG_ROLES.includes(role) || !['text', 'media'].includes(bodyKind) || !Number.isSafeInteger(messageId) || messageId <= 0) return fail('invalid');
    const rows = await dbm().all(`INSERT INTO campaign_post_messages (target_id, campaign_id, chat_id, message_id, role, body_kind)
      SELECT t.id, t.campaign_id, t.chat_id, $2, $3, $4 FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id
      WHERE t.id = $1 AND r.owner_id = $5 ON CONFLICT (chat_id, message_id) DO NOTHING RETURNING id`, [id, messageId, role, bodyKind, String(uid)]);
    return okr({ inserted: rows.length });
  }
  async function finishTarget(uid, targetId, status, error = '') {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(targetId); if (!id) return fail('invalid_id');
    if (!['sent', 'partial', 'failed', 'unknown', 'skipped'].includes(status)) return fail('invalid');
    const rows = await dbm().all(`UPDATE campaign_publish_targets t SET status = $2, error = $3, finished_at = NOW()
      FROM campaign_publish_runs r WHERE t.id = $1 AND r.id = t.run_id AND r.owner_id = $4 AND t.status IN ('pending','sending') RETURNING t.id`,
    [id, status, String(error || '').slice(0, 300), String(uid)]);
    return rows[0] ? okr({ id }) : fail('not_found');
  }
  async function heartbeat(uid, runId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(runId); if (!id) return fail('invalid_id');
    await dbm().run(`UPDATE campaign_publish_runs SET heartbeat_at = NOW() WHERE id = $1 AND owner_id = $2 AND status = 'running'`, [id, String(uid)]);
    return okr(true);
  }
  /** إنهاء الدفعة: وجهات لم تُعالَج تصير skipped. تعيد الدفعة والعدّادات. */
  async function finishRun(uid, runId, { note = 'لم تُعالَج.' } = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(runId); if (!id) return fail('invalid_id');
    return tx(async (q) => {
      const run = (await q('SELECT * FROM campaign_publish_runs WHERE id = $1 AND owner_id = $2 FOR UPDATE', [id, String(uid)]))[0];
      if (!run) return fail('not_found');
      if (run.status !== 'running') return okr(run);
      await q(`UPDATE campaign_publish_targets SET status = 'skipped', error = $2, finished_at = NOW() WHERE run_id = $1 AND status = 'pending'`, [id, note]);
      const upd = await q(`UPDATE campaign_publish_runs SET status = 'done', finished_at = NOW() WHERE id = $1 RETURNING *`, [id]);
      return okr(upd[0]);
    });
  }
  /** إلغاء معاينة (الرجوع للتعديل). لا يلمس الدفعات الجارية. */
  async function cancelRun(uid, runId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(runId); if (!id) return fail('invalid_id');
    const rows = await dbm().all(`UPDATE campaign_publish_runs SET status = 'cancelled', finished_at = NOW() WHERE id = $1 AND owner_id = $2 AND status = 'preview' RETURNING *`, [id, String(uid)]);
    return rows[0] ? okr(rows[0]) : fail('not_preview');
  }
  /**
   * استرداد الدفعات المنقطعة (إعادة تشغيل أثناء النشر): running بلا نبض منذ staleSec ولا تُعالَج في هذه العملية (activeIds).
   * الوجهات sending تصير unknown (قد تكون الرسالة وصلت) ولا تُعاد تلقائياً؛ pending تصير skipped؛ والدفعة interrupted.
   */
  async function recoverStale(uid, { activeIds = [], staleSec = STALE_RUN_SEC } = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const active = (activeIds || []).map((x) => toId(x)).filter(Boolean);
    return tx(async (q) => {
      const rows = await q(`SELECT id FROM campaign_publish_runs WHERE owner_id = $1 AND status = 'running' AND COALESCE(heartbeat_at, started_at, created_at) < NOW() - ($2 || ' seconds')::interval FOR UPDATE`, [String(uid), String(staleSec)]);
      const ids = rows.map((r) => r.id).filter((x) => !active.includes(x));
      for (const id of ids) {
        await q(`UPDATE campaign_publish_targets SET status = 'unknown', error = 'انقطعت العملية أثناء الإرسال؛ قد تكون الرسالة وصلت. تحقق من الوجهة.', finished_at = NOW() WHERE run_id = $1 AND status = 'sending'`, [id]);
        await q(`UPDATE campaign_publish_targets SET status = 'skipped', error = 'انقطعت العملية قبل الوصول لهذه الوجهة.', finished_at = NOW() WHERE run_id = $1 AND status = 'pending'`, [id]);
        await q(`UPDATE campaign_publish_runs SET status = 'interrupted', finished_at = NOW() WHERE id = $1`, [id]);
      }
      return okr({ recovered: ids });
    });
  }

  // ── القراءة (للمالك فقط) ──
  async function getRun(uid, runId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(runId); if (!id) return fail('invalid_id');
    const run = (await dbm().all('SELECT * FROM campaign_publish_runs WHERE id = $1 AND owner_id = $2', [id, String(uid)]))[0];
    return run ? okr(run) : fail('not_found');
  }
  async function listTargets(uid, runId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(runId); if (!id) return fail('invalid_id');
    const rows = await dbm().all(`SELECT t.* FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id WHERE t.run_id = $1 AND r.owner_id = $2 ORDER BY t.id`, [id, String(uid)]);
    return okr(rows);
  }
  async function listRuns(uid, campaignId, { limit = 6, offset = 0 } = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const cid = toId(campaignId); if (!cid) return fail('invalid_id');
    if (!isInt(limit) || limit < 1 || limit > 50 || !isInt(offset) || offset < 0) return fail('invalid');
    const [rows, cnt] = await Promise.all([
      dbm().all(`SELECT r.*, COUNT(t.id)::int AS total, COUNT(t.id) FILTER (WHERE t.status = 'sent')::int AS sent,
          COUNT(t.id) FILTER (WHERE t.status IN ('partial','unknown'))::int AS doubtful, COUNT(t.id) FILTER (WHERE t.status IN ('failed','skipped'))::int AS failed
        FROM campaign_publish_runs r LEFT JOIN campaign_publish_targets t ON t.run_id = r.id
        WHERE r.campaign_id = $1 AND r.owner_id = $2 AND r.status <> 'preview' GROUP BY r.id ORDER BY r.id DESC LIMIT ${limit} OFFSET ${offset}`, [cid, String(uid)]),
      dbm().get(`SELECT COUNT(*)::int AS n FROM campaign_publish_runs WHERE campaign_id = $1 AND owner_id = $2 AND status <> 'preview'`, [cid, String(uid)]),
    ]);
    return okr({ rows, total: cnt ? cnt.n : 0, limit, offset });
  }
  /** الوجهات التي سبق النشر فيها لهذه الحملة (sent أو partial أو unknown): لتنبيه المالك قبل التكرار. */
  async function postedChats(uid, campaignId, chatIds) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const cid = toId(campaignId); if (!cid) return fail('invalid_id');
    const ids = (chatIds || []).map(String); if (!ids.length || ids.some((x) => !CHAT_ID_RE.test(x))) return okr([]);
    const rows = await dbm().all(`SELECT DISTINCT t.chat_id FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id
      WHERE t.campaign_id = $1 AND r.owner_id = $2 AND t.status IN ('sent','partial','unknown') AND t.chat_id = ANY($3::bigint[])`, [cid, String(uid), ids]);
    return okr(rows.map((r) => String(r.chat_id)));
  }

  return { createRun, claimRun, claimTarget, addMessage, finishTarget, heartbeat, finishRun, cancelRun, recoverStale, getRun, listTargets, listRuns, postedChats, _tx: tx };
}

module.exports = {
  createPublishDb, migrate, buildStatements,
  RUN_STATUSES, TARGET_STATUSES, MSG_ROLES, PUBLISH_TABLES, PREVIEW_TTL_SEC, STALE_RUN_SEC, MAX_TARGETS,
  ...createPublishDb({}),
};

require('../utils/campaign_access').wrap(module.exports);
