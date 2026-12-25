'use strict';
// صلاحية الحملات للمشرفين: المشرف المصرح له يعمل على حملات المالك نفسها.
const ids = new Set();
const isOwner = (uid) => String(uid) === String(process.env.OWNER_ID);
const can = (uid) => isOwner(uid) || ids.has(String(uid));
const map = (uid) => (ids.has(String(uid)) ? Number(process.env.OWNER_ID) : uid);
// يغلف الدوال التي أول وسيط لها uid فقط.
function wrap(api) {
  for (const k of Object.keys(api)) {
    const fn = api[k];
    if (typeof fn === 'function' && /^(async\s+)?(function\s*\w*\s*)?\(\s*uid\b/.test(String(fn))) api[k] = (uid, ...rest) => fn(map(uid), ...rest);
  }
  return api;
}
// تقرأ الصلاحيات مع كل تحديث من المشرف، فيسري السحب فورا.
function middleware(getPerms) {
  return async (ctx, next) => {
    const uid = ctx.from && ctx.from.id;
    if (uid && !isOwner(uid)) {
      let ok = false;
      if (ctx.isAdmin) {
        try { const p = await (getPerms || require('../database/admins').getPerms)(uid); ok = p.includes('campaigns') || p.includes('full'); } catch (_) { ok = false; }
      }
      if (ok) ids.add(String(uid)); else ids.delete(String(uid));
    }
    return next();
  };
}
module.exports = { can, map, wrap, middleware, isOwner };
