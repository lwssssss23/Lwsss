'use strict';
/* SECOPS-MANAGED:p3 */
/**
 * utils/threat_graph.js — شبكة تهديدات مشتركة بين القروبات (مستخدمون/نطاقات/بصمات رسائل).
 * خصوصية: لا تُخزَّن نصوص خام — بصمة SHA-256 للنص المطبَّع + بيانات وصفية (الطول/اللغة/النوع) فقط.
 * منع التسميم: إشارات آلية فقط (من قواعد الحماية)، قروبات مختلفة فعلاً (مُنشئ مختلف)، وقروب جديد/صغير لا يُحتسب.
 * المؤكَّد: الحد الأقصى تقييد مؤقت (لا حظر دائم) ولا يمسّ المالك/المشرفين، ويُفعَّل فقط في قروب شغّل threat_feed_enabled.
 */
const crypto = require('crypto'), urlmod = require('url');
const D = { db: () => require('../database/db'), led: () => require('./sec_ledger'), env: process.env, now: () => Date.now(), log: () => require('./logger'),
  tg: () => (global.__bot && global.__bot.telegram) || null };
const KINDS = Object.freeze(['user', 'domain', 'text_hash']), STATUSES = Object.freeze(['watch', 'confirmed', 'dismissed']);
const AUTO_TYPES = Object.freeze(new Set(['spam', 'link', 'short_link', 'invite_link', 'words']));
const ALLOW_DOMAINS = new Set(['t.me', 'telegram.me', 'telegram.org', 'google.com', 'youtube.com', 'youtu.be', 'wikipedia.org', 'github.com']);
const warn = (m) => { try { const l = D.log(); (l.warn || l.info).call(l, '[Threat] ' + m); } catch (_) {} };

function cfg() {
  const e = D.env, n = (v, d) => { const x = parseInt(v); return x > 0 ? x : d; }, g = n(e.THREAT_PROMOTE_GROUPS, 3);
  return { promote: { user: n(e.THREAT_PROMOTE_GROUPS_USER, g), domain: n(e.THREAT_PROMOTE_GROUPS_DOMAIN, g), text_hash: n(e.THREAT_PROMOTE_GROUPS_HASH, e.THREAT_PROMOTE_GROUPS ? g : 4) },
    minAgeDays: n(e.THREAT_MIN_GROUP_AGE_DAYS, 7), minMembers: n(e.THREAT_MIN_GROUP_MEMBERS, 20), watchTtlDays: n(e.THREAT_WATCH_TTL_DAYS, 7),
    sightingTtlDays: n(e.THREAT_SIGHTING_TTL_DAYS, 30), confirmedTtlDays: n(e.THREAT_CONFIRMED_TTL_DAYS, 90), maxEntries: n(e.THREAT_MAX_ENTRIES, 5000),
    ratePerMin: n(e.THREAT_RATE_PER_MIN, 120), ratePerChat: n(e.THREAT_RATE_PER_CHAT, 30), restrictMin: n(e.THREAT_RESTRICT_MIN, 60) };
}
// ── التطبيع والبصمة ──
const ZW = /[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g;
function normalizeText(s) {
  let t = String(s == null ? '' : s).normalize('NFKD').replace(/\p{M}/gu, '').replace(ZW, '').replace(/\u0640/g, '');
  t = t.replace(/[\u0660-\u0669]/g, c => String(c.charCodeAt(0) - 0x660)).replace(/[\u06f0-\u06f9]/g, c => String(c.charCodeAt(0) - 0x6f0));
  t = t.replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627').replace(/\u0649/g, '\u064a').replace(/\u0629/g, '\u0647').replace(/\u0624/g, '\u0648').replace(/\u0626/g, '\u064a').replace(/\u0621/g, '');
  return t.toLowerCase().replace(/\s+/g, ' ').trim();
}
const langOf = (t) => { const ar = (t.match(/[\u0600-\u06ff]/g) || []).length, la = (t.match(/[a-z]/g) || []).length; return ar && la ? 'mixed' : ar ? 'ar' : la ? 'lat' : 'other'; };
function fingerprintText(raw) {
  const n = normalizeText(raw).replace(/https?:\/\/\S+/g, '<u>').replace(/@\w+/g, '<m>');
  if (n.length < 12) return null;
  return { hash: crypto.createHash('sha256').update(n, 'utf8').digest('hex'), meta: { len: n.length, lang: langOf(n), type: 'text' } };
}
function extractDomains(raw) {
  const out = new Set(), allow = new Set([...ALLOW_DOMAINS, ...String(D.env.THREAT_DOMAIN_ALLOW || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean)]);
  const re = /(?:https?:\/\/)?(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}/giu;
  for (const m of String(raw || '').normalize('NFKC').matchAll(re)) {
    let h = urlmod.domainToASCII(m[0].replace(/^https?:\/\//i, '').toLowerCase()).replace(/^www\./, '');
    if (!/^[a-z0-9.-]+\.[a-z0-9-]{2,}$/.test(h) || allow.has(h) || [...allow].some(a => h.endsWith('.' + a))) continue;
    out.add(h); if (out.size >= 5) break;
  }
  return [...out];
}
const shouldPromote = (status, groups, kind, c) => status === 'watch' && groups >= (c || cfg()).promote[kind];
const eligibleOf = (info, c) => !!info && info.old && info.members >= c.minMembers;

// ── المنطق (مستقل عن التخزين): الحارس ضد التسميم والعدّ والترقية ──
async function recordSignal(store, it, c) {
  return store.tx(async (P) => {
    const known = await P.find(it.kind, it.fp);
    if (!known && (await P.activeCount()) >= c.maxEntries) return { skipped: 'cap' };
    const e = await P.upsert(it.kind, it.fp, it.meta, it.hits || 1);
    if (await P.recentSighting(e.id, it.chatId)) return { id: e.id, status: e.status, dup: true };
    await P.addSighting(e.id, it.chatId, it.creator || null);
    const sights = await P.sightings(e.id, c.sightingTtlDays), info = await P.groupInfo([...new Set(sights.map(s => String(s.chat_id)))]);
    const owners = new Set(sights.filter(s => eligibleOf(info[String(s.chat_id)], c)).map(s => (s.actor_id ? 'u' + s.actor_id : 'c' + s.chat_id)));
    const groups = Math.max(1, owners.size); await P.setGroupCount(e.id, groups);
    let status = e.status;
    if (shouldPromote(e.status, groups, it.kind, c) && await P.promote(e.id)) { status = 'confirmed'; return { id: e.id, status, promoted: true, groups }; }
    return { id: e.id, status, groups };
  });
}
// ── التخزين على PostgreSQL ──
function pgStore() {
  const db = () => D.db(), mk = (q) => ({
    find: async (k, f) => (await q('SELECT id FROM sec_threat_entries WHERE kind=$1 AND fingerprint=$2', [k, f])).rows[0] || null,
    activeCount: async () => parseInt((await q("SELECT COUNT(*) AS c FROM sec_threat_entries WHERE status <> 'dismissed'")).rows[0].c) || 0,
    upsert: async (k, f, meta, n) => (await q("INSERT INTO sec_threat_entries(kind, fingerprint, status, hit_count, group_count, sample_meta, first_seen, last_seen) VALUES($1,$2,'watch',$4,1,$3,NOW(),NOW()) ON CONFLICT (kind, fingerprint) DO UPDATE SET hit_count = sec_threat_entries.hit_count + $4, last_seen = NOW() RETURNING id, status", [k, f, meta ? JSON.stringify(meta) : null, n])).rows[0],
    recentSighting: async (id, chat) => (await q("SELECT 1 FROM sec_threat_sightings WHERE threat_id=$1 AND chat_id=$2 AND seen_at > NOW() - INTERVAL '10 minutes' LIMIT 1", [id, chat])).rows.length > 0,
    addSighting: (id, chat, actor) => q('INSERT INTO sec_threat_sightings(threat_id, chat_id, actor_id, seen_at) VALUES($1,$2,$3,NOW())', [id, chat, actor]),
    sightings: async (id, days) => (await q('SELECT DISTINCT chat_id, actor_id FROM sec_threat_sightings WHERE threat_id=$1 AND seen_at > NOW() - make_interval(days => $2::int)', [id, days])).rows,
    groupInfo: async (ids) => { const o = {}; if (!ids.length) return o; const c = cfg(); for (const r of (await q('SELECT gc.chat_id, (gc.joined_at < NOW() - make_interval(days => $2::int)) AS old, (SELECT COUNT(*) FROM group_members m WHERE m.chat_id = gc.chat_id) AS members FROM group_chats gc WHERE gc.chat_id = ANY($1::bigint[])', [ids, c.minAgeDays])).rows) o[String(r.chat_id)] = { old: !!r.old, members: parseInt(r.members) || 0 }; return o; },
    setGroupCount: (id, n) => q('UPDATE sec_threat_entries SET group_count = $2 WHERE id=$1', [id, n]),
    promote: async (id) => (await q("UPDATE sec_threat_entries SET status='confirmed', status_at=NOW() WHERE id=$1 AND status='watch' RETURNING id", [id])).rows.length > 0,
  });
  return { async tx(fn) {
    const cl = await db().getPg().connect();
    try { await cl.query('BEGIN'); const r = await fn(mk((s, p) => cl.query(s, p))); await cl.query('COMMIT'); return r; }
    catch (e) { await cl.query('ROLLBACK').catch(() => {}); throw e; } finally { cl.release(); } } };
}
// ── الطابور: إشارات آلية فقط، بحدود معدل ──
const _q = new Map(), _rate = { t0: 0, n: 0, chats: new Map() }; let _timers = null, _conf = null, _creators = new Map();
function enqueue(kind, fp, chatId, meta) {
  const c = cfg(), now = D.now();
  if (now - _rate.t0 > 60000) { _rate.t0 = now; _rate.n = 0; _rate.chats.clear(); }
  const cn = (_rate.chats.get(String(chatId)) || 0) + 1; _rate.chats.set(String(chatId), cn);
  if (++_rate.n > c.ratePerMin || cn > c.ratePerChat) return false;
  const k = kind + '|' + fp + '|' + chatId, it = _q.get(k);
  if (it) { it.hits++; return true; } if (_q.size >= 2000) return false;
  _q.set(k, { kind, fp, chatId: String(chatId), hits: 1, meta }); return true;
}
function fromViolation(ctx, chatId, uid, type) {
  if (!AUTO_TYPES.has(type) || !ctx || !ctx.message) return 0; const txt = ctx.message.text || ctx.message.caption || ''; let n = 0;
  if (uid && enqueue('user', String(uid), chatId, { type: 'user' })) n++;
  if (type === 'spam') { const f = fingerprintText(txt); if (f && enqueue('text_hash', f.hash, chatId, f.meta)) n++; }
  if (type === 'link' || type === 'short_link') for (const d of extractDomains(txt)) if (enqueue('domain', d, chatId, { type: 'domain', tld: d.split('.').pop() })) n++;
  return n;
}
async function creatorOf(chatId) {
  const k = String(chatId), h = _creators.get(k); if (h && D.now() - h.at < 86400000) return h.v;
  let v = null; try { const tg = D.tg(); if (tg) { const a = await tg.getChatAdministrators(chatId); const o = a.find(x => x.status === 'creator'); v = o ? o.user.id : null; } } catch (_) {}
  _creators.set(k, { v, at: D.now() }); if (_creators.size > 3000) _creators.delete(_creators.keys().next().value); return v;
}
async function flush(store) {
  if (!_q.size) return 0; const items = [..._q.values()]; _q.clear(); const c = cfg(), st = store || pgStore(); let n = 0;
  for (const it of items) {
    try { it.creator = await creatorOf(it.chatId); const r = await recordSignal(st, it, c); n++;
      if (r && r.promoted) { _conf = null; D.led().record({ chat_id: 0, actor_id: null, action_source: 'threat_graph', rule_key: 'threat:' + it.kind, action_type: 'threat_promoted', reason: 'groups=' + r.groups, after_state: { kind: 'threat', id: r.id, status: 'confirmed' } }); }
    } catch (e) { warn('signal failed: ' + (e && e.message)); }
  }
  return n;
}
// ── الفحص أثناء الرسائل (قروب شغّل الخلاصة فقط) ──
async function confirmedSets() {
  if (_conf && D.now() - _conf.at < 60000) return _conf.sets;
  const sets = { user: new Set(), domain: new Set(), text_hash: new Set() };
  for (const r of await D.db().all("SELECT kind, fingerprint FROM sec_threat_entries WHERE status='confirmed' LIMIT 20000")) if (sets[r.kind]) sets[r.kind].add(String(r.fingerprint));
  _conf = { at: D.now(), sets }; return sets;
}
async function check(ctx, chatId, uid, settings, kit) {
  if (!settings || !settings.threat_feed_enabled) return false;
  if (String(uid) === String(D.env.OWNER_ID || '0') || ctx.isOwner || ctx.isAdmin) return false;
  const sets = await confirmedSets(); if (!sets.user.size && !sets.domain.size && !sets.text_hash.size) return false;
  const txt = (ctx.message && (ctx.message.text || ctx.message.caption)) || ''; let hit = null;
  if (sets.user.has(String(uid))) hit = 'user';
  else if (txt) { const f = fingerprintText(txt); if (f && sets.text_hash.has(f.hash)) hit = 'text_hash'; else if (extractDomains(txt).some(d => sets.domain.has(d))) hit = 'domain'; }
  if (!hit) return false;
  if (await kit.isAdmin()) return false;
  const c = cfg(); await ctx.deleteMessage().catch(() => {});
  if (hit === 'user') {
    const until = Math.floor(D.now() / 1000) + c.restrictMin * 60;
    await ctx.telegram.restrictChatMember(chatId, uid, { permissions: { can_send_messages: false }, until_date: until }).catch(() => {});
    D.led().record({ chat_id: chatId, actor_id: null, action_source: 'threat_feed', rule_key: 'threat:user', action_type: 'mute', target_id: uid, reason: 'شبكة التهديدات',
      before_state: { kind: 'member', status: 'member' }, after_state: { kind: 'member', status: 'restricted', until } });
  } else D.led().record({ chat_id: chatId, actor_id: null, action_source: 'threat_feed', rule_key: 'threat:' + hit, action_type: 'delete_message', target_id: uid, reason: 'شبكة التهديدات', after_state: { kind: 'message', deleted: true }, coalesce: true });
  return true;
}
// ── الإدارة والاستعلام والتنظيف ──
async function list(o) {
  o = o || {}; const w = [], p = [];
  if (STATUSES.includes(o.status)) { p.push(o.status); w.push('status=$' + p.length); } if (KINDS.includes(o.kind)) { p.push(o.kind); w.push('kind=$' + p.length); }
  const lim = Math.min(100, Math.max(1, parseInt(o.limit) || 50)), off = Math.max(0, parseInt(o.offset) || 0); p.push(lim, off);
  return D.db().all('SELECT id, kind, fingerprint, status, hit_count, group_count, sample_meta, first_seen, last_seen, status_by, status_at FROM sec_threat_entries' + (w.length ? ' WHERE ' + w.join(' AND ') : '') + ' ORDER BY last_seen DESC, id DESC LIMIT $' + (p.length - 1) + ' OFFSET $' + p.length, p);
}
async function setStatus(id, status, byId) {
  if (!STATUSES.includes(status)) throw new Error('bad_status');
  const prev = await D.db().get('SELECT status FROM sec_threat_entries WHERE id=$1', [id]); if (!prev) return null;
  const r = await D.db().get('UPDATE sec_threat_entries SET status=$2, status_by=$3, status_at=NOW() WHERE id=$1 RETURNING id, kind, fingerprint, status', [id, status, byId || null]);
  _conf = null; D.led().record({ chat_id: 0, actor_id: byId || null, action_source: 'panel', rule_key: 'threat:' + r.kind, action_type: 'threat_status', reason: 'threat #' + id,
    before_state: { kind: 'threat', status: prev.status }, after_state: { kind: 'threat', status } });
  return r;
}
async function cleanup() {
  const db = D.db(), c = cfg();
  const del = async (cond, p) => { await db.run('DELETE FROM sec_threat_sightings WHERE threat_id IN (SELECT id FROM sec_threat_entries WHERE ' + cond + ')', p); await db.run('DELETE FROM sec_threat_entries WHERE ' + cond, p); };
  await del("status='watch' AND last_seen < NOW() - make_interval(days => $1::int)", [c.watchTtlDays]);
  await del("status='confirmed' AND last_seen < NOW() - make_interval(days => $1::int)", [c.confirmedTtlDays]);
  await db.run('DELETE FROM sec_threat_sightings WHERE seen_at < NOW() - make_interval(days => $1::int)', [c.sightingTtlDays]);
}
function start() {
  if (_timers) return false;
  _timers = [setInterval(() => flush().catch(() => {}), 5000), setInterval(() => cleanup().catch(e => warn('cleanup: ' + e.message)), 3600000)];
  _timers.forEach(t => t.unref && t.unref()); return true;
}
module.exports = { KINDS, STATUSES, AUTO_TYPES, cfg, normalizeText, fingerprintText, extractDomains, shouldPromote, eligibleOf, recordSignal, pgStore, enqueue, fromViolation,
  flush, check, confirmedSets, list, setStatus, cleanup, start, _setDeps: (o) => Object.assign(D, o), _reset: () => { _q.clear(); _rate.t0 = 0; _rate.n = 0; _rate.chats.clear(); _conf = null; _creators.clear(); }, _queue: () => _q };
