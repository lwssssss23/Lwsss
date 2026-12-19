'use strict';
/* SECOPS-MANAGED:p2 */
/**
 * utils/sec_undo.js — Time-Travel Undo: معاينة (Dry-Run) ثم تراجع عن إجراءات النافذة الزمنية (الأحدث أولاً).
 * قيود: ما لا يُعكس يُعرض «غير قابل للتراجع»؛ التعارض (الحالة الحالية ≠ after_state) يُتخطّى بسببه؛ لا تراجع عن تراجع؛
 * الحجز الذرّي: UPDATE ... SET undone=1 WHERE undone=0 RETURNING (عبارة واحدة ذرّية) فلا يُنفَّذ صفّ مرتين تحت التزامن.
 */
const D = {
  led: () => require('./sec_ledger'), ctx: () => require('./sec_ctx'), db: () => require('../database/db'),
  prot: () => require('../handlers/group_protection'), gdb: () => require('../database/group_pro_db'),
  cfgMod: (t) => t === 'gah_cfg' ? require('../handlers/group_admin_hub') : require('../handlers/group_control'),
  gpc: () => require('../handlers/group_pro_center'), sleep: (ms) => new Promise(r => setTimeout(r, ms)),
};
const OPEN = Object.freeze({ can_send_messages: true, can_send_audios: true, can_send_documents: true, can_send_photos: true, can_send_videos: true,
  can_send_video_notes: true, can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true, can_add_web_page_previews: true });
const IRREV = Object.freeze({ delete_message: 'حذف رسالة لا يُسترجع', lock_delete: 'حذف رسالة لا يُسترجع', kick: 'الطرد لا يمكن إعادة الضم بعده', cfg_change_unsafe: 'إعداد له أثر خارجي (قفل/طوارئ) — استخدم زر إنهائه', role_change: 'تغيير الرتبة غير مدعوم' });
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clamp = (n, a, b) => Math.min(b, Math.max(a, parseInt(n) || a));

const readers = {
  settings: (chat) => D.gdb().getRawSettings(chat),
  lock: async (chat, type) => { const r = await D.db().get('SELECT lock_' + type + ' AS v FROM group_locks WHERE chat_id=$1', [chat]).catch(() => null); return r && r.v ? 1 : 0; },
  cfg: async (table, chat, keys) => (await D.db().get('SELECT ' + keys.join(',') + ' FROM ' + table + ' WHERE chat_id=$1', [chat]).catch(() => null)) || {},
  warns: async (chat, uid) => parseInt((await D.db().get('SELECT COUNT(*) AS c FROM group_warns WHERE chat_id=$1 AND user_id=$2', [chat, uid]).catch(() => null) || {}).c) || 0,
  member: async (tg, chat, uid) => { const m = await tg.getChatMember(chat, uid).catch(() => null); return m ? { status: m.status, send: m.can_send_messages !== false } : null; },
};
async function check(r, it, sim, tg, R) {
  const b = r.before_state || {}, a = r.after_state || {}, uid = r.target_id;
  const bad = (why) => { it.status = 'conflict'; it.reason = why; };
  switch (r.action_type) {
    case 'settings_change': {
      sim.prot = sim.prot || Object.assign({}, await R.settings(r.chat_id || sim.chat)); const cur = sim.prot;
      for (const k of Object.keys(a.values || {})) if (!eq(cur[k], a.values[k])) return bad('تغيّر «' + k + '» بعد هذا الإجراء');
      Object.assign(cur, b.values); it.desc = 'استعادة: ' + Object.keys(b.values || {}).join('، '); return;
    }
    case 'lock_change': {
      const t = a.type; if (!(t in sim.locks)) sim.locks[t] = await R.lock(sim.chat, t);
      if (sim.locks[t] !== a.on) return bad('تغيّر القفل بعد هذا الإجراء'); sim.locks[t] = b.on; it.desc = 'قفل ' + t + ' ← ' + (b.on ? 'مفعّل' : 'معطّل'); return;
    }
    case 'cfg_change': {
      const t = a.table, keys = Object.keys(a.values || {}); if (!D.led().SAFE_CFG[t] || keys.some(k => !D.led().SAFE_CFG[t].includes(k))) return bad('إعداد غير مدعوم للتراجع');
      sim.cfg[t] = sim.cfg[t] || Object.assign({}, await R.cfg(t, sim.chat, D.led().SAFE_CFG[t])); const cur = sim.cfg[t];
      for (const k of keys) if (!eq(cur[k], a.values[k])) return bad('تغيّر «' + k + '» بعد هذا الإجراء');
      Object.assign(cur, b.values); it.desc = 'استعادة: ' + keys.join('، '); return;
    }
    case 'warn': {
      if (!(uid in sim.warns)) sim.warns[uid] = await R.warns(sim.chat, uid);
      if (sim.warns[uid] <= 0) return bad('لا تحذيرات حالية للعضو'); sim.warns[uid]--; it.desc = 'سحب تحذير'; return;
    }
    case 'mute': case 'ban': {
      if (!(uid in sim.member)) sim.member[uid] = await R.member(tg, sim.chat, uid);
      const m = sim.member[uid]; if (!m) return bad('تعذّر قراءة حالة العضو');
      if (r.action_type === 'mute' && !(m.status === 'restricted' && !m.send)) return bad('العضو لم يعد مكتوماً');
      if (r.action_type === 'ban' && m.status !== 'kicked') return bad('العضو لم يعد محظوراً');
      sim.member[uid] = { status: 'member', send: true }; it.desc = r.action_type === 'mute' ? 'فك الكتم' : 'فك الحظر'; return;
    }
  }
  bad('نوع غير معروف');
}
async function plan(chatId, opts) {
  opts = opts || {}; const minutes = clamp(opts.minutes || 10, 1, 1440), rows = await D.led().recent(chatId, minutes), R = Object.assign({}, readers, opts.readers);
  const sim = { chat: chatId, prot: null, locks: {}, cfg: {}, warns: {}, member: {} }, items = [], byId = {};
  for (const r of rows) {
    r.chat_id = chatId; byId[r.id] = r;
    const it = { id: r.id, type: r.action_type, rule: r.rule_key, target: r.target_id, at: r.created_at, status: 'revert', reason: '', desc: '' };
    if (!D.led().REVERSIBLE.has(r.action_type)) { it.status = 'irreversible'; it.reason = IRREV[r.action_type] || 'غير قابل للتراجع'; }
    else { try { await check(r, it, sim, opts.telegram, R); } catch (e) { it.status = 'conflict'; it.reason = 'تعذّر فحص الحالة الحالية'; } }
    items.push(it);
  }
  const counts = { revert: 0, conflict: 0, irreversible: 0 }; items.forEach(i => { counts[i.status]++; });
  return { chatId, minutes, items, counts, _rows: byId };
}
async function claim(chatId, ids) {
  if (!ids.length) return new Set();
  const rows = await D.db().all("UPDATE sec_audit_ledger SET undone=1 WHERE chat_id=$1 AND id = ANY($2::bigint[]) AND undone=0 AND action_mode='enforce' RETURNING id", [chatId, ids]);
  return new Set(rows.map(r => String(r.id)));
}
const unclaim = (chatId, ids) => D.db().run("UPDATE sec_audit_ledger SET undone=0 WHERE chat_id=$1 AND id = ANY($2::bigint[]) AND action_mode='enforce'", [chatId, ids]);
async function apply(r, chatId, tg) {
  const b = r.before_state || {}, a = r.after_state || {};
  switch (r.action_type) {
    case 'settings_change': await D.prot().updateSettings(chatId, b.values); D.prot().clearSettingsCache(chatId); return;
    case 'lock_change': await D.gdb().setLock(chatId, a.type, b.on); D.prot().clearLocksCache(chatId); return;
    case 'cfg_change': { const m = a.table === 'gpc_cfg' ? D.gpc()._setCfg : a.table === 'gax_cfg' ? D.cfgMod(a.table)._setCfg : D.cfgMod(a.table).cfgSet; await m(chatId, b.values); return; }
    case 'warn': await D.db().run('DELETE FROM group_warns WHERE ctid = (SELECT ctid FROM group_warns WHERE chat_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 1)', [chatId, r.target_id]); return;
    case 'mute': await tg.restrictChatMember(chatId, r.target_id, { permissions: OPEN }); return;
    case 'ban': await tg.unbanChatMember(chatId, r.target_id, { only_if_banned: true }); await D.db().run('DELETE FROM group_bans WHERE chat_id=$1 AND user_id=$2', [chatId, r.target_id]).catch(() => {}); return;
  }
  throw new Error('unsupported');
}
async function execute(chatId, actorId, opts) {
  opts = opts || {}; const p = await plan(chatId, opts), todo = p.items.filter(i => i.status === 'revert'), out = { applied: [], failed: [], raced: [] };
  const claimed = await (opts.claim || claim)(chatId, todo.map(i => i.id));
  for (const it of todo) {
    if (!claimed.has(String(it.id))) { out.raced.push(it.id); continue; }
    const r = p._rows[it.id];
    try {
      await D.ctx().suppress(() => (opts.apply || apply)(r, chatId, opts.telegram));
      out.applied.push(it.id);
      D.led().record({ chat_id: chatId, actor_id: actorId, action_source: 'undo', action_mode: 'undo', rule_key: r.rule_key, action_type: 'undo:' + r.action_type, target_id: r.target_id,
        reason: 'time-travel #' + r.id, before_state: r.after_state, after_state: r.before_state, force: true });
      if (r.action_type === 'mute' || r.action_type === 'ban') await D.sleep(opts.pause == null ? 60 : opts.pause);
    } catch (e) { out.failed.push({ id: it.id, error: String(e && e.message || e).slice(0, 80) }); await (opts.unclaim || unclaim)(chatId, [it.id]).catch(() => {}); }
  }
  await D.led().flush().catch(() => {});
  return { chatId, minutes: p.minutes, counts: p.counts, items: p.items, applied: out.applied, failed: out.failed, raced: out.raced };
}
module.exports = { OPEN, IRREV, plan, execute, claim, _apply: apply, _setDeps: (o) => Object.assign(D, o) };
