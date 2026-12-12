'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  utils/campaign_text.js — نصوص منشورات الحملات (المرحلة 2). وحدة نقية بلا اعتماديات.
 * ════════════════════════════════════════════════════════════
 *  يحوّل رسالة المالك (نص + كيانات تيليجرام الأصلية: عريض/مائل/رابط…) إلى HTML صالح لـ parse_mode=HTML،
 *  ويتحقق منه، ويركّب نص المنشور، ويفحص حدود تيليجرام.
 *
 *  مرجع التوثيق الرسمي (core.telegram.org/bots/api، sendMessage + formatting، تم التحقق منه):
 *   - نص الرسالة: 1–4096 حرفاً بعد تحليل الكيانات. الـcaption: 0–1024 بعد التحليل.
 *   - HTML: يجب استبدال < > & غير التابعة لوسم بـ &lt; &gt; &amp;. المسمّى المدعوم من الكيانات: &lt; &gt; &amp; &quot; فقط.
 *   - الكيانات المتداخلة: إن اشتركت في أحرف فأحدها داخل الآخر كلياً؛ عريض/مائل/تحته خط/يتوسطه خط/مخفي
 *     تحتمل غيرها عدا pre وcode؛ blockquote لا يتداخل؛ لغة pre تُحدَّد بـ code متداخل داخله.
 *   - لم أتحقق من طريقة عدّ الحروف (UTF-16 أم نقاط ترميز)؛ لذا العدّ هنا بوحدات UTF-16 (متحفّظ: ≥ نقاط الترميز).
 * ════════════════════════════════════════════════════════════
 */

const TG_LIMITS = Object.freeze({ TEXT: 4096, CAPTION: 1024 });

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => escapeHtml(s).replace(/"/g, '&quot;');

// رابط مسموح داخل نص المنشور: http/https (بمضيف) أو tg://. غير ذلك يُسقَط الرابط ويبقى النص.
function safeHref(url) {
  if (typeof url !== 'string') return null;
  const u = url.replace(/\u0000/g, '').trim();
  if (!u || u.length > 2048 || /\s/.test(u)) return null;
  if (/^tg:\/\/[^\s]+$/i.test(u)) return u;
  if (/^https?:\/\//i.test(u)) { try { return new URL(u).hostname ? u : null; } catch (_) { return null; } }
  return null;
}

const SIMPLE_TAG = { bold: 'b', italic: 'i', underline: 'u', strikethrough: 's', spoiler: 'tg-spoiler', code: 'code' };
const LANG_RE = /^[A-Za-z0-9_+#.-]{1,30}$/;

// الوسوم التي لا تحتمل code/pre بداخلها (التوثيق: عريض/مائل/… «يحتمل غيره عدا pre وcode»)، وكذلك الرابط.
const STYLE_TAGS = ['b', 'i', 'u', 's', 'tg-spoiler', 'a'];

function openClose(e, anc) {
  const t = e.type;
  const literal = t === 'pre' || t === 'code';
  if (literal && anc.some((x) => STYLE_TAGS.includes(x))) return null;   // لا code/pre داخل تنسيق آخر: يبقى نصاً
  if (SIMPLE_TAG[t]) return ['<' + SIMPLE_TAG[t] + '>', '</' + SIMPLE_TAG[t] + '>', SIMPLE_TAG[t]];
  if (t === 'pre') {
    return e.language && LANG_RE.test(e.language)
      ? ['<pre><code class="language-' + e.language + '">', '</code></pre>', 'pre']
      : ['<pre>', '</pre>', 'pre'];
  }
  if (t === 'text_link' || t === 'text_mention') {
    if (anc.includes('a')) return null;                                   // لا رابط داخل رابط
    if (t === 'text_link') { const h = safeHref(e.url); return h ? ['<a href="' + escapeAttr(h) + '">', '</a>', 'a'] : null; }
    const id = e.user && Number.isSafeInteger(e.user.id) && e.user.id > 0 ? e.user.id : null;
    return id ? ['<a href="tg://user?id=' + id + '">', '</a>', 'a'] : null;
  }
  if (t === 'blockquote' || t === 'expandable_blockquote') {
    if (anc.includes('blockquote')) return null;                          // blockquote لا يتداخل
    return t === 'blockquote' ? ['<blockquote>', '</blockquote>', 'blockquote'] : ['<blockquote expandable>', '</blockquote>', 'blockquote'];
  }
  return null; // mention/hashtag/url/email/… تبقى نصاً عادياً (يتعرّف عليها العميل تلقائياً)
}

/** نص + كيانات رسالة تيليجرام → HTML صالح. الإزاحات بوحدات UTF-16 كما في Bot API (وهي نفس فهرسة JS). */
function entitiesToHtml(text, entities) {
  const src = typeof text === 'string' ? text.replace(/\u0000/g, '') : '';
  const ents = (Array.isArray(entities) ? entities : [])
    .filter((e) => e && Number.isInteger(e.offset) && Number.isInteger(e.length) && e.length > 0 && e.offset >= 0 && e.offset < src.length)
    .map((e) => ({ ...e, length: Math.min(e.length, src.length - e.offset) }))
    .sort((a, b) => a.offset - b.offset || b.length - a.length);
  function render(start, end, list, anc) {
    let out = '', pos = start, i = 0;
    while (i < list.length) {
      const e = list[i];
      if (e.offset < pos) { i++; continue; }                       // تقاطع جزئي مع كيان سابق: يُسقَط
      out += escapeHtml(src.slice(pos, e.offset));
      const eEnd = Math.min(e.offset + e.length, end);
      let j = i + 1; const kids = [];
      while (j < list.length && list[j].offset < eEnd) { kids.push(list[j]); j++; }
      const oc = openClose(e, anc);
      const literal = oc && (e.type === 'pre' || e.type === 'code');
      const inner = literal ? escapeHtml(src.slice(e.offset, eEnd)) : render(e.offset, eEnd, kids, oc ? anc.concat(oc[2]) : anc);
      out += oc ? oc[0] + inner + oc[1] : inner;
      pos = eEnd; i = j;
    }
    return out + escapeHtml(src.slice(pos, end));
  }
  return render(0, src.length, ents, []);
}

const ALLOWED = new Set(['b', 'i', 'u', 's', 'tg-spoiler', 'code', 'pre', 'a', 'blockquote']);
const ENTITY_OK = /^&(?:lt|gt|amp|quot|#\d{1,7}|#x[0-9A-Fa-f]{1,6});/;

/** يتحقق أن HTML يطابق ما يقبله Bot API: وسوم مدعومة، إغلاق متوازن، هروب صحيح، قواعد pre/code/blockquote. */
function validateHtml(html) {
  if (typeof html !== 'string') return { ok: false, error: 'ليس نصاً' };
  const stack = []; let i = 0;
  while (i < html.length) {
    const ch = html[i];
    if (ch === '<') {
      const m = html.slice(i).match(/^<(\/?)([a-z-]+)((?:\s+[a-z]+(?:="[^"<>]*")?)*)\s*>/);
      if (!m || !ALLOWED.has(m[2])) return { ok: false, error: 'وسم غير مدعوم أو مشوّه عند ' + i };
      const [whole, close, tag, attrs] = m;
      if (close) {
        if (attrs.trim()) return { ok: false, error: 'وسم إغلاق بخصائص' };
        if (stack.pop() !== tag) return { ok: false, error: 'إغلاق غير متوازن: ' + tag };
      } else {
        const top = stack[stack.length - 1];
        if (top === 'code' || (top === 'pre' && tag !== 'code')) return { ok: false, error: 'لا وسوم داخل code/pre' };
        if (tag === 'blockquote' && stack.includes('blockquote')) return { ok: false, error: 'blockquote لا يتداخل' };
        if (['b', 'i', 'u', 's', 'tg-spoiler', 'a', 'blockquote'].includes(tag) && (stack.includes('pre') || stack.includes('code'))) return { ok: false, error: 'تنسيق داخل code/pre' };
        if ((tag === 'pre' || (tag === 'code' && top !== 'pre')) && stack.some((x) => STYLE_TAGS.includes(x))) return { ok: false, error: 'code/pre داخل تنسيق آخر' };
        if (tag === 'a' && !/^\s+href="[^"]+"$/.test(attrs)) return { ok: false, error: 'الرابط بلا href' };
        if (tag === 'a' && stack.includes('a')) return { ok: false, error: 'رابط داخل رابط' };
        if (tag === 'code' && attrs.trim() && !(top === 'pre' && /^\s+class="language-[A-Za-z0-9_+#.-]{1,30}"$/.test(attrs))) return { ok: false, error: 'خصائص غير مدعومة على code' };
        if (tag === 'blockquote' && attrs.trim() && attrs !== ' expandable') return { ok: false, error: 'خصائص غير مدعومة على blockquote' };
        if (!['a', 'code', 'blockquote'].includes(tag) && attrs.trim()) return { ok: false, error: 'خصائص غير مدعومة على ' + tag };
        stack.push(tag);
      }
      i += whole.length; continue;
    }
    if (ch === '>') return { ok: false, error: '> غير مهروبة عند ' + i };
    if (ch === '&') { const m = html.slice(i).match(ENTITY_OK); if (!m) return { ok: false, error: '& غير مهروبة عند ' + i }; i += m[0].length; continue; }
    i++;
  }
  return stack.length ? { ok: false, error: 'وسم غير مغلق: ' + stack[stack.length - 1] } : { ok: true };
}

const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"' };
/** HTML → النص الظاهر فعلاً (بلا وسوم، مع فك الكيانات). */
function htmlToVisible(html) {
  return String(html == null ? '' : html).replace(/<[^>]*>/g, '').replace(/&(lt|gt|amp|quot);|&#(\d{1,7});|&#x([0-9A-Fa-f]{1,6});/g, (_, n, d, h) => {
    if (n) return NAMED[n];
    const cp = d ? parseInt(d, 10) : parseInt(h, 16);
    try { return String.fromCodePoint(cp); } catch (_e) { return ''; }
  });
}
const visibleLength = (html) => htmlToVisible(html).length;

function excerpt(html, max = 200) {
  const v = htmlToVisible(html).replace(/\s+/g, ' ').trim();
  return Array.from(v).length > max ? Array.from(v).slice(0, max).join('') + '…' : v;
}

function titleHtml(title) {
  const t = String(title || '').trim();
  if (!t) return '';
  return /<(?:pre|code|b|strong)[\s>]/i.test(t) ? t : '<b>' + t + '</b>'; // العنوان عريض افتراضياً ما لم ينسّقه المالك بنفسه
}

/**
 * نص المنشور: العنوان ثم النص الرئيسي ثم الوصف ثم «نص قبل الأزرار»، تفصلها سطور فارغة.
 * «نص بعد الأزرار» لا يمكن أن يأتي بعد الأزرار في الرسالة نفسها (لوحة الأزرار تلتصق بأسفل رسالتها دائماً)،
 * لذا يُرسَل كرسالة تالية مستقلة (afterText).
 */
function composePost(c) {
  const x = c || {};
  const main = [titleHtml(x.title), x.body, x.description, x.text_before_buttons].map((s) => String(s || '').trim()).filter(Boolean).join('\n\n');
  const after = String(x.text_after_buttons || '').trim();
  return { text: main, afterText: after };
}

/** حدود تيليجرام: الرسالة النصية 4096، والـcaption 1024 (عند وجود وسيط للمنشور). يعيد قائمة مشكلات بالعربية. */
function checkPostLimits({ campaign, hasMedia }) {
  const { text, afterText } = composePost(campaign);
  const problems = []; const len = visibleLength(text);
  const limit = hasMedia ? TG_LIMITS.CAPTION : TG_LIMITS.TEXT;
  if (len > limit) problems.push('نص المنشور ' + len + ' حرفاً وحدّ ' + (hasMedia ? 'تعليق الوسيط' : 'الرسالة') + ' هو ' + limit + '. اختصر ' + (len - limit) + ' حرفاً.');
  if (afterText && visibleLength(afterText) > TG_LIMITS.TEXT) problems.push('نص بعد الأزرار أطول من ' + TG_LIMITS.TEXT + ' حرفاً.');
  return { problems, length: len, limit, afterLength: afterText ? visibleLength(afterText) : 0 };
}

module.exports = {
  TG_LIMITS, escapeHtml, escapeAttr, safeHref, entitiesToHtml, validateHtml, htmlToVisible, visibleLength, excerpt, titleHtml, composePost, checkPostLimits,
};
