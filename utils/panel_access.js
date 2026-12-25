'use strict';
// صلاحية لكل قسم في لوحة الإدارة. المشرفون والصلاحيات والنظام للمالك وحده.
const S = { sec_content: '📁 المحتوى', sec_users: '👥 المستخدمون', sec_stats: '📊 الإحصائيات', sec_notify: '📣 الإشعارات', sec_bank: '🏦 البنك', sec_games: '🎮 الألعاب', sec_replies: '🤖 الردود', sec_app: '📱 التطبيق' };
const TOOLS = ['sec_games', 'sec_bank', 'sec_replies', 'sec_app'];
const RULES = [
  ['owner', /^mg_(admins$|add_admin|admin_sp_|ep_|tp_|da_|backup|restore$|maint|set_maint|bot_settings|edit_welcome|del_welcome|sec_admin|sec_settings|cat_system)/],
  ['tools', /^mg_cat_tools$/],
  ['sec_bank', /^mg_(pro_bank_panel|bank_panel|pb_)/],
  ['sec_games', /^(mb_panel$|mg_games_settings|mg_gs_|mg_million_q|mg_mq_|mq_correct_|mq_add|mq_del|mq_diff_)/],
  ['sec_replies', /^mg_(auto_replies|add_ar|ar_|del_ar_|auto_reactions|add_reaction|del_reaction_|toggle_reaction_)/],
  ['sec_app', /^mg_(open_app|toggle_app)/],
  ['sec_notify', /^mg_(cat_notify|sec_notify|notify|broadcast|msgs|templates|tpl_|add_template|del_tpl_|scheduled|sched_|del_sched_|send_now_|ng_sp_|channels_menu|addchannel|delch_|post_channel|ads_menu|addad|ad_|delad_|pinad_)/],
  ['sec_users', /^mg_(cat_admin|sec_users|users|up[._]|upg_|uf\.|ban_|unban_|profile_|contact_|reports|dismiss_report_|resolve_report_)/],
  ['sec_stats', /^mg_(cat_stats|analytics|logs)/],
  ['sec_content', /^mg_(cat_content|sec_content|content|sems_|yrs_|sbs_|cats_|fls_|add_cat_|add_sb_|add_sem_|add_sp$|add_yr_|add_bundle|upl_|rn_|cdl_|dl_|desc_fl_|trash|restore_fl_|empty_trash|confirm_empty|search_prompt|pick_emoji_)/],
];
const need = (data) => { const r = RULES.find((x) => x[1].test(String(data || ''))); return r ? r[0] : null; };
const allowed = (perms, sec) => perms.includes('full') || (sec === 'tools' ? TOOLS.some((t) => perms.includes(t)) : perms.includes(sec));
const loadPerms = (uid) => require('../database/admins').getPerms(uid).catch(() => []);
function middleware(getPerms) {
  return async (ctx, next) => {
    const sec = ctx.callbackQuery && ctx.isAdmin && !ctx.isOwner ? need(ctx.callbackQuery.data) : null;
    if (sec) {
      const perms = await (getPerms || loadPerms)(ctx.from.id);
      if (sec === 'owner' || !allowed(perms, sec)) return ctx.answerCbQuery(sec === 'owner' ? '🚫 للمالك فقط' : '🚫 هذا القسم غير مفعّل لك', { show_alert: true }).catch(() => {});
      ctx.adminPerms = perms;
      ctx.panelOk = sec;
    }
    return next();
  };
}
async function menuRows(ctx, getPerms) {
  const perms = await (getPerms || loadPerms)(ctx.from.id);
  const all = [['sec_content', '📁 المحتوى', 'mg_cat_content'], ['sec_users', '👥 الإدارة', 'mg_cat_admin'], ['sec_stats', '📊 الإحصائيات والسجلات', 'mg_cat_stats'], ['sec_notify', '📣 الإشعارات والرسائل', 'mg_cat_notify'], ['tools', '🤖 الأدوات', 'mg_cat_tools']];
  const items = all.filter((x) => allowed(perms, x[0])).map((x) => [x[1], x[2]]);
  if (perms.includes('full') || perms.includes('campaigns')) items.push(['🗂 الحملات', 'cmp:h']);
  if (perms.includes('full') || perms.includes('manage_groups')) items.push(['👥 القروبات', 'grp_main']);
  const rows = []; for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return rows;
}
module.exports = { SECTIONS: S, need, allowed, middleware, menuRows };
