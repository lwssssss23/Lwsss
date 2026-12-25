'use strict';
// إرسال الحملة إلى خاص المستخدمين: وجهة واحدة (private) تجمع الأصوات والسحب، وتقدم محفوظ في القاعدة.
const logger = require('../utils/logger');
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const SCHEMA = [
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_campaign_publish_targets_kind' AND pg_get_constraintdef(oid) LIKE '%private%') THEN
       ALTER TABLE campaign_publish_targets DROP CONSTRAINT IF EXISTS ck_campaign_publish_targets_kind;
       ALTER TABLE campaign_publish_targets ADD CONSTRAINT ck_campaign_publish_targets_kind CHECK (kind IN ('group','channel','private'));
     END IF;
   END $$`,
  `CREATE TABLE IF NOT EXISTS campaign_private_jobs (target_id INTEGER PRIMARY KEY REFERENCES campaign_publish_targets(id) ON DELETE CASCADE, campaign_id INTEGER NOT NULL, steps TEXT NOT NULL, stopped SMALLINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS campaign_private_sends (target_id INTEGER NOT NULL REFERENCES campaign_private_jobs(target_id) ON DELETE CASCADE, user_id BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY (target_id, user_id))`,
];

function createPrivate(deps = {}) {
  const db = () => deps.db || require('../database/db');
  const log = deps.log || logger;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const active = new Set(); const asked = new Map(); let ready = null;
  const q = (sql, p = []) => db().all(sql, p);
  const ensure = () => ready || (ready = (async () => { for (const s of SCHEMA) await q(s); })().catch((e) => { ready = null; throw e; }));
  const isPrivate = async (tid) => Boolean((await q("SELECT 1 FROM campaign_publish_targets WHERE id = $1 AND kind = 'private'", [tid]))[0]);

  async function load(cdb, uid, cid) {
    const f = await cdb.getFull(uid, cid); if (!f.ok) return { problems: [f.message] };
    const { campaign, buttons, media } = f.data;
    const ixdb = deps.ixdb || require('../database/campaign_interact_db');
    const cf = await ixdb.configsFor(uid, cid, buttons); if (cf.ok) for (const b of buttons) if (cf.data.has(b.id)) b.cfg = cf.data.get(b.id);
    const K = require('../utils/campaign_kb'); const P = require('../utils/campaign_publish_plan');
    const problems = [...cdb.validateReadiness(f.data), ...K.checkKeyboardLimits(buttons), ...P.planProblems({ campaign, buttons, media })];
    if (!['ready', 'published'].includes(campaign.status)) problems.push('اعتمد الحملة كجاهزة أولا.');
    if (buttons.some((b) => b.kind === 'poll' && Number(b.enabled) === 1)) problems.push('زر الاستطلاع لا يدعم الخاص، استعمل التصويت.');
    return { campaign, buttons, media, problems: [...new Set(problems)] };
  }

  // نص الخطوات يثبت عند التأكيد، فلا يتغير أثناء الإرسال.
  async function createJob(h, ctx, uid, cid, onlyMe) {
    const L = await load(h.cdb, uid, cid); if (L.problems.length) return { ok: false, message: L.problems[0] };
    await ensure();
    const running = (await q("SELECT 1 FROM campaign_private_jobs j JOIN campaign_private_sends s ON s.target_id = j.target_id WHERE j.campaign_id = $1 AND j.stopped = 0 AND s.status = 'pending' LIMIT 1", [cid]))[0];
    if (running) return { ok: false, message: 'يوجد إرسال جار لهذه الحملة.' };
    const name = await h.botUsername(ctx); const tokens = new Map();
    for (const b of L.buttons) if (b.kind === 'deliver' && Number(b.enabled) === 1) { const t = await h.cdb.issueLink(uid, b.id, ''); if (t.ok) tokens.set(b.id, t.data.token); }
    const P = require('../utils/campaign_publish_plan');
    const plan = P.buildPlan({ campaign: L.campaign, buttons: L.buttons, media: L.media, perRow: 8, planDelivery: deps.planDelivery, tokenFor: (b) => tokens.get(b.id), deepLink: (t) => (name ? h.cdb.buildDeepLink(name, t) : null) });
    if (plan.problems.length || plan.skipped.length) return { ok: false, message: plan.problems[0] || 'تعذر رسم أحد الأزرار.' };
    if (L.campaign.status === 'ready') { const tr = await h.cdb.transition(uid, cid, 'published'); if (!tr.ok) return { ok: false, message: tr.message }; }
    // جملة واحدة ذرية: الدفعة والوجهة والمهمة والمستلمون معا.
    const r = (await q(`WITH run AS (INSERT INTO campaign_publish_runs (campaign_id, owner_id, campaign_version, status, started_at, finished_at) VALUES ($1::int,$6::bigint,$3::int,'done',NOW(),NOW()) RETURNING id),
      t AS (INSERT INTO campaign_publish_targets (run_id, campaign_id, chat_id, kind, title, status, started_at, finished_at) SELECT id, $1::int, 0, 'private', $4::text, 'sent', NOW(), NOW() FROM run RETURNING id),
      j AS (INSERT INTO campaign_private_jobs (target_id, campaign_id, steps) SELECT id, $1::int, $5::text FROM t RETURNING target_id),
      s AS (INSERT INTO campaign_private_sends (target_id, user_id) SELECT j.target_id, u.id FROM j, (${onlyMe ? 'SELECT $2::bigint AS id' : 'SELECT id FROM users WHERE is_banned = 0 AND id > 0 AND $2::bigint IS NOT NULL'}) u RETURNING user_id)
      SELECT (SELECT target_id FROM j) AS tid, (SELECT COUNT(*)::int FROM s) AS n`,
      [cid, String(uid), Number(L.campaign.version) || 1, onlyMe ? 'تجربة في الخاص' : 'خاص المستخدمين', JSON.stringify(plan.steps), require('../utils/campaign_access').map(uid)]))[0];
    return { ok: true, tid: Number(r.tid), n: Number(r.n) };
  }

  async function sendOne(tg, job, uid) {
    const { sendStep, retryAfterOf, errCode } = deps.pubfn || require('./campaign_publish');
    let sentAny = false;
    for (const step of job.steps) {
      let msgs;
      for (let tries = 0; ; tries++) {
        try { msgs = await sendStep(tg, uid, step); break; }
        catch (e) {
          const wait = retryAfterOf(e);
          if (errCode(e) === 429 && tries < 3) { await sleep(((wait || 1) + 1) * 1000); continue; }
          // رد من تيليجرام = فشل مؤكد، وغير ذلك = غير مؤكد ولا يعاد.
          return errCode(e) && !sentAny ? 'failed' : 'unknown';
        }
      }
      sentAny = true;
      for (const m of msgs) if (m && m.message_id) await q("INSERT INTO campaign_post_messages (target_id, campaign_id, chat_id, message_id, role, body_kind) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (chat_id, message_id) DO NOTHING", [job.tid, job.cid, uid, m.message_id, step.role, step.body]);
    }
    return 'sent';
  }

  async function run(tg, tid, notify) {
    if (active.has(tid)) return; active.add(tid);
    try {
      const row = (await q('SELECT campaign_id, steps FROM campaign_private_jobs WHERE target_id = $1', [tid]))[0]; if (!row) return;
      const job = { tid, cid: row.campaign_id, steps: JSON.parse(row.steps) };
      for (;;) {
        // حجز المستلم قبل الإرسال: لا تكرار حتى بعد إعادة التشغيل أو مع نسختين من البوت.
        const c = (await q("UPDATE campaign_private_sends SET status = 'sending' WHERE target_id = $1 AND user_id = (SELECT s.user_id FROM campaign_private_sends s JOIN campaign_private_jobs j ON j.target_id = s.target_id WHERE s.target_id = $1 AND j.stopped = 0 AND s.status = 'pending' LIMIT 1 FOR UPDATE OF s SKIP LOCKED) RETURNING user_id", [tid]))[0];
        if (!c) break;
        const st = await sendOne(tg, job, c.user_id);
        await q('UPDATE campaign_private_sends SET status = $3 WHERE target_id = $1 AND user_id = $2', [tid, c.user_id, st]);
        await sleep(60);
      }
      if (notify) await tg.sendMessage(notify, 'انتهى الإرسال للخاص.\n' + (await summary(tid))).catch(() => {});
    } catch (e) { log.error('[CampaignPrivate] ' + (e && e.message)); }
    finally { active.delete(tid); }
  }

  async function summary(tid) {
    const rows = await q('SELECT status, COUNT(*)::int AS n FROM campaign_private_sends WHERE target_id = $1 GROUP BY status', [tid]);
    const n = (k) => Number((rows.find((r) => r.status === k) || {}).n || 0);
    return 'وصلهم: ' + n('sent') + '\nلم يصلهم: ' + n('failed') + '\nغير مؤكد: ' + (n('unknown') + n('sending')) + '\nفي الانتظار: ' + n('pending');
  }

  function resume(tg) {
    const t = setTimeout(async () => {
      try { await ensure(); for (const r of await q("SELECT j.target_id FROM campaign_private_jobs j WHERE j.stopped = 0 AND EXISTS (SELECT 1 FROM campaign_private_sends s WHERE s.target_id = j.target_id AND s.status = 'pending')")) run(tg, Number(r.target_id), process.env.OWNER_ID); }
      catch (e) { log.error('[CampaignPrivate] resume: ' + (e && e.message)); }
    }, 30000);
    if (t.unref) t.unref();
  }

  async function handle(h, ctx, uid, act, args) {
    if (!h.authorize(ctx)) return h.toast(ctx, 'غير متاح');
    const cid = h.cdb.toId(args[0]); if (!cid) return h.toast(ctx, 'طلب غير صالح');
    const cb = (a) => 'cmp:' + a + ':' + cid;
    const page = (text, rows) => h.show(ctx, { text, reply_markup: { inline_keyboard: [...rows, [['رجوع', 'cmp:o:' + cid], ['الرئيسية', 'cmp:h']], [['تحديث', cb('zs')], ['إلغاء', 'cmp:x']]].map((r) => r.map(([text2, callback_data]) => ({ text: text2, callback_data }))) } });
    try {
      await ensure(); if (ctx.answerCbQuery) await ctx.answerCbQuery().catch(() => {});
      const last = (await q('SELECT j.target_id, j.stopped FROM campaign_private_jobs j WHERE j.campaign_id = $1 ORDER BY j.target_id DESC LIMIT 1', [cid]))[0];
      if (act === 'zk' && last) { await q('UPDATE campaign_private_jobs SET stopped = 1 WHERE target_id = $1', [last.target_id]); return page('أوقف الإرسال.\n\n' + (await summary(last.target_id)), []); }
      if (act === 'zt' || act === 'zy') {
        const L = await load(h.cdb, uid, cid);
        if (act === 'zy') { if (!(asked.get(String(uid)) === cid)) return page('اضغط «إرسال للجميع» من جديد.', [[['إرسال للجميع', cb('za')]]]); asked.delete(String(uid)); }
        const r = L.problems.length ? { ok: false, message: L.problems[0] } : await createJob(h, ctx, uid, cid, act === 'zt');
        if (!r.ok) return page('تعذر الإرسال: ' + esc(r.message), []);
        run(ctx.telegram, r.tid, act === 'zy' ? uid : null);
        return page(act === 'zt' ? 'أرسلت التجربة إليك وحدك. جرب الأزرار.' : 'بدأ الإرسال إلى ' + r.n + ' مستخدم. ستصلك رسالة عند الانتهاء.', act === 'zy' ? [[['متابعة التقدم', cb('zs')], ['إيقاف الإرسال', cb('zk')]]] : [[['إرسال للجميع', cb('za')]]]);
      }
      if (act === 'za') {
        const n = (await q('SELECT COUNT(*)::int AS n FROM users WHERE is_banned = 0 AND id > 0'))[0].n;
        asked.set(String(uid), cid);
        return page('سترسل الحملة إلى ' + n + ' مستخدم في الخاص، ولا يمكن سحب ما أرسل.\nهل تؤكد؟', [[['نعم، أرسل الآن', cb('zy')]]]);
      }
      const L = await load(h.cdb, uid, cid);
      const info = last ? '\n\nآخر إرسال' + (Number(last.stopped) ? ' (أوقف)' : '') + ':\n' + (await summary(last.target_id)) : '';
      const rows = L.problems.length ? [] : [[['إرسال تجريبي لي', cb('zt')], ['إرسال للجميع', cb('za')]]];
      if (last && !Number(last.stopped) && !(await summary(last.target_id)).endsWith('في الانتظار: 0')) rows.push([['إيقاف الإرسال', cb('zk')]]);
      return page('الإرسال للخاص' + (L.problems.length ? '\nلا يمكن الإرسال:\n' + esc(L.problems.join('\n')) : '') + info, rows);
    } catch (e) { log.error('[CampaignPrivate] ' + (e && e.message)); return h.toast(ctx, 'حدث خطأ. راجع سجل الخادم.', true); }
  }
  return { handle, resume, isPrivate: async (tid) => { await ensure(); return isPrivate(tid); }, run, summary, ensure, SCHEMA };
}
const inst = createPrivate();
module.exports = { ...inst, createPrivate };
