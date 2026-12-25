'use strict';
/**
 * utils/campaign_publish_plan.js — خطة نشر الحملة (المرحلة 5). نقية: بلا قاعدة بيانات ولا تيليجرام.
 *
 * تبني من (حملة، أزرار، وسائط، وجهة) قائمة خطوات إرسال مرتبة. الخطة نفسها تُستعمل للمعاينة (في محادثة المالك)
 * وللنشر الفعلي، فلا تختلف المعاينة عن المنشور إلا في روابط الأزرار (رمز الوجهة).
 *
 * قيود تيليجرام التي تقوم عليها الخطة (الرسمية: sendMediaGroup من 2 إلى 10 عناصر، والمستندات والصوت لا تُجمَّع إلا مع نوعها؛
 * النص 1-4096 والتعليق 0-1024 حرفاً بعد تحليل الكيانات). غير موثّق رسمياً بوضوح في ما قرأته: لوحة الأزرار على ألبوم؛
 * جدول معاملات sendMediaGroup الرسمي لا يتضمن reply_markup، لذا لا تُرفَق لوحة بألبوم أبداً:
 *   - بلا وسائط:        رسالة نصية + لوحة.
 *   - وسيط واحد:        الوسيط بتعليقه + اللوحة على الرسالة نفسها.
 *   - وسائط متعددة:     ألبوم/ألبومات، ثم (إن وُجدت أزرار) رسالة نصية مستقلة تحمل نص المنشور واللوحة؛
 *                       وبلا أزرار يحمل التعليق أول ألبوم.
 *   - «نص بعد الأزرار»: رسالة مستقلة أخيرة (كما في معاينة المرحلة 2).
 */
const T = require('./campaign_text');
const K = require('./campaign_kb');
const D = require('./campaign_dest');
const IX = require('./campaign_interact_cfg');

// تصنيف الوسيط إلى (إعداد الوجهة، صلاحية البوت). animation يُعامَل فيديو (غير موثّق: صلاحية الإرسال المفصّلة للـGIF).
const MEDIA_REQ = Object.freeze({
  photo: { setting: 'allow_photo', perm: 'photo', label: 'الصور' },
  video: { setting: 'allow_video', perm: 'video', label: 'الفيديو' },
  animation: { setting: 'allow_video', perm: 'video', label: 'الفيديو' },
  document: { setting: 'allow_file', perm: 'file', label: 'الملفات' },
  audio: { setting: 'allow_file', perm: 'audio', label: 'الملفات الصوتية' },
});
const TEXT_REQ = Object.freeze({ setting: 'allow_text', perm: 'text', label: 'النص' });
const IX_CB_REQ = Object.freeze({ setting: 'allow_interactive', perm: 'text', label: 'التفاعلي' });
const IX_POLL_REQ = Object.freeze({ setting: 'allow_interactive', perm: 'poll', label: 'الاستطلاعات' });
const ROW_CAP = Object.freeze({ MIN: D.KB_PER_ROW.MIN, MAX: D.KB_PER_ROW.MAX });

const isPostMedia = (m) => m && (m.button_id === null || m.button_id === undefined);
const postMedia = (media) => [...(media || [])].filter(isPostMedia).sort((a, b) => a.position - b.position || a.id - b.id);
const visibleButtons = (buttons) => (buttons || []).filter((b) => Number(b.enabled) === 1 && (K.VISIBLE_KINDS.includes(b.kind) || IX.isCallbackKind(b.kind)));
const interactiveButtons = (buttons) => (buttons || []).filter((b) => Number(b.enabled) === 1 && IX.isInteractive(b.kind));

/** شكل المنشور: text | single | album. */
function layoutOf(media) { const n = postMedia(media).length; return n === 0 ? 'text' : n === 1 ? 'single' : 'album'; }

/** ما تحتاجه الوجهة لقبول هذا المنشور: قائمة متطلبات فريدة {setting, perm, label}. */
function requirements({ campaign, buttons, media }) {
  const m = postMedia(media); const layout = layoutOf(media); const reqs = new Map();
  const add = (r) => reqs.set(r.setting + ':' + r.perm, r);
  for (const x of m) { const r = MEDIA_REQ[x.kind]; if (r) add(r); }
  const hasKb = visibleButtons(buttons).length > 0; const after = T.composePost(campaign).afterText;
  if (layout === 'text' || (layout === 'album' && hasKb) || after) add(TEXT_REQ);
  const ixb = interactiveButtons(buttons);
  if (ixb.some((b) => IX.isCallbackKind(b.kind))) add(IX_CB_REQ);
  if (ixb.some((b) => b.kind === 'poll')) add(IX_POLL_REQ);
  return [...reqs.values()];
}

/** مشكلات خاصة بالنشر (إضافة إلى جاهزية الحملة): تُعاد قائمة عربية فارغة = لا مشكلات. */
function compose(campaign, buttons) {
  const c = T.composePost(campaign);
  const qs = interactiveButtons(buttons).filter((b) => b.kind !== 'poll' && b.cfg && b.cfg.q).map((b) => { if (b.cfg.qh) return b.cfg.qh; const q = String(b.cfg.q); const e = q.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); return q.includes('\n') && /[{};]/.test(q) ? '<pre>' + e + '</pre>' : e; });
  return { text: [c.text, ...qs].filter(Boolean).join('\n\n'), afterText: c.afterText };
}
function planProblems({ campaign, buttons, media }) {
  const problems = [];
  const layout = layoutOf(media); const hasKb = visibleButtons(buttons).length > 0;
  const { text } = compose(campaign, buttons);
  if (!text && layout === 'text' && hasKb) problems.push('اكتب سؤال الزر أو نص المنشور.');
  if (layout === 'album' && hasKb && !text) problems.push('منشور بوسائط متعددة وأزرار يحتاج نصاً؛ الأزرار تُرسل مع رسالة نصية مستقلة بعد الألبوم.');
  if (layout === 'album' && hasKb && text && T.visibleLength(text) > T.TG_LIMITS.TEXT) problems.push('نص المنشور أطول من ' + T.TG_LIMITS.TEXT + ' حرفاً.');
  if (layout !== 'text' && !(layout === 'album' && hasKb) && text && T.visibleLength(text) > T.TG_LIMITS.CAPTION) problems.push('نص المنشور أطول من حد تعليق الوسيط (' + T.TG_LIMITS.CAPTION + ' حرفاً).');
  if (layout === 'text' && text && T.visibleLength(text) > T.TG_LIMITS.TEXT) problems.push('نص المنشور أطول من ' + T.TG_LIMITS.TEXT + ' حرفاً.');
  for (const b of interactiveButtons(buttons)) problems.push(...IX.problems(b.kind, b.cfg, b.label));
  const cbTotal = visibleButtons(buttons).reduce((n, b) => n + (IX.isCallbackKind(b.kind) && b.cfg && b.cfg.o ? b.cfg.o.length : 1), 0);
  if (cbTotal > K.KB_LIMITS.TOTAL) problems.push('عدد أزرار المنشور (' + cbTotal + ') أكبر من الحد ' + K.KB_LIMITS.TOTAL + '.');
  return problems;
}

/** أسباب منع الوجهة (قائمة عربية). perms: صلاحيات البوت (مخزّنة أو حيّة). فارغة = تقبل المنشور. */
function destBlockers(dest, reqs, perms) {
  const out = [];
  if (!dest) return ['الوجهة غير موجودة.'];
  if (Number(dest.enabled) !== 1) out.push('الوجهة معطلة.');
  if (!D.ACTIVE.includes(dest.bot_status)) out.push(dest.bot_status === 'kicked' ? 'البوت محظور من الوجهة.' : 'البوت غير متصل بالوجهة.');
  else if (Number(dest.can_publish) !== 1 || !dest.checked_at) out.push(dest.checked_at ? 'لا توجد صلاحية نشر.' : 'لم يتم الإعداد: لم تُفحص الصلاحيات بعد.');
  const p = perms && typeof perms === 'object' ? perms : D.parsePerms(dest.perms);
  for (const r of reqs || []) {
    if (Number(dest[r.setting]) !== 1) out.push('إعدادات الوجهة تمنع: ' + r.label + '.');
    else if (p[r.perm] !== true) out.push('لا توجد صلاحية للبوت على: ' + r.label + '.');
  }
  return out;
}

/** تقسيم الصفوف بحيث لا يزيد عدد أزرار الصف على perRow مع حفظ الترتيب. */
function splitRows(rows, perRow) {
  const n = Number.isInteger(perRow) && perRow >= ROW_CAP.MIN && perRow <= ROW_CAP.MAX ? perRow : D.KB_PER_ROW.DEFAULT;
  const out = [];
  for (const row of rows) for (let i = 0; i < row.length; i += n) out.push(row.slice(i, i + n));
  return out;
}

/** لوحة المنشور لوجهة: أزرار التسليم تصير روابط عميقة (tokenFor) والروابط كما هي؛ مقسومة بحسب أزرار الصف. */
function buildKeyboard(buttons, opts = {}) {
  const hasIx = (buttons || []).some((b) => Number(b.enabled) === 1 && IX.isCallbackKind(b.kind));
  if (!hasIx) {
    const base = K.buildInlineKeyboard(buttons, { tokenFor: opts.tokenFor, deepLink: opts.deepLink });
    return { inline_keyboard: splitRows(base.inline_keyboard, opts.perRow), skipped: base.skipped };
  }
  // مع أزرار تفاعل (تصويت/مسابقة/سحب): تُبنى الصفوف بحسب row_idx، وأزرار الروابط والتسليم كما هي، وكل خيار تفاعل صف مستقل.
  const skipped = []; const groups = new Map();
  for (const b of buttons || []) { if (!groups.has(b.row_idx)) groups.set(b.row_idx, { plain: [], ix: [] }); groups.get(b.row_idx)[IX.isCallbackKind(b.kind) ? 'ix' : 'plain'].push(b); }
  const rows = [];
  for (const r of [...groups.keys()].sort((a, b) => a - b)) {
    const g = groups.get(r); const base = K.buildInlineKeyboard(g.plain, { tokenFor: opts.tokenFor, deepLink: opts.deepLink });
    rows.push(...base.inline_keyboard); skipped.push(...base.skipped);
    for (const b of g.ix.sort((x, y) => x.col_idx - y.col_idx)) {
      if (Number(b.enabled) !== 1) continue;
      if (!b.cfg || IX.problems(b.kind, b.cfg, b.label).length) { skipped.push({ id: b.id, reason: 'bad_cfg' }); continue; }
      rows.push(...IX.keyboardRows(b, b.cfg, opts.counts && opts.counts.get(b.id)));
    }
  }
  return { inline_keyboard: splitRows(rows, opts.perRow), skipped };
}

/**
 * خطة الإرسال. tokenFor(button) → رمز، deepLink(token) → رابط. التسمية role لكل خطوة: album | main | keyboard | after
 * والخطوة: { role, method, body: 'text'|'media', text|fileId|caption|media, markup }.
 * تعيد { steps, skipped, problems, layout }. وجود problems أو skipped يعني أن النشر لا يجوز.
 */
function buildPlan({ campaign, buttons, media, tokenFor, deepLink, perRow, planDelivery, counts }) {
  const pd = planDelivery || require('../handlers/campaign_delivery').planDelivery;
  const m = postMedia(media); const layout = layoutOf(media);
  const { text, afterText } = compose(campaign, buttons);
  const problems = planProblems({ campaign, buttons, media });
  const kbd = buildKeyboard(buttons, { tokenFor, deepLink, perRow, counts });
  const markup = kbd.inline_keyboard.length ? { inline_keyboard: kbd.inline_keyboard } : null;
  const steps = [];
  const withMarkup = markup ? { markup } : {};
  if (layout === 'text') {
    if (text) steps.push({ role: 'main', method: 'sendMessage', body: 'text', text, ...withMarkup });
  } else if (layout === 'single') {
    const f = pd({ contentText: text, media: m })[0];
    if (f) steps.push({ role: 'main', body: 'media', ...f, ...withMarkup });
  } else {
    const album = pd({ contentText: markup ? '' : text, media: m });
    for (const s of album) steps.push({ role: 'album', body: 'media', ...s });
    if (markup && text) steps.push({ role: 'keyboard', method: 'sendMessage', body: 'text', text, markup });
  }
  for (const b of interactiveButtons(buttons)) if (b.kind === 'poll' && b.cfg && !IX.problems('poll', b.cfg, b.label).length) steps.push(IX.pollStep(b, b.cfg));
  if (afterText) steps.push({ role: 'after', method: 'sendMessage', body: 'text', text: afterText });
  if (!steps.length) problems.push('لا يوجد ما يُنشر.');
  return { steps, skipped: kbd.skipped, problems, layout };
}

module.exports = { MEDIA_REQ, TEXT_REQ, postMedia, visibleButtons, interactiveButtons, layoutOf, requirements, planProblems, destBlockers, splitRows, buildKeyboard, buildPlan };
