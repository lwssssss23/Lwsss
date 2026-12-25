'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  database/campaign_manage_db.js — Taline Campaign Manager: إدارة الحملات والمنشورات (المرحلة 6)
 * ════════════════════════════════════════════════════════════
 *  جدول إضافي واحد (IF NOT EXISTS): campaign_post_flags (علَم تعطيل الأزرار وعلامة حذف المنشور لكل وجهة).
 *  نسخ الحملة: حملة جديدة مسودة بكل حقولها وأزرارها ووسائطها (file_id نفسه) دون الروابط العميقة (تُنشأ جديدة عند النشر)
 *  ودون سجل النشر. المالك فقط: كل دالة تتحقق من OWNER_ID قبل أي استعلام وكل استعلام يربط الحملة بالمالك.
 */
const logger = require('../utils/logger');

const MIGRATION_LOCK_KEY = 7301004;
const MANAGE_TABLES = ['campaign_post_flags'];
const POST_STATUSES = ['sent', 'partial', 'unknown'];
const STYLES = Object.freeze(['', 'primary', 'success', 'danger']);   // '' = بلا لون
const TOUCH_SQL = `UPDATE campaigns SET version = version + 1, updated_at = NOW(),
                   status = CASE WHEN status = 'ready' THEN 'draft' ELSE status END WHERE id = $1`;
const COPY_PREFIX = 'نسخة من ';
const NAME_MAX = 100;          // يوافق LIMITS.NAME؛ يُقرأ من campaign_db عند الحاجة

const MESSAGES = Object.freeze({
  not_owner: 'هذه العملية للمالك فقط.', invalid_id: 'معرّف غير صالح.', not_found: 'العنصر غير موجود أو محذوف.', invalid: 'قيمة غير صالحة.',
});
const fail = (code, message, extra) => ({ ok: false, code, message: message || MESSAGES[code] || MESSAGES.invalid, ...(extra || {}) });
const okr = (data, extra) => ({ ok: true, data, ...(extra || {}) });
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const INT4_MAX = 2147483647;
function toId(v) { const n = typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : v; return isInt(n) && n > 0 && n <= INT4_MAX ? n : null; }

function buildStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS campaign_post_flags (
       target_id        INTEGER PRIMARY KEY REFERENCES campaign_publish_targets(id) ON DELETE CASCADE,
       buttons_disabled SMALLINT NOT NULL DEFAULT 0,
       last_edit_at     TIMESTAMPTZ,
       deleted_at       TIMESTAMPTZ,
       updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    // لون الزر (primary/success/danger): عمود إضافي واحد؛ التحقق من القيم في الشيفرة.
    `ALTER TABLE campaign_buttons ADD COLUMN IF NOT EXISTS style TEXT NOT NULL DEFAULT ''`,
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
    logger.info('✅ [CampaignManageDB] schema ready (' + MANAGE_TABLES.length + ' tables)');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* تجاهل */ }
    throw e;
  } finally { client.release(); }
}

function createManageDb(deps = {}) {
  const dbm = () => deps.db || require('./db');
  const ownerEnv = () => (deps.ownerId !== undefined ? deps.ownerId : process.env.OWNER_ID);
  function denyUnlessOwner(uid) {
    const o = String(ownerEnv() == null ? '' : ownerEnv()).trim(); const u = String(uid == null ? '' : uid);
    if (!/^[1-9]\d{0,19}$/.test(o) || !/^[1-9]\d{0,19}$/.test(u) || o !== u) return fail('not_owner');
    return null;
  }
  async function tx(fn) {
    const pg = dbm().getPg(); if (!pg) throw new Error('campaign_manage_db: لا اتصال قاعدة بيانات');
    const client = await pg.connect(); let finished = false;
    try {
      await client.query('BEGIN');
      const q = async (sql, params) => (await client.query(sql, params || [])).rows;
      const res = await fn(q);
      if (res && res.ok === false) { await client.query('ROLLBACK'); finished = true; return res; }
      await client.query('COMMIT'); finished = true; return res;
    } catch (e) {
      if (!finished) { try { await client.query('ROLLBACK'); } catch (_) { /* منتهية */ } }
      throw e;
    } finally { client.release(); }
  }

  /** نسخ حملة: مسودة جديدة بلا روابط عميقة ولا سجل نشر. القالب يُنسخ كحملة عادية (is_template = 0). */
  async function copyCampaign(uid, campaignId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const cid = toId(campaignId); if (!cid) return fail('invalid_id');
    return tx(async (q) => {
      const src = (await q('SELECT * FROM campaigns WHERE id = $1 AND owner_id = $2 AND is_deleted = 0 FOR UPDATE', [cid, String(uid)]))[0];
      if (!src) return fail('not_found', 'الحملة غير موجودة أو محذوفة.');
      const buttons = await q('SELECT * FROM campaign_buttons WHERE campaign_id = $1 ORDER BY row_idx, col_idx', [cid]);
      const media = await q('SELECT * FROM campaign_media WHERE campaign_id = $1 ORDER BY button_id NULLS FIRST, position', [cid]);
      const name = (COPY_PREFIX + src.name).slice(0, NAME_MAX);
      const copy = (await q('INSERT INTO campaigns (owner_id, name, title, body, description, text_before_buttons, text_after_buttons) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [String(uid), name, src.title, src.body, src.description, src.text_before_buttons, src.text_after_buttons]))[0];
      const map = new Map();
      for (const b of buttons) {
        const nb = (await q('INSERT INTO campaign_buttons (campaign_id, label, kind, url, row_idx, col_idx, enabled, content_text, style) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
          [copy.id, b.label, b.kind, b.url, b.row_idx, b.col_idx, b.enabled, b.content_text, STYLES.includes(b.style) ? b.style : '']))[0];
        map.set(b.id, nb.id);
      }
      const ix = buttons.length ? await q('SELECT button_id, config FROM campaign_interactions WHERE button_id = ANY($1::int[])', [buttons.map((b) => b.id)]) : [];
      for (const r of ix) { const nid = map.get(r.button_id); if (nid) await q('INSERT INTO campaign_interactions (button_id, config) VALUES ($1,$2)', [nid, r.config]); }
      for (const m of media) {
        const bid = m.button_id === null || m.button_id === undefined ? null : map.get(m.button_id);
        if (bid === undefined) continue;
        await q('INSERT INTO campaign_media (campaign_id, button_id, kind, file_id, file_unique_id, file_name, mime_type, file_size, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [copy.id, bid, m.kind, m.file_id, m.file_unique_id, m.file_name, m.mime_type, m.file_size, m.position]);
      }
      return okr({ campaign: copy, buttons: buttons.length, media: media.length, buttonMap: [...map.entries()] });
    });
  }

  async function listPosts(uid, campaignId, { limit = 6, offset = 0 } = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const cid = toId(campaignId); if (!cid) return fail('invalid_id');
    if (!isInt(limit) || limit < 1 || limit > 50 || !isInt(offset) || offset < 0) return fail('invalid');
    const [rows, cnt] = await Promise.all([
      dbm().all(`SELECT t.id, t.run_id, t.dest_id, t.chat_id, t.kind, t.title, t.status, t.finished_at,
          COUNT(m.id)::int AS total, COUNT(m.id) FILTER (WHERE m.is_deleted = 0)::int AS live,
          COALESCE(f.buttons_disabled, 0) AS buttons_disabled, f.deleted_at
        FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id
        LEFT JOIN campaign_post_messages m ON m.target_id = t.id LEFT JOIN campaign_post_flags f ON f.target_id = t.id
        WHERE t.campaign_id = $1 AND r.owner_id = $2 AND t.status IN ('sent','partial','unknown')
        GROUP BY t.id, f.buttons_disabled, f.deleted_at ORDER BY t.id DESC LIMIT ${limit} OFFSET ${offset}`, [cid, String(uid)]),
      dbm().get(`SELECT COUNT(*)::int AS n FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id WHERE t.campaign_id = $1 AND r.owner_id = $2 AND t.status IN ('sent','partial','unknown')`, [cid, String(uid)]),
    ]);
    return okr({ rows, total: cnt ? cnt.n : 0, limit, offset });
  }

  async function getPost(uid, targetId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(targetId); if (!id) return fail('invalid_id');
    const t = (await dbm().all(`SELECT t.*, COALESCE(f.buttons_disabled, 0) AS buttons_disabled, f.deleted_at, f.last_edit_at
      FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id LEFT JOIN campaign_post_flags f ON f.target_id = t.id
      WHERE t.id = $1 AND r.owner_id = $2`, [id, String(uid)]))[0];
    if (!t || !POST_STATUSES.includes(t.status)) return fail('not_found');
    const messages = await dbm().all('SELECT * FROM campaign_post_messages WHERE target_id = $1 ORDER BY id', [id]);
    return okr({ target: t, messages });
  }

  async function setFlag(uid, targetId, sql, params) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(targetId); if (!id) return fail('invalid_id');
    const rows = await dbm().all(sql, [id, ...params, String(uid)]);
    return rows[0] ? okr({ id }) : fail('not_found');
  }
  /** لون الزر: '' | primary | success | danger. تغييره تعديل محتوى: يرفع إصدار الحملة ويعيد الجاهزة مسودة (كبقية التعديلات). */
  async function setButtonStyle(uid, buttonId, style) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const bid = toId(buttonId); if (!bid) return fail('invalid_id');
    if (!STYLES.includes(style)) return fail('invalid', 'لون غير صالح.');
    const pre = (await dbm().all('SELECT campaign_id FROM campaign_buttons WHERE id = $1', [bid]))[0]; if (!pre) return fail('not_found', 'الزر غير موجود.');
    return tx(async (q) => {
      const c = (await q('SELECT * FROM campaigns WHERE id = $1 AND owner_id = $2 AND is_deleted = 0 FOR UPDATE', [pre.campaign_id, String(uid)]))[0];
      if (!c) return fail('not_found', 'الحملة غير موجودة أو محذوفة.');
      const b = (await q('SELECT id, style FROM campaign_buttons WHERE id = $1 AND campaign_id = $2 FOR UPDATE', [bid, c.id]))[0];
      if (!b) return fail('not_found', 'الزر غير موجود.');
      if ((b.style || '') === style) return okr({ id: bid, style, campaignId: c.id, unchanged: true });
      await q('UPDATE campaign_buttons SET style = $3 WHERE id = $1 AND campaign_id = $2', [bid, c.id, style]);
      await q(TOUCH_SQL, [c.id]);
      return okr({ id: bid, style, campaignId: c.id, unchanged: false });
    });
  }
  const setButtonsDisabled = (uid, targetId, disabled) => setFlag(uid, targetId,
    `INSERT INTO campaign_post_flags (target_id, buttons_disabled) SELECT t.id, $2 FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id
      WHERE t.id = $1 AND r.owner_id = $3 ON CONFLICT (target_id) DO UPDATE SET buttons_disabled = EXCLUDED.buttons_disabled, updated_at = NOW() RETURNING target_id`, [disabled ? 1 : 0]);
  const touchEdit = (uid, targetId) => setFlag(uid, targetId,
    `INSERT INTO campaign_post_flags (target_id, last_edit_at) SELECT t.id, NOW() FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id
      WHERE t.id = $1 AND r.owner_id = $2 ON CONFLICT (target_id) DO UPDATE SET last_edit_at = NOW(), updated_at = NOW() RETURNING target_id`, []);

  /** يعلّم رسائل بأنها حُذفت (نجح الحذف أو لم تعد موجودة). إن لم يبقَ شيء حيّاً يُعلَّم المنشور كله محذوفاً. */
  async function markMessagesDeleted(uid, targetId, messageIds) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(targetId); if (!id) return fail('invalid_id');
    const ids = (messageIds || []).filter((x) => Number.isSafeInteger(x) && x > 0);
    if (!ids.length) return okr({ marked: 0, live: null });
    return tx(async (q) => {
      const own = (await q(`SELECT t.id FROM campaign_publish_targets t JOIN campaign_publish_runs r ON r.id = t.run_id WHERE t.id = $1 AND r.owner_id = $2 FOR UPDATE`, [id, String(uid)]))[0];
      if (!own) return fail('not_found');
      const upd = await q(`UPDATE campaign_post_messages SET is_deleted = 1 WHERE target_id = $1 AND message_id = ANY($2::bigint[]) RETURNING message_id`, [id, ids]);
      const live = (await q('SELECT COUNT(*)::int AS live FROM campaign_post_messages WHERE target_id = $1 AND is_deleted = 0', [id]))[0].live;
      if (live === 0) await q(`INSERT INTO campaign_post_flags (target_id, deleted_at) VALUES ($1, NOW()) ON CONFLICT (target_id) DO UPDATE SET deleted_at = NOW(), updated_at = NOW()`, [id]);
      return okr({ marked: upd.length, live });
    });
  }

  /** وجهات آخر دفعة منتهية للحملة (لإعادة النشر في الوجهات نفسها). */
  async function latestRunTargets(uid, campaignId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const cid = toId(campaignId); if (!cid) return fail('invalid_id');
    const rows = await dbm().all(`SELECT t.dest_id, t.chat_id, t.title, t.kind FROM campaign_publish_targets t
      WHERE t.run_id = (SELECT id FROM campaign_publish_runs WHERE campaign_id = $1 AND owner_id = $2 AND status IN ('done','interrupted') ORDER BY id DESC LIMIT 1) ORDER BY t.id`, [cid, String(uid)]);
    return okr(rows);
  }

  return { copyCampaign, setButtonStyle, listPosts, getPost, setButtonsDisabled, touchEdit, markMessagesDeleted, latestRunTargets, _tx: tx };
}

module.exports = { createManageDb, migrate, buildStatements, MANAGE_TABLES, POST_STATUSES, STYLES, COPY_PREFIX, ...createManageDb({}) };

require('../utils/campaign_access').wrap(module.exports);
