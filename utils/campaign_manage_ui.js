'use strict';
/**
 * utils/campaign_manage_ui.js — شاشات إدارة الحملة والمنشورات المنشورة (المرحلة 6). نقية: بيانات داخلة و{text, reply_markup} خارجة.
 * عربية بلا إيموجي، callback_data ≤ 64 بايت، تسميات فريدة، تنقل موحد (الرئيسية، رجوع، تحديث، إلغاء).
 * رموز callbacks (تحت cmp:): qg qc qt qp qa qo qv qe qb qx qy qd qz qq.
 */
const UI = require('./campaign_ui');
const PUI = require('./campaign_publish_ui');
const { STATUS_LABELS } = require('../database/campaign_db');
const { kb, nav, cb, trunc } = UI;

const PAGE = 6;
const KIND_LABEL = PUI.KIND_LABEL;

function managePage({ campaign: c, posts = 0, hasLastRun = false }) {
  const id = c.id; const tpl = Number(c.is_template) === 1;
  const lines = ['إدارة الحملة: ' + c.name, 'الحالة: ' + STATUS_LABELS[c.status] + (tpl ? ' (قالب)' : ''), 'المنشورات المنشورة: ' + posts, ''];
  if (c.status === 'published') lines.push('إيقاف الحملة يوقف أزرار التسليم في كل المنشورات، وتبقى الرسائل كما هي.');
  else if (c.status === 'paused') lines.push('الحملة موقوفة: أزرار التسليم لا تعمل حتى تفعّلها.');
  else lines.push('الحملة لم تُنشر بعد (' + STATUS_LABELS[c.status] + ').');
  lines.push('حذف القالب لا يحذف الرسائل المنشورة، لكنه يوقف أزرار التسليم فيها.');
  const rows = [[['نسخ الحملة', cb('qc', id)], [tpl ? 'إلغاء كقالب' : 'حفظ كقالب', cb('qt', id)]]];
  if (c.status === 'published') rows.push([['إيقاف الحملة', cb('qp', id)]]);
  if (c.status === 'paused') rows.push([['تفعيل الحملة', cb('qa', id)]]);
  rows.push([['المنشورات (' + posts + ')', cb('qo', id, 0)]]);
  if (hasLastRun) rows.push([['إعادة النشر في وجهات آخر دفعة', cb('qq', id)]]);
  rows.push([['حذف القالب', cb('qd', id)]]);
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(cb('o', id), cb('qg', id))]) };
}

function postState(r) {
  if (r.deleted_at || Number(r.live) === 0) return 'محذوف';
  return Number(r.buttons_disabled) === 1 ? 'الأزرار معطلة' : 'منشور';
}

function postsPage({ campaign: c, rows, total, page, limit = PAGE }) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const lines = ['منشورات الحملة: ' + c.name, 'العدد: ' + total + (total ? ' (صفحة ' + (page + 1) + ' من ' + pages + ')' : '')];
  if (!total) lines.push('', 'لا توجد منشورات بعد. انشر الحملة أولاً.');
  const btns = rows.map((r, i) => [[(page * limit + i + 1) + '. ' + trunc(r.title || String(r.chat_id), 24) + ' (' + KIND_LABEL[r.kind] + ') - ' + postState(r), cb('qv', r.id)]]);
  const pager = []; if (page > 0) pager.push(['السابق', cb('qo', c.id, page - 1)]); if (page + 1 < pages) pager.push(['التالي', cb('qo', c.id, page + 1)]);
  return { text: lines.join('\n'), reply_markup: kb([...btns, pager, ...nav(cb('qg', c.id), cb('qo', c.id, page))]) };
}

function postPage({ campaign: c, post }) {
  const t = post.target; const live = post.messages.filter((m) => Number(m.is_deleted) !== 1).length;
  const gone = Boolean(t.deleted_at) || live === 0;
  const lines = ['منشور في: ' + (t.title || t.chat_id) + ' (' + KIND_LABEL[t.kind] + ')', 'الحملة: ' + c.name, 'تاريخ النشر: ' + PUI.fmtTime(t.finished_at),
    'الرسائل: ' + live + ' من ' + post.messages.length + (gone ? ' (محذوف)' : ''), 'الأزرار: ' + (Number(t.buttons_disabled) === 1 ? 'معطلة' : 'مفعلة'), 'آخر تعديل: ' + PUI.fmtTime(t.last_edit_at)];
  if (t.status === 'partial') lines.push('تنبيه: نُشر جزء من المنشور فقط.');
  if (t.status === 'unknown') lines.push('تنبيه: نتيجة النشر كانت غير مؤكدة؛ قد لا تكون الرسائل المسجّلة كل ما وصل.');
  const rows = [];
  if (!gone) {
    rows.push([['تحديث المنشور من الحملة', cb('qe', t.id)]]);
    rows.push([[Number(t.buttons_disabled) === 1 ? 'تفعيل الأزرار' : 'تعطيل الأزرار', cb('qb', t.id)]]);
    rows.push([['التفاعلات والنتائج', cb('xp', t.id)]]);
    rows.push([['حذف الرسائل من الوجهة', cb('qx', t.id)]]);
  }
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(cb('qo', c.id, 0), cb('qv', t.id))]) };
}

function confirmDeletePostPage({ campaign: c, post, elig }) {
  const t = post.target;
  const lines = ['تأكيد حذف منشور من الوجهة', 'الوجهة: ' + (t.title || t.chat_id) + ' (' + KIND_LABEL[t.kind] + ')', '',
    'سيحاول البوت حذف ' + elig.todo.length + ' رسالة. لا يمكن التراجع.'];
  if (elig.tooOld.length) lines.push('لن تُحاوَل ' + elig.tooOld.length + ' رسالة لأن تيليجرام يمنع حذف ما مضى عليه أكثر من 48 ساعة؛ احذفها يدوياً.');
  lines.push('قد يرفض تيليجرام الحذف إن لم تكن للبوت صلاحية الحذف في الوجهة، وسيُبلَّغ بالنتيجة لكل رسالة.');
  const rows = elig.todo.length ? [[['تأكيد الحذف', cb('qy', t.id)]]] : [];
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(cb('qv', t.id), cb('qx', t.id))]) };
}

function confirmDeleteCampaignPage({ campaign: c, posts }) {
  const lines = ['تأكيد حذف القالب: ' + c.name, '',
    'سيُخفى القالب من القائمة ولن يمكن تعديله أو نشره.',
    'الرسائل المنشورة (' + posts + ') لن تُحذف من القروبات والقنوات.',
    'لكن أزرار التسليم في تلك المنشورات ستتوقف عن العمل.',
    'لحذف الرسائل نفسها افتح «المنشورات» أولاً.'];
  return { text: lines.join('\n'), reply_markup: kb([[['تأكيد حذف القالب', cb('qz', c.id)]], [['المنشورات (' + posts + ')', cb('qo', c.id, 0)]], ...nav(cb('qg', c.id), cb('qd', c.id))]) };
}

/** اختيار لون الزر. الرموز: n بدون، b أزرق، r أحمر، g أخضر (callback مختصر ≤ 64 بايت). */
const COLOR_CODES = Object.freeze({ n: '', b: 'primary', r: 'danger', g: 'success' });
function colorPage({ campaign: c, button: b }) {
  const cur = UI.COLOR_LABELS[b.style] || UI.COLOR_LABELS[''];
  const lines = ['لون الزر: ' + trunc(b.label, 30), 'الحملة: ' + c.name, 'اللون الحالي: ' + cur, '',
    'يظهر اللون في تطبيقات تيليجرام الحديثة فقط (Bot API 9.4)، وتعرضه التطبيقات الأقدم بنمطها المعتاد.',
    'تغيير اللون تعديل على الحملة: تعود الجاهزة إلى مسودة، وتحتاج «تحديث المنشور» ليظهر في المنشورات المنشورة.'];
  const mark = (code) => (COLOR_CODES[code] === (b.style || '') ? ' (الحالي)' : '');
  const opt = (code, label) => [label + mark(code), cb('cs', c.id, b.id, code)];
  return { text: lines.join('\n'), reply_markup: kb([[opt('n', 'بدون لون')], [opt('b', 'أزرق'), opt('r', 'أحمر'), opt('g', 'أخضر')], ...nav(cb('bo', c.id, b.id), cb('cs', c.id, b.id))]) };
}

/** صفحة نتيجة عامة: lines + زر رجوع. */
function resultPage(lines, backData) { return { text: PUI.fit(lines), reply_markup: kb(nav(backData, backData)) }; }

module.exports = { PAGE, COLOR_CODES, colorPage, managePage, postsPage, postPage, postState, confirmDeletePostPage, confirmDeleteCampaignPage, resultPage };
