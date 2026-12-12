'use strict';
/**
 * utils/campaign_dest.js — وجهات النشر: تصنيف المحادثة وتقييم صلاحيات البوت (المرحلة 4). نقية بلا اعتماديات.
 *
 * مرجع التوثيق (تحقق منه في هذه الجلسة): ChatMemberAdministrator.can_post_messages «للقنوات فقط»، can_edit_messages «يعدّل رسائل الآخرين
 * ويثبّت، للقنوات فقط»، can_pin_messages «للقروبات والقروبات الخارقة فقط»، can_delete_messages. القنوات: النشر يتطلب مشرفاً بصلاحية النشر.
 * غير متحقَّق منه: صلاحيات الإرسال المفصّلة (can_send_photos/videos/documents/audios/polls) أضافها Bot API 6.5 ولم أقرأها من الصفحة الرسمية
 * في هذه الجلسة؛ لذا الغائب منها يُعامَل «مسموحاً» ما لم يُنفَ صراحة (=== false)، ويُحترم النفي القديم can_send_media_messages.
 * مشرف القروب يُعامَل قادراً على الإرسال بأنواعه كلها (لا يخضع لصلاحيات الأعضاء الافتراضية). لا يُعلَن «يستطيع النشر» دون سبب موثّق.
 */
const KINDS = Object.freeze(['group', 'channel']);
const CHAT_TYPES = Object.freeze(['group', 'supergroup', 'channel']);
const BOT_STATUSES = Object.freeze(['administrator', 'member', 'restricted', 'left', 'kicked', 'unknown']);
const ACTIVE = Object.freeze(['administrator', 'member', 'restricted']);
const CONTENT = Object.freeze(['text', 'photo', 'video', 'file', 'audio', 'poll']);
const PERM_KEYS = Object.freeze(['post', ...CONTENT, 'delete', 'edit', 'pin']);
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

const kindOfChatType = (t) => (t === 'channel' ? 'channel' : t === 'group' || t === 'supergroup' ? 'group' : null);

function normalizeStatus(member) {
  if (!member || typeof member.status !== 'string') return 'unknown';
  const s = member.status;
  if (s === 'restricted' && member.is_member === false) return 'left';       // مقيَّد لكنه خرج
  if (s === 'creator') return 'administrator';
  return BOT_STATUSES.includes(s) && s !== 'unknown' ? s : 'unknown';
}
const emptyPerms = () => Object.fromEntries(PERM_KEYS.map((k) => [k, false]));
const flagTrue = (v) => v === true;
const notFalse = (v) => v !== false;

/**
 * تقييم صلاحيات البوت في محادثة. المدخلات: kind ('group'|'channel')، chat (كائن getChat: يُقرأ منه permissions للقروبات)، member (ChatMember للبوت).
 * المخرجات: { botStatus, canPublish, perms:{post,text,photo,video,file,audio,poll,delete,edit,pin}, reasons:[عربي] } ولا ترمي أبداً.
 */
function evaluateAccess(arg) {
  const { kind, chat, member } = arg && typeof arg === 'object' ? arg : {};
  const perms = emptyPerms(); const reasons = [];
  let status;
  try { status = normalizeStatus(member); } catch (_) { status = 'unknown'; }
  if (!ACTIVE.includes(status)) {
    reasons.push(status === 'kicked' ? 'البوت محظور من هذه المحادثة.' : status === 'left' ? 'البوت ليس عضواً في هذه المحادثة.' : 'تعذّر معرفة حالة البوت في المحادثة.');
    return { botStatus: status, canPublish: false, perms, reasons };
  }
  const m = member || {};
  if (kind === 'channel') {
    if (status !== 'administrator') reasons.push('في القنوات يجب أن يكون البوت مشرفاً.');
    else if (!flagTrue(m.can_post_messages)) reasons.push('ينقص البوت صلاحية نشر الرسائل في القناة.');
    else { perms.post = true; for (const c of CONTENT) perms[c] = true; }
    if (status === 'administrator') { perms.delete = flagTrue(m.can_delete_messages); perms.edit = flagTrue(m.can_edit_messages); perms.pin = perms.edit; }   // تثبيت القنوات ضمن can_edit_messages
  } else if (kind === 'group') {
    if (status === 'administrator') {
      for (const c of CONTENT) perms[c] = true; perms.post = true;
      perms.delete = flagTrue(m.can_delete_messages); perms.pin = flagTrue(m.can_pin_messages);
    } else {
      const src = status === 'restricted' ? m : ((chat && chat.permissions) || {});
      const text = notFalse(src.can_send_messages); const media = notFalse(src.can_send_media_messages);
      perms.text = text; perms.photo = text && media && notFalse(src.can_send_photos); perms.video = text && media && notFalse(src.can_send_videos);
      perms.file = text && media && notFalse(src.can_send_documents); perms.audio = text && media && notFalse(src.can_send_audios); perms.poll = text && notFalse(src.can_send_polls);
      perms.post = CONTENT.some((c) => perms[c]);
      if (!perms.post) reasons.push('صلاحيات الإرسال للبوت في هذا القروب مغلقة.');
    }
    perms.edit = perms.post;                                                  // تعديل رسائل البوت نفسه
  } else reasons.push('نوع الوجهة غير معروف.');
  return { botStatus: status, canPublish: perms.post, perms, reasons };
}

const parsePerms = (v) => {
  let o = v;
  if (typeof v === 'string') { try { o = JSON.parse(v); } catch (_) { o = null; } }
  const out = emptyPerms();
  if (o && typeof o === 'object' && !Array.isArray(o)) for (const k of PERM_KEYS) out[k] = o[k] === true;
  return out;
};
const permsToJson = (perms) => JSON.stringify(parsePerms(perms));

const STATE = Object.freeze({ DISABLED: 'معطل', OFFLINE: 'غير متصل', UNSET: 'لم يتم الإعداد', READY: 'جاهز للنشر', NO_PERM: 'لا توجد صلاحية' });
function destState(d) {
  if (!d) return STATE.UNSET;
  if (Number(d.enabled) !== 1) return STATE.DISABLED;
  if (!ACTIVE.includes(d.bot_status)) return d.bot_status === 'unknown' ? STATE.UNSET : STATE.OFFLINE;
  if (!d.checked_at) return STATE.UNSET;
  return Number(d.can_publish) === 1 ? STATE.READY : STATE.NO_PERM;
}
const SETTING_KEYS = Object.freeze({ enabled: 'تفعيل الوجهة', allow_text: 'نص', allow_photo: 'صور', allow_video: 'فيديو', allow_file: 'ملفات', allow_interactive: 'تفاعلي' });
const SETTING_CODES = Object.freeze({ e: 'enabled', t: 'allow_text', p: 'allow_photo', v: 'allow_video', f: 'allow_file', i: 'allow_interactive' });
const KB_PER_ROW = Object.freeze({ MIN: 1, MAX: 8, DEFAULT: 2 });

/** المسموح فعلياً = إعدادات المالك ∧ صلاحيات البوت. 'blocked' = مفعّل عند المالك لكن محجوب بالصلاحية. */
function effectiveAllowed(d) {
  const perms = parsePerms(d && d.perms); const on = (k) => Number(d && d[k]) === 1;
  const live = !!d && Number(d.enabled) === 1 && ACTIVE.includes(d.bot_status) && Number(d.can_publish) === 1;
  const calc = (setting, perm) => ({ setting: on(setting), perm: perms[perm], effective: live && on(setting) && perms[perm] });
  const r = { text: calc('allow_text', 'text'), photo: calc('allow_photo', 'photo'), video: calc('allow_video', 'video'), file: calc('allow_file', 'file'), interactive: calc('allow_interactive', 'text') };
  r.blocked = Object.entries(r).filter(([, v]) => v && typeof v === 'object' && v.setting && !v.perm).map(([k]) => k);
  return r;
}

/** مرجع محادثة من نص المالك: @name أو t.me/name أو رقم. روابط الدعوة لا تُحلّ (لا يمكن للبوت قراءتها قبل الانضمام). */
function parseChatRef(text) {
  if (typeof text !== 'string') return { error: 'أرسل معرّف القناة أو القروب نصاً.' };
  const s = text.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!s || s.length > 200) return { error: 'المعرّف فارغ أو طويل.' };
  if (/t\.me\/(?:\+|joinchat\/)/i.test(s) || /^tg:\/\/join/i.test(s)) return { error: 'روابط الدعوة لا تكفي. أرسل @اسم_المستخدم أو الرقم (-100...).' };
  let m = s.match(/^@?([A-Za-z][A-Za-z0-9_]{3,31})$/);
  if (m) return { chat: '@' + m[1] };
  m = s.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z][A-Za-z0-9_]{3,31})\/?(?:\?.*)?$/i);
  if (m) return { chat: '@' + m[1] };
  if (/^-?\d{5,16}$/.test(s)) { const n = Number(s); if (Number.isSafeInteger(n) && n !== 0) return { chat: n }; }
  return { error: 'صيغة غير مفهومة. أرسل @اسم_المستخدم أو t.me/اسم أو الرقم (-100...).' };
}

module.exports = {
  KINDS, CHAT_TYPES, BOT_STATUSES, ACTIVE, CONTENT, PERM_KEYS, USERNAME_RE, STATE, SETTING_KEYS, SETTING_CODES, KB_PER_ROW,
  kindOfChatType, normalizeStatus, evaluateAccess, parsePerms, permsToJson, destState, effectiveAllowed, parseChatRef,
};
