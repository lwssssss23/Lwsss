'use strict';
/* SECOPS-MANAGED:p3 */
/**
 * routes/security_ops_routes.js — مسارات «غرفة العمليات» (/api/admin/security/*). المعالجات نقية (req → {status, body}) فتُختبر بلا express.
 * الصلاحيات: manage_groups (بوت) + صلاحية القروب نفسه (المالك للكل؛ غيره مشرف تيليجرام في ذلك القروب). حالة التهديدات: المالك فقط.
 * الأخطاء: 400 للمعاملات الفاسدة، 429 للكتابة الزائدة، و500 عامة بلا e.message.
 */
const D = { db: () => require('../database/db'), led: () => require('../utils/sec_ledger'), un: () => require('../utils/sec_undo'), st: () => require('../utils/sec_state'),
  th: () => require('../utils/threat_graph'), gsc: () => require('../handlers/group_security_center'), ga: () => require('../utils/group_auth'),
  rate: () => require('../utils/sec_rate'), tg: () => (global.__bot && global.__bot.telegram) || null, owner: () => String(process.env.OWNER_ID || '0'), log: () => require('../utils/logger') };
const CHAT_RE = /^-?\d{5,20}$/, INT_RE = /^\d{1,12}$/;
const bad = (m) => ({ status: 400, body: { error: m || 'معاملات غير صالحة' } });
const isOwner = (uid) => String(uid) === D.owner();
const _acc = new Map();
async function canAccess(uid, chatId) {
  if (isOwner(uid)) return true; const k = uid + '_' + chatId, h = _acc.get(k), now = Date.now(); if (h && now - h.at < 60000) return h.v;
  const tg = D.tg(); let v = false; try { v = tg ? !!(await D.ga().isGroupAdminById(tg, chatId, uid)) : false; } catch (_) {}
  _acc.set(k, { v, at: now }); if (_acc.size > 5000) _acc.delete(_acc.keys().next().value); return v;
}
async function visibleChats(uid) {
  const rows = await D.db().all('SELECT chat_id, title FROM group_chats ORDER BY joined_at DESC LIMIT 200');
  if (isOwner(uid)) return rows; const out = [];
  for (let i = 0; i < rows.length && i < 120; i += 8) { const part = await Promise.all(rows.slice(i, i + 8).map(async r => (await canAccess(uid, String(r.chat_id))) ? r : null)); out.push(...part.filter(Boolean)); }
  return out;
}
const guardChat = async (c) => { if (!CHAT_RE.test(String(c.params.chatId || ''))) return bad(); if (!(await canAccess(c.uid, c.params.chatId))) return { status: 403, body: { error: 'لا صلاحية على هذا القروب' } }; return null; };

const H = {
  async overview(c) {
    const chats = await visibleChats(c.uid), ids = chats.map(r => String(r.chat_id)), db = D.db();
    const groups = []; let sum = 0;
    for (let i = 0; i < chats.length && i < 100; i += 6) await Promise.all(chats.slice(i, i + 6).map(async r => {
      try { const s = await D.st().overviewState(String(r.chat_id)); groups.push({ chat_id: String(r.chat_id), title: r.title || '', score: s.score, level: s.level.label, verified: s.verified, active: s.activeProtections, total: s.totalProtections }); sum += s.score; } catch (_) {} }));
    groups.sort((a, b) => a.score - b.score);
    const [thr, shd, emg, hrs] = ids.length || isOwner(c.uid) ? await Promise.all([
      db.get("SELECT COUNT(*) AS c FROM sec_threat_entries WHERE last_seen > NOW() - INTERVAL '24 hours' AND status <> 'dismissed'"),
      db.get("SELECT COUNT(*) AS c FROM sec_audit_ledger WHERE action_mode='shadow' AND created_at > NOW() - INTERVAL '24 hours' AND chat_id = ANY($1::bigint[])", [ids]),
      db.get("SELECT COUNT(*) AS c FROM sec_audit_ledger WHERE action_type='cfg_change_unsafe' AND reason LIKE '%emergency%' AND created_at > NOW() - INTERVAL '24 hours' AND chat_id = ANY($1::bigint[])", [ids]),
      db.all("SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE 'UTC')::int AS h, action_mode, COUNT(*) AS c FROM sec_audit_ledger WHERE created_at > NOW() - INTERVAL '24 hours' AND action_mode IN ('enforce','shadow') AND chat_id = ANY($1::bigint[]) GROUP BY 1, 2", [ids])]) : [{}, {}, {}, []];
    const hourly = Array.from({ length: 24 }, (_, h) => ({ h, enforce: 0, shadow: 0 })); for (const r of hrs) if (hourly[r.h] && (r.action_mode === 'enforce' || r.action_mode === 'shadow')) hourly[r.h][r.action_mode] = parseInt(r.c) || 0;
    return { status: 200, body: { avgScore: groups.length ? Math.round(sum / groups.length) : 0, groupCount: groups.length, groups: groups.slice(0, 60),
      kpi: { threats24h: parseInt(thr.c) || 0, shadow24h: parseInt(shd.c) || 0, emergency24h: parseInt(emg.c) || 0 }, hourly } };
  },
  async timeline(c) {
    const g = await guardChat(c); if (g) return g; const q = c.query || {};
    if (q.hours !== undefined && !(INT_RE.test(String(q.hours)) && +q.hours >= 1 && +q.hours <= 168)) return bad(); if (q.limit !== undefined && !(INT_RE.test(String(q.limit)) && +q.limit >= 1 && +q.limit <= 200)) return bad();
    if (q.mode !== undefined && !['enforce', 'shadow', 'undo'].includes(q.mode)) return bad();
    const rows = await D.led().timeline(c.params.chatId, { hours: q.hours || 24, limit: q.limit || 100, mode: q.mode }), items = [];
    for (const r of rows) { const t = new Date(r.created_at).getTime(), last = items[items.length - 1];
      if (last && last.rule_key === r.rule_key && last.action_type === r.action_type && last.action_mode === r.action_mode && last.from - t < 300000) { last.count++; last.from = t; last.targets.add(String(r.target_id)); }
      else items.push({ to: t, from: t, count: 1, rule_key: r.rule_key, action_type: r.action_type, action_mode: r.action_mode, reason: r.reason, undone: !!r.undone, targets: new Set([String(r.target_id)]) }); }
    return { status: 200, body: { items: items.map(i => ({ ...i, targets: i.targets.size })) } };
  },
  async snapshots(c) {
    const g = await guardChat(c); if (g) return g; const S = D.gsc()._snap; if (!S) return { status: 200, body: { items: [] } };
    return { status: 200, body: { items: (await S.snapList(c.params.chatId, 8)).map(r => ({ id: Number(r.id), label: r.label, created_at: r.created_at })) } };
  },
  async diff(c) {
    const g = await guardChat(c); if (g) return g; const q = c.query || {};
    if (!INT_RE.test(String(q.from || '')) || !INT_RE.test(String(q.to || ''))) return bad(); const S = D.gsc()._snap; if (!S) return { status: 404, body: { error: 'غير متاح' } };
    const [a, b] = await Promise.all([S.snapGet(+q.from, c.params.chatId), S.snapGet(+q.to, c.params.chatId)]);
    if (!a || !b || !D.gsc()._pure.validSnap(a.snap) || !D.gsc()._pure.validSnap(b.snap)) return { status: 404, body: { error: 'لقطة غير موجودة' } };
    return { status: 200, body: { from: { id: +q.from, label: a.label }, to: { id: +q.to, label: b.label }, changes: D.st().diffSnapshots(a.snap, b.snap) } };
  },
  async undo(c) {
    const g = await guardChat(c); if (g) return g; const b = c.body || {};
    const minutes = b.minutes === undefined ? 10 : b.minutes, dry = b.dryRun === undefined ? true : b.dryRun;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440 || typeof dry !== 'boolean') return bad();
    if (!D.rate().hit('undo', c.uid, dry ? 20 : 5, 60000)) return { status: 429, body: { error: 'تمهّل قليلاً' } };
    const o = { minutes, telegram: D.tg() };
    if (dry) { const p = await D.un().plan(c.params.chatId, o); return { status: 200, body: { dryRun: true, minutes, counts: p.counts, items: p.items } }; }
    const r = await D.un().execute(c.params.chatId, c.uid, o); D.st().invalidate(c.params.chatId);
    return { status: 200, body: { dryRun: false, minutes, counts: r.counts, applied: r.applied.length, failed: r.failed.length, raced: r.raced.length, items: r.items } };
  },
  async threats(c) {
    const q = c.query || {};
    if (q.status !== undefined && q.status !== 'all' && !D.th().STATUSES.includes(q.status)) return bad(); if (q.kind !== undefined && !D.th().KINDS.includes(q.kind)) return bad();
    if (q.limit !== undefined && !(INT_RE.test(String(q.limit)) && +q.limit >= 1 && +q.limit <= 100)) return bad(); if (q.offset !== undefined && !INT_RE.test(String(q.offset))) return bad();
    const rows = await D.th().list({ status: q.status === 'all' ? undefined : q.status, kind: q.kind, limit: q.limit, offset: q.offset });
    return { status: 200, body: { items: rows.map(r => ({ id: Number(r.id), kind: r.kind, fingerprint: r.kind === 'text_hash' ? String(r.fingerprint).slice(0, 12) : r.fingerprint, status: r.status, hits: r.hit_count, groups: r.group_count, meta: r.sample_meta, last_seen: r.last_seen })) } };
  },
  async threatStatus(c) {
    if (!isOwner(c.uid)) return { status: 403, body: { error: 'للمالك فقط' } };
    const st = (c.body || {}).status; if (!INT_RE.test(String(c.params.id || '')) || !D.th().STATUSES.includes(st)) return bad();
    if (!D.rate().hit('thr', c.uid, 20, 60000)) return { status: 429, body: { error: 'تمهّل قليلاً' } };
    const r = await D.th().setStatus(+c.params.id, st, c.uid); return r ? { status: 200, body: { id: Number(r.id), status: r.status } } : { status: 404, body: { error: 'غير موجود' } };
  },
};
const send = (fn) => async (req, res) => {
  try { const o = await fn({ uid: req.tgUser && req.tgUser.id, params: req.params || {}, query: req.query || {}, body: req.body || {} }); res.status(o.status).json(o.body); }
  catch (e) { try { D.log().error('[SecOpsAPI] ' + (e && e.message)); } catch (_) {} res.status(500).json({ error: 'خطأ داخلي' }); }
};
function mount(router, mw) {
  const P = '/admin/security', rd = [mw.auth, mw.requirePerm('manage_groups')];
  router.get(P + '/overview', ...rd, send(H.overview));
  router.get(P + '/groups/:chatId/timeline', ...rd, send(H.timeline));
  router.get(P + '/groups/:chatId/snapshots', ...rd, send(H.snapshots));
  router.get(P + '/groups/:chatId/snapshots/diff', ...rd, send(H.diff));
  router.post(P + '/groups/:chatId/undo', ...rd, send(H.undo));
  router.get(P + '/threats', ...rd, send(H.threats));
  router.post(P + '/threats/:id/status', mw.auth, mw.requireOwner(), send(H.threatStatus));
}
module.exports = { H, mount, send, canAccess, _setDeps: (o) => Object.assign(D, o), _clear: () => _acc.clear() };
