'use strict';
// لوحة القروبات في التطبيق: قراءة الإعدادات وتبديلها وسجل القروب. الصلاحية: manage_groups.
function mount(router, { auth, requirePerm, gdb }) {
  const db = () => gdb || require('../database/group_pro_db');
  const chat = (req) => (/^-\d{5,18}$/.test(req.params.id) ? req.params.id : null);
  const keys = () => Object.keys(db().DEFAULT_SETTINGS).filter((k) => typeof db().DEFAULT_SETTINGS[k] === 'boolean');
  const guard = [auth, requirePerm('manage_groups')];
  const route = (fn) => async (req, res) => {
    const id = chat(req); if (!id) return res.status(400).json({ error: 'bad_chat' });
    try { await fn(id, req, res); } catch (e) { console.error('[GroupApi]', e.message); res.status(500).json({ error: 'server' }); }
  };
  const pick = (s) => Object.fromEntries(keys().map((k) => [k, Boolean(s[k] ?? db().DEFAULT_SETTINGS[k])]));
  router.get('/admin/groups/:id/settings', ...guard, route(async (id, req, res) => res.json(pick(await db().getRawSettings(id)))));
  router.post('/admin/groups/:id/settings', ...guard, route(async (id, req, res) => {
    const { key, value } = req.body || {};
    if (!keys().includes(key) || typeof value !== 'boolean') return res.status(400).json({ error: 'bad_setting' });
    res.json(pick(await db().updateSettings(id, { [key]: value })));
  }));
  router.get('/admin/groups/:id/logs', ...guard, route(async (id, req, res) => res.json(await db().getLogs(id, null, 30, 0))));
}
module.exports = { mount };
