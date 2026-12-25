'use strict';
/**
 * utils/campaign_interact_cfg.js — إعداد التفاعلات (المرحلة 7). نقية: بلا قاعدة بيانات ولا تيليجرام.
 *
 * أنواع أزرار التفاعل (kind في campaign_buttons):
 *  - poll : استطلاع تيليجرام الأصلي يُرسَل رسالةً مستقلة بعد المنشور (سؤال + 2..10 خيارات، مجهول أو لا، إجابة واحدة أو أكثر).
 *  - vote : تصويت مخصص بقاعدة بيانات: خيار = زر callback يعرض عدد أصواته. نمط المنع: once (صوت واحد نهائي) | change (صوت واحد قابل للتغيير) | multi (تبديل لكل خيار).
 *  - quiz : سؤال متعدد الخيارات بإجابة صحيحة واحدة. لكل مستخدم إجابة واحدة نهائية؛ لا تُعرض الأعداد، والفائزون يُسحبون من أصحاب الإجابة الصحيحة.
 *  - draw : زر مشاركة في سحب عشوائي؛ يسحب المالك عدد الفائزين بالقرعة بتأكيد صريح.
 * callback_data للجمهور: ci:<buttonId>:<n> حيث n رقم الخيار (0..9)، أو j للمشاركة في السحب (≤ 20 بايت).
 * الإعداد JSON صغير: { q, o:[...], c, m, a, x, w }.
 */
const KINDS = Object.freeze(['poll', 'vote', 'quiz', 'draw']);
const CALLBACK_KINDS = Object.freeze(['vote', 'quiz', 'draw']);        // تُرسَم أزرار callback في لوحة المنشور
const LIM = Object.freeze({ Q: 250, OPT_CB: 40, OPT_POLL: 100, OPTS_CB_MAX: 8, OPTS_POLL_MAX: 10, OPTS_MIN: 2, W_MAX: 20, JSON: 4000 });
const MODES = Object.freeze(['once', 'change', 'multi']);
const MODE_LABEL = Object.freeze({ once: 'صوت واحد نهائي', change: 'صوت واحد قابل للتغيير', multi: 'عدة خيارات (تبديل)' });
const KIND_LABEL = Object.freeze({ poll: 'استطلاع تيليجرام', vote: 'تصويت', quiz: 'مسابقة (سؤال بإجابة صحيحة)', draw: 'سحب عشوائي' });
const CB_RE = /^ci:(\d{1,10}):(\d|j)$/;

const isInteractive = (kind) => KINDS.includes(kind);
const isCallbackKind = (kind) => CALLBACK_KINDS.includes(kind);

function defaults(kind) {
  if (kind === 'poll') return { q: '', o: [], a: 1, x: 0 };
  if (kind === 'vote') return { q: '', o: [], m: 'once' };
  if (kind === 'quiz') return { q: '', o: [], c: -1, w: 1 };
  if (kind === 'draw') return { q: '', w: 1 };
  return {};
}
const cleanQ = (s, max) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** تحويل نص JSON المخزّن إلى إعداد مطبَّع (لا يرمي أبداً؛ المدخل التالف يعطي الافتراضي). */
function parse(kind, raw) {
  if (!isInteractive(kind)) return {};
  const d = defaults(kind); let j = {};
  try { j = typeof raw === 'string' && raw ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw : {}); } catch (_) { j = {}; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) j = {};
  const cfg = { ...d };
  cfg.q = cleanQ(j.q, LIM.Q);
  if (typeof j.qh === 'string' && j.qh && j.qh.length <= 3000 && require('./campaign_text').validateHtml(j.qh).ok) cfg.qh = j.qh;
  if ('o' in d) {
    const max = kind === 'poll' ? LIM.OPTS_POLL_MAX : LIM.OPTS_CB_MAX; const optMax = kind === 'poll' ? LIM.OPT_POLL : LIM.OPT_CB;
    cfg.o = (Array.isArray(j.o) ? j.o : []).map((x) => clean(x, optMax)).filter(Boolean).slice(0, max);
  }
  if (kind === 'poll') { cfg.a = j.a === 0 || j.a === '0' ? 0 : 1; cfg.x = j.x === 1 || j.x === '1' ? 1 : 0; }
  if ((kind === 'vote' || kind === 'quiz') && Number.isInteger(j.r) && j.r >= 2 && j.r <= 4) cfg.r = j.r;
  if (kind === 'quiz' && j.series === true) cfg.series = true;
  if (kind === 'vote') cfg.m = MODES.includes(j.m) ? j.m : 'once';
  if (kind === 'quiz') cfg.c = Number.isInteger(j.c) && j.c >= 0 && j.c < (cfg.o || []).length ? j.c : -1;
  if (kind === 'quiz' || kind === 'draw') { const w = Number(j.w); cfg.w = Number.isInteger(w) && w >= 1 && w <= LIM.W_MAX ? w : 1; }
  return cfg;
}
const serialize = (kind, cfg) => JSON.stringify(parse(kind, cfg));

/** مشكلات الإعداد (قائمة عربية). فارغة = جاهز للنشر. label لاسم الزر في الرسالة. */
function problems(kind, cfg, label) {
  const p = []; const nm = '«' + (label || kind) + '»';
  if (!isInteractive(kind)) return p;
  if (!cfg) return ['الزر ' + nm + ': لم يتم إعداد التفاعل.'];
  if (kind === 'quiz' && cfg.series) return p;
  if (kind === 'poll' && !cfg.q) p.push('الزر ' + nm + ': سؤال الاستطلاع مطلوب.');
  if ('o' in cfg) {
    const max = kind === 'poll' ? LIM.OPTS_POLL_MAX : LIM.OPTS_CB_MAX;
    if (cfg.o.length < LIM.OPTS_MIN) p.push('الزر ' + nm + ': يلزم ' + LIM.OPTS_MIN + ' خيارات على الأقل.');
    if (cfg.o.length > max) p.push('الزر ' + nm + ': الحد الأقصى ' + max + ' خيارات.');
  }
  if (kind === 'quiz' && (cfg.c < 0 || cfg.c >= (cfg.o || []).length)) p.push('الزر ' + nm + ': حدّد الإجابة الصحيحة.');
  return p;
}

/** أزرار callback لزر تفاعلي مع أعداد (counts: { byOpt:[], entries:n }). تعيد صفوفاً (كل خيار صف). */
function keyboardRows(button, cfg, counts) {
  const rows = baseRows(button, cfg, counts); const per = (cfg && cfg.r) || 1;
  if (per < 2) return rows;
  const flat = rows.flat(), res = [];
  for (let i = 0; i < flat.length; i += per) res.push(flat.slice(i, i + per));
  return res;
}
function baseRows(button, cfg, counts) {
  const style = ['primary', 'success', 'danger'].includes(button.style) ? { style: button.style } : {};
  const c = counts || { byOpt: [], entries: 0 };
  if (button.kind === 'draw') return [[{ text: clean(button.label, 30) + ' (' + (c.entries || 0) + ')', callback_data: 'ci:' + button.id + ':j', ...style }]];
  if (button.kind === 'vote') return cfg.o.map((t, i) => [{ text: t + ' (' + ((c.byOpt && c.byOpt[i]) || 0) + ')', callback_data: 'ci:' + button.id + ':' + i, ...style }]);
  if (button.kind === 'quiz' && cfg.series) return [[{ text: clean(button.label, 30), callback_data: 'ci:' + button.id + ':j', ...style }]];
  if (button.kind === 'quiz') return cfg.o.map((t, i) => [{ text: t, callback_data: 'ci:' + button.id + ':' + i, ...style }]);
  return [];
}

/** خطوة استطلاع تيليجرام لزر poll. */
function pollStep(button, cfg) {
  return { role: 'poll', method: 'sendPoll', body: 'poll', buttonId: button.id, poll: { question: cfg.q.replace(/\s+/g, ' '), options: cfg.o.slice(), is_anonymous: cfg.a === 1, allows_multiple_answers: cfg.x === 1 } };
}

/** تحليل callback الجمهور: { buttonId, opt } أو null. opt: عدد 0..9 أو 'j'. */
function parseCallback(data) {
  const m = CB_RE.exec(String(data || '')); if (!m) return null;
  const buttonId = Number(m[1]); if (!Number.isSafeInteger(buttonId) || buttonId < 1 || buttonId > 2147483647) return null;
  return { buttonId, opt: m[2] === 'j' ? 'j' : Number(m[2]) };
}

/** يعيد بناء لوحة رسالة قائمة بأعداد جديدة: يغيّر نصوص أزرار ci:<id>:* فقط ويحفظ غيرها كما هي. */
function refreshMarkup(markup, button, cfg, counts) {
  if (!markup || !Array.isArray(markup.inline_keyboard)) return null;
  const labels = new Map(); for (const row of keyboardRows(button, cfg, counts)) for (const b of row) labels.set(b.callback_data, b.text);
  let changed = false;
  const rows = markup.inline_keyboard.map((row) => row.map((b) => {
    if (b && labels.has(b.callback_data) && b.text !== labels.get(b.callback_data)) { changed = true; return { ...b, text: labels.get(b.callback_data) }; }
    return b;
  }));
  return changed ? { inline_keyboard: rows } : null;
}

module.exports = { KINDS, CALLBACK_KINDS, LIM, MODES, MODE_LABEL, KIND_LABEL, isInteractive, isCallbackKind, defaults, parse, serialize, clean, cleanQ, problems, keyboardRows, pollStep, parseCallback, refreshMarkup };
