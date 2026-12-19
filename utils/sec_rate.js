'use strict';
/* SECOPS-MANAGED:p3 */
// محدّد معدل مستقل لمسارات secops (مفتاح خاص؛ لا يتداخل مع apiRateLimit العام الذي يشترك في المفتاح uid_api).
const _m = new Map();
function hit(name, uid, max, windowMs, now) {
  now = now || Date.now(); const k = name + '|' + uid, e = _m.get(k);
  if (!e || now - e.t0 >= windowMs) { _m.set(k, { t0: now, n: 1 }); if (_m.size > 5000) _m.delete(_m.keys().next().value); return true; }
  return ++e.n <= max;
}
module.exports = { hit, _clear: () => _m.clear() };
