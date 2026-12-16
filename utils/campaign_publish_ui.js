'use strict';
/**
 * utils/campaign_publish_ui.js — شاشات النشر وسجل التسليم (المرحلة 5). نقية: تأخذ بيانات وتعيد {text, reply_markup}.
 * القواعد نفسها: عربية بلا إيموجي، callback_data ≤ 64 بايت، تسميات فريدة، تنقل موحد (الرئيسية، رجوع، تحديث، إلغاء).
 * الحالات: مفعل | معطل | جاهز للنشر | لا توجد صلاحية | لم يتم الإعداد.
 * ملحوظة callbacks (كلها تحت cmp:): pu pl pt pa pn pg pp pc pb ph pr.
 */
const UI = require('./campaign_ui');
const D = require('./campaign_dest');
const { STATUS_LABELS } = require('../database/campaign_db');
const { kb, nav, cb, trunc } = UI;

const PAGE = 6;
const TEXT_BUDGET = 3800;                         // أقل من 4096 بهامش أمان
const TARGET_LABEL = Object.freeze({ pending: 'بانتظار', sending: 'جارٍ الإرسال', sent: 'تم النشر', partial: 'نُشر جزئياً', failed: 'فشل', unknown: 'غير مؤكد', skipped: 'لم يُنشر' });
const RUN_LABEL = Object.freeze({ preview: 'بانتظار التأكيد', running: 'جارية', done: 'مكتملة', cancelled: 'ملغاة', interrupted: 'منقطعة' });
const KIND_LABEL = Object.freeze({ group: 'قروب', channel: 'قناة' });
const nameOf = (d) => d.title || (d.username ? '@' + d.username : String(d.chat_id));
const fmtTime = (t) => { if (!t) return '-'; const d = new Date(t); return Number.isNaN(d.getTime()) ? '-' : d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; };
const fit = (lines, budget = TEXT_BUDGET) => {
  const out = []; let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const add = lines[i].length + 1;
    if (used + add > budget) { out.push('... و' + (lines.length - i) + ' سطراً آخر لم يُعرض.'); break; }
    out.push(lines[i]); used += add;
  }
  return out.join('\n');
};

function homePage({ campaign: c, problems = [], selected = 0, groups, channels, canMarkReady = false, canPublish = false }) {
  const lines = ['نشر الحملة: ' + c.name, 'الحالة: ' + STATUS_LABELS[c.status]];
  if (c.status === 'paused') lines.push('الحملة موقوفة ولا يمكن نشرها.');
  if (c.status === 'draft' && !problems.length) lines.push('الحملة مسودة. اعتمدها كجاهزة للنشر لتتمكن من النشر.');
  if (problems.length) { lines.push('', 'لا يمكن النشر قبل معالجة ما يلي:'); for (const p of problems) lines.push('- ' + p); }
  if (canPublish) {
    lines.push('', 'القروبات: ' + groups.total + ' (جاهز للنشر: ' + groups.ready + ')', 'القنوات: ' + channels.total + ' (جاهز للنشر: ' + channels.ready + ')', 'الوجهات المحددة: ' + selected);
  }
  const id = c.id; const rows = [];
  if (canMarkReady) rows.push([['اعتماد كجاهزة للنشر', cb('pg', id)]]);
  if (canPublish) {
    rows.push([['القروبات (' + groups.total + ')', cb('pl', id, 'g', 0)], ['القنوات (' + channels.total + ')', cb('pl', id, 'c', 0)]]);
    if (selected) rows.push([['معاينة ونشر (' + selected + ')', cb('pp', id)], ['مسح التحديد', cb('pn', id)]]);
  }
  rows.push([['سجل النشر', cb('ph', id, 0)]]);
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(cb('o', id), cb('pu', id))]) };
}

/** صفحة اختيار الوجهات لنوع واحد (قروبات أو قنوات؛ لا خلط). rows: صفوف الوجهات؛ blockers: Map(id → أسباب)؛ posted: Set(chat_id). */
function selectPage({ campaign: c, kind, rows, total, page, selected, blockers, posted }) {
  const k = kind === 'group' ? 'g' : 'c'; const pages = Math.max(1, Math.ceil(total / PAGE));
  const lines = ['اختيار ' + (kind === 'group' ? 'القروبات' : 'القنوات') + ' - ' + c.name, 'العدد: ' + total + (total ? ' (صفحة ' + (page + 1) + ' من ' + pages + ')' : '')];
  if (!total) lines.push('', 'لم يتم الإعداد: لا توجد وجهات مسجّلة من هذا النوع. أضفها من إدارة وجهات النشر.');
  const btns = rows.map((d, i) => {
    const b = blockers.get(d.id) || []; const sel = selected.has(d.id);
    const ds = D.destState(d);
    const state = sel ? 'محدد' : b.length ? (ds === D.STATE.READY ? 'غير مناسب لهذا المنشور' : ds) : 'جاهز للنشر';
    const mark = posted.has(String(d.chat_id)) ? ' - نُشرت سابقاً' : '';
    return [[(page * PAGE + i + 1) + '. ' + trunc(nameOf(d), 26) + ' - ' + state + mark, cb('pt', c.id, d.id, k + page)]];
  });
  const notes = rows.filter((d) => (blockers.get(d.id) || []).length).map((d, i) => '- ' + trunc(nameOf(d), 30) + ': ' + blockers.get(d.id)[0]);
  if (notes.length) lines.push('', 'غير جاهز لهذا المنشور:', ...notes);
  if (rows.some((d) => posted.has(String(d.chat_id)))) lines.push('', 'ملاحظة: النشر في وجهة نُشرت فيها الحملة سابقاً ينشئ منشوراً جديداً ولا يستبدل القديم.');
  const pager = []; if (page > 0) pager.push(['السابق', cb('pl', c.id, k, page - 1)]); if (page + 1 < pages) pager.push(['التالي', cb('pl', c.id, k, page + 1)]);
  return { text: lines.join('\n'), reply_markup: kb([...btns, pager, [['تحديد كل الجاهزة', cb('pa', c.id, k)]], ...nav(cb('pu', c.id), cb('pl', c.id, k, page))]) };
}

/** ملخص المعاينة: الوجهات المؤهلة والمحجوبة، ثم تأكيد صريح. */
function previewPage({ campaign: c, run, eligible, blocked, layout, previews }) {
  const LAY = { text: 'رسالة نصية', single: 'وسيط واحد', album: 'ألبوم وسائط' };
  const lines = ['معاينة النشر: ' + c.name, 'شكل المنشور: ' + LAY[layout], 'أُرسلت إليك المعاينة في الرسائل أعلاه (' + previews + ').', '', 'الوجهات التي سيُنشر فيها (' + eligible.length + '):'];
  eligible.forEach((e, i) => lines.push((i + 1) + '. ' + trunc(e.title, 40) + ' (' + KIND_LABEL[e.kind] + ') - أزرار في الصف: ' + e.perRow + (e.posted ? ' - سيُنشر مرة أخرى' : '')));
  if (blocked.length) { lines.push('', 'لن يُنشر في (' + blocked.length + '):'); blocked.forEach((b) => lines.push('- ' + trunc(b.title, 40) + ': ' + b.reasons[0])); }
  lines.push('', 'تُفحص الصلاحيات مجدداً قبل كل وجهة. اضغط تأكيد لبدء النشر.');
  return { text: fit(lines), reply_markup: kb([[['تأكيد النشر', cb('pc', run.id)]], [['رجوع للتعديل', cb('pb', run.id)]], ...nav(cb('pu', c.id), cb('pp', c.id))]) };
}

function targetLine(t, i) {
  return (i + 1) + '. ' + trunc(t.title || String(t.chat_id), 36) + ' (' + (KIND_LABEL[t.kind] || t.kind) + ') - ' + (TARGET_LABEL[t.status] || t.status) + (t.error ? ': ' + t.error : '');
}
const counts = (targets) => targets.reduce((a, t) => { a[t.status] = (a[t.status] || 0) + 1; return a; }, {});

/** تقرير الدفعة (جارٍ أو منتهٍ). */
function runPage({ campaign: c, run, targets }) {
  const n = counts(targets); const done = targets.filter((t) => !['pending', 'sending'].includes(t.status)).length;
  const lines = ['سجل النشر - ' + c.name, 'الدفعة رقم ' + run.id + ' - ' + RUN_LABEL[run.status], 'البدء: ' + fmtTime(run.started_at || run.created_at) + (run.finished_at ? ' - الانتهاء: ' + fmtTime(run.finished_at) : ''),
    'تمت معالجة ' + done + ' من ' + targets.length + ' - نجح: ' + (n.sent || 0) + ' - جزئي/غير مؤكد: ' + ((n.partial || 0) + (n.unknown || 0)) + ' - فشل أو لم يُنشر: ' + ((n.failed || 0) + (n.skipped || 0)), ''];
  if (n.unknown) lines.splice(lines.length - 1, 0, 'تنبيه - غير مؤكد: انقطع الاتصال أثناء الإرسال وقد تكون الرسالة وصلت؛ تحقق من الوجهة قبل إعادة النشر.');   // في الأعلى كي لا يقصّها الاختصار
  targets.forEach((t, i) => lines.push(targetLine(t, i)));
  return { text: fit(lines), reply_markup: kb([[['سجل النشر', cb('ph', c.id, 0)]], ...nav(cb('pu', c.id), cb('pr', run.id))]) };
}

function historyPage({ campaign: c, rows, total, page, limit = PAGE }) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const lines = ['سجل النشر - ' + c.name, 'عدد الدفعات: ' + total + (total ? ' (صفحة ' + (page + 1) + ' من ' + pages + ')' : '')];
  if (!total) lines.push('', 'لم يتم النشر بعد.');
  const btns = rows.map((r) => [['#' + r.id + ' - ' + RUN_LABEL[r.status] + ' - ' + fmtTime(r.started_at || r.created_at).slice(0, 10) + ' (نجح ' + r.sent + ' من ' + r.total + ')', cb('pr', r.id)]]);
  const pager = []; if (page > 0) pager.push(['السابق', cb('ph', c.id, page - 1)]); if (page + 1 < pages) pager.push(['التالي', cb('ph', c.id, page + 1)]);
  return { text: lines.join('\n'), reply_markup: kb([...btns, pager, ...nav(cb('pu', c.id), cb('ph', c.id, page))]) };
}

function messagePage(text, backData) { return { text, reply_markup: kb(nav(backData, backData)) }; }

module.exports = { PAGE, TARGET_LABEL, RUN_LABEL, KIND_LABEL, nameOf, fmtTime, fit, homePage, selectPage, previewPage, runPage, historyPage, messagePage, targetLine };
