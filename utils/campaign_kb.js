'use strict';
/**
 * utils/campaign_kb.js — تخطيط أزرار المنشور وبناء لوحته (المرحلة 3). نقية بلا اعتماديات.
 *
 * حدود لوحة الأزرار: 8 أزرار في الصف و100 زر إجمالاً. تنبيه صريح: لا ينصّ التوثيق الرسمي لـ Bot API على هذين الرقمين
 * (الموثّق رسمياً: callback_data من 1 إلى 64 بايت)، وهما مأخوذان من مكتبات المجتمع ومن رمز الخطأ REPLY_MARKUP_TOO_LONG.
 * نطبّقهما حارساً متحفّظاً قبل الإرسال حتى لا يُرسَل ما قد يُرفض.
 * لا يمكن تلوين زر منفرد ولا نص متعدد الأسطر داخل الزر، ولا نحاكي ذلك بأزرار وهمية.
 */
const KB_LIMITS = Object.freeze({ PER_ROW: 8, TOTAL: 100 });
const VISIBLE_KINDS = Object.freeze(['deliver', 'url']);          // الأنواع التي تُرسَم كأزرار رابط في هذه المرحلة
const RAW = Symbol.for('taline.raw');                              // علامة تمنع button_mode من إعادة ترتيب الصفوف (معاينة بترتيب حرفي)

const byPos = (a, b) => a.row_idx - b.row_idx || a.col_idx - b.col_idx || a.id - b.id;

/** صفوف مرتّبة: [[زر، زر]، [زر]] حسب (row_idx, col_idx). */
function groupRows(buttons) {
  const rows = []; let last = null;
  for (const b of [...(buttons || [])].sort(byPos)) {
    if (last === null || b.row_idx !== last) { rows.push([]); last = b.row_idx; }
    rows[rows.length - 1].push(b);
  }
  return rows;
}

/** مشكلات حدود اللوحة (للأزرار الظاهرة فقط: المفعّلة من الأنواع المرسومة). */
function checkKeyboardLimits(buttons) {
  const vis = (buttons || []).filter((b) => Number(b.enabled) === 1 && VISIBLE_KINDS.includes(b.kind));
  const problems = [];
  if (vis.length > KB_LIMITS.TOTAL) problems.push('عدد الأزرار الظاهرة ' + vis.length + ' والحد ' + KB_LIMITS.TOTAL + '.');
  for (const row of groupRows(vis)) if (row.length > KB_LIMITS.PER_ROW) problems.push('صف فيه ' + row.length + ' أزرار والحد ' + KB_LIMITS.PER_ROW + ' في الصف.');
  return problems;
}

/**
 * نقل زر باتجاه: l/r (تبديل مع الجار في الصف)، u/d (إلى الصف السابق/التالي في العمود نفسه تقريباً، أو صف جديد في الأطراف)،
 * n (صف مستقل بعد صفه الحالي). تعيد { ok, assignments:[{id,row,col}] لكل الأزرار بعد ضغط الصفوف والأعمدة } أو { ok:false, code }.
 */
function layoutMove(buttons, id, dir) {
  const rows = groupRows(buttons).map((r) => r.map((b) => b.id));
  let r = -1, c = -1;
  rows.forEach((row, i) => { const j = row.indexOf(id); if (j >= 0) { r = i; c = j; } });
  if (r < 0) return { ok: false, code: 'not_found' };
  const row = rows[r];
  const full = (target) => target.length >= KB_LIMITS.PER_ROW;
  if (dir === 'l') { if (c === 0) return { ok: false, code: 'noop' }; [row[c - 1], row[c]] = [row[c], row[c - 1]]; }
  else if (dir === 'r') { if (c === row.length - 1) return { ok: false, code: 'noop' }; [row[c + 1], row[c]] = [row[c], row[c + 1]]; }
  else if (dir === 'u' || dir === 'd') {
    const t = dir === 'u' ? r - 1 : r + 1;
    if (t < 0 || t >= rows.length) {
      if (row.length === 1) return { ok: false, code: 'noop' };
      row.splice(c, 1); rows.splice(dir === 'u' ? 0 : rows.length, 0, [id]);          // صف جديد في الطرف
    } else {
      if (full(rows[t])) return { ok: false, code: 'row_full' };
      row.splice(c, 1); rows[t].splice(Math.min(c, rows[t].length), 0, id);
    }
  } else if (dir === 'n') {
    if (row.length === 1) return { ok: false, code: 'noop' };
    row.splice(c, 1); rows.splice(r + 1, 0, [id]);
  } else return { ok: false, code: 'bad_dir' };
  const assignments = [];
  rows.filter((x) => x.length).forEach((x, i) => x.forEach((bid, j) => assignments.push({ id: bid, row: i, col: j })));
  return { ok: true, assignments };
}

/**
 * لوحة المنشور: زر تسليم → رابط عميق (opts.deepLink(token)) | زر رابط → رابطه. المعطّل والأنواع غير المرسومة لا تظهر.
 * زر تسليم بلا رمز أو بلا رابط عميق يُتخطّى ويُذكر في skipped. الصفوف تُضغط (بلا صف فارغ) مع حفظ الترتيب.
 */
// لون الزر (Bot API 9.4): primary أزرق | success أخضر | danger أحمر. قيمة أخرى تُهمَل فيظهر الزر بنمط التطبيق.
const BUTTON_STYLES = Object.freeze(['primary', 'success', 'danger']);
const styleOf = (b) => (BUTTON_STYLES.includes(b.style) ? { style: b.style } : {});

function buildInlineKeyboard(buttons, opts = {}) {
  const skipped = []; const rows = [];
  for (const row of groupRows(buttons)) {
    const out = [];
    for (const b of row) {
      if (Number(b.enabled) !== 1 || !VISIBLE_KINDS.includes(b.kind)) continue;
      if (b.kind === 'url') { out.push({ text: b.label, url: b.url, ...styleOf(b) }); continue; }
      const token = opts.tokenFor ? opts.tokenFor(b) : null;
      const link = token && opts.deepLink ? opts.deepLink(token) : null;
      if (!link) { skipped.push({ id: b.id, reason: 'no_link' }); continue; }
      out.push({ text: b.label, url: link, ...styleOf(b) });
    }
    if (out.length) rows.push(out);
  }
  return { inline_keyboard: rows, skipped };
}

function markRaw(markup) { Object.defineProperty(markup, RAW, { value: true, enumerable: false }); return markup; }

module.exports = { KB_LIMITS, BUTTON_STYLES, VISIBLE_KINDS, RAW, groupRows, checkKeyboardLimits, layoutMove, buildInlineKeyboard, markRaw };
