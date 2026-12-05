'use strict';
/**
 * utils/group_alive.js — فحص حالة البوت داخل القروب بأمان
 * isGone(e): هل الخطأ يعني فعلاً أن البوت خرج/طُرد؟ (الشبكة وحد الطلبات لا تُعتبر خروجاً)
 * botStatus(): حالة البوت في القروب (administrator/member/left/kicked) أو null إن تعذّر الفحص مؤقتاً
 */
const _cache = new Map();

function isGone(e) {
  if (!e) return false;
  const code = e.code || (e.response && e.response.error_code);
  const d = String(e.description || (e.response && e.response.description) || e.message || '').toLowerCase();
  if (code === 429 || /too many requests|timeout|timed out|etimedout|econn|enotfound|eai_again|network|socket|fetch failed|bad gateway|service unavailable|gateway/.test(d)) return false;
  if (/kicked|not a member|chat not found|bot was blocked|deactivated|upgraded to a supergroup/.test(d)) return true;
  return code === 403;
}

async function botStatus(telegram, chatId, botId, ttl) {
  const k = String(chatId), hit = _cache.get(k), life = ttl === undefined ? 60000 : ttl;
  if (hit && Date.now() - hit.t < life) return hit.s;
  try {
    const m = await telegram.getChatMember(chatId, botId);
    const s = (m && m.status) || null;
    _cache.set(k, { s, t: Date.now() });
    return s;
  } catch (e) {
    if (isGone(e)) { _cache.set(k, { s: 'left', t: Date.now() }); return 'left'; }
    return hit ? hit.s : null;
  }
}

module.exports = { isGone, botStatus, _cache };
