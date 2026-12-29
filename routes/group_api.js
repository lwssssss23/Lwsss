'use strict';
// لوحة القروبات في التطبيق. الصلاحية: manage_groups.
const NUMS = { flood_limit: [2, 30], flood_window: [2, 60], mention_limit: [1, 30], caps_percent: [30, 100], dup_window_sec: [10, 600], verify_timeout: [1, 60], violation_window_hours: [1, 720], max_msg_len: [0, 4096] };
function mount(router, { auth, requirePerm, gdb, gp }) {
  const db = () => gdb || require('../database/group_pro_db');
  // الكتابة عبر معالج الحماية حتى يمسح الكاش ويسري التغيير فورا.
  const prot = () => gp || require('../handlers/group_protection');
  const flags = () => Object.keys(db().DEFAULT_SETTINGS).filter((k) => typeof db().DEFAULT_SETTINGS[k] === 'boolean');
  const guard = [auth, requirePerm('manage_groups')];
  const route = (fn) => async (req, res) => {
    if (!/^-\d{5,18}$/.test(req.params.id)) return res.status(400).json({ error: 'bad_chat' });
    try { await fn(req.params.id, req.body || {}, res); } catch (e) { console.error('[GroupApi]', e.message); res.status(500).json({ error: 'server' }); }
  };
  const view = async (id) => {
    const s = { ...db().DEFAULT_SETTINGS, ...(await db().getRawSettings(id)) };
    return { flags: Object.fromEntries(flags().map((k) => [k, Boolean(s[k])])), nums: Object.fromEntries(Object.keys(NUMS).map((k) => [k, Number(s[k])])) };
  };
  const words = async (id) => (await db().listWords(id)).map((r) => r.word);
  router.get('/admin/groups/:id/settings', ...guard, route(async (id, b, res) => res.json(await view(id))));
  router.post('/admin/groups/:id/settings', ...guard, route(async (id, { key, value }, res) => {
    const range = NUMS[key];
    const ok = (flags().includes(key) && typeof value === 'boolean') || (range && Number.isInteger(value) && value >= range[0] && value <= range[1]);
    if (!ok) return res.status(400).json({ error: 'bad_setting' });
    await prot().updateSettings(id, { [key]: value });
    res.json(await view(id));
  }));
  router.get('/admin/groups/:id/words', ...guard, route(async (id, b, res) => res.json(await words(id))));
  router.post('/admin/groups/:id/words', ...guard, route(async (id, { word, remove }, res) => {
    const w = typeof word === 'string' ? word.trim() : '';
    if (!w || w.length > 40) return res.status(400).json({ error: 'bad_word' });
    await (remove ? db().removeWord(id, w) : db().addWord(id, w, null));
    prot().clearWordsCache(id);
    res.json(await words(id));
  }));
  router.get('/admin/groups/:id/violators', ...guard, route(async (id, b, res) => res.json(await db().getTopViolators(id, 720, 30))));
  router.post('/admin/groups/:id/violators', ...guard, route(async (id, { userId }, res) => {
    if (!/^\d{4,18}$/.test(String(userId))) return res.status(400).json({ error: 'bad_user' });
    await db().resetViolations(id, userId);
    res.json(await db().getTopViolators(id, 720, 30));
  }));
  router.get('/admin/groups/:id/logs', ...guard, route(async (id, b, res) => res.json(await db().getLogs(id, null, 30, 0))));
}
module.exports = { mount };
