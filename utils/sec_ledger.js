'use strict';
/* SECOPS-MANAGED:p4 */
/**
 * utils/sec_ledger.js — سجل التدقيق (sec_audit_ledger): before_state/after_state لكل إجراء أمني/إداري.
 * أفضل جهد: لا يرمي أبداً ولا يعطّل المسار الأصلي. كتابة دفعات كل 3 ثوانٍ، ودمج الإجراءات المتكررة (60ث)، وسقف لكل قروب.
 * أشكال الحالات (كائنات فقط): settings/cfg {kind,table,values} | lock {kind,type,on} | member {kind,status,until?} | warn {kind}.
 */
const D = { db: () => require('../database/db'), ctx: () => require('./sec_ctx'), log: () => require('./logger'), now: () => Date.now() };
const MAX_STATE = 16384, COALESCE_MS = 60000, FLUSH_MS = 3000, BUF_MAX = 500, RATE_PER_MIN = 30, KEEP_DAYS = 90, KEEP_PER_CHAT = 20000;
const REVERSIBLE = new Set(['settings_change', 'cfg_change', 'lock_change', 'warn', 'mute', 'ban']);
const SAFE_CFG = Object.freeze({ gah_cfg: ['max_warns'], gax_cfg: ['slow_sec', 'quar_min', 'anti_bot', 'del_service'], gpc_cfg: ['raid_on', 'raid_limit'] });
const LOCKS = Object.freeze(['sticker', 'gif', 'link', 'forward', 'photo', 'video', 'voice', 'poll', 'file', 'chat', 'invite', 'pin', 'info']);
const _buf = [], _co = new Map(), _rate = new Map(), _act = new Map();
let _timers = null, dropped = 0;
const warn = (m) => { try { const l = D.log(); (l.warn || l.info).call(l, '[SecLedger] ' + m); } catch (_) {} };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function cleanState(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  let s; try { s = JSON.stringify(o); } catch (_) { return { _truncated: true }; }
  return s.length > MAX_STATE ? { _truncated: true, keys: Object.keys(o).slice(0, 20) } : o;
}
// نفس الإجراء على نفس العضو خلال 5 ثوانٍ يُسجَّل مرة واحدة (التقاط الواجهة + السجل + مسار API)
function dedupeMember(row) {
  if (row.action_mode !== 'enforce' || row.target_id == null || !['mute', 'ban', 'kick'].includes(row.action_type)) return false;
  const k = row.chat_id + '|' + row.target_id, h = _act.get(k);
  if (h && row.created_at - h.at < 5000 && (h.row.action_type === row.action_type || (h.row.action_type === 'ban' && row.action_type === 'kick'))) return true;
  _act.set(k, { row, at: row.created_at }); if (_act.size > 2000) _act.delete(_act.keys().next().value); return false;
}
function convertRecent(chatId, targetId, from, to) { // حظر يتبعه فك حظر فوراً = طرد (لا يُعاد ضمّه)
  const h = _act.get(String(chatId) + '|' + targetId); if (!h || h.row.action_type !== from || D.now() - h.at > 5000 || h.row._f) return false;
  h.row.action_type = to; h.row.after_state = { kind: 'member', status: 'left' }; return true;
}
function record(e) {
  try {
    const c = D.ctx().current(); if (c.suppress && !e.force) return false;
    const row = { chat_id: String(e.chat_id), actor_id: 'actor_id' in e ? e.actor_id : (c.actor || null), action_source: e.action_source || c.source || 'system',
      action_mode: e.action_mode || 'enforce', rule_key: e.rule_key || null, action_type: e.action_type, target_id: e.target_id != null ? e.target_id : null,
      reason: e.reason ? String(e.reason).slice(0, 300) : null, before_state: cleanState(e.before_state), after_state: cleanState(e.after_state), created_at: D.now() };
    if (!/^-?\d{1,20}$/.test(row.chat_id) || !row.action_type || !['enforce', 'shadow', 'undo'].includes(row.action_mode)) return false;
    if (dedupeMember(row)) return false;
    if (e.coalesce) {
      const now = row.created_at, k = [row.chat_id, row.action_mode, row.rule_key, row.action_type, row.target_id].join('|'), hit = _co.get(k);
      if (hit && !hit.row._f && now - hit.at < COALESCE_MS) { hit.row.after_state = Object.assign({}, hit.row.after_state, { hits: ((hit.row.after_state || {}).hits || 1) + 1 }); return true; }
      const r = _rate.get(row.chat_id);
      if (!r || now - r.t0 > 60000) _rate.set(row.chat_id, { t0: now, n: 1 }); else if (++r.n > RATE_PER_MIN) { dropped++; return false; }
      row.after_state = Object.assign({}, row.after_state, { hits: 1 }); _co.set(k, { row, at: now });
      if (_co.size > 5000) _co.delete(_co.keys().next().value);
    }
    _buf.push(row); if (_buf.length >= BUF_MAX) flush().catch(() => {});
    return true;
  } catch (e2) { warn('record: ' + (e2 && e2.message)); return false; }
}
async function flush() {
  if (!_buf.length) return 0;
  const rows = _buf.splice(0, _buf.length); rows.forEach(r => { r._f = true; });
  let n = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const ch = rows.slice(i, i + 100), vals = [], ph = [];
    ch.forEach((r, k) => {
      const b = k * 11; ph.push('(' + Array.from({ length: 11 }, (_, j) => '$' + (b + j + 1)).join(',') + ')');
      vals.push(r.chat_id, r.actor_id, r.action_source, r.action_mode, r.rule_key, r.action_type, r.target_id, r.reason,
        r.before_state ? JSON.stringify(r.before_state) : null, r.after_state ? JSON.stringify(r.after_state) : null, new Date(r.created_at));
    });
    try { await D.db().run('INSERT INTO sec_audit_ledger(chat_id,actor_id,action_source,action_mode,rule_key,action_type,target_id,reason,before_state,after_state,created_at) VALUES ' + ph.join(','), vals); n += ch.length; }
    catch (e) { warn('flush failed (' + ch.length + ' rows lost): ' + (e && e.message)); }
  }
  return n;
}
// ── التقاط الإجراءات (أفضل جهد) ──
function recordSettings(chatId, table, cur, patch) {
  const before = {}, after = {};
  for (const k of Object.keys(patch || {})) { const prev = cur && cur[k] === undefined && typeof patch[k] === 'boolean' ? false : cur && cur[k]; if (prev !== undefined && !same(prev, patch[k])) { before[k] = prev; after[k] = patch[k]; } }
  if (!Object.keys(after).length) return false;
  return record({ chat_id: chatId, rule_key: 'settings:' + table, action_type: 'settings_change', reason: Object.keys(after).join(','),
    before_state: { kind: 'settings', table, values: before }, after_state: { kind: 'settings', table, values: after } });
}
async function recordLock(chatId, type, value) {
  if (!LOCKS.includes(type)) return false;
  const r = await D.db().get('SELECT lock_' + type + ' AS v FROM group_locks WHERE chat_id=$1', [chatId]).catch(() => null);
  const prev = r && r.v ? 1 : 0, next = value ? 1 : 0; if (prev === next) return false;
  return record({ chat_id: chatId, rule_key: 'lock:' + type, action_type: 'lock_change', reason: 'lock_' + type,
    before_state: { kind: 'lock', type, on: prev }, after_state: { kind: 'lock', type, on: next } });
}
async function recordCfg(table, chatId, f) {
  const keys = Object.keys(f || {}).filter(k => /^[a-z_]+$/.test(k)); if (!keys.length || !SAFE_CFG[table] && !/^g(ah|ax|pc)_cfg$/.test(table)) return false;
  const safe = SAFE_CFG[table] || [], unsafe = keys.filter(k => !safe.includes(k));
  const cur = await D.db().get('SELECT ' + keys.join(',') + ' FROM ' + table + ' WHERE chat_id=$1', [chatId]).catch(() => null) || {};
  const before = {}, after = {}; for (const k of keys) if (!same(cur[k], f[k])) { before[k] = cur[k] === undefined ? null : cur[k]; after[k] = f[k]; }
  if (!Object.keys(after).length) return false;
  return record({ chat_id: chatId, rule_key: 'cfg:' + table, action_type: unsafe.length ? 'cfg_change_unsafe' : 'cfg_change', reason: Object.keys(after).join(','),
    before_state: { kind: 'cfg', table, values: before }, after_state: { kind: 'cfg', table, values: after } });
}
function recordViolation(chatId, uid, type, action, count) {
  let at = 'delete_message', after = { kind: 'message', deleted: true, count };
  if (action === 'warn') { at = 'warn'; after = { kind: 'warn' }; }
  else if (typeof action === 'string' && action.startsWith('mute_')) { const m = parseInt(action.split('_')[1]) || 60; at = 'mute'; after = { kind: 'member', status: 'restricted', until: m > 0 ? Math.floor(D.now() / 1000) + m * 60 : null }; }
  else if (action === 'kick') { at = 'kick'; after = { kind: 'member', status: 'left' }; }
  else if (action === 'ban') { at = 'ban'; after = { kind: 'member', status: 'kicked' }; }
  return record({ chat_id: chatId, actor_id: null, action_source: 'auto', rule_key: 'prot:' + type, action_type: at, target_id: uid, reason: 'مخالفة: ' + type,
    before_state: { kind: 'member', status: 'member' }, after_state: after, coalesce: at === 'delete_message' });
}
const recordLockDelete = (chatId, uid, type) => record({ chat_id: chatId, actor_id: null, action_source: 'auto', rule_key: 'lock:' + String(type).replace(/^lock_/, ''),
  action_type: 'lock_delete', target_id: uid, reason: 'قفل: ' + type, after_state: { kind: 'message', deleted: true }, coalesce: true });
function recordFromLog(chatId, type, actorId, targetId, details) {
  const d = String(details || ''); let at = null, after = { kind: 'member' };
  if (type === 'warn' && /^تحذير/.test(d)) { at = 'warn'; after = { kind: 'warn' }; }
  else if (type === 'mute' && /^كتم/.test(d)) { const m = d.match(/(\d+)\s*دقيقة/); at = 'mute'; after = { kind: 'member', status: 'restricted', until: m ? Math.floor(D.now() / 1000) + parseInt(m[1]) * 60 : null }; }
  else if (type === 'ban' && d === 'حظر') { at = 'ban'; after = { kind: 'member', status: 'kicked' }; }
  else if (type === 'kick' && d === 'طرد') { at = 'kick'; after = { kind: 'member', status: 'left' }; }
  else if (type === 'role_change') { at = 'role_change'; after = { kind: 'role' }; }
  else return false;
  return record({ chat_id: chatId, actor_id: actorId, action_source: 'panel', rule_key: 'hub:' + type, action_type: at, target_id: targetId, reason: d,
    before_state: { kind: 'member', status: 'member' }, after_state: after });
}
// ── الاستعلامات ──
async function recent(chatId, minutes) {
  await flush();
  return D.db().all("SELECT id, action_type, rule_key, target_id, reason, before_state, after_state, created_at FROM sec_audit_ledger WHERE chat_id=$1 AND action_mode='enforce' AND undone=0 AND created_at > NOW() - make_interval(mins => $2::int) ORDER BY created_at DESC, id DESC LIMIT 200", [chatId, minutes]);
}
async function timeline(chatId, o) {
  o = o || {}; await flush(); const hours = Math.min(168, Math.max(1, parseInt(o.hours) || 24)), lim = Math.min(200, Math.max(1, parseInt(o.limit) || 50));
  const mode = ['enforce', 'shadow', 'undo'].includes(o.mode) ? o.mode : null;
  return D.db().all('SELECT id, actor_id, action_source, action_mode, rule_key, action_type, target_id, reason, undone, created_at FROM sec_audit_ledger WHERE chat_id=$1 AND created_at > NOW() - make_interval(hours => $2::int)' + (mode ? ' AND action_mode=$4' : '') + ' ORDER BY created_at DESC, id DESC LIMIT $3', mode ? [chatId, hours, lim, mode] : [chatId, hours, lim]);
}
async function shadowCounts(chatId, hours) {
  await flush(); const rows = await D.db().all("SELECT rule_key, SUM(COALESCE((after_state->>'hits')::int, 1)) AS hits FROM sec_audit_ledger WHERE chat_id=$1 AND action_mode='shadow' AND created_at > NOW() - make_interval(hours => $2::int) GROUP BY rule_key", [chatId, hours || 48]);
  const o = {}; for (const r of rows) o[r.rule_key] = parseInt(r.hits) || 0; return o;
}
async function cleanup() {
  const db = D.db();
  await db.run("DELETE FROM sec_audit_ledger WHERE created_at < NOW() - make_interval(days => $1::int)", [KEEP_DAYS]);
  await db.run('DELETE FROM sec_audit_ledger WHERE id IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY created_at DESC, id DESC) AS rn FROM sec_audit_ledger) t WHERE rn > $1)', [KEEP_PER_CHAT]);
  await db.run("DELETE FROM sec_shadow_rules WHERE expires_at < NOW() - INTERVAL '7 days'");
}
function start() {
  if (_timers) return false;
  _timers = [setInterval(() => flush().catch(() => {}), FLUSH_MS), setInterval(() => cleanup().catch(e => warn('cleanup: ' + e.message)), 3600000)];
  _timers.forEach(t => t.unref && t.unref()); return true;
}
const stop = () => { if (_timers) _timers.forEach(clearInterval); _timers = null; };
module.exports = { convertRecent, REVERSIBLE, SAFE_CFG, LOCKS, record, flush, recordSettings, recordLock, recordCfg, recordViolation, recordLockDelete, recordFromLog,
  recent, timeline, shadowCounts, cleanup, start, stop, _setDeps: (o) => Object.assign(D, o), _state: () => ({ buf: _buf.length, dropped }), _reset: () => { _buf.length = 0; _co.clear(); _rate.clear(); _act.clear(); dropped = 0; } };
