'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  handlers/campaign_delivery.js — تسليم محتوى الحملات عبر Deep Link (المرحلة 3)
 * ════════════════════════════════════════════════════════════
 *  الرابط: https://t.me/<username>?start=cmp_<token> — الحمولة رمز عشوائي (96 بتاً) يشير إلى سجل في القاعدة؛
 *  لا محتوى ولا file_id ولا معرّف حساس في الرابط. يُستدعى من handlers/start.js قبل أي معالجة أخرى للحمولة،
 *  فلا يتأثر ما يفهمه /start من معاملات أخرى (mygroups, file_...).
 *
 *  قاعدة التكرار (محددة وموثّقة): يُسمح بإعادة التسليم حتى 3 مرات خلال ساعة لكل (مستخدم، زر) ثم يُطلب الانتظار؛
 *  كل محاولة تُسجَّل في campaign_deliveries، والفاشلة/المحظورة لا تُحتسب. المالك بلا حدّ ويعاين حملات غير منشورة.
 *  الاشتراك الإجباري: غير المشترك تُحفظ حمولته ساعة (ذاكرة) وتُسلَّم تلقائياً بعد «تحقق» (auth.js)؛ وإن ضاعت بإعادة التشغيل يكفي ضغط الرابط ثانية.
 *  الحدود الرسمية المعتمدة (sendMediaGroup): من 2 إلى 10 عناصر؛ المستندات والصوت لا تُجمَّع إلا مع نوعها؛ الصور والفيديو يختلطان.
 *  الصور المتحركة (animation) لا تدخل الألبومات: تُرسَل منفردة. لا يمكن إرفاق لوحة أزرار بألبوم؛ المحتوى هنا بلا أزرار.
 * ════════════════════════════════════════════════════════════
 */
const logger = require('../utils/logger');
const T = require('../utils/campaign_text');

const MSG = Object.freeze({
  unavailable: 'هذا الرابط غير صالح أو لم يعد متاحاً.',
  inactive: 'هذا المحتوى غير متاح حالياً.',
  empty: 'لا يوجد محتوى لهذا الزر حالياً.',
  busy: 'الرجاء الانتظار قليلاً ثم أعد المحاولة.',
  failed: 'تعذّر إرسال المحتوى الآن. حاول مرة أخرى بعد قليل.',
  partial: 'تعذّر إرسال جزء من المحتوى. حاول مرة أخرى بعد قليل.',
  ownerPreview: 'معاينة المالك: هذه الحملة غير منشورة بعد، ولن يصل غيرك إلى هذا المحتوى قبل نشرها.',
});
const REASON_MSG = Object.freeze({
  invalid_format: MSG.unavailable, not_found: MSG.unavailable, link_inactive: MSG.unavailable, campaign_deleted: MSG.unavailable, not_deliverable: MSG.unavailable,
  button_disabled: MSG.inactive, campaign_inactive: MSG.inactive,
});
const SEND_METHOD = Object.freeze({ photo: 'sendPhoto', video: 'sendVideo', document: 'sendDocument', animation: 'sendAnimation', audio: 'sendAudio' });
const ALBUM_CLASS = Object.freeze({ photo: 'visual', video: 'visual', document: 'document', audio: 'audio' });   // animation: منفرد
const ALBUM_MAX = 10;
const LIMIT = Object.freeze({ PER_HOUR: 3, WINDOW_SEC: 3600, BURST: 5, BURST_MS: 10000, PENDING_TTL_MS: 3600000, RETRY_AFTER_MAX_S: 10 });

/** حمولة /start من سياق الأمر. تعيد الرمز إن كانت حمولة حملة صحيحة الشكل وإلا null. لا تلمس القاعدة. */
function tokenFromStart(ctx, parsePayload) {
  const parse = parsePayload || require('../database/campaign_db').parsePayload;
  const text = ctx && ctx.message && typeof ctx.message.text === 'string' ? ctx.message.text : '';
  if (!/^\/start(?:@\w+)?(?:\s|$)/.test(text)) return null;
  const m = text.match(/^\/start(?:@\w+)?\s+(\S+)/);
  const payload = (m && m[1]) || (typeof ctx.payload === 'string' ? ctx.payload : '') || (typeof ctx.startPayload === 'string' ? ctx.startPayload : '');
  return parse(payload);
}

/** خطة التسليم: قائمة خطوات نقية (بلا إرسال): نص أولاً إن طال، ثم دفعات وسائط متجانسة (ألبوم 2–10 أو إرسال منفرد). */
function planDelivery({ contentText, media }) {
  const text = String(contentText || '').trim(); const items = Array.isArray(media) ? media : [];
  const steps = [];
  const cap = text && items.length && T.visibleLength(text) <= T.TG_LIMITS.CAPTION ? text : '';
  if (text && !cap) steps.push({ method: 'sendMessage', text });
  const batches = [];
  for (const m of items) {
    const cls = ALBUM_CLASS[m.kind] || 'single'; const last = batches[batches.length - 1];
    if (last && cls !== 'single' && last.cls === cls && last.items.length < ALBUM_MAX) last.items.push(m); else batches.push({ cls, items: [m] });
  }
  let first = true;
  for (const b of batches) {
    if (b.items.length === 1) { const m = b.items[0]; steps.push({ method: SEND_METHOD[m.kind], fileId: m.file_id, ...(first && cap ? { caption: cap } : {}) }); }
    else steps.push({ method: 'sendMediaGroup', media: b.items.map((m, i) => ({ type: m.kind, media: m.file_id, ...(first && i === 0 && cap ? { caption: cap, parse_mode: 'HTML' } : {}) })) });
    first = false;
  }
  return steps;
}

const isBlockedError = (e) => !!e && (((e.response && e.response.error_code) || e.code) === 403 || /blocked by the user|user is deactivated|bot was kicked|chat not found/i.test(String((e.response && e.response.description) || e.description || e.message || '')));
const retryAfterOf = (e) => { const v = e && ((e.response && e.response.parameters && e.response.parameters.retry_after) || (e.parameters && e.parameters.retry_after)); return Number.isInteger(v) ? v : null; };
const errText = (e) => String((e && ((e.response && e.response.description) || e.description || e.message)) || 'error').replace(/\s+/g, ' ').slice(0, 150);

function createDelivery(deps = {}) {
  const cdb = deps.cdb || require('../database/campaign_db');
  const isOwnerFn = deps.isOwner || ((uid) => require('../middlewares/auth').isOwner(uid));
  const getCache = deps.cache ? () => deps.cache : () => require('../utils/cache');
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = deps.log || logger;
  const burst = new Map();

  function burstExceeded(uid) {
    const t = now(); let b = burst.get(uid);
    if (!b || t - b.start > LIMIT.BURST_MS) { b = { start: t, n: 0, warned: false }; burst.set(uid, b); if (burst.size > 5000) for (const [k, v] of burst) if (t - v.start > LIMIT.BURST_MS) burst.delete(k); }
    b.n++;
    if (b.n <= LIMIT.BURST) return null;
    if (!b.warned) { b.warned = true; return 'warn'; }
    return 'silent';
  }

  async function exec(ctx, step) {
    const tg = ctx.telegram, chat = ctx.chat.id;
    if (step.method === 'sendMessage') return tg.sendMessage(chat, step.text, { parse_mode: 'HTML' });
    if (step.method === 'sendMediaGroup') return tg.sendMediaGroup(chat, step.media);
    return tg[step.method](chat, step.fileId, { ...(step.caption ? { caption: step.caption } : {}), parse_mode: 'HTML' });
  }
  async function execRetry(ctx, step) {
    try { return await exec(ctx, step); }
    catch (e) {
      const ra = retryAfterOf(e);
      if (ra !== null && ra <= LIMIT.RETRY_AFTER_MAX_S) { await sleep(ra * 1000 + 200); return exec(ctx, step); }   // حدّ المعدل: مرة واحدة فقط وبمهلة معقولة
      throw e;
    }
  }
  const say = (ctx, text) => ctx.reply(text).catch(() => {});

  async function handleStart(ctx, token) {
    const uid = ctx && ctx.from && ctx.from.id;
    try {
      if (typeof uid !== 'number' || !ctx.chat || ctx.chat.type !== 'private') return;
      const owner = isOwnerFn(uid) === true;
      if (!owner) { const b = burstExceeded(uid); if (b) { if (b === 'warn') await say(ctx, MSG.busy); return; } }
      const r = await cdb.resolveLink(token, { allowUnpublished: owner });
      if (!r.ok) { await say(ctx, REASON_MSG[r.code] || MSG.unavailable); return; }
      const c = await cdb.loadDeliveryContent(r.data.buttonId);
      if (!c.ok) { await say(ctx, MSG.unavailable); return; }
      const steps = planDelivery(c.data);
      if (!steps.length) { await say(ctx, MSG.empty); return; }
      const claim = await cdb.claimDelivery({ campaignId: r.data.campaignId, buttonId: r.data.buttonId, destKey: r.data.destKey }, uid, { limit: LIMIT.PER_HOUR, windowSec: LIMIT.WINDOW_SEC, skipLimit: owner });
      if (!claim.ok) {
        if (claim.code === 'rate_limited') await say(ctx, 'طلبت هذا المحتوى عدة مرات. يمكنك طلبه مجدداً بعد ' + Math.max(1, Math.ceil(claim.retryAfterSec / 60)) + ' دقيقة.');
        else await say(ctx, MSG.failed);
        return;
      }
      if (owner && r.data.status !== 'published') await say(ctx, MSG.ownerPreview);
      let sent = 0;
      try {
        for (const st of steps) { await execRetry(ctx, st); sent++; }
        await cdb.finishDelivery(claim.data.id, 'sent');
      } catch (e) {
        const blocked = isBlockedError(e);
        log.error('[CampaignDelivery] ' + (blocked ? 'blocked' : 'send failed') + ' btn=' + r.data.buttonId + ' step=' + (sent + 1) + '/' + steps.length + ': ' + errText(e));
        await cdb.finishDelivery(claim.data.id, blocked ? 'blocked' : 'failed', errText(e)).catch(() => {});
        if (!blocked) await say(ctx, sent ? MSG.partial : MSG.failed);
      }
    } catch (e) {
      log.error('[CampaignDelivery] ' + String(token).slice(0, 4) + '…: ' + (e && e.message));
      if (ctx && ctx.reply) await say(ctx, MSG.failed);
    }
  }

  // الاشتراك الإجباري: حفظ الحمولة عند الحجب، وتسليمها بعد التحقق. لا تُلقي استثناءً أبداً (تُستدعى داخل auth.js).
  function rememberPending(ctx) {
    try {
      const uid = ctx && ctx.from && ctx.from.id; const t = tokenFromStart(ctx);
      if (typeof uid === 'number' && t) getCache().cacheSet('cmp_pending_' + uid, t, LIMIT.PENDING_TTL_MS);
    } catch (_) { /* لا أثر على مسار الاشتراك */ }
  }
  async function deliverPending(ctx) {
    try {
      const uid = ctx && ctx.from && ctx.from.id; if (typeof uid !== 'number') return false;
      const c = getCache(); const t = c.cacheGet('cmp_pending_' + uid); if (!t) return false;
      c.cacheClear('cmp_pending_' + uid);
      await handleStart(ctx, t);
      return true;
    } catch (_) { return false; }
  }
  return { handleStart, rememberPending, deliverPending, _burst: burst };
}

const defaultDelivery = createDelivery();
module.exports = {
  createDelivery, tokenFromStart, planDelivery, isBlockedError, retryAfterOf, MSG, REASON_MSG, SEND_METHOD, LIMIT, ALBUM_MAX,
  handleStart: defaultDelivery.handleStart, rememberPending: defaultDelivery.rememberPending, deliverPending: defaultDelivery.deliverPending,
};
