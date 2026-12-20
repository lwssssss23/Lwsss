'use strict';
/* SECOPS-MANAGED:p4 */
/**
 * utils/sec_tgwatch.js — يلتقط حظر/كتم الأعضاء من أي مسار (الأوامر النصية /ban /mute، اللوحات، الوحدات الأخرى)
 * عبر نقطة callApi الموجودة في index.js، فيشملها «التراجع». يُسجَّل فقط ما ينفّذه مشرف بشري (أمر أو زر) على عضو غيره،
 * ويُتجاهل: فك الكتم، التنفيذ الآلي على صاحب الرسالة نفسه، مهام الخلفية، وما يجري أثناء التراجع. لا يرمي أبداً.
 */
const D = { led: () => require('./sec_ledger'), ctx: () => require('./sec_ctx') };
const WATCH = new Set(['banChatMember', 'restrictChatMember', 'unbanChatMember']);
function observe(method, payload, res) {
  try {
    if (!WATCH.has(method) || !payload || res === false) return false;
    const c = D.ctx().current(); if (c.suppress || !c.actor || (c.source !== 'command' && c.source !== 'panel')) return false;
    const chat = payload.chat_id, uid = payload.user_id; if (chat == null || uid == null || String(uid) === String(c.actor)) return false;
    const L = D.led(), base = { chat_id: chat, actor_id: c.actor, action_source: c.source, rule_key: 'api:' + method, target_id: uid, before_state: { kind: 'member', status: 'member' } };
    if (method === 'unbanChatMember') return L.convertRecent(chat, uid, 'ban', 'kick');
    if (method === 'banChatMember') return L.record(Object.assign(base, { action_type: 'ban', reason: payload.until_date ? 'حظر مؤقت' : 'حظر', after_state: { kind: 'member', status: 'kicked', until: payload.until_date || null } }));
    const p = payload.permissions; if (!p || p.can_send_messages !== false) return false;
    return L.record(Object.assign(base, { action_type: 'mute', reason: 'كتم', after_state: { kind: 'member', status: 'restricted', until: payload.until_date || null } }));
  } catch (_) { return false; }
}
module.exports = { observe, WATCH, _setDeps: (o) => Object.assign(D, o) };
