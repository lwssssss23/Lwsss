'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  database/campaign_db.js — Taline Campaign Manager: البيانات والنواة (المرحلة 1)
 * ════════════════════════════════════════════════════════════
 *
 *  هذه المرحلة: مخطط + طبقة وصول + آلة حالات. لا واجهة ولا نشر بعد.
 *
 *  قواعد التصميم:
 *  1) إضافي فقط: CREATE TABLE/INDEX IF NOT EXISTS. لا يمسّ أي جدول موجود.
 *  2) لا مفاتيح أجنبية نحو جداول المشروع الأخرى (الاستعادة في backup_full.js تنفّذ
 *     TRUNCATE ... CASCADE على جداول المكتبة). المفاتيح بين جداول campaign_* فقط.
 *  3) الهجرة كلها في معاملة واحدة مع advisory lock.
 *  4) المالك فقط: كل دالة عامة (عدا resolveLink المحروسة برمز) تتحقق أن المنفّذ هو OWNER_ID
 *     قبل أي استعلام. وكل استعلام يقيّد owner_id أيضاً (حماية مزدوجة).
 *  5) كل كتابة متعددة الخطوات داخل معاملة تقفل صف الحملة (FOR UPDATE)، فلا تتجاوز حدودَها
 *     ولا تتسابق عمليتان على الموضع نفسه.
 *  6) تعديل محتوى حملة «جاهزة» يعيدها إلى «مسودة» (يجب إعادة التحقق من الجاهزية).
 *  7) النتائج المتوقعة تُرجَع {ok:false, code, message}؛ أخطاء القاعدة غير المتوقعة تُرمى.
 *  8) أعمدة BIGINT تعود من مكتبة pg كنصوص.
 *
 *  الحدود الواردة هنا (أحجام النص وعدد الأزرار والوسائط) سقوف داخلية للتخزين، وليست
 *  حدود تيليجرام. حدود تيليجرام تُتحقَّق منها وتُطبَّق في مراحلها (المحرر/الأزرار/النشر).
 * ════════════════════════════════════════════════════════════
 */
const crypto = require('crypto');
const logger = require('../utils/logger');
const T = require('../utils/campaign_text');
const K = require('../utils/campaign_kb');
const D = require('../utils/campaign_dest');

const MIGRATION_LOCK_KEY = 7301002;

const STATUSES = ['draft', 'ready', 'published', 'paused'];
const STATUS_LABELS = Object.freeze({ draft: 'مسودة', ready: 'جاهزة للنشر', published: 'منشورة', paused: 'موقوفة' });
// الانتقالات المسموحة (من → إلى). المنشورة لا تعود مسودة: للتعديل الجذري تُنسخ (المرحلة 6).
const TRANSITIONS = Object.freeze({
  draft: ['ready'],
  ready: ['draft', 'published'],
  published: ['paused'],
  paused: ['published', 'draft'],
});
const BUTTON_KINDS = ['deliver', 'url', 'poll', 'vote', 'quiz', 'draw'];
const MEDIA_KINDS = ['photo', 'video', 'document', 'animation', 'audio'];
const CAMPAIGN_TABLES = ['campaigns', 'campaign_buttons', 'campaign_media', 'campaign_links', 'campaign_deliveries', 'campaign_destinations']; // الآباء قبل الأبناء

const LIMITS = Object.freeze({
  NAME: 100, TITLE: 300, TEXT: 8000, LABEL: 64, URL: 2048,
  BUTTONS: 50, MEDIA_PER_SCOPE: 10, FILE_ID: 512, FILE_NAME: 255, MIME: 127, POS_MAX: 99, PAGE_MAX: 50,
});
const TOKEN_RE = /^[A-Za-z0-9_-]{16}$/;
const PAYLOAD_PREFIX = 'cmp_';
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const DEST_KEY_RE = /^(-?\d{1,20})?$/;
const INT4_MAX = 2147483647;

const MESSAGES = Object.freeze({
  not_owner: 'هذه العملية للمالك فقط.',
  invalid_id: 'معرّف غير صالح.',
  not_found: 'العنصر غير موجود أو محذوف.',
  version_conflict: 'تغيّرت الحملة أثناء التعديل. حدّث الصفحة وأعد المحاولة.',
  invalid_transition: 'لا يمكن الانتقال من حالة الحملة الحالية إلى الحالة المطلوبة.',
  not_ready: 'الحملة غير جاهزة للنشر.',
  limit_reached: 'بلغت الحد الأقصى المسموح.',
  slot_taken: 'هذا الموضع مشغول بزر آخر.',
  duplicate_media: 'هذا الملف مضاف مسبقاً في المكان نفسه.',
  invalid: 'قيمة غير صالحة.',
});

const fail = (code, message, extra) => ({ ok: false, code, message: message || MESSAGES[code] || MESSAGES.invalid, ...(extra || {}) });
const okr = (data, extra) => ({ ok: true, data, ...(extra || {}) });

// ───────────── دوال نقية: التحقق والتطبيع ─────────────
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
function toId(v) {
  const n = typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : v;
  return isInt(n) && n > 0 && n <= INT4_MAX ? n : null;
}
// نص حر: يرفض غير النصوص، يزيل NUL (ترفضه PostgreSQL)، يوحّد نهايات الأسطر، ويقصّ الأطراف.
function cleanText(v, max, label) {
  if (typeof v !== 'string') return { error: label + ': يجب أن يكون نصاً.' };
  const s = v.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  if (s.length > max) return { error: label + ': أطول من الحد (' + max + ' حرفاً).' };
  return { value: s };
}
// نص زر: سطر واحد، بلا محارف تحكم، ولا يكون فارغاً.
function normalizeLabel(v) {
  if (typeof v !== 'string') return { error: 'نص الزر يجب أن يكون نصاً.' };
  const s = Array.from(v.replace(/\u0000/g, '').replace(/\s+/g, ' ').trim()).filter((ch) => { const c = ch.charCodeAt(0); return c >= 32 && c !== 127; }).join('');
  if (!s) return { error: 'نص الزر فارغ.' };
  if (s.length > LIMITS.LABEL) return { error: 'نص الزر أطول من الحد (' + LIMITS.LABEL + ' حرفاً).' };
  return { value: s };
}
// رابط زر: http/https/tg فقط. @username وt.me/... تُحوَّل إلى https. أي مخطط آخر (javascript: ...) مرفوض.
function normalizeUrl(v) {
  if (typeof v !== 'string') return { error: 'الرابط يجب أن يكون نصاً.' };
  let s = v.replace(/\u0000/g, '').trim();
  if (!s) return { error: 'الرابط فارغ.' };
  if (s.length > LIMITS.URL) return { error: 'الرابط أطول من الحد.' };
  if (/\s/.test(s)) return { error: 'الرابط يحتوي مسافات.' };
  if (/^@/.test(s)) { if (!USERNAME_RE.test(s.slice(1))) return { error: 'اسم المستخدم غير صالح.' }; s = 'https://t.me/' + s.slice(1); }
  else if (/^(?:www\.)?t\.me\//i.test(s)) s = 'https://' + s;
  if (/^tg:\/\/[^\s]+$/i.test(s)) return { value: s };
  if (/^https?:\/\//i.test(s)) {
    try { const u = new URL(s); if (!u.hostname) return { error: 'الرابط بلا مضيف.' }; return { value: s }; }
    catch (_) { return { error: 'الرابط غير صالح.' }; }
  }
  return { error: 'الرابط يجب أن يبدأ بـ https:// أو http:// أو tg:// (أو @اسم_مستخدم).' };
}
function generateToken(randomBytes) { return (randomBytes || crypto.randomBytes)(12).toString('base64url'); }
const buildPayload = (token) => PAYLOAD_PREFIX + token;
// يعيد الرمز إن كانت الحمولة حمولة حملة صحيحة الشكل، وإلا null (لا يلمس القاعدة).
function parsePayload(p) {
  if (typeof p !== 'string' || !p.startsWith(PAYLOAD_PREFIX)) return null;
  const t = p.slice(PAYLOAD_PREFIX.length);
  return TOKEN_RE.test(t) ? t : null;
}
// اسم المستخدم يأتي من getMe (لا يُكتب يدوياً). الصيغة: https://t.me/<username>?start=<payload>
function buildDeepLink(botUsername, token) {
  if (typeof botUsername !== 'string' || !USERNAME_RE.test(botUsername)) return null;
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  return 'https://t.me/' + botUsername + '?start=' + buildPayload(token);
}

// جاهزية النشر: قائمة مشكلات بالعربية (فارغة = جاهزة). نقية بلا قاعدة بيانات.
function validateReadiness({ campaign, buttons, media }) {
  const problems = [];
  const btns = buttons || [], med = media || [];
  const c = campaign || {};
  if (!String(c.name || '').trim()) problems.push('اسم الحملة فارغ.');
  const hasText = [c.title, c.body, c.description].some((t) => String(t || '').trim());
  const hasPostMedia = med.some((m) => m.button_id === null || m.button_id === undefined);
  if (!hasText && !hasPostMedia && !btns.some((b) => Number(b.enabled) === 1 && ['vote', 'quiz', 'draw'].includes(b.kind))) problems.push('لا يوجد محتوى للمنشور (نص أو وسائط).');
  for (const [k, label] of [['title', 'العنوان'], ['body', 'النص الرئيسي'], ['description', 'الوصف'], ['text_before_buttons', 'نص قبل الأزرار'], ['text_after_buttons', 'نص بعد الأزرار']]) {
    if (String(c[k] || '').trim() && !T.validateHtml(String(c[k])).ok) problems.push(label + ': تنسيق غير صالح. أعد إدخاله.');
  }
  problems.push(...T.checkPostLimits({ campaign: c, hasMedia: hasPostMedia }).problems);
  for (const b of btns) {
    if (Number(b.enabled) !== 1) continue;
    const nm = '«' + b.label + '»';
    if (!String(b.label || '').trim()) problems.push('يوجد زر بلا نص.');
    if (b.kind === 'url') { if (normalizeUrl(b.url).error) problems.push('الزر ' + nm + ': الرابط غير صالح.'); }
    else if (b.kind === 'deliver') {
      const hasMedia = med.some((m) => Number(m.button_id) === Number(b.id)); const ct = String(b.content_text || '').trim();
      if (!hasMedia && !ct) problems.push('الزر ' + nm + ': لا يوجد محتوى للتسليم.');
      if (ct && !T.validateHtml(ct).ok) problems.push('الزر ' + nm + ': تنسيق نص المحتوى غير صالح.');
      if (ct && T.visibleLength(ct) > T.TG_LIMITS.TEXT) problems.push('الزر ' + nm + ': نص المحتوى أطول من ' + T.TG_LIMITS.TEXT + ' حرفاً.');
    }
    else if (!['poll', 'vote', 'quiz', 'draw'].includes(b.kind)) problems.push('الزر ' + nm + ': لم يتم الإعداد (' + b.kind + ').');   // التفاعلات: إعدادها يُفحص عند النشر (campaign_interact_cfg)
  }
  problems.push(...K.checkKeyboardLimits(btns));
  return problems;
}

// ───────────── المخطط ─────────────
function buildStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS campaigns (
       id                  SERIAL PRIMARY KEY,
       owner_id            BIGINT NOT NULL,
       name                TEXT NOT NULL,
       title               TEXT NOT NULL DEFAULT '',
       body                TEXT NOT NULL DEFAULT '',
       description         TEXT NOT NULL DEFAULT '',
       text_before_buttons TEXT NOT NULL DEFAULT '',
       text_after_buttons  TEXT NOT NULL DEFAULT '',
       status              TEXT NOT NULL DEFAULT 'draft',
       is_template         SMALLINT NOT NULL DEFAULT 0,
       is_deleted          SMALLINT NOT NULL DEFAULT 0,
       version             INTEGER NOT NULL DEFAULT 1,
       created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ck_campaigns_status CHECK (status IN (${STATUSES.map((s) => `'${s}'`).join(',')}))
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaigns_owner ON campaigns (owner_id, is_deleted, status, id DESC)`,

    `CREATE TABLE IF NOT EXISTS campaign_buttons (
       id          SERIAL PRIMARY KEY,
       campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
       label       TEXT NOT NULL,
       kind        TEXT NOT NULL,
       url         TEXT NOT NULL DEFAULT '',
       row_idx     INTEGER NOT NULL,
       col_idx     INTEGER NOT NULL,
       enabled     SMALLINT NOT NULL DEFAULT 1,
       content_text TEXT NOT NULL DEFAULT '',
       created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ck_campaign_buttons_pos CHECK (row_idx >= 0 AND col_idx >= 0),
       CONSTRAINT ux_campaign_buttons_id_campaign UNIQUE (id, campaign_id),
       CONSTRAINT ux_campaign_buttons_slot UNIQUE (campaign_id, row_idx, col_idx) DEFERRABLE INITIALLY DEFERRED
     )`,

    `ALTER TABLE campaign_buttons ADD COLUMN IF NOT EXISTS content_text TEXT NOT NULL DEFAULT ''`,

    `CREATE TABLE IF NOT EXISTS campaign_media (
       id             SERIAL PRIMARY KEY,
       campaign_id    INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
       button_id      INTEGER,
       kind           TEXT NOT NULL,
       file_id        TEXT NOT NULL,
       file_unique_id TEXT NOT NULL,
       file_name      TEXT NOT NULL DEFAULT '',
       mime_type      TEXT NOT NULL DEFAULT '',
       file_size      BIGINT,
       position       INTEGER NOT NULL,
       created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT fk_campaign_media_button FOREIGN KEY (button_id, campaign_id)
         REFERENCES campaign_buttons (id, campaign_id) ON DELETE CASCADE
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_campaign_media_pos ON campaign_media (campaign_id, COALESCE(button_id, 0), position)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_campaign_media_file ON campaign_media (campaign_id, COALESCE(button_id, 0), file_unique_id)`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_media_unique ON campaign_media (file_unique_id)`,

    `CREATE TABLE IF NOT EXISTS campaign_links (
       token       TEXT PRIMARY KEY,
       campaign_id INTEGER NOT NULL,
       button_id   INTEGER NOT NULL,
       dest_key    TEXT NOT NULL DEFAULT '',
       active      SMALLINT NOT NULL DEFAULT 1,
       created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ck_campaign_links_token CHECK (token ~ '^[A-Za-z0-9_-]{16}$'),
       CONSTRAINT fk_campaign_links_button FOREIGN KEY (button_id, campaign_id)
         REFERENCES campaign_buttons (id, campaign_id) ON DELETE CASCADE,
       CONSTRAINT ux_campaign_links_btn_dest UNIQUE (button_id, dest_key)
     )`,

    // سجل التسليم: بلا مفاتيح أجنبية عمداً (سجل تاريخي يبقى بعد حذف الزر). الحالة: pending → sent | failed | blocked.
    `CREATE TABLE IF NOT EXISTS campaign_deliveries (
       id          BIGSERIAL PRIMARY KEY,
       campaign_id INTEGER NOT NULL,
       button_id   INTEGER NOT NULL,
       dest_key    TEXT NOT NULL DEFAULT '',
       user_id     BIGINT NOT NULL,
       status      TEXT NOT NULL DEFAULT 'pending',
       error       TEXT NOT NULL DEFAULT '',
       created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       finished_at TIMESTAMPTZ,
       CONSTRAINT ck_campaign_deliveries_status CHECK (status IN ('pending','sent','failed','blocked'))
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_deliveries_user ON campaign_deliveries (user_id, button_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_deliveries_button ON campaign_deliveries (button_id, status, created_at DESC)`,

    // وجهات النشر (المرحلة 4): قروبات وقنوات في جدول واحد لكن مفصولة بقيد kind/chat_type؛ القروب والقناة لا يختلطان على مستوى القاعدة.
    // بلا مفاتيح أجنبية. الإعدادات الخاصة بكل وجهة (أنواع المحتوى المسموحة، أزرار الصف) تبقى عند تحديث بيانات الفحص.
    `CREATE TABLE IF NOT EXISTS campaign_destinations (
       id                SERIAL PRIMARY KEY,
       chat_id           BIGINT NOT NULL,
       kind              TEXT NOT NULL,
       chat_type         TEXT NOT NULL,
       title             TEXT NOT NULL DEFAULT '',
       username          TEXT NOT NULL DEFAULT '',
       linked_chat_id    BIGINT,
       bot_status        TEXT NOT NULL DEFAULT 'unknown',
       can_publish       SMALLINT NOT NULL DEFAULT 0,
       perms             TEXT NOT NULL DEFAULT '{}',
       checked_at        TIMESTAMPTZ,
       enabled           SMALLINT NOT NULL DEFAULT 1,
       allow_text        SMALLINT NOT NULL DEFAULT 1,
       allow_photo       SMALLINT NOT NULL DEFAULT 1,
       allow_video       SMALLINT NOT NULL DEFAULT 1,
       allow_file        SMALLINT NOT NULL DEFAULT 1,
       allow_interactive SMALLINT NOT NULL DEFAULT 1,
       kb_per_row        SMALLINT NOT NULL DEFAULT 2,
       created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT ux_campaign_destinations_chat UNIQUE (chat_id),
       CONSTRAINT ck_campaign_destinations_kind CHECK (kind IN ('group','channel')),
       CONSTRAINT ck_campaign_destinations_type CHECK (chat_type IN ('group','supergroup','channel')),
       CONSTRAINT ck_campaign_destinations_kindtype CHECK ((kind = 'channel' AND chat_type = 'channel') OR (kind = 'group' AND chat_type IN ('group','supergroup'))),
       CONSTRAINT ck_campaign_destinations_status CHECK (bot_status IN ('administrator','member','restricted','left','kicked','unknown')),
       CONSTRAINT ck_campaign_destinations_kbrow CHECK (kb_per_row BETWEEN 1 AND 8)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_destinations_kind ON campaign_destinations (kind, enabled, id DESC)`,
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
    logger.info('✅ [CampaignDB] schema ready (' + CAMPAIGN_TABLES.length + ' tables)');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* تجاهل */ }
    throw e;
  } finally {
    client.release();
  }
}

// ───────────── طبقة الوصول ─────────────
const TOUCH_SQL = `UPDATE campaigns SET version = version + 1, updated_at = NOW(),
                   status = CASE WHEN status = 'ready' THEN 'draft' ELSE status END WHERE id = $1`;
const CAMPAIGN_FIELDS = Object.freeze({
  name: { max: LIMITS.NAME, label: 'الاسم', required: true },
  title: { max: LIMITS.TITLE, label: 'العنوان' },
  body: { max: LIMITS.TEXT, label: 'النص الرئيسي' },
  description: { max: LIMITS.TEXT, label: 'الوصف' },
  text_before_buttons: { max: LIMITS.TEXT, label: 'نص قبل الأزرار' },
  text_after_buttons: { max: LIMITS.TEXT, label: 'نص بعد الأزرار' },
});

function createCampaignDb(deps = {}) {
  const dbm = () => deps.db || require('./db');
  const log = deps.log || (() => {});
  const ownerEnv = () => (deps.ownerId !== undefined ? deps.ownerId : process.env.OWNER_ID);
  const rnd = deps.randomBytes || crypto.randomBytes;

  // المالك فقط: OWNER_ID غير صالح أو غير مطابق = رفض (fail-closed). يعيد null عند القبول.
  function denyUnlessOwner(uid) {
    const o = String(ownerEnv() == null ? '' : ownerEnv()).trim();
    const u = String(uid == null ? '' : uid); // بلا قصّ: الصيغة القانونية فقط (ctx.from.id رقم)
    if (!/^[1-9]\d{0,19}$/.test(o) || !/^[1-9]\d{0,19}$/.test(u) || o !== u) return fail('not_owner');
    return null;
  }

  async function tx(fn) {
    const pg = dbm().getPg();
    if (!pg) throw new Error('campaign_db: لا اتصال قاعدة بيانات');
    const client = await pg.connect();
    let finished = false;
    try {
      await client.query('BEGIN');
      const q = async (sql, params) => (await client.query(sql, params || [])).rows;
      const res = await fn(q);
      if (res && res.ok === false) { await client.query('ROLLBACK'); finished = true; return res; }
      await client.query('COMMIT'); finished = true;
      return res;
    } catch (e) {
      if (!finished) { try { await client.query('ROLLBACK'); } catch (_) { /* المعاملة منتهية */ } }
      throw e;
    } finally {
      client.release();
    }
  }
  // يقفل صف الحملة (للمالك وغير المحذوفة) ثم ينفّذ fn؛ ثم يلمس الحملة (إصدار + إعادة «جاهزة» إلى مسودة) ما لم يطلب fn غير ذلك.
  async function inCampaign(uid, campaignId, fn) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(campaignId); if (!id) return fail('invalid_id');
    try {
      return await tx(async (q) => {
        const rows = await q('SELECT id, status, version FROM campaigns WHERE id = $1 AND owner_id = $2 AND is_deleted = 0 FOR UPDATE', [id, String(uid)]);
        if (!rows[0]) return fail('not_found', 'الحملة غير موجودة أو محذوفة.');
        const res = await fn(q, rows[0], id);
        if (res && res.ok !== false) { if (res.touch !== false) await q(TOUCH_SQL, [id]); delete res.touch; }
        return res;
      });
    } catch (e) { return mapPgError(e); }
  }
  function mapPgError(e) {
    const code = e && e.code, c = (e && e.constraint) || '';
    if (code === '23505' && c === 'ux_campaign_buttons_slot') return fail('slot_taken');
    if (code === '23505' && (c === 'ux_campaign_media_file')) return fail('duplicate_media');
    if (code === '23505' && c === 'ux_campaign_media_pos') return fail('conflict', 'تعارض متزامن. أعد المحاولة.');
    if (code === '23503') return fail('not_found');
    if (code === '23514') return fail('invalid');
    throw e;
  }
  // معرّف عنصر ابن (زر/وسيط) → معرّف حملته. يقرأ بلا قفل؛ التحقق الفعلي داخل inCampaign.
  async function parentCampaignId(table, childId) {
    const id = toId(childId); if (!id) return { err: fail('invalid_id') };
    const row = await dbm().get('SELECT campaign_id FROM ' + table + ' WHERE id = $1', [id]);
    return row ? { id, campaignId: row.campaign_id } : { err: fail('not_found') };
  }
  function validateFields(input, { requireName }) {
    const out = {}; const src = input || {};
    for (const [k, spec] of Object.entries(CAMPAIGN_FIELDS)) {
      if (src[k] === undefined) { if (requireName && spec.required) return { error: 'الاسم مطلوب.' }; continue; }
      const r = cleanText(src[k], spec.max, spec.label); if (r.error) return { error: r.error };
      if (spec.required && !r.value) return { error: 'الاسم مطلوب.' };
      out[k] = r.value;
    }
    return { fields: out };
  }

  // ── الحملات ──
  async function createCampaign(uid, input) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const v = validateFields(input, { requireName: true }); if (v.error) return fail('invalid', v.error);
    const cols = Object.keys(v.fields);
    const row = await dbm().get(
      'INSERT INTO campaigns (owner_id, ' + cols.join(', ') + ') VALUES ($1, ' + cols.map((_, i) => '$' + (i + 2)).join(', ') + ') RETURNING *',
      [String(uid), ...cols.map((c) => v.fields[c])]);
    return okr(row);
  }
  async function getCampaign(uid, campaignId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const id = toId(campaignId); if (!id) return fail('invalid_id');
    const row = await dbm().get('SELECT * FROM campaigns WHERE id = $1 AND owner_id = $2 AND is_deleted = 0', [id, String(uid)]);
    return row ? okr(row) : fail('not_found', 'الحملة غير موجودة أو محذوفة.');
  }
  async function getFull(uid, campaignId) {
    const c = await getCampaign(uid, campaignId); if (!c.ok) return c;
    const [buttons, media] = await Promise.all([
      dbm().all('SELECT * FROM campaign_buttons WHERE campaign_id = $1 ORDER BY row_idx, col_idx', [c.data.id]),
      dbm().all('SELECT * FROM campaign_media WHERE campaign_id = $1 ORDER BY button_id NULLS FIRST, position', [c.data.id]),
    ]);
    return okr({ campaign: c.data, buttons, media });
  }
  async function listCampaigns(uid, opts = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const status = opts.status === undefined || opts.status === null ? null : opts.status;
    if (status !== null && !STATUSES.includes(status)) return fail('invalid', 'حالة غير معروفة.');
    const limit = opts.limit === undefined ? 10 : opts.limit, offset = opts.offset === undefined ? 0 : opts.offset;
    if (!isInt(limit) || limit < 1 || limit > LIMITS.PAGE_MAX || !isInt(offset) || offset < 0) return fail('invalid', 'ترقيم صفحات غير صالح.');
    const where = ['owner_id = $1', 'is_deleted = 0']; const params = [String(uid)];
    if (status !== null) { params.push(status); where.push('status = $' + params.length); }
    if (opts.templatesOnly === true) where.push('is_template = 1');
    const w = where.join(' AND ');
    const [rows, cnt] = await Promise.all([
      dbm().all('SELECT * FROM campaigns WHERE ' + w + ' ORDER BY id DESC LIMIT ' + limit + ' OFFSET ' + offset, params),
      dbm().get('SELECT COUNT(*)::int AS n FROM campaigns WHERE ' + w, params),
    ]);
    return okr({ rows, total: cnt ? cnt.n : 0, limit, offset });
  }
  async function updateCampaign(uid, campaignId, patch, opts = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const v = validateFields(patch, { requireName: false }); if (v.error) return fail('invalid', v.error);
    const cols = Object.keys(v.fields);
    if (!cols.length) return fail('invalid', 'لا توجد حقول للتعديل.');
    const ev = opts.expectedVersion;
    if (ev !== undefined && !(isInt(ev) && ev > 0)) return fail('invalid', 'رقم إصدار غير صالح.');
    return inCampaign(uid, campaignId, async (q, cur, id) => {
      if (ev !== undefined && Number(cur.version) !== ev) return fail('version_conflict');
      const sets = cols.map((c, i) => c + ' = $' + (i + 2));
      const rows = await q('UPDATE campaigns SET ' + sets.join(', ') + `, version = version + 1, updated_at = NOW(),
        status = CASE WHEN status = 'ready' THEN 'draft' ELSE status END WHERE id = $1 RETURNING *`, [id, ...cols.map((c) => v.fields[c])]);
      return { ...okr(rows[0]), touch: false };
    });
  }
  async function setTemplate(uid, campaignId, isTemplate) {
    if (typeof isTemplate !== 'boolean') return fail('invalid');
    return inCampaign(uid, campaignId, async (q, _c, id) => {
      const rows = await q('UPDATE campaigns SET is_template = $2, version = version + 1, updated_at = NOW() WHERE id = $1 RETURNING *', [id, isTemplate ? 1 : 0]);
      return { ...okr(rows[0]), touch: false };
    });
  }
  async function softDeleteCampaign(uid, campaignId) {
    return inCampaign(uid, campaignId, async (q, _c, id) => {
      await q('UPDATE campaigns SET is_deleted = 1, version = version + 1, updated_at = NOW() WHERE id = $1', [id]);
      return { ...okr({ id }), touch: false };
    });
  }
  async function readiness(uid, campaignId) {
    const f = await getFull(uid, campaignId); if (!f.ok) return f;
    const problems = validateReadiness(f.data);
    return okr({ ready: problems.length === 0, problems });
  }
  async function transition(uid, campaignId, to) {
    if (!STATUSES.includes(to)) return fail('invalid', 'حالة غير معروفة.');
    return inCampaign(uid, campaignId, async (q, cur, id) => {
      if (!(TRANSITIONS[cur.status] || []).includes(to)) return fail('invalid_transition', null, { from: cur.status, to });
      if (to === 'ready') {
        const [campaign] = await q('SELECT * FROM campaigns WHERE id = $1', [id]);
        const buttons = await q('SELECT * FROM campaign_buttons WHERE campaign_id = $1 ORDER BY row_idx, col_idx', [id]);
        const media = await q('SELECT * FROM campaign_media WHERE campaign_id = $1', [id]);
        const problems = validateReadiness({ campaign, buttons, media });
        if (problems.length) return fail('not_ready', null, { problems });
      }
      const rows = await q('UPDATE campaigns SET status = $2, version = version + 1, updated_at = NOW() WHERE id = $1 RETURNING *', [id, to]);
      return { ...okr(rows[0]), touch: false };
    });
  }

  // ── الأزرار ──
  const pos = (v, name) => (v === undefined || v === null ? { value: null } : (isInt(v) && v >= 0 && v <= LIMITS.POS_MAX ? { value: v } : { error: name + ' غير صالح.' }));
  async function addButton(uid, campaignId, input) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const inp = input || {};
    const lb = normalizeLabel(inp.label); if (lb.error) return fail('invalid', lb.error);
    if (!BUTTON_KINDS.includes(inp.kind)) return fail('invalid', 'نوع الزر غير معروف.');
    let url = '';
    if (inp.kind === 'url') { const u = normalizeUrl(inp.url); if (u.error) return fail('invalid', u.error); url = u.value; }
    else if (inp.url !== undefined && inp.url !== null && inp.url !== '') return fail('invalid', 'الرابط خاص بأزرار الروابط فقط.');
    const r = pos(inp.row, 'الصف'); if (r.error) return fail('invalid', r.error);
    const c = pos(inp.col, 'العمود'); if (c.error) return fail('invalid', c.error);
    if (inp.enabled !== undefined && typeof inp.enabled !== 'boolean') return fail('invalid', 'حالة التفعيل غير صالحة.');
    return inCampaign(uid, campaignId, async (q, _cur, id) => {
      const n = (await q('SELECT COUNT(*)::int AS n FROM campaign_buttons WHERE campaign_id = $1', [id]))[0].n;
      if (n >= LIMITS.BUTTONS) return fail('limit_reached', 'بلغت الحد الأقصى للأزرار (' + LIMITS.BUTTONS + ').');
      let row = r.value, col = c.value;
      if (row === null) row = (await q('SELECT COALESCE(MAX(row_idx), -1) + 1 AS v FROM campaign_buttons WHERE campaign_id = $1', [id]))[0].v;
      if (col === null) col = (await q('SELECT COALESCE(MAX(col_idx), -1) + 1 AS v FROM campaign_buttons WHERE campaign_id = $1 AND row_idx = $2', [id, row]))[0].v;
      if (row > LIMITS.POS_MAX || col > LIMITS.POS_MAX) return fail('limit_reached', 'لا يوجد موضع متاح.');
      const taken = await q('SELECT 1 FROM campaign_buttons WHERE campaign_id = $1 AND row_idx = $2 AND col_idx = $3', [id, row, col]);
      if (taken[0]) return fail('slot_taken');
      const rows = await q('INSERT INTO campaign_buttons (campaign_id, label, kind, url, row_idx, col_idx, enabled) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [id, lb.value, inp.kind, url, row, col, inp.enabled === false ? 0 : 1]);
      return okr(rows[0]);
    });
  }
  async function updateButton(uid, buttonId, patch) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const p = patch || {}; const sets = []; const vals = [];
    if (p.label !== undefined) { const l = normalizeLabel(p.label); if (l.error) return fail('invalid', l.error); sets.push('label'); vals.push(l.value); }
    if (p.enabled !== undefined) { if (typeof p.enabled !== 'boolean') return fail('invalid', 'حالة التفعيل غير صالحة.'); sets.push('enabled'); vals.push(p.enabled ? 1 : 0); }
    let newUrl = null, newContent = null;
    if (p.url !== undefined) { const u = normalizeUrl(p.url); if (u.error) return fail('invalid', u.error); newUrl = u.value; }
    if (p.contentText !== undefined) {
      const t = cleanText(p.contentText, LIMITS.TEXT, 'نص المحتوى'); if (t.error) return fail('invalid', t.error);
      if (t.value && !T.validateHtml(t.value).ok) return fail('invalid', 'نص المحتوى: تنسيق غير صالح.');
      newContent = t.value;
    }
    if (!sets.length && newUrl === null && newContent === null) return fail('invalid', 'لا توجد حقول للتعديل.');
    const pc = await parentCampaignId('campaign_buttons', buttonId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const b = (await q('SELECT * FROM campaign_buttons WHERE id = $1 AND campaign_id = $2 FOR UPDATE', [pc.id, cid]))[0];
      if (!b) return fail('not_found', 'الزر غير موجود.');
      if (newUrl !== null) { if (b.kind !== 'url') return fail('invalid', 'الرابط خاص بأزرار الروابط فقط.'); sets.push('url'); vals.push(newUrl); }
      if (newContent !== null) { if (b.kind !== 'deliver') return fail('invalid', 'نص المحتوى خاص بأزرار التسليم فقط.'); sets.push('content_text'); vals.push(newContent); }
      const rows = await q('UPDATE campaign_buttons SET ' + sets.map((c, i) => c + ' = $' + (i + 3)).join(', ') + ', updated_at = NOW() WHERE id = $1 AND campaign_id = $2 RETURNING *', [pc.id, cid, ...vals]);
      return okr(rows[0]);
    });
  }
  async function moveButton(uid, buttonId, row, col) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const r = pos(row, 'الصف'), c = pos(col, 'العمود');
    if (r.error || c.error || r.value === null || c.value === null) return fail('invalid', 'موضع غير صالح.');
    const pc = await parentCampaignId('campaign_buttons', buttonId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const b = (await q('SELECT id FROM campaign_buttons WHERE id = $1 AND campaign_id = $2 FOR UPDATE', [pc.id, cid]))[0];
      if (!b) return fail('not_found', 'الزر غير موجود.');
      const taken = await q('SELECT 1 FROM campaign_buttons WHERE campaign_id = $1 AND row_idx = $2 AND col_idx = $3 AND id <> $4', [cid, r.value, c.value, pc.id]);
      if (taken[0]) return fail('slot_taken');
      const rows = await q('UPDATE campaign_buttons SET row_idx = $3, col_idx = $4, updated_at = NOW() WHERE id = $1 AND campaign_id = $2 RETURNING *', [pc.id, cid, r.value, c.value]);
      return okr(rows[0]);
    });
  }
  async function swapButtons(uid, buttonA, buttonB) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const a = toId(buttonA), b = toId(buttonB);
    if (!a || !b || a === b) return fail('invalid_id');
    const pc = await parentCampaignId('campaign_buttons', a); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const rows = await q('SELECT id, row_idx, col_idx FROM campaign_buttons WHERE campaign_id = $1 AND id IN ($2, $3) FOR UPDATE', [cid, a, b]);
      if (rows.length !== 2) return fail('not_found', 'الزر غير موجود في الحملة نفسها.');
      const A = rows.find((x) => x.id === a), B = rows.find((x) => x.id === b);
      await q('UPDATE campaign_buttons SET row_idx = $3, col_idx = $4, updated_at = NOW() WHERE id = $1 AND campaign_id = $2', [a, cid, B.row_idx, B.col_idx]);
      await q('UPDATE campaign_buttons SET row_idx = $3, col_idx = $4, updated_at = NOW() WHERE id = $1 AND campaign_id = $2', [b, cid, A.row_idx, A.col_idx]);
      return okr({ a, b });
    });
  }
  async function removeButton(uid, buttonId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const pc = await parentCampaignId('campaign_buttons', buttonId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const rows = await q('DELETE FROM campaign_buttons WHERE id = $1 AND campaign_id = $2 RETURNING id', [pc.id, cid]);
      return rows[0] ? okr({ id: pc.id }) : fail('not_found', 'الزر غير موجود.');
    });
  }
  async function listButtons(uid, campaignId) {
    const c = await getCampaign(uid, campaignId); if (!c.ok) return c;
    return okr(await dbm().all('SELECT * FROM campaign_buttons WHERE campaign_id = $1 ORDER BY row_idx, col_idx', [c.data.id]));
  }

  // ── الوسائط (حفظ بـ file_id و file_unique_id دون إعادة رفع) ──
  function validateMedia(m) {
    const x = m || {};
    if (!MEDIA_KINDS.includes(x.kind)) return { error: 'نوع الوسيط غير معروف.' };
    for (const [k, label] of [['fileId', 'file_id'], ['fileUniqueId', 'file_unique_id']]) {
      if (typeof x[k] !== 'string' || !x[k].trim() || x[k].length > LIMITS.FILE_ID || /[\u0000\s]/.test(x[k])) return { error: label + ' غير صالح.' };
    }
    const fn = x.fileName === undefined ? '' : cleanText(x.fileName, LIMITS.FILE_NAME, 'اسم الملف');
    if (fn.error) return { error: fn.error };
    const mt = x.mimeType === undefined ? '' : cleanText(x.mimeType, LIMITS.MIME, 'نوع الملف');
    if (mt.error) return { error: mt.error };
    if (x.fileSize !== undefined && x.fileSize !== null && !(isInt(x.fileSize) && x.fileSize >= 0)) return { error: 'حجم الملف غير صالح.' };
    return { value: { kind: x.kind, fileId: x.fileId, fileUniqueId: x.fileUniqueId, fileName: fn === '' ? '' : fn.value, mimeType: mt === '' ? '' : mt.value, fileSize: x.fileSize === undefined ? null : x.fileSize } };
  }
  async function addMedia(uid, campaignId, input) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const v = validateMedia(input); if (v.error) return fail('invalid', v.error);
    const bid = input.buttonId === undefined || input.buttonId === null ? null : toId(input.buttonId);
    if (input.buttonId !== undefined && input.buttonId !== null && !bid) return fail('invalid_id');
    return inCampaign(uid, campaignId, async (q, _cur, id) => {
      if (bid !== null) {
        const b = (await q('SELECT kind FROM campaign_buttons WHERE id = $1 AND campaign_id = $2', [bid, id]))[0];
        if (!b) return fail('not_found', 'الزر غير موجود في هذه الحملة.');
        if (b.kind !== 'deliver') return fail('invalid', 'المحتوى يُرفق بأزرار التسليم فقط.');
      }
      const st = (await q('SELECT COUNT(*)::int AS n, COALESCE(MAX(position), 0) AS mx, COUNT(*) FILTER (WHERE file_unique_id = $3)::int AS dup FROM campaign_media WHERE campaign_id = $1 AND button_id IS NOT DISTINCT FROM $2', [id, bid, v.value.fileUniqueId]))[0];
      if (st.dup > 0) return fail('duplicate_media');
      if (st.n >= LIMITS.MEDIA_PER_SCOPE) return fail('limit_reached', 'بلغت الحد الأقصى للوسائط (' + LIMITS.MEDIA_PER_SCOPE + ').');
      const m = v.value;
      const rows = await q('INSERT INTO campaign_media (campaign_id, button_id, kind, file_id, file_unique_id, file_name, mime_type, file_size, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
        [id, bid, m.kind, m.fileId, m.fileUniqueId, m.fileName, m.mimeType, m.fileSize, Number(st.mx) + 1]);
      return okr(rows[0]);
    });
  }
  async function replaceMedia(uid, mediaId, input) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const v = validateMedia(input); if (v.error) return fail('invalid', v.error);
    const pc = await parentCampaignId('campaign_media', mediaId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const cur = (await q('SELECT id, button_id FROM campaign_media WHERE id = $1 AND campaign_id = $2 FOR UPDATE', [pc.id, cid]))[0];
      if (!cur) return fail('not_found', 'الوسيط غير موجود.');
      const dup = await q('SELECT 1 FROM campaign_media WHERE campaign_id = $1 AND button_id IS NOT DISTINCT FROM $2 AND file_unique_id = $3 AND id <> $4', [cid, cur.button_id, v.value.fileUniqueId, pc.id]);
      if (dup[0]) return fail('duplicate_media');
      const m = v.value;
      const rows = await q('UPDATE campaign_media SET kind = $3, file_id = $4, file_unique_id = $5, file_name = $6, mime_type = $7, file_size = $8 WHERE id = $1 AND campaign_id = $2 RETURNING *',
        [pc.id, cid, m.kind, m.fileId, m.fileUniqueId, m.fileName, m.mimeType, m.fileSize]);
      return okr(rows[0]);
    });
  }
  async function removeMedia(uid, mediaId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const pc = await parentCampaignId('campaign_media', mediaId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const rows = await q('DELETE FROM campaign_media WHERE id = $1 AND campaign_id = $2 RETURNING id', [pc.id, cid]);
      return rows[0] ? okr({ id: pc.id }) : fail('not_found', 'الوسيط غير موجود.');
    });
  }
  async function listMedia(uid, campaignId) {
    const c = await getCampaign(uid, campaignId); if (!c.ok) return c;
    return okr(await dbm().all('SELECT * FROM campaign_media WHERE campaign_id = $1 ORDER BY button_id NULLS FIRST, position', [c.data.id]));
  }

  // مكتبة الوسائط: ملفات حملات المالك السابقة (غير المحذوفة) التي لم تُضَف بعد إلى منشور هذه الحملة، فريدة بـ file_unique_id.
  const LIB_CTE = `WITH lib AS (
      SELECT DISTINCT ON (m.file_unique_id) m.id, m.kind, m.file_name, m.file_size, m.file_unique_id, c.name AS campaign_name
      FROM campaign_media m JOIN campaigns c ON c.id = m.campaign_id
      WHERE c.owner_id = $1 AND c.is_deleted = 0
        AND NOT EXISTS (SELECT 1 FROM campaign_media x WHERE x.campaign_id = $2 AND x.button_id IS NOT DISTINCT FROM $3::int AND x.file_unique_id = m.file_unique_id)
      ORDER BY m.file_unique_id, m.id DESC)`;
  async function listMediaLibrary(uid, campaignId, opts = {}) {
    const c = await getCampaign(uid, campaignId); if (!c.ok) return c;
    const bid = opts.buttonId === undefined || opts.buttonId === null ? null : toId(opts.buttonId);
    if (opts.buttonId !== undefined && opts.buttonId !== null && !bid) return fail('invalid_id');
    const limit = opts.limit === undefined ? 5 : opts.limit, offset = opts.offset === undefined ? 0 : opts.offset;
    if (!isInt(limit) || limit < 1 || limit > LIMITS.PAGE_MAX || !isInt(offset) || offset < 0) return fail('invalid', 'ترقيم صفحات غير صالح.');
    const [rows, cnt] = await Promise.all([
      dbm().all(LIB_CTE + ' SELECT * FROM lib ORDER BY id DESC LIMIT ' + limit + ' OFFSET ' + offset, [String(uid), c.data.id, bid]),
      dbm().get(LIB_CTE + ' SELECT COUNT(*)::int AS n FROM lib', [String(uid), c.data.id, bid]),
    ]);
    return okr({ rows, total: cnt ? cnt.n : 0, limit, offset });
  }
  // إعادة استخدام وسيط محفوظ (بنفس file_id، بلا إعادة رفع). المصدر يجب أن يكون لحملة يملكها المالك.
  async function reuseMedia(uid, campaignId, sourceMediaId, buttonId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const sid = toId(sourceMediaId); if (!sid) return fail('invalid_id');
    const src = await dbm().get('SELECT m.* FROM campaign_media m JOIN campaigns c ON c.id = m.campaign_id WHERE m.id = $1 AND c.owner_id = $2 AND c.is_deleted = 0', [sid, String(uid)]);
    if (!src) return fail('not_found', 'الملف غير موجود في مكتبتك.');
    return addMedia(uid, campaignId, { kind: src.kind, fileId: src.file_id, fileUniqueId: src.file_unique_id, fileName: src.file_name, mimeType: src.mime_type, fileSize: src.file_size === null || src.file_size === undefined ? null : Number(src.file_size), buttonId });
  }

  // ── روابط التسليم (Deep Link) ──
  // رمز لكل (زر × وجهة). destKey: '' (بلا وجهة) أو معرّف محادثة رقمي. الإصدار متكرر التنفيذ: الرمز الفعّال يُعاد كما هو؛
  // والمُلغى يُستبدل برمز جديد (فلا يُعاد إحياء رمز سُرّب).
  async function issueLink(uid, buttonId, destKey = '') {
    const d = denyUnlessOwner(uid); if (d) return d;
    if (typeof destKey !== 'string' || !DEST_KEY_RE.test(destKey)) return fail('invalid', 'مفتاح الوجهة غير صالح.');
    const pc = await parentCampaignId('campaign_buttons', buttonId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const b = (await q('SELECT kind FROM campaign_buttons WHERE id = $1 AND campaign_id = $2', [pc.id, cid]))[0];
      if (!b) return fail('not_found', 'الزر غير موجود.');
      if (b.kind !== 'deliver') return fail('invalid', 'الرابط لأزرار التسليم فقط.');
      for (let attempt = 0; attempt < 4; attempt++) {
        const token = generateToken(rnd);
        await q('SAVEPOINT issue');
        try {
          const rows = await q(`INSERT INTO campaign_links (token, campaign_id, button_id, dest_key) VALUES ($1,$2,$3,$4)
            ON CONFLICT (button_id, dest_key) DO UPDATE SET token = CASE WHEN campaign_links.active = 1 THEN campaign_links.token ELSE EXCLUDED.token END, active = 1
            RETURNING token`, [token, cid, pc.id, destKey]);
          return { ...okr({ token: rows[0].token, payload: buildPayload(rows[0].token) }), touch: false };
        } catch (e) {
          await q('ROLLBACK TO SAVEPOINT issue');
          if (!(e && e.code === '23505' && /campaign_links_pkey/.test(e.constraint || ''))) throw e;   // تصادم رمز عشوائي فقط يُعاد
        }
      }
      throw new Error('campaign_db: تعذّر توليد رمز فريد');
    });
  }
  async function revokeLinks(uid, buttonId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const pc = await parentCampaignId('campaign_buttons', buttonId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const rows = await q('UPDATE campaign_links SET active = 0 WHERE button_id = $1 AND campaign_id = $2 AND active = 1 RETURNING token', [pc.id, cid]);
      return { ...okr({ revoked: rows.length }), touch: false };
    });
  }
  // عام (يستدعيه أي مستخدم عبر /start) ومحروس بالرمز فقط: لا يكشف إلا ما يلزم للتسليم. لا يتحقق من المالك عمداً.
  async function resolveLink(token, opts = {}) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return fail('invalid_format', 'رمز غير صالح.');
    const r = await dbm().get(`SELECT l.token, l.dest_key, l.active AS link_active, b.id AS button_id, b.kind, b.label, b.enabled,
        c.id AS campaign_id, c.status, c.is_deleted
      FROM campaign_links l JOIN campaign_buttons b ON b.id = l.button_id JOIN campaigns c ON c.id = l.campaign_id WHERE l.token = $1`, [token]);
    if (!r) return fail('not_found', 'الرابط غير موجود.');
    if (Number(r.link_active) !== 1) return fail('link_inactive', 'الرابط ملغى.');
    if (Number(r.is_deleted) === 1) return fail('campaign_deleted', 'الحملة محذوفة.');
    if (Number(r.enabled) !== 1) return fail('button_disabled', 'الزر معطّل.');
    if (r.status !== 'published' && !(opts && opts.allowUnpublished === true)) return fail('campaign_inactive', 'الحملة غير منشورة حالياً.');
    if (r.kind !== 'deliver') return fail('not_deliverable', 'الزر لا يسلّم محتوى.');
    return okr({ token: r.token, destKey: r.dest_key, buttonId: r.button_id, campaignId: r.campaign_id, status: r.status });
  }

  // ── ترتيب الأزرار الحر (المرحلة 3) ──
  async function applyLayout(uid, campaignId, assignments) {
    const d = denyUnlessOwner(uid); if (d) return d;
    if (!Array.isArray(assignments) || !assignments.length || assignments.length > LIMITS.BUTTONS) return fail('invalid', 'ترتيب غير صالح.');
    const seen = new Set(), ids = new Set();
    for (const a of assignments) {
      if (!a || !toId(a.id) || !isInt(a.row) || !isInt(a.col) || a.row < 0 || a.col < 0 || a.row > LIMITS.POS_MAX || a.col > LIMITS.POS_MAX) return fail('invalid', 'ترتيب غير صالح.');
      const k = a.row + ':' + a.col; if (seen.has(k) || ids.has(a.id)) return fail('invalid', 'ترتيب فيه تكرار.'); seen.add(k); ids.add(a.id);
    }
    return inCampaign(uid, campaignId, async (q, _cur, cid) => {
      const cur = await q('SELECT id FROM campaign_buttons WHERE campaign_id = $1 FOR UPDATE', [cid]);
      if (cur.length !== ids.size || !cur.every((r) => ids.has(r.id))) return fail('invalid', 'الترتيب لا يطابق أزرار الحملة.');
      for (const a of assignments) await q('UPDATE campaign_buttons SET row_idx = $3, col_idx = $4, updated_at = NOW() WHERE id = $1 AND campaign_id = $2', [a.id, cid, a.row, a.col]);
      return okr(assignments.map((a) => ({ ...a })));
    });
  }
  async function nudgeButton(uid, buttonId, dir) {
    const d = denyUnlessOwner(uid); if (d) return d;
    if (!['l', 'r', 'u', 'd', 'n'].includes(dir)) return fail('invalid', 'اتجاه غير صالح.');
    const pc = await parentCampaignId('campaign_buttons', buttonId); if (pc.err) return pc.err;
    return inCampaign(uid, pc.campaignId, async (q, _cur, cid) => {
      const btns = await q('SELECT id, row_idx, col_idx, enabled, kind FROM campaign_buttons WHERE campaign_id = $1 FOR UPDATE', [cid]);
      const r = K.layoutMove(btns, pc.id, dir);
      if (!r.ok) return fail(r.code === 'noop' ? 'noop' : r.code === 'row_full' ? 'row_full' : 'not_found', r.code === 'noop' ? 'لا يمكن التحريك في هذا الاتجاه.' : r.code === 'row_full' ? 'الصف الآخر ممتلئ (' + K.KB_LIMITS.PER_ROW + ' أزرار).' : 'الزر غير موجود.');
      for (const a of r.assignments) await q('UPDATE campaign_buttons SET row_idx = $3, col_idx = $4, updated_at = NOW() WHERE id = $1 AND campaign_id = $2', [a.id, cid, a.row, a.col]);
      return okr(r.assignments);
    });
  }

  // ── التسليم (المرحلة 3). claimDelivery/finishDelivery/loadDeliveryContent عامّة: يستدعيها أي مستخدم عبر /start بعد resolveLink ──
  const USER_ID_RE = /^[1-9]\d{0,15}$/;
  async function claimDelivery(link, userId, opts = {}) {
    const l = link || {}; const bid = toId(l.buttonId), cid = toId(l.campaignId);
    const u = String(userId == null ? '' : userId);
    if (!bid || !cid || !USER_ID_RE.test(u) || typeof (l.destKey === undefined ? '' : l.destKey) !== 'string' || !DEST_KEY_RE.test(l.destKey || '')) return fail('invalid');
    const limit = opts.limit === undefined ? 3 : opts.limit, windowSec = opts.windowSec === undefined ? 3600 : opts.windowSec;
    if (!isInt(limit) || limit < 1 || limit > 100 || !isInt(windowSec) || windowSec < 1 || windowSec > 86400) return fail('invalid');
    return tx(async (q) => {
      await q('SELECT pg_advisory_xact_lock(hashtext($1))', ['cmpdl:' + u + ':' + bid]);       // يسلسل الضغطات المتزامنة لنفس (مستخدم، زر)
      if (opts.skipLimit !== true) {
        const c = (await q(`SELECT COUNT(*)::int AS n, COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int, 0) AS age FROM campaign_deliveries
          WHERE user_id = $1 AND button_id = $2 AND created_at > NOW() - make_interval(secs => $3)
            AND (status = 'sent' OR (status = 'pending' AND created_at > NOW() - interval '2 minutes'))`, [u, bid, windowSec]))[0];
        if (c.n >= limit) return fail('rate_limited', 'تجاوزت الحد المسموح.', { retryAfterSec: Math.max(1, windowSec - c.age) });
      }
      const rows = await q('INSERT INTO campaign_deliveries (campaign_id, button_id, dest_key, user_id) VALUES ($1,$2,$3,$4) RETURNING id', [cid, bid, l.destKey || '', u]);
      return okr({ id: rows[0].id });
    });
  }
  async function finishDelivery(id, status, error = '') {
    if (!['sent', 'failed', 'blocked'].includes(status)) return fail('invalid');
    const n = typeof id === 'string' && /^\d{1,18}$/.test(id) ? id : (isInt(id) && id > 0 ? String(id) : null);
    if (!n) return fail('invalid_id');
    const e = String(error || '').replace(/\u0000/g, '').slice(0, 200);
    const row = await dbm().get(`UPDATE campaign_deliveries SET status = $2, error = $3, finished_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id`, [n, status, e]);
    return row ? okr({ id: n }) : fail('not_found');
  }
  async function loadDeliveryContent(buttonId) {
    const bid = toId(buttonId); if (!bid) return fail('invalid_id');
    const b = await dbm().get(`SELECT b.id, b.kind, b.enabled, b.content_text, c.id AS campaign_id FROM campaign_buttons b JOIN campaigns c ON c.id = b.campaign_id WHERE b.id = $1 AND c.is_deleted = 0`, [bid]);
    if (!b || b.kind !== 'deliver') return fail('not_found', 'المحتوى غير متاح.');
    const media = await dbm().all('SELECT kind, file_id, file_unique_id, file_name FROM campaign_media WHERE button_id = $1 ORDER BY position', [bid]);
    return okr({ buttonId: b.id, campaignId: b.campaign_id, contentText: b.content_text || '', media });
  }
  async function deliveryStats(uid, buttonId) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const pc = await parentCampaignId('campaign_buttons', buttonId); if (pc.err) return pc.err;
    const row = await dbm().get(`SELECT COUNT(*) FILTER (WHERE d.status = 'sent')::int AS sent, COUNT(DISTINCT d.user_id) FILTER (WHERE d.status = 'sent')::int AS users,
        COUNT(*) FILTER (WHERE d.status = 'blocked')::int AS blocked, COUNT(*) FILTER (WHERE d.status = 'failed')::int AS failed
      FROM campaign_deliveries d JOIN campaigns c ON c.id = d.campaign_id WHERE d.button_id = $1 AND c.owner_id = $2`, [pc.id, String(uid)]);
    return okr(row || { sent: 0, users: 0, blocked: 0, failed: 0 });
  }

  // ── وجهات النشر (المرحلة 4) ──
  const CHAT_ID_OK = (v) => Number.isSafeInteger(v) && v !== 0;
  // تسجيل/تحديث بيانات الفحص: تلقائي (my_chat_member أو فحص المالك) فلا يتطلب المالك؛ المعروض للمالك فقط. لا يمسّ إعدادات المالك.
  async function recordDestination(info) {
    const x = info || {}; const kind = D.kindOfChatType(x.chatType);
    if (!kind || !CHAT_ID_OK(x.chatId) || !D.BOT_STATUSES.includes(x.botStatus)) return fail('invalid');
    const title = cleanText(x.title === undefined || x.title === null ? '' : x.title, 255, 'الاسم'); if (title.error) return fail('invalid', title.error);
    const username = x.username ? String(x.username) : ''; if (username && !D.USERNAME_RE.test(username)) return fail('invalid', 'اسم مستخدم غير صالح.');
    const linked = x.linkedChatId === undefined || x.linkedChatId === null ? null : x.linkedChatId; if (linked !== null && !CHAT_ID_OK(linked)) return fail('invalid');
    const row = await dbm().get(`INSERT INTO campaign_destinations (chat_id, kind, chat_type, title, username, linked_chat_id, bot_status, can_publish, perms, checked_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, NOW())
      ON CONFLICT (chat_id) DO UPDATE SET kind = EXCLUDED.kind, chat_type = EXCLUDED.chat_type, title = EXCLUDED.title, username = EXCLUDED.username, linked_chat_id = EXCLUDED.linked_chat_id,
        bot_status = EXCLUDED.bot_status, can_publish = EXCLUDED.can_publish, perms = EXCLUDED.perms, checked_at = NOW(), updated_at = NOW()
      RETURNING *`, [String(x.chatId), kind, x.chatType, title.value, username, linked === null ? null : String(linked), x.botStatus, x.canPublish === true ? 1 : 0, D.permsToJson(x.perms)]);
    return okr(row);
  }
  // خروج البوت/حظره: يحدّث الصف الموجود فقط (لا يُنشئ سجلاً لمحادثة لم تُسجَّل).
  async function markDestinationInactive(chatId, status) {
    if (!CHAT_ID_OK(chatId) || !['left', 'kicked'].includes(status)) return fail('invalid');
    const row = await dbm().get(`UPDATE campaign_destinations SET bot_status = $2, can_publish = 0, checked_at = NOW(), updated_at = NOW() WHERE chat_id = $1 RETURNING *`, [String(chatId), status]);
    return row ? okr(row) : fail('not_found', 'الوجهة غير مسجّلة.');
  }
  async function listDestinations(uid, kind, opts = {}) {
    const d = denyUnlessOwner(uid); if (d) return d;
    if (!D.KINDS.includes(kind)) return fail('invalid', 'نوع الوجهة غير معروف.');
    const limit = opts.limit === undefined ? 6 : opts.limit, offset = opts.offset === undefined ? 0 : opts.offset;
    if (!isInt(limit) || limit < 1 || limit > LIMITS.PAGE_MAX || !isInt(offset) || offset < 0) return fail('invalid', 'ترقيم صفحات غير صالح.');
    const [rows, cnt] = await Promise.all([
      dbm().all(`SELECT * FROM campaign_destinations WHERE kind = $1 ORDER BY (bot_status IN ('administrator','member','restricted')) DESC, enabled DESC, id DESC LIMIT ${limit} OFFSET ${offset}`, [kind]),
      dbm().get('SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE enabled = 1 AND can_publish = 1 AND bot_status IN (\'administrator\',\'member\',\'restricted\'))::int AS ready FROM campaign_destinations WHERE kind = $1', [kind]),
    ]);
    return okr({ rows, total: cnt ? cnt.n : 0, ready: cnt ? cnt.ready : 0, limit, offset });
  }
  async function getDestination(uid, id, kind) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const n = toId(id); if (!n) return fail('invalid_id');
    if (kind !== undefined && !D.KINDS.includes(kind)) return fail('invalid');
    const row = await dbm().get('SELECT * FROM campaign_destinations WHERE id = $1' + (kind ? ' AND kind = $2' : ''), kind ? [n, kind] : [n]);
    return row ? okr(row) : fail('not_found', 'الوجهة غير موجودة.');
  }
  async function setDestinationFlag(uid, id, key, value) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const n = toId(id); if (!n) return fail('invalid_id');
    if (!Object.prototype.hasOwnProperty.call(D.SETTING_KEYS, key) || typeof value !== 'boolean') return fail('invalid');
    const row = await dbm().get('UPDATE campaign_destinations SET ' + key + ' = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [n, value ? 1 : 0]);
    return row ? okr(row) : fail('not_found', 'الوجهة غير موجودة.');
  }
  async function setKbPerRow(uid, id, n) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const i = toId(id); if (!i) return fail('invalid_id');
    if (!isInt(n) || n < D.KB_PER_ROW.MIN || n > D.KB_PER_ROW.MAX) return fail('invalid', 'عدد الأزرار في الصف من ' + D.KB_PER_ROW.MIN + ' إلى ' + D.KB_PER_ROW.MAX + '.');
    const row = await dbm().get('UPDATE campaign_destinations SET kb_per_row = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [i, n]);
    return row ? okr(row) : fail('not_found', 'الوجهة غير موجودة.');
  }
  async function removeDestination(uid, id) {
    const d = denyUnlessOwner(uid); if (d) return d;
    const n = toId(id); if (!n) return fail('invalid_id');
    const row = await dbm().get('DELETE FROM campaign_destinations WHERE id = $1 RETURNING id', [n]);
    return row ? okr({ id: n }) : fail('not_found', 'الوجهة غير موجودة.');
  }

  return {
    recordDestination, markDestinationInactive, listDestinations, getDestination, setDestinationFlag, setKbPerRow, removeDestination,
    applyLayout, nudgeButton, claimDelivery, finishDelivery, loadDeliveryContent, deliveryStats,
    createCampaign, getCampaign, getFull, listCampaigns, updateCampaign, setTemplate, softDeleteCampaign, readiness, transition,
    addButton, updateButton, moveButton, swapButtons, removeButton, listButtons,
    addMedia, replaceMedia, removeMedia, listMedia, listMediaLibrary, reuseMedia,
    issueLink, revokeLinks, resolveLink,
  };
}

module.exports = {
  createCampaignDb,
  ...createCampaignDb({ log: (m) => { try { logger.error(m); } catch (_) { /* تجاهل */ } } }),
  migrate, buildStatements, validateReadiness,
  normalizeLabel, normalizeUrl, cleanText, toId, generateToken, buildPayload, parsePayload, buildDeepLink,
  CAMPAIGN_TABLES, STATUSES, STATUS_LABELS, TRANSITIONS, BUTTON_KINDS, MEDIA_KINDS, LIMITS, PAYLOAD_PREFIX, TOKEN_RE,
};

require('../utils/campaign_access').wrap(module.exports);
