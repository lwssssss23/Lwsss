'use strict';
/* SECOPS-MANAGED:p2 */
/**
 * utils/sec_shadow.js — Shadow Mode: قاعدة حماية تعمل «بالظل» لمدة 24/48 ساعة؛ لا حذف ولا كتم ولا طرد،
 * بل يُسجَّل في السجل (action_mode='shadow') ما كان سيحدث. القاعدة الحقيقية تبقى مطفأة. انتهاء المدة = تعود كما كانت.
 * scan() لا تستدعي أي دالة إنفاذ إطلاقاً: فقط فحوص القراءة (kit.checks) + الكتابة في السجل.
 */
const D = { db: () => require('../database/db'), led: () => require('./sec_ledger'), prot: () => require('../handlers/group_protection'),
  gdb: () => require('../database/group_pro_db'), now: () => Date.now() };
const V = (code, type, toggle, label) => ({ code, key: 'prot:' + type, type, toggle, label, kind: 'prot' });
const L = (t, label) => ({ code: 'lk' + t, key: 'lock:' + t, type: t, toggle: null, label, kind: 'lock' });
const RULES = Object.freeze([V('spam', 'spam', 'anti_spam', 'السبام'), V('link', 'link', 'anti_link', 'الروابط'), V('flood', 'flood', 'anti_flood', 'الفلود'),
  V('dup', 'duplicate', 'anti_duplicate', 'التكرار'), V('fwd', 'forward', 'anti_forward', 'التوجيه'), V('ment', 'mention', 'anti_mention', 'المنشن'),
  V('words', 'words', 'anti_words', 'الكلمات المحظورة'), V('caps', 'caps', 'anti_caps', 'الأحرف الكبيرة'), V('short', 'short_link', 'anti_short_link', 'الروابط المختصرة'),
  V('inv', 'invite_link', 'anti_invite', 'روابط الدعوة'), V('media', 'media', 'anti_media', 'الوسائط'), V('file', 'file', 'anti_file', 'الملفات'),
  L('sticker', 'قفل الملصقات'), L('gif', 'قفل المتحركة'), L('photo', 'قفل الصور'), L('video', 'قفل الفيديو'), L('voice', 'قفل الصوتيات'),
  L('poll', 'قفل الاستطلاعات'), L('forward', 'قفل التوجيه'), L('link', 'قفل الروابط')]);
const BY_CODE = Object.freeze(Object.fromEntries(RULES.map(r => [r.code, r]))), BY_KEY = Object.freeze(Object.fromEntries(RULES.map(r => [r.key, r])));
const HOURS = Object.freeze([24, 48]), CACHE_MS = 20000;
const _c = new Map();
const invalidate = (chatId) => _c.delete(String(chatId));

async function activeRules(chatId) {
  const k = String(chatId), hit = _c.get(k), now = D.now();
  if (hit && now - hit.at < CACHE_MS) return hit.rules;
  const rows = await D.db().all('SELECT rule_key, expires_at FROM sec_shadow_rules WHERE chat_id=$1 AND enabled=1 AND expires_at > NOW()', [chatId]);
  const rules = new Map(rows.filter(r => BY_KEY[r.rule_key] && new Date(r.expires_at).getTime() > now).map(r => [r.rule_key, new Date(r.expires_at).getTime()]));
  _c.set(k, { at: now, rules }); if (_c.size > 2000) _c.delete(_c.keys().next().value);
  return rules;
}
async function start(chatId, code, hours, uid) {
  const r = BY_CODE[code]; if (!r || !HOURS.includes(hours)) throw new Error('bad_rule');
  await D.db().run("INSERT INTO sec_shadow_rules(chat_id, rule_key, enabled, expires_at, created_by, created_at) VALUES($1,$2,1, NOW() + make_interval(hours => $3::int), $4, NOW()) ON CONFLICT(chat_id, rule_key) DO UPDATE SET enabled=1, expires_at=NOW() + make_interval(hours => $3::int), created_by=$4, created_at=NOW()", [chatId, r.key, hours, uid || null]);
  invalidate(chatId); return r;
}
async function cancel(chatId, code) {
  const r = BY_CODE[code]; if (!r) throw new Error('bad_rule');
  await D.db().run('DELETE FROM sec_shadow_rules WHERE chat_id=$1 AND rule_key=$2', [chatId, r.key]); invalidate(chatId); return r;
}
// «تفعيل فعلي»: يشغّل القاعدة الحقيقية (تُلتقط في السجل كتغيير إعداد قابل للتراجع) ثم يُنهي الظل
async function promote(chatId, code) {
  const r = BY_CODE[code]; if (!r) throw new Error('bad_rule');
  if (r.kind === 'prot') { await D.prot().updateSettings(chatId, { [r.toggle]: true }); D.prot().clearSettingsCache(chatId); }
  else { await D.gdb().setLock(chatId, r.type, true); D.prot().clearLocksCache(chatId); }
  await cancel(chatId, code); return r;
}
async function list(chatId) {
  const [rows, counts] = await Promise.all([D.db().all('SELECT rule_key, expires_at FROM sec_shadow_rules WHERE chat_id=$1 AND enabled=1 AND expires_at > NOW() ORDER BY expires_at', [chatId]), D.led().shadowCounts(chatId, 48).catch(() => ({}))]);
  return rows.filter(x => BY_KEY[x.rule_key]).map(x => ({ rule: BY_KEY[x.rule_key], expires_at: x.expires_at, hits: counts[x.rule_key] || 0 }));
}
async function realState(chatId) {
  const [s, l] = await Promise.all([D.prot().getSettings(chatId), D.prot().getLocksCached(chatId)]); return { settings: s || {}, locks: l || {} };
}
// ── الفحص بالظل: بلا إنفاذ ──
async function scan(ctx, chatId, uid, settings, locks, kit) {
  const rules = await activeRules(chatId); if (!rules.size) return null;
  if (await kit.isAdmin()) return null;
  const msg = ctx.message || {}, txt = msg.text || msg.caption || '', now = D.now(), key = chatId + '_' + uid;
  for (const [rkey] of rules) {
    const r = BY_KEY[rkey]; let hit = null;
    if (r.kind === 'lock') { if (locks && locks[r.type]) continue; const h = kit.locks(Object.assign({}, locks, { [r.type]: 1 })); hit = h === 'lock_' + r.type ? h : null; }
    else { if (settings[r.toggle]) continue; const fn = kit.checks[r.type]; if (!fn) continue; const v = await fn(key, txt, now, Object.assign({}, settings, { [r.toggle]: true })); hit = v === r.type ? v : null; }
    if (!hit) continue;
    let would = r.kind === 'lock' ? 'delete_message' : 'delete_message';
    try { if (r.kind === 'prot' && kit.wouldAction) { const a = await kit.wouldAction(settings); if (a && a !== 'none') would = 'delete_message+' + a; } } catch (_) {}
    D.led().record({ chat_id: chatId, actor_id: null, action_source: 'shadow', action_mode: 'shadow', rule_key: rkey, action_type: would, target_id: uid,
      reason: 'ظل: ' + r.label, before_state: null, after_state: { kind: 'shadow', would, hits: 1 }, coalesce: true });
    return { rule: rkey, would };
  }
  return null;
}
module.exports = { RULES, BY_CODE, BY_KEY, HOURS, activeRules, start, cancel, promote, list, realState, scan, invalidate, _setDeps: (o) => Object.assign(D, o), _clear: () => _c.clear() };
