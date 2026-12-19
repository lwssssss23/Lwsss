'use strict';
/* SECOPS-MANAGED:p3 */
/**
 * utils/sec_state.js — المصدر الموحّد لحالة أمان القروب (يلغي تناقض «7/15» مقابل «100/100»).
 * القاعدة: غير المعروف = 0 نقطة (لا يُستثنى من المقام) + سقوف عند غياب صلاحيات البوت الأساسية.
 * الدالة computeUnified نقية (قابلة للاختبار)، وgetUnifiedSecurityState تضيف القراءة والكاش.
 */
const WEIGHTS = Object.freeze({ bot: 15, verify: 10, raid: 10, perms: 10, links: 8, flood: 8, quar: 7, ladder: 6,
  warns: 5, antibot: 5, admins: 5, mention: 4, svc: 3, log: 2, words: 2 });
const CAPS = Object.freeze({ BOT_NOT_ADMIN: 30, NO_DELETE: 55, NO_RESTRICT: 70, UNVERIFIED: 70 });
const CAP_REASON = Object.freeze({
  bot_not_admin: 'البوت ليس مشرفاً', no_delete: 'البوت بلا صلاحية حذف الرسائل',
  no_restrict: 'البوت بلا صلاحية تقييد الأعضاء', unverified: 'صلاحيات تيليجرام غير متحقَّق منها' });
const VAL = Object.freeze({ ok: 1, warn: 0.5, bad: 0 });
const PROTECTION_KEYS = Object.freeze(['anti_spam', 'anti_link', 'anti_flood', 'anti_duplicate', 'anti_forward', 'anti_mention',
  'anti_words', 'anti_caps', 'anti_edit', 'anti_bot', 'anti_short_link', 'anti_invite', 'anti_media', 'anti_file', 'anti_raid']);
const NEEDS_RESTRICT = Object.freeze(new Set(['anti_bot', 'anti_raid']));
const CACHE_TTL_MS = 45000, FRESH_MIN_MS = 10000, CACHE_MAX = 500;

const gsc = () => require('../handlers/group_security_center');

function botRights(tg) {
  const b = tg && tg.bot;
  if (!b || !b.status) return { known: false, admin: false, del: false, restrict: false };
  const admin = b.status === 'administrator' || b.status === 'creator';
  return { known: true, admin, del: admin && !!b.can_delete_messages, restrict: admin && !!b.can_restrict_members };
}
function lowerCap(cur, value, reason) { return !cur || value < cur.value ? { value, reason } : cur; }

function computeUnified(st, opts) {
  st = st || {};
  const P = gsc()._pure;
  const base = ((opts && opts.evaluate) || P.evaluate)(st);
  const tg = st.tg || null, rights = botRights(tg);
  const verified = !!(tg && tg.bot && tg.perms && Array.isArray(tg.admins));
  let got = 0; const gaps = [], unknown = [], items = [];
  for (const it of base.items) {
    const w = WEIGHTS[it.key] != null ? WEIGHTS[it.key] : it.weight;
    let v;
    if (it.s === 'na') {
      if (it.key === 'perms' && tg && tg.lockActive) v = 1; else { v = 0; unknown.push(it.key); }
    } else v = VAL[it.s];
    got += w * v;
    items.push({ key: it.key, label: it.label, s: it.s, note: it.note || '', weight: w, fix: it.fix || null });
    if (v < 1) gaps.push({ key: it.key, label: it.label, status: it.s, note: it.note || '', fix: it.fix || null, impact: Math.round(w * (1 - v) * 10) / 10 });
  }
  gaps.sort((a, b) => b.impact - a.impact);
  const rawScore = Math.round(got);
  let cap = null;
  if (!verified) cap = lowerCap(cap, CAPS.UNVERIFIED, 'unverified');
  if (rights.known) {
    if (!rights.admin) cap = lowerCap(cap, CAPS.BOT_NOT_ADMIN, 'bot_not_admin');
    else {
      if (!rights.del) cap = lowerCap(cap, CAPS.NO_DELETE, 'no_delete');
      if (!rights.restrict) cap = lowerCap(cap, CAPS.NO_RESTRICT, 'no_restrict');
    }
  }
  const score = cap ? Math.min(rawScore, cap.value) : rawScore;
  const prot = st.prot || {};
  const protections = PROTECTION_KEYS.map(k => {
    const on = !!prot[k];
    const effective = on && (rights.known ? (NEEDS_RESTRICT.has(k) ? rights.restrict : rights.del) : null);
    return { key: k, on, effective };
  });
  const configured = protections.filter(p => p.on).length;
  const effectiveKnown = rights.known;
  const active = effectiveKnown ? protections.filter(p => p.effective).length : configured;
  const recommendations = [];
  if (cap && CAP_REASON[cap.reason] && cap.reason !== 'unverified') recommendations.push({ key: 'cap_' + cap.reason, text: CAP_REASON[cap.reason] + ' — الدرجة محدودة بـ ' + cap.value, impact: 100 - cap.value, fix: null });
  for (const g of gaps.slice(0, 5)) recommendations.push({ key: g.key, text: g.label + (g.note ? ' (' + g.note + ')' : ''), impact: g.impact, fix: g.fix });
  return { score, rawScore, level: P.gradeOf(score), cap, verified, unknown, activeProtections: active,
    configuredProtections: configured, totalProtections: PROTECTION_KEYS.length, effectiveKnown, protections, items, gaps,
    recommendations, at: Date.now() };
}

// ── أرقام العرض: كل الشاشات تستعمل هذه الدالة فقط ──
function fmt(state) {
  return { scoreTxt: state.score + '/100', protTxt: state.activeProtections + '/' + state.totalProtections,
    protWord: state.effectiveKnown ? 'فعّالة' : 'مضبوطة (غير متحقَّق)',
    capNote: state.cap ? '⚠️ الدرجة محدودة بـ ' + state.cap.value + ': ' + CAP_REASON[state.cap.reason] : '' };
}

// ── الكاش ──
const _mem = new Map(), _inflight = new Map();
function invalidate(chatId) { _mem.delete(String(chatId)); }
function _clear() { _mem.clear(); _inflight.clear(); }
async function getUnifiedSecurityState(chatId, telegram, opts) {
  opts = opts || {};
  const d = Object.assign({ now: Date.now, readState: (c, t, o) => gsc()._io.readState(c, t, o) }, opts.deps || {});
  const key = String(chatId), hit = _mem.get(key), now = d.now();
  if (hit) {
    const age = now - hit.at;
    if (age < CACHE_TTL_MS && !(opts.fresh && age >= FRESH_MIN_MS)) return hit.state;
  }
  if (_inflight.has(key)) return _inflight.get(key);
  const p = (async () => {
    const st = await d.readState(chatId, telegram, { fresh: !!opts.fresh });
    const state = computeUnified(st);
    if (_mem.size >= CACHE_MAX) _mem.delete(_mem.keys().next().value);
    _mem.set(key, { at: d.now(), state });
    return state;
  })();
  _inflight.set(key, p);
  try { return await p; } finally { _inflight.delete(key); }
}

// لقطة سريعة للوحة العمليات (عدة قروبات): الكاش إن وُجد، وإلا حساب بلا قراءة تيليجرام (غير متحقَّق ← مسقوف 70)
async function overviewState(chatId, opts) {
  const d = Object.assign({ now: Date.now, readState: (c, t, o) => gsc()._io.readState(c, t, o) }, (opts || {}).deps || {}), hit = _mem.get(String(chatId));
  if (hit && d.now() - hit.at < CACHE_TTL_MS * 4) return hit.state;
  return computeUnified(await d.readState(chatId, null, { tg: false }));
}
// رأس بطاقة القروب (Markdown) — يرجع '' عند أي فشل كي لا تنكسر البطاقة
async function headerText(chatId, telegram, opts) {
  try {
    const s = await getUnifiedSecurityState(chatId, telegram, opts), f = fmt(s);
    return '🔐 الأمان: *' + f.scoreTxt + '* ' + s.level.icon + ' ' + s.level.label + '\n🛡 الحماية: *' + f.protTxt + '* ' + f.protWord + '\n' + (f.capNote ? f.capNote + '\n' : '');
  } catch (_) { return ''; }
}

// ── مقارنة لقطتين (المفاتيح المتغيّرة فقط) ──
const GROUPS = ['prot', 'gax', 'gpc', 'locks', 'perms'];
function diffSnapshots(a, b) {
  a = a || {}; b = b || {}; const out = [];
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  for (const g of GROUPS) {
    const A = a[g] || {}, Bv = b[g] || {};
    for (const k of Array.from(new Set([...Object.keys(A), ...Object.keys(Bv)])).sort()) {
      if (!same(A[k], Bv[k])) out.push({ group: g, key: k, from: A[k] === undefined ? null : A[k], to: Bv[k] === undefined ? null : Bv[k] });
    }
  }
  if (!same(a.maxWarns, b.maxWarns) && (a.maxWarns !== undefined || b.maxWarns !== undefined)) out.push({ group: 'maxWarns', key: 'maxWarns', from: a.maxWarns === undefined ? null : a.maxWarns, to: b.maxWarns === undefined ? null : b.maxWarns });
  return out;
}

module.exports = { WEIGHTS, CAPS, CAP_REASON, PROTECTION_KEYS, CACHE_TTL_MS, FRESH_MIN_MS, computeUnified, fmt,
  getUnifiedSecurityState, overviewState, headerText, invalidate, diffSnapshots, _clear };
