'use strict';
/**
 * utils/campaign_dest_ui.js — شاشات إدارة وجهات النشر (المرحلة 4). نقية.
 * واجهتان منفصلتان تماماً: القروبات (g*) والقنوات (c*) بنصوص وأزرار مختلفة، ولا تظهر قناة في قائمة القروبات ولا العكس.
 * القواعد نفسها: عربية بلا إيموجي، callback_data ≤ 64 بايت، تسميات فريدة، تنقل موحد (الرئيسية، رجوع، تحديث، إلغاء).
 * حالات الوجهة: مفعل | معطل | جاهز للنشر | لا توجد صلاحية | لم يتم الإعداد | غير متصل.
 */
const UI = require('./campaign_ui');
const D = require('./campaign_dest');
const { kb, nav, cb, trunc } = UI;

const PAGE = 6;
const BOT_STATUS_LABEL = Object.freeze({ administrator: 'مشرف', member: 'عضو', restricted: 'عضو مقيّد', left: 'غير متصل (خرج)', kicked: 'غير متصل (محظور)', unknown: 'غير معروف' });
const CHAT_TYPE_LABEL = Object.freeze({ group: 'قروب', supergroup: 'قروب خارق', channel: 'قناة' });
const yn = (v) => (v ? 'متاح' : 'غير متاح');
const fmtTime = (t) => { if (!t) return 'لم يتم'; const d = new Date(t); return Number.isNaN(d.getTime()) ? 'لم يتم' : d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; };
const nameOf = (d) => d.title || (d.username ? '@' + d.username : String(d.chat_id));

function whyNoPermission(d) {
  if (!D.ACTIVE.includes(d.bot_status)) return d.bot_status === 'kicked' ? 'البوت محظور من المحادثة.' : 'البوت ليس عضواً في المحادثة.';
  if (d.kind === 'channel') return d.bot_status !== 'administrator' ? 'في القنوات يجب أن يكون البوت مشرفاً.' : 'ينقص البوت صلاحية نشر الرسائل في القناة.';
  return 'صلاحيات الإرسال للبوت في هذا القروب مغلقة.';
}

function hubPage({ groups, channels }) {
  return {
    text: ['إدارة وجهات النشر', '', 'القروبات: ' + groups.total + ' (جاهز للنشر: ' + groups.ready + ')', 'القنوات: ' + channels.total + ' (جاهز للنشر: ' + channels.ready + ')', '',
      'القروبات والقنوات تُدار من واجهتين منفصلتين.'].join('\n'),
    reply_markup: kb([[['إدارة القروبات', cb('gl', 0)]], [['إدارة القنوات', cb('cl', 0)]], ...nav(cb('h'), cb('dh'))]),
  };
}

function listPage(kind, { rows, total, ready, page, limit = PAGE }) {
  const g = kind === 'group'; const p0 = g ? 'g' : 'c'; const pages = Math.max(1, Math.ceil(total / limit));
  const lines = [g ? 'إدارة القروبات' : 'إدارة القنوات', (g ? 'عدد القروبات: ' : 'عدد القنوات: ') + total + ' (جاهز للنشر: ' + ready + ')' + (total ? ' - صفحة ' + (page + 1) + ' من ' + pages : '')];
  if (!total) lines.push('', 'لم يتم الإعداد: ' + (g
    ? 'لا قروبات مسجّلة. أضف البوت إلى قروب ليظهر هنا تلقائياً، أو أضف قروباً بمعرّفه، أو زامن القروبات المعروفة للبوت.'
    : 'لا قنوات مسجّلة. أضف البوت مشرفاً بصلاحية نشر الرسائل في القناة فتظهر هنا تلقائياً، أو أضفها بمعرّفها.'));
  const items = rows.map((d) => [[trunc(nameOf(d), 30) + ' - ' + D.destState(d), cb(p0 + 'o', d.id)]]);
  const pager = []; if (page > 0) pager.push(['السابق', cb(p0 + 'l', page - 1)]); if (page + 1 < pages) pager.push(['التالي', cb(p0 + 'l', page + 1)]);
  const actions = g ? [['إضافة قروب بالمعرّف', cb('ga')], ['مزامنة القروبات المعروفة', cb('gs')]] : [['إضافة قناة بالمعرّف', cb('ca')]];
  return { text: lines.join('\n'), reply_markup: kb([...items, pager, actions, ...nav(cb('dh'), cb(p0 + 'l', page))]) };
}
const groupsPage = (o) => listPage('group', o);
const channelsPage = (o) => listPage('channel', o);

function toggleLabel(label, d, key, permKey) {
  const on = Number(d[key]) === 1; const perms = D.parsePerms(d.perms);
  if (on && permKey && !perms[permKey]) return label + ': محجوب بالصلاحية';
  return label + ': ' + (on ? 'مفعل' : 'معطل');
}

function destPage(kind, d) {
  const g = kind === 'group'; const p0 = g ? 'g' : 'c'; const perms = D.parsePerms(d.perms); const id = d.id; const eff = D.effectiveAllowed(d);
  const lines = [(g ? 'القروب: ' : 'القناة: ') + nameOf(d), 'المعرّف: ' + d.chat_id];
  if (d.username) lines.push('المعرّف العام: @' + d.username);
  lines.push('النوع: ' + (CHAT_TYPE_LABEL[d.chat_type] || d.chat_type), 'حالة الاتصال: ' + (BOT_STATUS_LABEL[d.bot_status] || d.bot_status), 'إمكانية النشر: ' + D.destState(d));
  if (!g) lines.push('قروب النقاش المرتبط: ' + (d.linked_chat_id ? d.linked_chat_id : 'لا يوجد'));
  lines.push('آخر فحص: ' + fmtTime(d.checked_at));
  if (d.checked_at && Number(d.can_publish) !== 1 && D.ACTIVE.includes(d.bot_status)) lines.push('السبب: ' + whyNoPermission(d));
  lines.push('', 'صلاحيات البوت:');
  if (g) lines.push('نص: ' + yn(perms.text), 'صور: ' + yn(perms.photo), 'فيديو: ' + yn(perms.video), 'ملفات: ' + yn(perms.file), 'حذف رسائل الآخرين: ' + yn(perms.delete), 'تثبيت الرسائل: ' + yn(perms.pin));
  else lines.push('نشر الرسائل: ' + yn(perms.post), 'تعديل الرسائل وتثبيتها: ' + yn(perms.edit), 'حذف رسائل الآخرين: ' + yn(perms.delete));
  lines.push('', 'إعدادات النشر:', 'الوجهة: ' + (Number(d.enabled) === 1 ? 'مفعل' : 'معطل'), 'أزرار في الصف: ' + d.kb_per_row);
  if (eff.blocked.length) lines.push('تنبيه: أنواع مفعّلة لكن محجوبة بصلاحيات البوت.');
  if (!g) lines.push('', 'النشر في القنوات يتطلب أن يكون البوت مشرفاً بصلاحية نشر الرسائل.');
  const T = (label, key, pk) => [toggleLabel(label, d, key, pk), cb(p0 + 't', id, { enabled: 'e', allow_text: 't', allow_photo: 'p', allow_video: 'v', allow_file: 'f', allow_interactive: 'i' }[key])];
  return {
    text: lines.join('\n'),
    reply_markup: kb([
      [[ 'الوجهة: ' + (Number(d.enabled) === 1 ? 'مفعل' : 'معطل'), cb(p0 + 't', id, 'e')]],
      [T('نص', 'allow_text', 'text'), T('صور', 'allow_photo', 'photo')],
      [T('فيديو', 'allow_video', 'video'), T('ملفات', 'allow_file', 'file')],
      [T('تفاعلي', 'allow_interactive', 'text'), ['أزرار أقل في الصف', cb(p0 + 'k', id, 'd')]],
      [['أزرار أكثر في الصف', cb(p0 + 'k', id, 'u')], ['فحص الصلاحيات الآن', cb(p0 + 'c', id)]],
      [[g ? 'إزالة القروب' : 'إزالة القناة', cb(p0 + 'x', id)]],
      ...nav(cb(p0 + 'l', 0), cb(p0 + 'o', id)),
    ]),
  };
}
const groupPage = ({ dest }) => destPage('group', dest);
const channelPage = ({ dest }) => destPage('channel', dest);

function confirmForgetPage({ kind, dest }) {
  const g = kind === 'group'; const p0 = g ? 'g' : 'c';
  return {
    text: (g ? 'إزالة القروب «' : 'إزالة القناة «') + trunc(nameOf(dest), 40) + '» من وجهات النشر؟\nلا يغادر البوت المحادثة ولا تُحذف أي رسالة منشورة. تُحذف إعدادات الوجهة هنا فقط.',
    reply_markup: kb([[['نعم، أزِل', cb(p0 + 'y', dest.id)], ['لا، تراجع', cb(p0 + 'o', dest.id)]], ...nav(cb(p0 + 'o', dest.id), cb(p0 + 'x', dest.id))]),
  };
}
function promptAddPage({ kind }) {
  const g = kind === 'group'; const p0 = g ? 'g' : 'c';
  return {
    text: [g ? 'إضافة قروب بالمعرّف' : 'إضافة قناة بالمعرّف', '',
      'أرسل @اسم_المستخدم أو t.me/اسم أو الرقم (-100...). يجب أن يكون البوت عضواً ' + (g ? 'في القروب.' : 'مشرفاً في القناة.'),
      'روابط الدعوة (t.me/+...) لا تكفي.', 'للإلغاء اضغط إلغاء أو أرسل أي أمر يبدأ بـ /.'].join('\n'),
    reply_markup: kb(nav(cb(p0 + 'l', 0), cb(p0 + 'a'))),
  };
}

module.exports = { PAGE, BOT_STATUS_LABEL, CHAT_TYPE_LABEL, hubPage, groupsPage, channelsPage, groupPage, channelPage, confirmForgetPage, promptAddPage, whyNoPermission, fmtTime, nameOf };
