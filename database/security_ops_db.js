'use strict';
/* SECOPS-MANAGED:p1 — لا تعدّل يدوياً؛ يُدار بمثبّت secops */
/**
 * database/security_ops_db.js — هجرة «مركز التحكم والأمان + شبكة التهديدات» (إضافية فقط).
 * 4 جداول: sec_audit_ledger, sec_shadow_rules, sec_threat_entries, sec_threat_sightings.
 * - كل العبارات IF NOT EXISTS ومتكررة التنفيذ؛ لا DROP/ALTER/DELETE، ولا ON DELETE CASCADE.
 * - أعمدة JSONB تقبل «كائناً» فقط (CHECK jsonb_typeof) لأن restoreAll يمرّر المصفوفات كمصفوفات PG.
 * - chat_id = 0 في السجل يعني إجراءً عاماً (مثل تغيير حالة تهديد).
 */
const SEC_TABLES = ['sec_audit_ledger', 'sec_shadow_rules', 'sec_threat_entries', 'sec_threat_sightings'];

const OBJ = (c) => `${c} JSONB CHECK (${c} IS NULL OR jsonb_typeof(${c}) = 'object')`;

function buildStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS sec_audit_ledger (
      id BIGSERIAL PRIMARY KEY,
      chat_id BIGINT NOT NULL,
      actor_id BIGINT,
      action_source TEXT NOT NULL DEFAULT 'system',
      action_mode TEXT NOT NULL CHECK (action_mode IN ('enforce','shadow','undo')),
      rule_key TEXT,
      action_type TEXT NOT NULL,
      target_id BIGINT,
      reason TEXT,
      ${OBJ('before_state')},
      ${OBJ('after_state')},
      undone SMALLINT NOT NULL DEFAULT 0 CHECK (undone IN (0,1)),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    'CREATE INDEX IF NOT EXISTS idx_sec_ledger_chat_time ON sec_audit_ledger(chat_id, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_sec_ledger_chat_rule ON sec_audit_ledger(chat_id, rule_key)',
    "CREATE INDEX IF NOT EXISTS idx_sec_ledger_undo ON sec_audit_ledger(chat_id, created_at DESC) WHERE action_mode = 'enforce' AND undone = 0",
    "CREATE INDEX IF NOT EXISTS idx_sec_ledger_shadow ON sec_audit_ledger(chat_id, created_at DESC) WHERE action_mode = 'shadow'",

    `CREATE TABLE IF NOT EXISTS sec_shadow_rules (
      chat_id BIGINT NOT NULL,
      rule_key TEXT NOT NULL,
      enabled SMALLINT NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
      expires_at TIMESTAMPTZ NOT NULL,
      created_by BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (chat_id, rule_key)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_sec_shadow_exp ON sec_shadow_rules(expires_at) WHERE enabled = 1',

    `CREATE TABLE IF NOT EXISTS sec_threat_entries (
      id BIGSERIAL PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('user','domain','text_hash')),
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'watch' CHECK (status IN ('watch','confirmed','dismissed')),
      hit_count INT NOT NULL DEFAULT 1 CHECK (hit_count >= 1),
      group_count INT NOT NULL DEFAULT 1 CHECK (group_count >= 1),
      ${OBJ('sample_meta')},
      first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status_by BIGINT,
      status_at TIMESTAMPTZ,
      UNIQUE (kind, fingerprint)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_sec_threat_status ON sec_threat_entries(status, last_seen DESC)',
    "CREATE INDEX IF NOT EXISTS idx_sec_threat_watch ON sec_threat_entries(last_seen) WHERE status = 'watch'",

    `CREATE TABLE IF NOT EXISTS sec_threat_sightings (
      id BIGSERIAL PRIMARY KEY,
      threat_id BIGINT NOT NULL REFERENCES sec_threat_entries(id),
      chat_id BIGINT NOT NULL,
      actor_id BIGINT,
      seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    'CREATE INDEX IF NOT EXISTS idx_sec_sight_threat_chat ON sec_threat_sightings(threat_id, chat_id)',
    'CREATE INDEX IF NOT EXISTS idx_sec_sight_seen ON sec_threat_sightings(seen_at)',
  ];
}

async function migrate() {
  const db = require('./db');
  const stmts = buildStatements();
  for (const sql of stmts) await db.run(sql);
  require('../utils/logger').info('[SecOpsDB] ✅ migrated (' + SEC_TABLES.length + ' tables, ' + stmts.length + ' statements)');
}

module.exports = { SEC_TABLES, buildStatements, migrate };
