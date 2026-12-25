'use strict';
/**
 * utils/campaign_interact_ui.js — شاشات التفاعلات (المرحلة 7). نقية: بيانات داخلة و{text, reply_markup} خارجة.
 * عربية بلا إيموجي، callback_data ≤ 64 بايت، تسميات فريدة، تنقل موحد.
 * رموز callbacks (تحت cmp:): xi xq xa xr xc xm xn xk xw (إعداد زر) | xp xs xl xd xe (نتائج وإدارة منشور).
 */
const UI = require('./campaign_ui');
const PUI = require('./campaign_publish_ui');
const IX = require('./campaign_interact_cfg');
const { kb, nav, cb, trunc } = UI;
const WINNERS_STEPS = Object.freeze([1, 2, 3, 5, 10, 20]);

const yn = (v) => (v ? 'نعم' : 'لا');

function settingsPage({ campaign: c, button: b, cfg }) {
  if (b.kind === 'quiz' && cfg.series) return { text: 'مسابقة بعدة أسئلة: ' + trunc(b.label, 30), reply_markup: kb([[['إدارة الأسئلة', 'mq:m:' + c.id + ':' + b.id]], ...nav(cb('bo', c.id, b.id), cb('xi', c.id, b.id))]) };
  const probs = IX.problems(b.kind, cfg, b.label); const lines = ['إعداد التفاعل: ' + trunc(b.label, 30), 'النوع: ' + IX.KIND_LABEL[b.kind], 'الحملة: ' + c.name, ''];
  if (b.kind !== 'draw' || cfg.q) lines.push('السؤال: ' + (cfg.q || 'لم يتم الإعداد'));
  if (cfg.o) { lines.push('الخيارات (' + cfg.o.length + '):'); if (!cfg.o.length) lines.push('لم يتم الإعداد'); cfg.o.forEach((o, i) => lines.push((i + 1) + '. ' + o + (b.kind === 'quiz' && cfg.c === i ? ' (الصحيحة)' : ''))); }
  if (b.kind === 'vote') lines.push('نمط التصويت: ' + IX.MODE_LABEL[cfg.m]);
  if (b.kind === 'poll') lines.push('مجهول: ' + yn(cfg.a === 1), 'عدة إجابات: ' + yn(cfg.x === 1));
  if (b.kind === 'quiz' || b.kind === 'draw') lines.push('عدد الفائزين: ' + cfg.w);
  if (b.kind === 'draw') lines.push('المشاركة بزر واحد، والسحب يتم من إدارة المنشور بعد النشر.');
  if (b.kind === 'quiz') lines.push('الإجابة الأولى نهائية، ولا تُعرض الأعداد للجمهور.');
  if (b.kind === 'poll') lines.push('يُرسَل استطلاع تيليجرام مستقلاً بعد المنشور، ونتائجه تظهر في الوجهة.');
  if (probs.length) { lines.push('', 'ما ينقص:'); for (const p of probs) lines.push('- ' + p); } else lines.push('', 'الإعداد مكتمل.');
  const id = c.id, bid = b.id; const rows = [[['تعيين السؤال', cb('xq', id, bid)]]];
  if (b.kind === 'quiz') rows.unshift([['مسابقة بعدة أسئلة', 'mq:m:' + id + ':' + bid]]);
  if (cfg.o) {
    const max = b.kind === 'poll' ? IX.LIM.OPTS_POLL_MAX : IX.LIM.OPTS_CB_MAX;
    if (cfg.o.length < max) rows.push([['إضافة خيار', cb('xa', id, bid)]]);
    cfg.o.forEach((o, i) => { const r = [['حذف ' + (i + 1), cb('xr', id, bid, i)]]; if (b.kind === 'quiz') r.push(['صحيحة ' + (i + 1), cb('xc', id, bid, i)]); if (i > 0 && b.kind !== 'poll') r.push(['رفع ' + (i + 1), cb('xu', id, bid, i)]); rows.push(r); });
    if (b.kind !== 'poll') rows.push([['الخيارات في الصف: ' + (cfg.r || 1), cb('xo', id, bid)]]);
  }
  if (b.kind === 'vote') rows.push([['النمط: ' + IX.MODE_LABEL[cfg.m], cb('xm', id, bid)]]);
  if (b.kind === 'poll') rows.push([['مجهول: ' + yn(cfg.a === 1), cb('xn', id, bid)], ['عدة إجابات: ' + yn(cfg.x === 1), cb('xk', id, bid)]]);
  if (b.kind === 'quiz' || b.kind === 'draw') rows.push([['عدد الفائزين: ' + cfg.w, cb('xw', id, bid)]]);
  return { text: PUI.fit(lines), reply_markup: kb([...rows, ...nav(cb('bo', id, bid), cb('xi', id, bid))]) };
}

function promptPage({ what, campaign: c, button: b }) {
  const t = what === 'q' ? 'أرسل الآن السؤال نصاً (حتى ' + IX.LIM.Q + ' حرفاً).' : 'أرسل الآن نص الخيار (حتى ' + (b.kind === 'poll' ? IX.LIM.OPT_POLL : IX.LIM.OPT_CB) + ' حرفاً).';
  return { text: ['إعداد التفاعل: ' + trunc(b.label, 30), t, 'يمكنك الإلغاء بزر «إلغاء».'].join('\n'), reply_markup: kb([...nav(cb('xi', c.id, b.id), cb('xi', c.id, b.id))]) };
}

const kindIcon = { poll: 'استطلاع', vote: 'تصويت', quiz: 'مسابقة', draw: 'سحب' };
function itemSummary(it) {
  const { button: b, cfg, counts } = it;
  if (b.kind === 'vote') return cfg.o.map((o, i) => o + ' (' + ((counts.byOpt && counts.byOpt[i]) || 0) + ')').join(' - ');
  if (b.kind === 'quiz') return 'الإجابات: ' + (counts.byOpt || []).reduce((a, n) => a + n, 0) + ' - الصحيحة: ' + ((counts.byOpt && counts.byOpt[cfg.c]) || 0);
  if (b.kind === 'draw') return 'المشاركون: ' + (counts.entries || 0);
  return 'نتائجه تظهر في الوجهة.';
}
function postInteractionsPage({ campaign: c, target: t, items }) {
  const lines = ['تفاعلات المنشور في: ' + (t.title || t.chat_id), 'الحملة: ' + c.name, ''];
  if (!items.length) lines.push('لا توجد تفاعلات في هذه الحملة.');
  items.forEach((it, i) => lines.push((i + 1) + '. ' + trunc(it.button.label, 24) + ' (' + kindIcon[it.button.kind] + ')' + (it.closed ? ' - مغلق' : '') + (it.drawn ? ' - تم السحب' : '') + ': ' + itemSummary(it)));
  const btns = items.map((it, i) => [[(i + 1) + '. ' + trunc(it.button.label, 24) + ' - ' + kindIcon[it.button.kind], cb('xs', t.id, it.button.id)]]);
  return { text: PUI.fit(lines), reply_markup: kb([...btns, ...nav(cb('qv', t.id), cb('xp', t.id))]) };
}

function itemPage({ campaign: c, target: t, item: it, candidates = 0, winners = [] }) {
  const b = it.button; const lines = [trunc(b.label, 30) + ' - ' + IX.KIND_LABEL[b.kind], 'الوجهة: ' + (t.title || t.chat_id), 'الحالة: ' + (it.closed ? 'مغلق' : 'مفتوح'), ''];
  if (it.cfg.q) lines.push('السؤال: ' + it.cfg.q);
  if (b.kind === 'vote') it.cfg.o.forEach((o, i) => lines.push((i + 1) + '. ' + o + ': ' + ((it.counts.byOpt && it.counts.byOpt[i]) || 0)));
  if (b.kind === 'quiz') { it.cfg.o.forEach((o, i) => lines.push((i + 1) + '. ' + o + ': ' + ((it.counts.byOpt && it.counts.byOpt[i]) || 0) + (it.cfg.c === i ? ' (الصحيحة)' : ''))); lines.push('أصحاب الإجابة الصحيحة: ' + candidates); }
  if (b.kind === 'draw') lines.push('المشاركون: ' + (it.counts.entries || 0));
  if (winners.length) { lines.push('', 'الفائزون:'); winners.forEach((w, i) => lines.push((i + 1) + '. ' + (w.display_name || 'مشارك'))); }
  if (b.kind === 'poll') lines.push('استطلاع تيليجرام الأصلي: تُعرض نتائجه في الوجهة نفسها.');
  const rows = [];
  if (b.kind !== 'poll' && !winners.length) rows.push([[it.closed ? 'فتح باب المشاركة' : 'إغلاق باب المشاركة', cb('xl', t.id, b.id)]]);
  if ((b.kind === 'draw' || b.kind === 'quiz') && !winners.length) rows.push([['سحب ' + it.cfg.w + ' فائز', cb('xd', t.id, b.id)]]);
  return { text: PUI.fit(lines), reply_markup: kb([...rows, ...nav(cb('xp', t.id), cb('xs', t.id, b.id))]) };
}

function confirmDrawPage({ campaign: c, target: t, item: it, candidates }) {
  const n = Math.min(it.cfg.w, candidates);
  const lines = ['تأكيد السحب: ' + trunc(it.button.label, 30), 'الوجهة: ' + (t.title || t.chat_id), '',
    'سيُسحب ' + n + ' فائزاً بالقرعة من ' + candidates + ' ' + (it.button.kind === 'quiz' ? 'مجيباً صحيحاً' : 'مشاركاً') + '.',
    'السحب مرة واحدة ولا يُعاد، ويُغلق باب المشاركة، ويُعلَن الفائزون في الوجهة.'];
  return { text: lines.join('\n'), reply_markup: kb([[['تأكيد السحب', cb('xe', t.id, it.button.id)]], ...nav(cb('xs', t.id, it.button.id), cb('xd', t.id, it.button.id))]) };
}

module.exports = { WINNERS_STEPS, settingsPage, promptPage, postInteractionsPage, itemPage, confirmDrawPage, itemSummary };
