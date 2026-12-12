'use strict';
/**
 * ════════════════════════════════════════════════════════════
 *  handlers/campaign_destinations.js — إدارة وجهات النشر: قروبات وقنوات (المرحلة 4)
 * ════════════════════════════════════════════════════════════
 *  - اكتشاف الوجهات: تيليجرام لا يتيح للبوت سرد محادثاته، فالتتبّع عبر my_chat_member (وهو ضمن allowed_updates)،
 *    ثم الإضافة بالمعرّف، ثم مزامنة القروبات المعروفة في group_chats (وتُصنَّف كل محادثة من تيليجرام نفسه: group/supergroup/channel).
 *  - وسيط my_chat_member هنا يستدعي next() دائماً ولا يمسّ المعالجات القائمة (bot/messages.js يبتلع الحدث ويحذف/يسجّل في group_chats
 *    كما كان). لا يُنشئ سجلاً لمحادثة خرج منها البوت قبل أن تُسجَّل.
 *  - صلاحيات البوت تُقرأ فعلياً بـ getChatMember (لا تُفترض) وتُحفظ؛ والنشر الفعلي (المرحلة 5) يعيد الفحص قبل كل نشر.
 *  - القروب والقناة لا يختلطان: يُصنَّفان من نوع المحادثة في تيليجرام، ويرفض كل قسم ما ليس له مع توجيه المالك للقسم الصحيح.
 *  - الإدارة للمالك فقط (تُتحقَّق هويته في المعالج الأم لكل callback وكل رسالة)؛ تسجيل my_chat_member تلقائي ولا يُعرض لغير المالك.
 * ════════════════════════════════════════════════════════════
 */
const logger = require('../utils/logger');
const D = require('../utils/campaign_dest');
const DUI = require('../utils/campaign_dest_ui');

const DEST_ACTS = new Set(['dh', 'gl', 'go', 'gt', 'gk', 'gc', 'gx', 'gy', 'ga', 'gs', 'cl', 'co', 'ct', 'ck', 'cc', 'cx', 'cy', 'ca']);
const SYNC_MAX = 100;
const GENERIC_ERROR = 'حدث خطأ غير متوقع. حاول مرة أخرى.';
const KIND_OF = (act) => (act[0] === 'g' ? 'group' : 'channel');

const errDesc = (e) => String((e && ((e.response && e.response.description) || e.description || e.message)) || '');
const errCode = (e) => (e && ((e.response && e.response.error_code) || e.code)) || 0;
const retryAfter = (e) => { const v = e && ((e.response && e.response.parameters && e.response.parameters.retry_after) || (e.parameters && e.parameters.retry_after)); return Number.isInteger(v) ? v : null; };
function tgReason(e) {
  const d = errDesc(e);
  if (/chat not found|PEER_ID_INVALID|channel_private|chat_id is empty/i.test(d)) return 'not_found';
  if (errCode(e) === 403 || /kicked|not a member|forbidden|bot was blocked/i.test(d)) return 'forbidden';
  return 'other';
}
const toInfo = (chat, ev) => ({
  chatId: chat.id, chatType: chat.type, title: chat.title || '', username: chat.username || '',
  linkedChatId: Number.isSafeInteger(chat.linked_chat_id) && chat.linked_chat_id !== 0 ? chat.linked_chat_id : null,
  botStatus: ev.botStatus, canPublish: ev.canPublish, perms: ev.perms,
});

function createDestinations(deps = {}) {
  const cdb = deps.cdb || require('../database/campaign_db');
  const h = deps.helpers || {};
  const log = deps.log || logger;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const knownChats = deps.knownChats || (async () => require('../database/db').all('SELECT chat_id FROM group_chats ORDER BY chat_id DESC LIMIT 200'));
  const show = (ctx, page) => h.show(ctx, page);
  const toast = (ctx, t, alert) => h.toast(ctx, t, alert);

  async function botIdOf(ctx) { if (ctx.botInfo && ctx.botInfo.id) return ctx.botInfo.id; const me = await ctx.telegram.getMe(); return me.id; }

  // فحص محادثة من تيليجرام: النوع + عضوية البوت وصلاحياته. يرمي أخطاء تيليجرام للمستدعي.
  async function inspect(ctx, ref) {
    const tg = ctx.telegram; const chat = await tg.getChat(ref);
    const kind = D.kindOfChatType(chat && chat.type); if (!kind) return { ok: false, code: 'not_chat' };
    const member = await tg.getChatMember(chat.id, await botIdOf(ctx));
    return { ok: true, kind, chat, member, ev: D.evaluateAccess({ kind, chat, member }) };
  }

  // ── my_chat_member: تسجيل تلقائي ──
  async function onMyChatMember(ctx, u) {
    const chat = u.chat; const kind = D.kindOfChatType(chat && chat.type); if (!kind) return;
    const nm = u.new_chat_member; const status = D.normalizeStatus(nm);
    if (D.ACTIVE.includes(status)) {
      let full = chat; try { full = await ctx.telegram.getChat(chat.id); } catch (_) { /* نكتفي بما في الحدث */ }
      await cdb.recordDestination(toInfo({ ...chat, ...full }, D.evaluateAccess({ kind, chat: full, member: nm })));
    } else if (status === 'left' || status === 'kicked') await cdb.markDestinationInactive(chat.id, status);
  }
  function chatMemberMiddleware() {
    return async (ctx, next) => {
      const u = ctx.update && ctx.update.my_chat_member;
      if (u) { try { await onMyChatMember(ctx, u); } catch (e) { log.error('[CampaignDest] my_chat_member: ' + errDesc(e)); } }
      return next();
    };
  }

  // إعادة فحص وجهة مسجّلة. تعيد { ok, dest } أو { ok:false, message }.
  async function refresh(ctx, dest) {
    try {
      const r = await inspect(ctx, Number(dest.chat_id));
      if (!r.ok) return { ok: false, message: 'هذه المحادثة لم تعد قروباً ولا قناة.' };
      const rec = await cdb.recordDestination(toInfo(r.chat, r.ev));
      return rec.ok ? { ok: true, dest: rec.data } : { ok: false, message: rec.message };
    } catch (e) {
      const why = tgReason(e);
      if (why === 'forbidden' || why === 'not_found') { await cdb.markDestinationInactive(Number(dest.chat_id), why === 'forbidden' ? 'kicked' : 'left').catch(() => {}); return { ok: false, message: 'البوت لم يعد في هذه المحادثة.', gone: true }; }
      log.error('[CampaignDest] refresh: ' + errDesc(e));
      return { ok: false, message: 'تعذّر الفحص الآن. حاول لاحقاً.' };
    }
  }

  // إضافة بالمعرّف: يُرفض ما ليس من هذا القسم، ولا يُسجَّل شيء عند الرفض.
  async function addByRef(ctx, dkind, text) {
    const ref = D.parseChatRef(text); if (ref.error) return { ok: false, message: ref.error };
    let r;
    try { r = await inspect(ctx, ref.chat); }
    catch (e) {
      const why = tgReason(e);
      if (why === 'not_found') return { ok: false, message: 'لم أجد هذه المحادثة. تأكد من المعرّف وأن البوت عضو فيها.' };
      if (why === 'forbidden') return { ok: false, message: 'البوت ليس عضواً في هذه المحادثة. أضفه أولاً ثم أعد المحاولة.' };
      log.error('[CampaignDest] add: ' + errDesc(e)); return { ok: false, message: 'تعذّر الفحص الآن. حاول لاحقاً.' };
    }
    if (!r.ok) return { ok: false, message: 'هذا ليس قروباً ولا قناة.' };
    if (r.kind !== dkind) return { ok: false, message: dkind === 'group' ? 'هذه قناة. أضفها من إدارة القنوات.' : 'هذا قروب. أضفه من إدارة القروبات.' };
    if (!D.ACTIVE.includes(r.ev.botStatus)) return { ok: false, message: 'البوت ليس عضواً في هذه المحادثة. أضفه أولاً ثم أعد المحاولة.' };
    const rec = await cdb.recordDestination(toInfo(r.chat, r.ev));
    return rec.ok ? { ok: true, dest: rec.data } : { ok: false, message: rec.message };
  }

  // مزامنة القروبات المعروفة (group_chats): كل محادثة تُصنَّف من تيليجرام؛ ما كان قناة خطأً يُسجَّل قناة (يظهر في إدارة القنوات فقط).
  async function syncKnown(ctx) {
    const rows = await knownChats(); const res = { groups: 0, channels: 0, gone: 0, failed: 0, total: rows.length, limited: rows.length > SYNC_MAX };
    for (const row of rows.slice(0, SYNC_MAX)) {
      const id = Number(row.chat_id); if (!Number.isSafeInteger(id) || id === 0) { res.failed++; continue; }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await inspect(ctx, id);
          if (!r.ok) res.failed++;
          else if (!D.ACTIVE.includes(r.ev.botStatus)) res.gone++;
          else { const rec = await cdb.recordDestination(toInfo(r.chat, r.ev)); if (rec.ok) res[r.kind === 'group' ? 'groups' : 'channels']++; else res.failed++; }
          break;
        } catch (e) {
          const ra = retryAfter(e);
          if (attempt === 0 && ra !== null && ra <= 5) { await sleep(ra * 1000 + 200); continue; }
          if (tgReason(e) === 'other') log.error('[CampaignDest] sync: ' + errDesc(e));
          if (tgReason(e) === 'other') res.failed++; else res.gone++;
          break;
        }
      }
      await sleep(60);
    }
    return res;
  }

  // ── صفحات ──
  async function showHub(ctx, uid) {
    const [g, c] = await Promise.all([cdb.listDestinations(uid, 'group', { limit: 1 }), cdb.listDestinations(uid, 'channel', { limit: 1 })]);
    if (!g.ok || !c.ok) return toast(ctx, (g.ok ? c : g).message, true);
    return show(ctx, DUI.hubPage({ groups: g.data, channels: c.data }));
  }
  async function showList(ctx, uid, kind, page) {
    const r = await cdb.listDestinations(uid, kind, { limit: DUI.PAGE, offset: page * DUI.PAGE });
    if (!r.ok) return toast(ctx, r.message, true);
    return show(ctx, (kind === 'group' ? DUI.groupsPage : DUI.channelsPage)({ rows: r.data.rows, total: r.data.total, ready: r.data.ready, page }));
  }
  const showDest = (ctx, kind, dest) => show(ctx, (kind === 'group' ? DUI.groupPage : DUI.channelPage)({ dest }));
  async function openDest(ctx, uid, kind, id, note) {
    const r = await cdb.getDestination(uid, id, kind);
    if (!r.ok) { await toast(ctx, r.message, true); return showList(ctx, uid, kind, 0); }
    if (note) await toast(ctx, note, false);
    return showDest(ctx, kind, r.data);
  }

  async function handleCallback(ctx, uid, act, args) {
    if (act === 'dh') return showHub(ctx, uid);
    const kind = KIND_OF(act); const op = act[1];
    if (op === 'l') { const p = Number(args[0]); if (!(Number.isInteger(p) && p >= 0 && p < 100000)) return toast(ctx, 'طلب غير صالح'); return showList(ctx, uid, kind, p); }
    if (op === 'a') { h.setPending(uid, { kind: 'dadd', dkind: kind }); return show(ctx, DUI.promptAddPage({ kind })); }
    if (act === 'gs') {
      await toast(ctx, 'جارٍ الفحص...');
      const r = await syncKnown(ctx);
      await ctx.reply('تمت مزامنة القروبات المعروفة: ' + r.groups + ' قروب مسجّل' + (r.channels ? '، ووُجدت ' + r.channels + ' قناة مسجّلة خطأً في قائمة القروبات (تظهر في إدارة القنوات فقط)' : '') +
        (r.gone ? '، وخرج البوت من ' + r.gone : '') + (r.failed ? '، وتعذّر فحص ' + r.failed : '') + (r.limited ? '. فُحص أول ' + SYNC_MAX + ' من ' + r.total + '؛ كرّر المزامنة لاحقاً.' : '.')).catch(() => {});
      return showList(ctx, uid, 'group', 0);
    }
    const id = cdb.toId(args[0]); if (!id) return toast(ctx, 'طلب غير صالح');
    if (op === 'o') return openDest(ctx, uid, kind, id);
    const cur = await cdb.getDestination(uid, id, kind); if (!cur.ok) { await toast(ctx, cur.message, true); return showList(ctx, uid, kind, 0); }
    const dest = cur.data;
    if (op === 't') {
      const key = D.SETTING_CODES[args[1]]; if (!key) return toast(ctx, 'طلب غير صالح');
      const r = await cdb.setDestinationFlag(uid, id, key, Number(dest[key]) !== 1);
      if (!r.ok) return toast(ctx, r.message, true);
      return showDest(ctx, kind, r.data);
    }
    if (op === 'k') {
      if (args[1] !== 'u' && args[1] !== 'd') return toast(ctx, 'طلب غير صالح');
      const n = dest.kb_per_row + (args[1] === 'u' ? 1 : -1);
      if (n < D.KB_PER_ROW.MIN || n > D.KB_PER_ROW.MAX) { await toast(ctx, 'عدد الأزرار في الصف من ' + D.KB_PER_ROW.MIN + ' إلى ' + D.KB_PER_ROW.MAX + '.', true); return showDest(ctx, kind, dest); }
      const r = await cdb.setKbPerRow(uid, id, n); return r.ok ? showDest(ctx, kind, r.data) : toast(ctx, r.message, true);
    }
    if (op === 'c') {
      const r = await refresh(ctx, dest);
      if (!r.ok) { await toast(ctx, r.message, true); const again = await cdb.getDestination(uid, id, kind); return again.ok ? showDest(ctx, kind, again.data) : showList(ctx, uid, kind, 0); }
      await toast(ctx, 'تم الفحص'); return showDest(ctx, kind, r.dest);
    }
    if (op === 'x') return show(ctx, DUI.confirmForgetPage({ kind, dest }));
    if (op === 'y') { const r = await cdb.removeDestination(uid, id); await toast(ctx, r.ok ? 'تمت الإزالة' : r.message, !r.ok); return showList(ctx, uid, kind, 0); }
    return toast(ctx, 'طلب غير صالح');
  }

  // إدخال معلّق: إضافة بالمعرّف
  async function handleInput(ctx, p) {
    const uid = ctx.from.id;
    if (typeof ctx.message.text !== 'string' || !ctx.message.text.trim()) { await ctx.reply('أرسل المعرّف نصاً.'); return undefined; }
    const r = await addByRef(ctx, p.dkind, ctx.message.text);
    if (!r.ok) { await ctx.reply(r.message); return undefined; }          // يبقى الإدخال معلّقاً لإعادة المحاولة
    if (h.clearPending) h.clearPending(uid);
    return showDest(ctx, p.dkind, r.dest);
  }

  return { handleCallback, handleInput, chatMemberMiddleware, onMyChatMember, refresh, addByRef, syncKnown, inspect };
}

module.exports = { createDestinations, DEST_ACTS, SYNC_MAX, tgReason, toInfo, GENERIC_ERROR };
