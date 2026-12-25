'use strict';
/**
 * utils/campaign_ui.js — شاشات محرر الحملات (المرحلة 2). نقية: تأخذ بيانات وتعيد {text, reply_markup}.
 *
 * قواعد:
 *  - عربية بلا إيموجي. النص عادي (بلا parse_mode) فلا حاجة لهروب أسماء المالك.
 *  - تنقّل موحّد: الرئيسية، رجوع، تحديث، إلغاء. (في الصفحة الرئيسية: تحديث وإلغاء فقط.)
 *      الرئيسية = قائمة الحملات | رجوع = الصفحة الأم | تحديث = إعادة رسم الصفحة | إلغاء = إنهاء أي إدخال معلّق وإغلاق اللوحة.
 *  - callback_data قصير (≤ 64 بايت) ومعرّفات فقط؛ حارس يرمي خطأً إن تجاوز.
 *  - تسميات الأزرار فريدة داخل الشاشة الواحدة (وضع Reply يربط الضغطة بالتسمية).
 *  - حالات العناصر: مفعل | لم يتم الإعداد | جاهز للنشر | معطل | لا توجد صلاحية.
 */
const T = require('./campaign_text');
const K = require('./campaign_kb');
const { STATUS_LABELS } = require('../database/campaign_db');

const PREFIX = 'cmp:';
const PAGE_SIZE = 6, LIB_PAGE_SIZE = 5, LABEL_MAX = 38;
const FIELDS = Object.freeze({
  t: { col: 'title', label: 'العنوان' },
  b: { col: 'body', label: 'النص الرئيسي' },
  d: { col: 'description', label: 'الوصف' },
  p: { col: 'text_before_buttons', label: 'نص قبل الأزرار' },
  a: { col: 'text_after_buttons', label: 'نص بعد الأزرار' },
});
const KIND_LABELS = Object.freeze({ photo: 'صورة', video: 'فيديو', document: 'ملف', animation: 'صورة متحركة', audio: 'صوت' });
const ST = Object.freeze({ ON: 'مفعل', OFF: 'لم يتم الإعداد', DISABLED: 'معطل', READY: 'جاهز للنشر' });
const BKIND = Object.freeze({ deliver: 'تسليم محتوى', url: 'رابط', poll: 'استطلاع', vote: 'تصويت', quiz: 'مسابقة', draw: 'سحب' });

const cb = (...parts) => PREFIX + parts.join(':');
const trunc = (s, n = LABEL_MAX) => { const a = Array.from(String(s == null ? '' : s).replace(/\s+/g, ' ').trim()); return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join(''); };
function fmtSize(n) {
  const v = Number(n); if (!Number.isFinite(v) || v <= 0) return '';
  if (v < 1024) return v + ' بايت';
  if (v < 1048576) return (v / 1024).toFixed(1) + ' ك.ب';
  return (v / 1048576).toFixed(1) + ' م.ب';
}

function kb(rows) {
  const seen = new Set();
  return {
    inline_keyboard: rows.filter((r) => r.length).map((r) => r.map(([text, data]) => {
      if (!text || !String(text).trim()) throw new Error('campaign_ui: تسمية زر فارغة');
      if (Buffer.byteLength(data, 'utf8') > 64) throw new Error('campaign_ui: callback_data أطول من 64 بايت: ' + data);
      if (seen.has(text)) throw new Error('campaign_ui: تسمية مكررة في الشاشة: ' + text);
      seen.add(text);
      return { text, callback_data: data };
    })),
  };
}
const nav = (back, refresh) => [[['الرئيسية', cb('h')], ['رجوع', back]], [['تحديث', refresh], ['إلغاء', cb('x')]]];

function homePage({ rows, total, page, limit = PAGE_SIZE }) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const lines = ['إدارة الحملات', 'عدد الحملات: ' + total + (total ? ' (صفحة ' + (page + 1) + ' من ' + pages + ')' : '')];
  if (!total) lines.push('', 'لا توجد حملات بعد. أنشئ أول حملة.');
  const btns = rows.map((c) => [[trunc(c.name) + ' - ' + STATUS_LABELS[c.status], cb('o', c.id)]]);
  const pager = [];
  if (page > 0) pager.push(['السابق', cb('l', page - 1)]);
  if (page + 1 < pages) pager.push(['التالي', cb('l', page + 1)]);
  return { text: lines.join('\n'), reply_markup: kb([[['حملة جديدة', cb('n')], ['وجهات النشر', cb('dh')]], ...btns, pager, [['تحديث', cb('l', page)], ['إلغاء', cb('x')]]]) };
}

function fieldState(c, col) { return String(c[col] || '').trim() ? ST.ON : ST.OFF; }

function campaignPage({ campaign: c, mediaCount, buttonCount = 0 }) {
  const lim = T.checkPostLimits({ campaign: c, hasMedia: mediaCount > 0 });
  const lines = ['الحملة: ' + c.name, 'الحالة: ' + STATUS_LABELS[c.status] + (Number(c.is_template) === 1 ? ' (قالب)' : ''), ''];
  for (const f of Object.values(FIELDS)) lines.push(f.label + ': ' + fieldState(c, f.col));
  lines.push('الوسائط: ' + (mediaCount ? mediaCount + ' ملف' : ST.OFF));
  lines.push('الأزرار: ' + (buttonCount ? buttonCount + ' زر' : ST.OFF));
  lines.push('', 'طول المنشور: ' + lim.length + ' من ' + lim.limit + (mediaCount ? ' (تعليق وسيط)' : ' (رسالة)'));
  if (lim.afterLength) lines.push('نص بعد الأزرار يُرسل رسالة تالية مستقلة.');
  for (const p of lim.problems) lines.push('تنبيه: ' + p);
  const id = c.id;
  return {
    text: lines.join('\n'),
    reply_markup: kb([
      [[FIELDS.t.label, cb('e', id, 't')], [FIELDS.b.label, cb('e', id, 'b')]],
      [[FIELDS.d.label, cb('e', id, 'd')], [FIELDS.p.label, cb('e', id, 'p')]],
      [[FIELDS.a.label, cb('e', id, 'a')], ['الوسائط (' + mediaCount + ')', cb('m', id)]],
      [['الأزرار (' + buttonCount + ')', cb('bl', id)], ['معاينة المنشور', cb('pv', id)]],
      [['تغيير الاسم', cb('rn', id)], ['نشر الحملة', cb('pu', id)]],
      [['إدارة الحملة', cb('qg', id)], ['إرسال للخاص', cb('zs', id)]],
      ...nav(cb('l', 0), cb('o', id)),
    ]),
  };
}

function fieldPage({ campaign: c, f }) {
  const F = FIELDS[f]; const cur = String(c[F.col] || '').trim();
  const lines = [F.label + ' - ' + c.name, 'الحالة: ' + (cur ? ST.ON : ST.OFF)];
  if (cur) lines.push('الطول: ' + T.visibleLength(cur) + ' حرفاً', '', T.excerpt(cur, 300));
  else lines.push('', 'لا يوجد نص بعد.');
  const rows = [[['إدخال نص جديد', cb('i', c.id, f)]]];
  if (cur) rows[0].push(['مسح النص', cb('y', c.id, f)]);
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(cb('o', c.id), cb('e', c.id, f))]) };
}

function promptFieldPage({ campaign: c, f }) {
  const F = FIELDS[f];
  return {
    text: ['إدخال: ' + F.label + ' - ' + c.name, '', 'أرسل النص الآن في رسالة واحدة.',
      'يُحفظ تنسيق تيليجرام كما كتبته (عريض، مائل، رابط، مخفي...).',
      'للإلغاء اضغط إلغاء أو أرسل أي أمر يبدأ بـ /.'].join('\n'),
    reply_markup: kb(nav(cb('e', c.id, f), cb('i', c.id, f))),
  };
}
function promptNamePage({ campaign: c }) {
  const back = c ? cb('o', c.id) : cb('l', 0);
  return {
    text: [c ? 'تغيير اسم الحملة: ' + c.name : 'حملة جديدة', '', 'أرسل اسم الحملة الآن (نص عادي، حتى 100 حرف). الاسم للمالك فقط ولا يظهر في المنشور.'].join('\n'),
    reply_markup: kb(nav(back, c ? cb('rn', c.id) : cb('n'))),
  };
}

function confirmPage({ text, yes, back, refresh }) {
  return { text, reply_markup: kb([[['نعم، نفّذ', yes], ['لا، تراجع', back]], ...nav(back, refresh)]) };
}
const confirmClearPage = ({ campaign: c, f }) => confirmPage({ text: 'مسح ' + FIELDS[f].label + ' من الحملة «' + trunc(c.name) + '»؟ لا يمكن التراجع.', yes: cb('z', c.id, f), back: cb('e', c.id, f), refresh: cb('y', c.id, f) });
// صفحات الوسائط تعمل لنطاقين: منشور الحملة (button غير معرّف) أو محتوى زر تسليم (button معرّف).
// الأوامر: m/ma/mr/mx/my/ml/mu للمنشور، وbm/bma/bmr/bmx/bmy/bml/bmu للزر (مع معرّف الزر بعد معرّف الحملة).
const scoped = (c, button) => ({
  mk: (act, ...rest) => (button ? cb('b' + act, c.id, button.id, ...rest) : cb(act, c.id, ...rest)),
  back: button ? cb('bo', c.id, button.id) : cb('o', c.id),
  title: button ? 'محتوى الزر «' + trunc(button.label, 24) + '»' : 'وسائط المنشور',
  pick: (media) => media.filter((m) => (button ? Number(m.button_id) === Number(button.id) : m.button_id === null || m.button_id === undefined)),
});
function mediaLine(m, i) {
  const bits = [KIND_LABELS[m.kind] || m.kind]; if (m.file_name) bits.push(trunc(m.file_name, 30)); const s = fmtSize(m.file_size); if (s) bits.push(s);
  return i + '. ' + bits.join(' - ');
}
const confirmMediaDeletePage = ({ campaign: c, media: m, index, button }) => { const S = scoped(c, button); return confirmPage({ text: 'حذف الوسيط رقم ' + index + ' (' + KIND_LABELS[m.kind] + ') من ' + (button ? 'محتوى الزر' : 'الحملة') + '؟ يُحذف هنا فقط ولا يُحذف الملف من تيليجرام.', yes: S.mk('my', m.id), back: S.mk('m'), refresh: S.mk('mx', m.id) }); };
function mediaPage({ campaign: c, media, max, button }) {
  const S = scoped(c, button); const post = S.pick(media);
  const lines = [S.title + ' - ' + c.name, 'العدد: ' + post.length + ' من ' + max];
  if (!post.length) lines.push('', ST.OFF + ': ' + (button ? 'لا ملفات لهذا الزر.' : 'لا وسائط. المنشور نص فقط.'));
  else lines.push('', ...post.map((m, i) => mediaLine(m, i + 1)));
  const rows = [];
  post.forEach((m, i) => rows.push([['استبدال ' + (i + 1), S.mk('mr', m.id)], ['حذف ' + (i + 1), S.mk('mx', m.id)]]));
  rows.push([['إضافة وسائط', S.mk('ma')], ['من المكتبة', S.mk('ml', 0)]]);
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(S.back, S.mk('m'))]) };
}
function promptMediaPage({ campaign: c, mode, count, button }) {
  const S = scoped(c, button);
  const lines = [(mode === 'replace' ? 'استبدال وسيط - ' : 'إضافة وسائط - ') + S.title, '',
    mode === 'replace' ? 'أرسل الملف الجديد (ملف واحد).' : 'أرسل صوراً أو فيديوهات أو ملفات (يمكن عدة ملفات). تُحفظ دون إعادة رفع.',
    'للإلغاء اضغط إلغاء أو أرسل أي أمر يبدأ بـ /.'];
  if (mode !== 'replace') lines.push('', 'أُضيف في هذه الجلسة: ' + (count || 0));
  return { text: lines.join('\n'), reply_markup: kb([[['تم', S.mk('m')]], ...nav(S.mk('m'), S.mk(mode === 'replace' ? 'm' : 'ma'))]) };
}
function libraryPage({ campaign: c, items, total, page, limit = LIB_PAGE_SIZE, button }) {
  const S = scoped(c, button); const pages = Math.max(1, Math.ceil(total / limit));
  const lines = ['مكتبة الوسائط - ' + S.title, 'ملفات من حملاتك السابقة غير المضافة هنا: ' + total + (total ? ' (صفحة ' + (page + 1) + ' من ' + pages + ')' : '')];
  if (!total) lines.push('', 'لا توجد ملفات متاحة لإعادة الاستخدام.');
  else lines.push('', ...items.map((m, i) => mediaLine(m, page * limit + i + 1) + ' (من: ' + trunc(m.campaign_name, 20) + ')'));
  const rows = items.map((m, i) => [['إضافة ' + (page * limit + i + 1), S.mk('mu', m.id)]]);
  const pager = [];
  if (page > 0) pager.push(['السابق', S.mk('ml', page - 1)]);
  if (page + 1 < pages) pager.push(['التالي', S.mk('ml', page + 1)]);
  return { text: lines.join('\n'), reply_markup: kb([...rows, pager, ...nav(S.mk('m'), S.mk('ml', page))]) };
}

// ── أزرار المنشور (المرحلة 3) ──
function buttonState(b, hasContent) {
  if (Number(b.enabled) !== 1) return ST.DISABLED;
  if (b.kind === 'deliver') return hasContent ? ST.ON : ST.OFF;
  if (b.kind === 'url') return ST.ON;
  if (['poll', 'vote', 'quiz', 'draw'].includes(b.kind)) return b.ix_ready === true ? ST.ON : ST.OFF;   // التفاعل: مفعل إذا اكتمل إعداده
  return ST.OFF;
}
const hasContentOf = (b, media) => !!String(b.content_text || '').trim() || media.some((m) => Number(m.button_id) === Number(b.id));
function buttonsPage({ campaign: c, buttons, media, max }) {
  const rows = K.groupRows(buttons); let n = 0;
  const lines = ['أزرار المنشور - ' + c.name, 'عدد الأزرار: ' + buttons.length + ' من ' + max];
  if (!buttons.length) lines.push('', ST.OFF + ': لا أزرار. المنشور بلا أزرار.');
  const keys = [];
  rows.forEach((row, ri) => {
    const items = row.map((b) => { n++; return n + '. ' + trunc(b.label, 22) + ' (' + BKIND[b.kind] + '، ' + buttonState(b, hasContentOf(b, media)) + ')'; });
    lines.push((ri === 0 ? '\n' : '') + 'صف ' + (ri + 1) + ': ' + items.join(' | '));
    keys.push(row.map((b, j) => [(n - row.length + j + 1) + '. ' + trunc(b.label, 18), cb('bo', c.id, b.id)]));
  });
  for (const p of K.checkKeyboardLimits(buttons)) lines.push('تنبيه: ' + p);
  const add = buttons.length < max ? [[['إضافة زر', cb('ba', c.id)]]] : [];
  return { text: lines.join('\n'), reply_markup: kb([...keys, ...add, ...nav(cb('o', c.id), cb('bl', c.id))]) };
}
function buttonKindPage({ campaign: c }) {
  return {
    text: ['إضافة زر - ' + c.name, '', 'اختر نوع الزر:',
      'تسليم محتوى: يفتح محادثة البوت ويرسل ملفاً أو نصاً مرتبطاً بالزر.', 'رابط: يفتح قناة أو قروباً أو مستخدماً أو موقعاً أو رابط تيليجرام.', '',
      'استطلاع، تصويت، مسابقة، سحب: أنشئ الزر ثم افتح «إعداد التفاعل».'].join('\n'),
    reply_markup: kb([[['زر تسليم محتوى', cb('bk', c.id, 'd')], ['زر رابط', cb('bk', c.id, 'u')]], [['زر تصويت', cb('bk', c.id, 'v')], ['زر استطلاع', cb('bk', c.id, 'p')]], [['زر مسابقة', cb('bk', c.id, 'q')], ['زر سحب', cb('bk', c.id, 'w')]], ...nav(cb('bl', c.id), cb('ba', c.id))]),
  };
}
function promptLabelPage({ campaign: c, button, kind }) {
  const back = button ? cb('bo', c.id, button.id) : cb('ba', c.id);
  return {
    text: [button ? 'تغيير نص الزر «' + trunc(button.label, 24) + '»' : 'زر ' + ({ u: 'رابط', v: 'تصويت', p: 'استطلاع', q: 'مسابقة', w: 'سحب' }[kind] || 'تسليم محتوى') + ' جديد', '',
      'أرسل نص الزر الآن (سطر واحد، حتى 64 حرفاً). لا يمكن وضع نص متعدد الأسطر داخل الزر.'].join('\n'),
    reply_markup: kb(nav(back, button ? cb('br', c.id, button.id) : cb('bk', c.id, kind))),
  };
}
function promptUrlPage({ campaign: c, button, label }) {
  const back = button ? cb('bo', c.id, button.id) : cb('ba', c.id);
  return {
    text: ['رابط الزر ' + (button ? '«' + trunc(button.label, 24) + '»' : '«' + trunc(label, 24) + '»'), '',
      'أرسل الرابط: https://... أو tg://... أو @اسم_مستخدم أو t.me/اسم (قناة، قروب، مستخدم، موقع، رابط تيليجرام).'].join('\n'),
    reply_markup: kb(nav(back, button ? cb('bu', c.id, button.id) : cb('bl', c.id))),
  };
}
function promptContentPage({ campaign: c, button }) {
  return {
    text: ['نص محتوى الزر «' + trunc(button.label, 24) + '»', '', 'أرسل النص الذي يصل المستخدم عند الضغط (يُحفظ تنسيق تيليجرام). إن وُجدت ملفات يُرسَل كتعليق لها إن لم يتجاوز 1024 حرفاً وإلا كرسالة مستقلة.',
      'للإلغاء اضغط إلغاء أو أرسل أي أمر يبدأ بـ /.'].join('\n'),
    reply_markup: kb(nav(cb('bc', c.id, button.id), cb('bci', c.id, button.id))),
  };
}
function buttonContentPage({ campaign: c, button }) {
  const cur = String(button.content_text || '').trim();
  const lines = ['نص محتوى الزر «' + trunc(button.label, 24) + '»', 'الحالة: ' + (cur ? ST.ON : ST.OFF)];
  if (cur) lines.push('الطول: ' + T.visibleLength(cur) + ' حرفاً', '', T.excerpt(cur, 300)); else lines.push('', 'لا يوجد نص بعد.');
  const rows = [[['إدخال نص جديد', cb('bci', c.id, button.id)]]]; if (cur) rows[0].push(['مسح النص', cb('bcz', c.id, button.id)]);
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(cb('bo', c.id, button.id), cb('bc', c.id, button.id))]) };
}
const COLOR_LABELS = Object.freeze({ '': 'بدون', primary: 'أزرق', success: 'أخضر', danger: 'أحمر' });
function buttonPage({ campaign: c, button: b, media, stats }) {
  const mine = media.filter((m) => Number(m.button_id) === Number(b.id));
  const lines = ['الزر: ' + b.label, 'الحملة: ' + c.name, 'النوع: ' + BKIND[b.kind], 'الحالة: ' + buttonState(b, hasContentOf(b, media)), 'الموضع: صف ' + (b.row_idx + 1) + '، عمود ' + (b.col_idx + 1)];
  if (b.kind === 'deliver') {
    lines.push('نص المحتوى: ' + (String(b.content_text || '').trim() ? ST.ON : ST.OFF), 'ملفات المحتوى: ' + (mine.length ? mine.length + ' ملف' : ST.OFF));
    if (stats) lines.push('التسليمات: ' + stats.sent + ' لـ ' + stats.users + ' مستخدم' + (stats.blocked ? '، محظور ' + stats.blocked : '') + (stats.failed ? '، فاشل ' + stats.failed : ''));
  }
  if (b.kind === 'url') lines.push('الرابط: ' + trunc(b.url, 60));
  const id = c.id, bid = b.id;
  const rows = [[['تغيير النص', cb('br', id, bid)], [Number(b.enabled) === 1 ? 'تعطيل الزر' : 'تفعيل الزر', cb('bt', id, bid)]]];
  if (b.kind === 'deliver') { rows.push([['نص المحتوى', cb('bc', id, bid)], ['ملفات المحتوى (' + mine.length + ')', cb('bm', id, bid)]]); rows.push([['رابط الاختبار', cb('bg', id, bid)]]); }
  if (b.kind === 'url') rows.push([['تغيير الرابط', cb('bu', id, bid)]]);
  if (['poll', 'vote', 'quiz', 'draw'].includes(b.kind)) rows.push([['إعداد التفاعل', cb('xi', id, bid)]]);
  rows.push([['لون الزر: ' + (COLOR_LABELS[b.style] || COLOR_LABELS['']), cb('cs', id, bid)]]);
  rows.push([['تحريك يسار', cb('bv', id, bid, 'l')], ['تحريك يمين', cb('bv', id, bid, 'r')]], [['تحريك أعلى', cb('bv', id, bid, 'u')], ['تحريك أسفل', cb('bv', id, bid, 'd')]], [['صف مستقل', cb('bv', id, bid, 'n')], ['حذف الزر', cb('bx', id, bid)]]);
  return { text: lines.join('\n'), reply_markup: kb([...rows, ...nav(cb('bl', id), cb('bo', id, bid))]) };
}
function buttonLinkPage({ campaign: c, button: b, link, status }) {
  const lines = ['رابط اختبار الزر «' + trunc(b.label, 24) + '»', ''];
  if (link) lines.push(link, '', status === 'published' ? 'الحملة منشورة: الرابط يعمل لكل المستخدمين.' : 'الحملة غير منشورة: يعمل لك أنت فقط للمعاينة، ولن يعمل لغيرك قبل النشر.', 'عند الضغط يُرسَل المحتوى كما يصل المستخدم.');
  else lines.push('تعذّر تكوين الرابط الآن.');
  return { text: lines.join('\n'), reply_markup: kb(nav(cb('bo', c.id, b.id), cb('bg', c.id, b.id))) };
}
const confirmButtonDeletePage = ({ campaign: c, button: b }) => confirmPage({ text: 'حذف الزر «' + trunc(b.label, 30) + '» مع محتواه وروابطه؟ لا يمكن التراجع. الرسائل المنشورة سابقاً لا تُمسّ لكن روابطه فيها تتوقف.', yes: cb('by', c.id, b.id), back: cb('bo', c.id, b.id), refresh: cb('bx', c.id, b.id) });

module.exports = {
  COLOR_LABELS, PREFIX, PAGE_SIZE, LIB_PAGE_SIZE, LABEL_MAX, FIELDS, KIND_LABELS, BKIND, ST, cb, kb, nav, trunc, fmtSize, fieldState, buttonState, hasContentOf,
  homePage, campaignPage, fieldPage, promptFieldPage, promptNamePage, confirmClearPage, confirmMediaDeletePage, mediaPage, promptMediaPage, libraryPage, mediaLine,
  buttonsPage, buttonKindPage, promptLabelPage, promptUrlPage, promptContentPage, buttonContentPage, buttonPage, buttonLinkPage, confirmButtonDeletePage,
};
