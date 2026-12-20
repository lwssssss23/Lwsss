'use strict';
/* SECOPS-MANAGED:p4 */
/**
 * utils/sec_reputation.js — سمعة العضو داخل القروب (0..100) من سجله الفعلي؛ للمشرف فقط، بلا إنفاذ تلقائي.
 * المخالفات الأسبوعية لا تُحتسب مرتين مع الشهرية. كل فئة لها سقف. المطابقة في شبكة التهديدات تخصم كثيراً.
 */
const W = Object.freeze({ v7: 6, v7Cap: 40, v30: 2, v30Cap: 20, warn: 8, warnCap: 24, ban: 25, kick: 15, kickCap: 30, mute: 5, muteCap: 15, cross: 4, crossCap: 12, netConfirmed: 40, netWatch: 10 });
const LEVELS = Object.freeze([{ min: 80, key: 'trusted', label: 'موثوق', icon: '🟢' }, { min: 60, key: 'normal', label: 'عادي', icon: '🟡' }, { min: 35, key: 'watch', label: 'مراقَب', icon: '🟠' }, { min: 0, key: 'risk', label: 'خطِر', icon: '🔴' }]);
const D = { db: () => require('../database/db') };
const n = (x) => parseInt(x) || 0, cap = (v, c) => Math.min(v, c);
function scoreFacts(f) {
  f = f || {}; const why = []; let pen = 0; const add = (p, t) => { if (p > 0) { pen += p; why.push({ penalty: p, text: t }); } };
  const v7 = n(f.v7), v30 = Math.max(n(f.v30), v7), older = v30 - v7;
  add(cap(v7 * W.v7, W.v7Cap), 'مخالفات آخر 7 أيام: ' + v7); add(cap(older * W.v30, W.v30Cap), 'مخالفات أقدم (30 يوماً): ' + older);
  add(cap(n(f.warns) * W.warn, W.warnCap), 'تحذيرات: ' + n(f.warns)); if (f.banned) add(W.ban, 'محظور سابقاً في القروب');
  add(cap(n(f.kicks30) * W.kick, W.kickCap), 'طرد خلال 30 يوماً: ' + n(f.kicks30)); add(cap(n(f.mutes30) * W.mute, W.muteCap), 'كتم خلال 30 يوماً: ' + n(f.mutes30));
  add(cap(n(f.cross) * W.cross, W.crossCap), 'مخالفات في قروبات أخرى: ' + n(f.cross));
  if (f.net === 'confirmed') add(W.netConfirmed, 'مؤكَّد في شبكة التهديدات'); else if (f.net === 'watch') add(W.netWatch, 'تحت مراقبة شبكة التهديدات');
  const score = Math.max(0, Math.min(100, 100 - pen)), level = LEVELS.find(l => score >= l.min);
  return { score, level, reasons: why.sort((a, b) => b.penalty - a.penalty) };
}
const byUser = (rows, k, v) => { const o = {}; for (const r of rows) o[String(r.user_id !== undefined ? r.user_id : r.target_id)] = v ? v(r) : r; return o; };
async function gather(chatId, ids) {
  const db = D.db(), a = [chatId, ids];
  const [viol, warns, bans, led, cross, names, net] = await Promise.all([
    db.all("SELECT user_id, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days') AS v7, COUNT(*) AS v30 FROM group_violations WHERE chat_id=$1 AND user_id = ANY($2::bigint[]) AND created_at > NOW() - INTERVAL '30 days' GROUP BY user_id", a),
    db.all('SELECT user_id, COUNT(*) AS c FROM group_warns WHERE chat_id=$1 AND user_id = ANY($2::bigint[]) GROUP BY user_id', a),
    db.all('SELECT user_id FROM group_bans WHERE chat_id=$1 AND user_id = ANY($2::bigint[])', a),
    db.all("SELECT target_id, action_type, COUNT(*) AS c FROM sec_audit_ledger WHERE chat_id=$1 AND target_id = ANY($2::bigint[]) AND action_mode='enforce' AND action_type IN ('mute','kick') AND created_at > NOW() - INTERVAL '30 days' GROUP BY target_id, action_type", a),
    db.all("SELECT user_id, COUNT(DISTINCT chat_id) AS c FROM group_violations WHERE chat_id <> $1 AND user_id = ANY($2::bigint[]) AND created_at > NOW() - INTERVAL '30 days' GROUP BY user_id", a),
    db.all('SELECT user_id, username, first_name FROM group_members WHERE chat_id=$1 AND user_id = ANY($2::bigint[])', a),
    db.all("SELECT fingerprint, status FROM sec_threat_entries WHERE kind='user' AND status <> 'dismissed' AND fingerprint = ANY($1::text[])", [ids.map(String)])]);
  const V = byUser(viol, 'user_id'), Wn = byUser(warns, 'user_id', r => n(r.c)), B = byUser(bans, 'user_id', () => true), C = byUser(cross, 'user_id', r => n(r.c)), N = byUser(names, 'user_id');
  const NT = {}; for (const r of net) NT[String(r.fingerprint)] = r.status; const K = {}, M = {};
  for (const r of led) (r.action_type === 'kick' ? K : M)[String(r.target_id)] = n(r.c);
  return ids.map(id => { const k = String(id), v = V[k] || {}, nm = N[k] || {}, f = { v7: n(v.v7), v30: n(v.v30), warns: Wn[k] || 0, banned: !!B[k], kicks30: K[k] || 0, mutes30: M[k] || 0, cross: C[k] || 0, net: NT[k] === 'confirmed' ? 'confirmed' : NT[k] ? 'watch' : null };
    return Object.assign({ user_id: k, name: nm.first_name || nm.username || k, username: nm.username || null, facts: f }, scoreFacts(f)); });
}
async function riskiest(chatId, limit) {
  const top = await D.db().all("SELECT user_id FROM group_violations WHERE chat_id=$1 AND created_at > NOW() - INTERVAL '30 days' GROUP BY user_id ORDER BY COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days') DESC, COUNT(*) DESC LIMIT $2", [chatId, Math.min(20, Math.max(1, parseInt(limit) || 8))]);
  if (!top.length) return []; return (await gather(chatId, top.map(r => String(r.user_id)))).sort((a, b) => a.score - b.score);
}
const memberReport = async (chatId, uid) => (await gather(chatId, [String(uid)]))[0];
module.exports = { W, LEVELS, scoreFacts, riskiest, memberReport, _setDeps: (o) => Object.assign(D, o) };
