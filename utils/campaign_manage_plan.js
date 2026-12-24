'use strict';
/**
 * utils/campaign_manage_plan.js — تخطيط تعديل المنشورات المنشورة وحذفها وتعطيل أزرارها (المرحلة 6). نقية: بلا قاعدة بيانات ولا تيليجرام.
 *
 * قيود تيليجرام التي تقوم عليها (الرسمية: deleteMessage؛ التعديل مفهوم من وصف طرق التعديل):
 *  - لا يُحذف إلا ما أُرسل قبل أقل من 48 ساعة (نترك هامش 5 دقائق ولا نحاول ما تجاوز الهامش).
 *  - تعديل رسالة نصية = editMessageText، وتعديل تعليق وسيط = editMessageCaption، ولا يمكن تحويل نص إلى وسيط ولا العكس.
 *  - إن لم يُمرَّر reply_markup عند تعديل النص أو التعليق زالت لوحة الأزرار؛ لذلك تُمرَّر دائماً.
 *  - هذه المرحلة تعدّل النص والتعليق ولوحة الأزرار فقط، ولا تستبدل ملف الوسيط نفسه.
 *  - الألبوم لا يحمل لوحة أزرار (جدول sendMediaGroup الرسمي بلا reply_markup)، وتعليقه على أول عنصر فقط.
 */
const EMPTY_MARKUP = Object.freeze({ inline_keyboard: [] });
const DELETE_WINDOW_MS = 48 * 3600 * 1000 - 5 * 60 * 1000;

/** الرسائل المتوقعة من خطة نشر: قائمة {role, body, step, index} بترتيب الإرسال نفسه. */
function expectedMessages(steps) {
  const out = [];
  for (const s of steps || []) {
    if (s.role === 'poll') continue;                    // الاستطلاعات رسائل مستقلة لها جدولها (campaign_poll_messages) ولا تُعدَّل
    if (s.method === 'sendMediaGroup') s.media.forEach((m, i) => out.push({ role: 'album', body: 'media', step: s, index: i }));
    else out.push({ role: s.role, body: s.body, step: s, index: 0 });
  }
  return out;
}

/** مطابقة رسائل المنشور المخزّنة (بترتيب id) مع خطة الحملة الحالية. */
function matchPost(messages, steps) {
  const msgs = messages || [];
  if (!msgs.length) return { ok: false, reason: 'لا توجد رسائل مسجّلة لهذا المنشور.' };
  if (msgs.some((m) => Number(m.is_deleted) === 1)) return { ok: false, reason: 'بعض رسائل المنشور محذوفة.' };
  const exp = expectedMessages(steps);
  if (exp.length !== msgs.length) return { ok: false, reason: 'تغيّر شكل المنشور: كان ' + msgs.length + ' رسالة وصار ' + exp.length + '. لا يمكن التعديل؛ أعد النشر.' };
  for (let i = 0; i < exp.length; i++) {
    if (exp[i].role !== msgs[i].role || exp[i].body !== msgs[i].body_kind) return { ok: false, reason: 'تغيّر شكل المنشور (نص/وسائط/أزرار). لا يمكن تحويل نص إلى وسيط ولا العكس بالتعديل؛ أعد النشر.' };
  }
  return { ok: true, pairs: exp.map((e, i) => ({ msg: msgs[i], exp: e })) };
}

/** عمليات تعديل المحتوى: نص/تعليق + لوحة. disabled = أزرار المنشور معطّلة (تبقى معطّلة بعد التعديل). */
function editOps(pairs, { disabled = false } = {}) {
  const ops = [];
  for (const { msg, exp } of pairs) {
    const s = exp.step; const markup = disabled ? EMPTY_MARKUP : (s.markup || undefined);
    const id = Number(msg.message_id);
    if (exp.body === 'text') ops.push({ op: 'text', messageId: id, text: s.text, markup });
    else if (exp.role === 'album') { if (exp.index === 0) ops.push({ op: 'caption', messageId: id, caption: (s.media[0] && s.media[0].caption) || '', markup: undefined }); }
    else ops.push({ op: 'caption', messageId: id, caption: s.caption || '', markup });
  }
  return ops;
}

/** عمليات تعطيل/تفعيل الأزرار فقط (لا تلمس النص). تفعيل يحتاج خطة مطابقة؛ تعطيل يكفيه الأدوار المخزّنة. */
function disableOps(messages) {
  return (messages || []).filter((m) => Number(m.is_deleted) !== 1 && (m.role === 'main' || m.role === 'keyboard'))
    .map((m) => ({ op: 'markup', messageId: Number(m.message_id), markup: EMPTY_MARKUP }));
}
function enableOps(pairs) {
  return pairs.filter(({ exp }) => exp.step.markup && (exp.role === 'main' || exp.role === 'keyboard'))
    .map(({ msg, exp }) => ({ op: 'markup', messageId: Number(msg.message_id), markup: exp.step.markup }));
}

/** ما يمكن حذفه الآن: todo (ضمن مهلة 48 ساعة)، tooOld (تجاوزها)، done (محذوفة سابقاً). */
function deleteEligibility(messages, nowMs) {
  const todo = [], tooOld = [], done = [];
  for (const m of messages || []) {
    const id = Number(m.message_id);
    if (Number(m.is_deleted) === 1) { done.push(id); continue; }
    const t = new Date(m.created_at).getTime();
    if (!Number.isFinite(t) || nowMs - t > DELETE_WINDOW_MS) tooOld.push(id); else todo.push(id);
  }
  return { todo, tooOld, done };
}

module.exports = { EMPTY_MARKUP, DELETE_WINDOW_MS, expectedMessages, matchPost, editOps, disableOps, enableOps, deleteEligibility };
