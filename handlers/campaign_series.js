'use strict';
// مسابقة بعدة أسئلة: لكل مستخدم رسالة في خاصه تتعدل من سؤال إلى الذي يليه، ومشاركة واحدة.
const logger = require('../utils/logger');
const T = require('../utils/campaign_text');
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const MAX_Q = 30;
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS campaign_series_questions (id SERIAL PRIMARY KEY, button_id INTEGER NOT NULL REFERENCES campaign_buttons(id) ON DELETE CASCADE, html TEXT NOT NULL, opts TEXT NOT NULL, correct INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS campaign_series_progress (target_id INTEGER NOT NULL REFERENCES campaign_publish_targets(id) ON DELETE CASCADE, button_id INTEGER NOT NULL REFERENCES campaign_buttons(id) ON DELETE CASCADE, user_id BIGINT NOT NULL, name TEXT NOT NULL, pos INTEGER NOT NULL DEFAULT 0, score INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (target_id, button_id, user_id))',
];

// السؤال ثم سطر --- ثم خيار في كل سطر، و * قبل الصحيح.
function parseQuestion(text, entities) {
  const m = /^[ \t]*---[ \t]*$/m.exec(String(text || ''));
  if (!m) return { error: 'ينقص سطر --- بين السؤال والخيارات.' };
  const head = text.slice(0, m.index).replace(/\s+$/, '');
  const html = T.entitiesToHtml(head, (entities || []).filter((e) => e.offset < head.length).map((e) => ({ ...e, length: Math.min(e.length, head.length - e.offset) }))).trim();
  const lines = text.slice(m.index + m[0].length).split('\n').map((l) => l.trim()).filter(Boolean);
  const correct = lines.map((l, i) => (l.startsWith('*') ? i : -1)).filter((i) => i >= 0);
  const opts = lines.map((l) => l.replace(/^\*\s*/, ''));
  if (!html || html.length > 3000) return { error: 'نص السؤال فارغ أو طويل جدا.' };
  if (opts.length < 2 || opts.length > 6 || opts.some((o) => !o || o.length > 40)) return { error: 'اكتب من 2 إلى 6 خيارات، كل خيار حتى 40 حرفا.' };
  if (correct.length !== 1) return { error: 'ضع * قبل خيار صحيح واحد فقط.' };
  return { html, opts, correct: correct[0] };
}

// عدة أسئلة في رسالة واحدة: سطر فارغ بين خيارات سؤال ونص السؤال الذي بعده.
function parseMany(text, entities) {
  const lines = String(text || '').split('\n'); const at = []; let off = 0;
  for (const l of lines) { at.push(off); off += l.length + 1; }
  at.push(off);
  const seps = lines.map((l, i) => (l.trim() === '---' ? i : -1)).filter((i) => i >= 0);
  if (!seps.length) return { error: 'ينقص سطر --- بين السؤال والخيارات.' };
  const list = []; let from = 0;
  for (let k = 0; k < seps.length; k++) {
    let end = lines.length;
    if (k < seps.length - 1) {
      end = seps[k] + 1;
      while (end < seps[k + 1] && !lines[end].trim()) end++;
      while (end < seps[k + 1] && lines[end].trim()) end++;
      if (end >= seps[k + 1]) return { error: 'السؤال ' + (k + 1) + ': اترك سطرا فارغا بعد خياراته.' };
    }
    const raw = text.slice(at[from], at[end]);
    const start = at[from] + (raw.length - raw.replace(/^\s+/, '').length);
    const chunk = text.slice(start, at[end]);
    const ents = (entities || []).map((e) => { const a = Math.max(e.offset - start, 0); return { ...e, offset: a, length: Math.min(e.offset + e.length - start, chunk.length) - a }; }).filter((e) => e.length > 0);
    const r = parseQuestion(chunk, ents);
    if (r.error) return { error: 'السؤال ' + (k + 1) + ': ' + r.error };
    list.push(r); from = end;
  }
  return { list };
}

function createSeries(deps = {}) {
  const db = () => deps.db || require('../database/db');
  const cdb = () => deps.cdb || require('../database/campaign_db');
  const ixdb = () => deps.ixdb || require('../database/campaign_interact_db');
  const log = deps.log || logger;
  const owner = (uid) => (deps.ownerId ? String(uid) === String(deps.ownerId) : require('../utils/campaign_access').can(uid));
  const q = (sql, p = []) => db().all(sql, p);
  const waiting = new Map(); let ready = null;
  const ensure = () => ready || (ready = (async () => { for (const s of SCHEMA) await q(s); })().catch((e) => { ready = null; throw e; }));
  const kb = (rows) => ({ inline_keyboard: rows.map((r) => r.map(([text, callback_data]) => ({ text, callback_data }))) });
  const send = (ctx, text, rows, edit) => {
    const extra = { parse_mode: 'HTML', reply_markup: kb(rows) };
    return edit ? ctx.editMessageText(text, extra).catch((e) => log.warn && log.warn('[Series] edit: ' + e.message)) : ctx.reply(text, extra);
  };
  const toast = (ctx, text) => ctx.answerCbQuery(text, { show_alert: true }).catch(() => {});
  const questions = (bid) => q('SELECT html, opts, correct FROM campaign_series_questions WHERE button_id = $1 ORDER BY id', [bid]);

  // ── المشارك ──
  async function open(tid, bid) {
    const t = (await q('SELECT campaign_id FROM campaign_publish_targets WHERE id = $1', [tid]))[0]; if (!t) return null;
    const b = await ixdb().publicButton(bid, t.campaign_id);
    if (!b || Number(b.is_deleted) === 1 || b.kind !== 'quiz' || Number(b.enabled) !== 1 || b.status !== 'published') return null;
    const s = (await q('SELECT closed FROM campaign_interaction_state WHERE target_id = $1 AND button_id = $2', [tid, bid]))[0];
    return { closed: Boolean(s && Number(s.closed) === 1), list: await questions(bid) };
  }
  const result = (p, total) => 'انتهت المسابقة.\nنتيجتك: ' + p.score + ' من ' + total + '\nنسبة الإجابات الصحيحة: ' + Math.round((100 * p.score) / total) + '%';
  function view(tid, bid, p, list, note) {
    const head = note ? note + '\n\n' : '';
    if (p.pos >= list.length) return { text: head + result(p, list.length), rows: [] };
    const it = list[p.pos];
    return { text: head + 'السؤال ' + (p.pos + 1) + ' من ' + list.length + '\n\n' + it.html, rows: JSON.parse(it.opts).map((o, i) => [[o, ['mq:a', tid, bid, p.pos, i].join(':')]]) };
  }
  const progress = async (tid, bid, uid) => (await q('SELECT pos, score FROM campaign_series_progress WHERE target_id = $1 AND button_id = $2 AND user_id = $3', [tid, bid, uid]))[0];

  async function start(ctx, tid, bid) {
    await ensure();
    const u = ctx.from;
    try { await (deps.usersDb || require('../database/users')).upsert(u.id, u.first_name, u.last_name, u.username); } catch (e) { log.error('[Series] user: ' + e.message); }
    const o = await open(tid, bid);
    if (!o || !o.list.length) return ctx.reply('هذه المسابقة غير متاحة.');
    if (o.closed && !(await progress(tid, bid, u.id))) return ctx.reply('أغلق باب المشاركة.');
    await q('INSERT INTO campaign_series_progress (target_id, button_id, user_id, name) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [tid, bid, u.id, [u.first_name, u.last_name].filter(Boolean).join(' ').slice(0, 60) || 'مشارك']);
    const v = view(tid, bid, await progress(tid, bid, u.id), o.list);
    return send(ctx, v.text, v.rows, false);
  }

  async function answer(ctx, tid, bid, pos, opt) {
    await ensure();
    const o = await open(tid, bid);
    if (!o || o.closed) return toast(ctx, o ? 'أغلق باب المشاركة.' : 'هذه المسابقة غير متاحة.');
    const it = o.list[pos]; const opts = it && JSON.parse(it.opts);
    if (!it || !opts[opt]) return toast(ctx, 'طلب غير صالح');
    const good = Number(it.correct) === opt;
    // التحديث مشروط برقم السؤال: الضغط المزدوج لا يحسب مرتين.
    const p = (await q('UPDATE campaign_series_progress SET pos = pos + 1, score = score + $4::int, updated_at = NOW() WHERE target_id = $1 AND button_id = $2 AND user_id = $3 AND pos = $5::int RETURNING pos, score', [tid, bid, ctx.from.id, good ? 1 : 0, pos]))[0];
    if (!p) return toast(ctx, 'سبقت الإجابة على هذا السؤال.');
    await ctx.answerCbQuery().catch(() => {});
    const note = good ? '✅ إجابتك السابقة صحيحة.' : '❌ إجابتك السابقة خاطئة. الصحيح: ' + esc(opts[it.correct]);
    const v = view(tid, bid, p, o.list, note);
    return send(ctx, v.text, v.rows, true);
  }

  // ── المالك ──
  async function page(ctx, cid, bid, edit, note) {
    const list = await questions(bid);
    const s = (await q('SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE pos >= $2::int)::int AS done, COALESCE(AVG(score) FILTER (WHERE pos >= $2::int), 0)::float AS avg FROM campaign_series_progress WHERE button_id = $1', [bid, list.length || 1]))[0];
    const top = await q('SELECT name, score FROM campaign_series_progress WHERE button_id = $1 ORDER BY score DESC, updated_at LIMIT 10', [bid]);
    const lines = [...(note ? [note, ''] : []), 'مسابقة بعدة أسئلة', 'عدد الأسئلة: ' + list.length,
      ...list.map((x, i) => (i + 1) + '. ' + esc(T.htmlToVisible(x.html).replace(/\s+/g, ' ').slice(0, 40))),
      '', 'المشاركون: ' + s.n + '، أكملوا: ' + s.done + (s.done ? '، متوسط النجاح: ' + Math.round((100 * s.avg) / list.length) + '%' : ''),
      ...top.map((r, i) => (i + 1) + '. ' + esc(r.name) + ': ' + r.score), '', 'اكتب أيضا نصا للمنشور، فزر المسابقة يظهر تحته.'];
    const c = (a) => ['mq', a, cid, bid].join(':');
    const rows = Number(s.n) ? [[['مسح المشاركات', c('r')]]] : [[['إضافة سؤال', c('n')], ...(list.length ? [['حذف آخر سؤال', c('d')]] : [])]];
    rows.push([['تحديث', c('m')]], [['رجوع', 'cmp:xi:' + cid + ':' + bid], ['الرئيسية', 'cmp:h']]);
    return send(ctx, lines.join('\n'), rows, edit);
  }
  const owns = async (uid, cid, bid) => { const f = await cdb().getFull(uid, cid); return f.ok && f.data.buttons.some((b) => b.id === bid && b.kind === 'quiz'); };
  const flag = (uid, bid, on) => ixdb().updateConfig(uid, bid, (cfg) => ({ ...cfg, series: on }));
  const locked = async (bid) => Boolean((await q('SELECT 1 FROM campaign_series_progress WHERE button_id = $1 LIMIT 1', [bid]))[0]);

  async function manage(ctx, act, cid, bid) {
    const uid = ctx.from.id;
    if (!owner(uid) || !(await owns(uid, cid, bid))) return toast(ctx, 'غير متاح');
    await ensure(); await ctx.answerCbQuery().catch(() => {});
    if (act === 'n' && !(await locked(bid))) {
      if ((await questions(bid)).length >= MAX_Q) return page(ctx, cid, bid, true, 'بلغت الحد: ' + MAX_Q);
      waiting.set(uid, { cid, bid });
      return send(ctx, 'أرسل السؤال في رسالة واحدة بهذا الشكل:\n\nما هو رمز الحديد؟\n---\nAu\n*Fe\nAg', [[['إلغاء', ['mq', 'm', cid, bid].join(':')]]], true);
    }
    if (act === 'd' && !(await locked(bid))) {
      await q('DELETE FROM campaign_series_questions WHERE id = (SELECT MAX(id) FROM campaign_series_questions WHERE button_id = $1)', [bid]);
      if (!(await questions(bid)).length) await flag(uid, bid, false);
    }
    if (act === 'r') return send(ctx, 'سيتم مسح كل المشاركات والنتائج لهذه المسابقة. هل تؤكد؟', [[['نعم، امسح', ['mq', 'x', cid, bid].join(':')], ['لا', ['mq', 'm', cid, bid].join(':')]]], true);
    if (act === 'x') await q('DELETE FROM campaign_series_progress WHERE button_id = $1', [bid]);
    return page(ctx, cid, bid, true);
  }

  async function input(ctx, w) {
    const uid = ctx.from.id; const m = ctx.message;
    const r = parseMany(m.text, m.entities);
    if (r.error) return ctx.reply(r.error + ' أعد الإرسال.');
    if (await locked(w.bid)) { waiting.delete(uid); return page(ctx, w.cid, w.bid, false, 'توجد مشاركات، لا يمكن التعديل.'); }
    if ((await questions(w.bid)).length + r.list.length > MAX_Q) return ctx.reply('الحد الأقصى ' + MAX_Q + ' سؤالا.');
    for (const x of r.list) await q('INSERT INTO campaign_series_questions (button_id, html, opts, correct) VALUES ($1,$2,$3,$4)', [w.bid, x.html, JSON.stringify(x.opts), x.correct]);
    const f = await flag(uid, w.bid, true); waiting.delete(uid);
    return page(ctx, w.cid, w.bid, false, f && f.ok === false ? 'تعذر تفعيل المسابقة: ' + esc(f.message) : 'عدد الأسئلة المضافة: ' + r.list.length);
  }

  function middleware() {
    return async (ctx, next) => {
      try {
        const data = (ctx.callbackQuery && ctx.callbackQuery.data) || '';
        const text = (ctx.message && ctx.message.text) || '';
        const priv = ctx.chat && ctx.chat.type === 'private';
        if (data.startsWith('mq:')) {
          const [, act, ...n] = data.split(':'); const a = n.map(Number);
          if (!priv || a.some((x) => !Number.isInteger(x) || x < 0 || x > 2147483647)) return toast(ctx, 'طلب غير صالح');
          if (ctx.from) waiting.delete(ctx.from.id);
          return act === 'a' ? answer(ctx, a[0], a[1], a[2], a[3]) : manage(ctx, act, a[0], a[1]);
        }
        const s = priv && /^\/start(?:@\w+)? mq_(\d{1,9})_(\d{1,9})$/.exec(text);
        if (s) return await start(ctx, Number(s[1]), Number(s[2]));
        const w = ctx.from && waiting.get(ctx.from.id);
        if (w && (data || text.startsWith('/'))) waiting.delete(ctx.from.id);
        else if (w && priv && text) return await input(ctx, w);
      } catch (e) {
        log.error('[Series] ' + (e && e.message));
        if (ctx.callbackQuery) return toast(ctx, 'حدث خطأ. حاول لاحقا.');
        return ctx.reply('حدث خطأ. حاول لاحقا.').catch(() => {});
      }
      return next();
    };
  }
  return { middleware, parseQuestion };
}
const inst = createSeries();
module.exports = { ...inst, createSeries, parseQuestion };
