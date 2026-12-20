'use strict';
/* SECOPS-MANAGED:p4 */
// سياق غير متزامن خفيف: من نفّذ الإجراء (للسجل)، وإيقاف الالتقاط أثناء التراجع حتى لا يُسجَّل التراجع كإجراء جديد.
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
const current = () => als.getStore() || {};
function run(ctx, next) {
  return als.run({ actor: ctx && ctx.from ? ctx.from.id : null, source: ctx && ctx.callbackQuery ? 'panel' : ctx && ctx.message ? 'command' : 'system', suppress: false }, next);
}
function suppress(fn) { return als.run(Object.assign({}, current(), { suppress: true }), fn); }
module.exports = { run, current, suppress };
