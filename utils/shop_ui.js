'use strict';
// ══════════════════════════════════════════════════════════════════════
//  🏪 واجهة المتجر (للمستخدم وللأدمن) فوق نواة utils/shop.js
//  مستخدم : shop_h_<uid> الرئيسية · shop_c_<uid>_<قسم> · shop_i_<uid>_<id> · shop_b_<uid>_<id>_<كمية>_<سعر متوقَّع>
//           shop_bag_<uid> · shop_hist_<uid> · shop_close   (والقديمان shop_buy_<id>_<uid> وshop_back_<uid> يُحوَّلان)
//  أدمن   : shop_a_home · shop_a_l_<صفحة> · shop_a_i_<id> · shop_a_t_<id> · shop_a_e_<id>_<حقل> · shop_a_n · shop_a_nc_/ne_ · shop_a_r_<أيام>
//  كل أزرار المستخدم مربوطة بـuid صاحب القائمة؛ والأدمن يُفحَص عند كل زر وكل خطوة نص؛ الرسائل HTML مُهرَّبة.
// ══════════════════════════════════════════════════════════════════════
const { money: fmtMoney, EFFECTS, CATEGORIES, MAX_QTY } = require('./shop');

const h = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cur = n => fmtMoney(n) + ' دج';
const ts = v => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : new Date(v).getTime());
const fmtAt = v => { const t = ts(v); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—'; };
const ROWS_PER_PAGE = 5;
const FIELDS = { name: ['الاسم', 'name'], price: ['السعر (رقم صحيح)', 'price'], stock: ['المخزون (رقم، أو - لغير محدود)', 'stock'], disc: ['الخصم % (0–90)', 'discount_pct'], limit: ['حدّ الشراء لكل مستخدم (رقم، أو - لإلغائه)', 'per_user_limit'], desc: ['الوصف (أو - لمسحه)', 'description'] };
const EXP_MSG = '⌛ انتهت صلاحية هذه الخطوة (ربما أُعيد تشغيل البوت). ابدأ إضافة المنتج من جديد.';
const REASONS = {
  not_found: '❌ المنتج غير موجود.', inactive: '❌ المنتج غير متاح الآن.', bad_qty: '❌ كمية غير صالحة.', no_account: '🏦 لا تملك حساباً بنكياً — افتح حساباً من البنك أولاً.',
  frozen: '🚫 حسابك البنكي مجمَّد.', error: '⚠️ حدث خطأ أثناء الشراء. لم يُخصم شيء — حاول بعد قليل.',
};

function createShopUi(deps = {}) {
  const shop = () => deps.shop || require('./shop');
  const eos = (...a) => (deps.eos || require('./helpers').eos)(...a);
  const state = () => deps.state || require('./stateManager');
  const log = deps.log || (() => {});
  const inflight = new Set();
  const isStaff = ctx => !!(ctx && (ctx.isOwner || ctx.isAdmin));
  const uidOf = ctx => String((ctx.from && ctx.from.id) || ctx.uid);
  const numUid = ctx => (ctx.from && ctx.from.id) || ctx.uid; // SHOPFIX: مفتاح الحالة رقمياً ليطابق bot/messages.js
  const answer = (ctx, t, alert) => { try { const r = ctx.answerCbQuery(t, alert ? { show_alert: true } : undefined); return r && r.catch ? r.catch(() => {}) : r; } catch (_) { return undefined; } };
  const btn = (text, data) => ({ text, callback_data: data });
  const send = (ctx, text, rows) => eos(ctx, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
  const priceLine = it => { const p = it.price_info; return p.pct > 0 ? '<s>' + cur(p.base) + '</s> ← <b>' + cur(p.unit) + '</b> (−' + p.pct + '%' + (p.deal ? ' 🔥' : '') + ')' : '<b>' + cur(p.unit) + '</b>'; };
  const stockNote = it => (it.stock == null ? '' : it.stock > 0 ? ' · متبقي ' + it.stock : ' · ❌ نفد');

  // ───────────── المستخدم ─────────────
  async function home(ctx, uid) {
    const [cat, bal] = await Promise.all([shop().catalog(), shop().balanceOf(uid)]);
    let text = '🏪 <b>المتجر</b>\n' + (bal == null ? '🏦 لا تملك حساباً بنكياً بعد.' : '💳 رصيدك: <b>' + cur(bal) + '</b>') + '\n';
    const deal = cat.items.find(i => i.id === cat.deal);
    if (deal) text += '\n🔥 <b>عرض اليوم:</b> ' + h(deal.emoji + ' ' + deal.name) + ' — ' + priceLine(deal) + '\n';
    text += '\nاختر قسماً:';
    const kb = []; if (deal) kb.push([btn('🔥 عرض اليوم: ' + deal.emoji + ' ' + deal.name, 'shop_i_' + uid + '_' + deal.id)]);
    const cats = Object.keys(CATEGORIES).map(c => [c, cat.items.filter(i => i.category === c).length]).filter(x => x[1] > 0);
    for (let i = 0; i < cats.length; i += 2) kb.push(cats.slice(i, i + 2).map(([c, n]) => btn(CATEGORIES[c] + ' (' + n + ')', 'shop_c_' + uid + '_' + c)));
    kb.push([btn('🎒 حقيبتي', 'shop_bag_' + uid), btn('🧾 مشترياتي', 'shop_hist_' + uid)], [btn('✖️ إغلاق', 'shop_close')]);
    return send(ctx, text, kb);
  }
  async function category(ctx, uid, c) {
    if (!CATEGORIES[c]) return home(ctx, uid);
    const cat = await shop().catalog({ category: c });
    const text = CATEGORIES[c] + '\n\n' + (cat.items.length ? cat.items.map(i => h(i.emoji + ' ' + i.name) + ' — ' + priceLine(i) + stockNote(i)).join('\n') : '<i>لا منتجات في هذا القسم.</i>');
    const kb = cat.items.map(i => [btn(i.emoji + ' ' + i.name + ' · ' + fmtMoney(i.price_info.unit), 'shop_i_' + uid + '_' + i.id)]); kb.push([btn('◀️ رجوع', 'shop_h_' + uid)]);
    return send(ctx, text, kb);
  }
  async function item(ctx, uid, id, note) {
    const r = await shop().getItem(id); if (!r || !r.item.active) { answer(ctx, REASONS.not_found, true); return home(ctx, uid); }
    const it = r.item, eff = EFFECTS[it.effect] || EFFECTS.none, bal = await shop().balanceOf(uid);
    const owned = (await shop().bag(uid)).find(b => b.effect === it.effect);
    let text = (note ? note + '\n\n' : '') + h(it.emoji) + ' <b>' + h(it.name) + '</b>\n' + (it.description ? h(it.description) + '\n' : '') + '\n⚙️ ' + h(eff.desc) + (eff.kind === 'timed' ? ' (' + it.effect_value + ' ' + eff.unit + ' لكل شراء)' : eff.kind === 'stock' && it.effect_value > 1 ? ' (' + it.effect_value + ' ' + eff.unit + ' لكل شراء)' : '') + '\n💰 السعر: ' + priceLine(it) + stockNote(it) + (it.per_user_limit ? '\n🔒 حدّك: ' + it.per_user_limit + ' كحد أقصى' : '');
    if (owned) text += '\n🎒 لديك: ' + (owned.qty > 0 ? owned.qty + ' ' + eff.unit : 'فعّال حتى ' + fmtAt(owned.expires_at));
    text += '\n💳 رصيدك: ' + (bal == null ? '—' : cur(bal));
    const kb = [], u = it.price_info.unit, can = it.stock == null || it.stock > 0;
    if (can) { const row = [btn('🛒 شراء بـ ' + fmtMoney(u), ['shop_b', uid, it.id, 1, u].join('_'))]; if (it.effect !== 'box' && (it.stock == null || it.stock >= 3)) row.push(btn('×3 (' + fmtMoney(u * 3) + ')', ['shop_b', uid, it.id, 3, u].join('_'))); kb.push(row); }
    kb.push([btn('◀️ رجوع', 'shop_c_' + uid + '_' + it.category)]);
    return send(ctx, text, kb);
  }
  async function purchase(ctx, uid, id, qty, expect) {
    if (inflight.has(uid)) return answer(ctx, '⏳ جارٍ تنفيذ طلبك السابق…', true);
    inflight.add(uid);
    try {
      const r = await shop().buy({ userId: Number(uid), itemId: id, qty, expect });
      const back = [[btn('🛍 تابع التسوّق', 'shop_h_' + uid), btn('🎒 حقيبتي', 'shop_bag_' + uid)]];
      if (!r.ok) {
        if (r.reason === 'price_changed') { answer(ctx, '🔄 تغيّر السعر — راجع الجديد'); return item(ctx, uid, id, '🔄 تغيّر سعر المنتج إلى <b>' + cur(r.unit) + '</b>.'); }
        let m = REASONS[r.reason];
        if (r.reason === 'insufficient') m = '💸 رصيدك لا يكفي: تحتاج ' + cur(r.need) + ' ورصيدك ' + cur(r.balance) + '.';
        else if (r.reason === 'out_of_stock') m = r.stock > 0 ? '📦 المتبقي ' + r.stock + ' فقط.' : '❌ نفد المخزون.';
        else if (r.reason === 'limit') m = '🔒 بلغتَ حدّك (' + r.limit + ') لهذا المنتج.';
        answer(ctx, m.replace(/<[^>]*>/g, ''), true); return;
      }
      const it = r.item, eff = EFFECTS[r.effect] || EFFECTS.none; answer(ctx, '✅ تم الشراء');
      let text = '✅ <b>تم الشراء!</b>\n' + h(it.emoji + ' ' + it.name) + ' ×' + r.qty + ' — ' + cur(r.total) + (r.pct ? ' (خصم ' + r.pct + '%)' : '') + '\n';
      if (r.effect === 'box') text += '\n🎁 فتحتَ ' + r.multipliers.length + ' صندوق: ' + r.multipliers.map(m => '×' + m).join(' ') + '\n' + (r.reward > 0 ? '💰 ربحت <b>' + cur(r.reward) + '</b>' : '😢 لا شيء هذه المرة') + ' — الصافي: ' + (r.reward - r.total >= 0 ? '+' : '−') + fmtMoney(Math.abs(r.reward - r.total)) + ' دج\n';
      else if (eff.kind !== 'none') { const b = (await shop().bag(uid)).find(x => x.effect === r.effect); text += '\n⚙️ ' + h(eff.desc) + (b ? '\n🎒 ' + (b.qty > 0 ? 'لديك الآن ' + b.qty + ' ' + eff.unit : 'فعّال حتى ' + fmtAt(b.expires_at)) : '') + '\n'; }
      text += '💳 رصيدك الآن: <b>' + cur(r.balance) + '</b>';
      return send(ctx, text, back);
    } catch (e) { log('[ShopUi] purchase: ' + e.message); answer(ctx, REASONS.error, true); } finally { inflight.delete(uid); }
  }
  async function bagView(ctx, uid) {
    const b = await shop().bag(uid);
    const lines = b.map(x => { const e = EFFECTS[x.effect] || EFFECTS.none; return e.label + ' — ' + (x.qty > 0 ? x.qty + ' ' + e.unit : 'حتى ' + fmtAt(x.expires_at)); });
    return send(ctx, '🎒 <b>حقيبتي</b>\n\n' + (lines.length ? lines.map(h).join('\n') : '<i>حقيبتك فارغة.</i>'), [[btn('◀️ رجوع', 'shop_h_' + uid)]]);
  }
  async function historyView(ctx, uid) {
    const p = await shop().history(uid, 10);
    const lines = p.map(x => fmtAt(x.created_at).slice(0, 10) + ' · ' + h(x.item_name) + ' ×' + x.qty + ' · ' + cur(x.total) + (Number(x.reward) > 0 ? ' · 🎁 +' + fmtMoney(x.reward) : ''));
    return send(ctx, '🧾 <b>مشترياتي</b> (آخر 10)\n\n' + (lines.length ? lines.join('\n') : '<i>لا مشتريات بعد.</i>'), [[btn('◀️ رجوع', 'shop_h_' + uid)]]);
  }
  const showStore = ctx => home(ctx, uidOf(ctx));

  // ───────────── الأدمن ─────────────
  const prodLine = i => (i.active ? '🟢' : '⚪') + ' #' + i.id + ' ' + h(i.emoji + ' ' + i.name) + ' — ' + cur(i.price) + (i.discount_pct ? ' (−' + i.discount_pct + '%)' : '') + (i.stock == null ? '' : ' · مخزون ' + i.stock);
  async function adminHome(ctx) {
    const r = await shop().report(1), all = await shop().report(0);
    const text = '🏪 <b>إدارة المتجر</b>\n\n📅 اليوم: ' + cur(r.revenue) + ' (' + r.purchases + ' عملية)\n📈 الكل: ' + cur(all.revenue) + ' (' + all.purchases + ' عملية)' + (all.lowStock.length ? '\n⚠️ مخزون منخفض: ' + all.lowStock.map(i => h(i.emoji + ' ' + i.name) + ' (' + i.stock + ')').join('، ') : '');
    return send(ctx, text, [[btn('📦 المنتجات', 'shop_a_l_0'), btn('➕ منتج جديد', 'shop_a_n')], [btn('📊 اليوم', 'shop_a_r_1'), btn('📊 7 أيام', 'shop_a_r_7')], [btn('📊 30 يوم', 'shop_a_r_30'), btn('📊 الكل', 'shop_a_r_0')], [btn('◀️ رجوع', 'mb_panel')]]);
  }
  async function adminList(ctx, page) {
    const all = (await shop().catalog({ all: true })).items, pages = Math.max(1, Math.ceil(all.length / ROWS_PER_PAGE)), p = Math.min(Math.max(0, page), pages - 1), rows = all.slice(p * ROWS_PER_PAGE, (p + 1) * ROWS_PER_PAGE);
    const kb = rows.map(i => [btn('#' + i.id + ' ' + i.emoji + ' ' + i.name, 'shop_a_i_' + i.id)]), nav = [];
    if (p > 0) nav.push(btn('◀️', 'shop_a_l_' + (p - 1))); if (p + 1 < pages) nav.push(btn('▶️', 'shop_a_l_' + (p + 1))); if (nav.length) kb.push(nav); kb.push([btn('◀️ رجوع', 'shop_a_home')]);
    return send(ctx, '📦 <b>المنتجات</b> — صفحة ' + (p + 1) + '/' + pages + '\n\n' + (rows.length ? rows.map(prodLine).join('\n') : '<i>لا منتجات.</i>'), kb);
  }
  async function adminItem(ctx, id, note) {
    const r = await shop().getItem(id); if (!r) { answer(ctx, REASONS.not_found, true); return adminList(ctx, 0); }
    const it = r.item, eff = EFFECTS[it.effect] || EFFECTS.none;
    const text = (note ? note + '\n\n' : '') + '🛠 <b>#' + it.id + ' ' + h(it.emoji + ' ' + it.name) + '</b>\n' + (it.description ? h(it.description) + '\n' : '') + '\n' + (it.active ? '🟢 مفعّل' : '⚪ موقوف') + '\n💰 السعر: ' + cur(it.price) + ' · الخصم: ' + it.discount_pct + '%\n📦 المخزون: ' + (it.stock == null ? 'غير محدود' : it.stock) + ' · حدّ المستخدم: ' + (it.per_user_limit || '—') + '\n🗂 ' + h(CATEGORIES[it.category] || it.category) + '\n⚙️ ' + h(eff.label) + ' (' + it.effect_value + ')' + (r.deal === it.id ? '\n🔥 عرض اليوم' : '');
    const e = f => 'shop_a_e_' + it.id + '_' + f;
    return send(ctx, text, [[btn(it.active ? '⚪ إيقاف' : '🟢 تفعيل', 'shop_a_t_' + it.id)], [btn('✏️ الاسم', e('name')), btn('💰 السعر', e('price'))], [btn('📦 المخزون', e('stock')), btn('🏷 الخصم', e('disc'))], [btn('🔒 حدّ المستخدم', e('limit')), btn('📝 الوصف', e('desc'))], [btn('◀️ القائمة', 'shop_a_l_0')]]);
  }
  async function adminReport(ctx, days) {
    const r = await shop().report(days);
    const text = '📊 <b>تقرير المبيعات — ' + (days === 0 ? 'الكل' : days === 1 ? 'اليوم' : 'آخر ' + days + ' يوماً') + '</b>\n\n💰 الإيرادات: <b>' + cur(r.revenue) + '</b>\n🧾 العمليات: ' + r.purchases + ' (' + r.buyers + ' مشترٍ)\n📦 الوحدات: ' + r.units +
      '\n\n🏆 <b>الأكثر مبيعاً</b>\n' + (r.topItems.length ? r.topItems.map(x => h(x.item_name) + ' — ' + x.units + ' وحدة · ' + cur(x.revenue)).join('\n') : '—') + '\n\n👑 <b>أفضل المشترين</b>\n' + (r.topBuyers.length ? r.topBuyers.map(x => '<code>' + x.user_id + '</code> — ' + cur(x.spent) + ' (' + x.purchases + ')').join('\n') : '—') + (r.lowStock.length ? '\n\n⚠️ <b>مخزون منخفض</b>\n' + r.lowStock.map(i => h(i.emoji + ' ' + i.name) + ' — ' + i.stock).join('\n') : '');
    return send(ctx, text, [[btn('اليوم', 'shop_a_r_1'), btn('7', 'shop_a_r_7'), btn('30', 'shop_a_r_30'), btn('الكل', 'shop_a_r_0')], [btn('◀️ رجوع', 'shop_a_home')]]);
  }
  const prompt = (ctx, t) => ctx.reply(t + '\n(أو /cancel)').catch(() => {});
  async function wizardNext(ctx, st) {
    const d = st.data || {}, set = s => state().setState(numUid(ctx), { type: 'shop_step_new', ...s });
    if (!d.name) { await set({ step: 'name', data: d }); return prompt(ctx, '➕ <b>منتج جديد</b>\nاكتب اسم المنتج:'); }
    if (!d.emoji) { await set({ step: 'emoji', data: d }); return prompt(ctx, 'اكتب إيموجي المنتج (واحد):'); }
    if (d.price == null) { await set({ step: 'price', data: d }); return prompt(ctx, 'اكتب السعر (رقم صحيح):'); }
    if (d.description == null) { await set({ step: 'desc', data: d }); return prompt(ctx, 'اكتب وصفاً قصيراً (أو - للتخطّي):'); }
    if (!d.category) { await set({ step: 'cat', data: d }); return send(ctx, 'اختر القسم:', [Object.keys(CATEGORIES).map(c => btn(CATEGORIES[c], 'shop_a_nc_' + c)), [btn('✖️ إلغاء', 'shop_a_x')]]); }
    if (!d.effect) { await set({ step: 'effect', data: d }); return send(ctx, 'اختر تأثير المنتج:\n\n' + Object.keys(EFFECTS).map(k => EFFECTS[k].label + ' — ' + h(EFFECTS[k].desc)).join('\n'), [Object.keys(EFFECTS).map(k => btn(EFFECTS[k].label, 'shop_a_ne_' + k)), [btn('✖️ إلغاء', 'shop_a_x')]]); }
    const k = EFFECTS[d.effect].kind;
    if (d.effect_value == null) { if (k === 'none') d.effect_value = 1; else if (k === 'instant') d.effect_value = 1; else { await set({ step: 'value', data: d }); return prompt(ctx, k === 'timed' ? 'كم ساعة يدوم التأثير لكل شراء؟ (مثلاً 24)' : 'كم وحدة تُمنح لكل شراء؟ (مثلاً 1)'); } }
    if (d.stock === undefined) { await set({ step: 'stock', data: d }); return prompt(ctx, 'اكتب المخزون (رقم، أو - لغير محدود):'); }
    const r = await shop().createItem(d); await state().delState(numUid(ctx));
    if (!r.ok) return ctx.reply('❌ ' + r.error).catch(() => {});
    return adminItem(ctx, r.id, '✅ أُضيف المنتج.');
  }
  async function handleText(ctx, st) {
    if (!st || !isStaff(ctx)) return false;
    const text = String(ctx.message && ctx.message.text != null ? ctx.message.text : '').trim();
    if (st.type === 'shop_step_edit') {
      await state().delState(numUid(ctx)); const f = FIELDS[st.field]; if (!f || text.startsWith('/')) { await ctx.reply('❌ أُلغي التعديل.').catch(() => {}); return true; }
      const patch = { [f[1]]: f[1] === 'description' && text === '-' ? '' : text };
      const r = await shop().updateItem(st.id, patch); if (!r.ok) { await ctx.reply('❌ ' + r.error).catch(() => {}); return true; }
      await adminItem(ctx, st.id, '✅ تم التحديث.'); return true;
    }
    if (st.type === 'shop_step_new') {
      if (text.startsWith('/')) { await state().delState(numUid(ctx)); await ctx.reply('❌ أُلغيت إضافة المنتج.').catch(() => {}); return true; }
      const d = { ...(st.data || {}) }, v = (f, val) => require('./shop').validateItem({ [f]: val }, true);
      const bad = e => ctx.reply('❌ ' + e).catch(() => {});
      if (st.step === 'name') { const x = v('name', text); if (!x.ok) { await bad(x.error); return true; } d.name = x.value.name; }
      else if (st.step === 'emoji') { const x = v('emoji', text); if (!x.ok) { await bad(x.error); return true; } d.emoji = x.value.emoji; }
      else if (st.step === 'price') { const x = v('price', text); if (!x.ok) { await bad(x.error); return true; } d.price = x.value.price; }
      else if (st.step === 'desc') { const x = v('description', text === '-' ? '' : text); if (!x.ok) { await bad(x.error); return true; } d.description = x.value.description; }
      else if (st.step === 'value') { const x = v('effect_value', text); if (!x.ok) { await bad(x.error); return true; } d.effect_value = x.value.effect_value; }
      else if (st.step === 'stock') { const x = v('stock', text); if (!x.ok) { await bad(x.error); return true; } d.stock = x.value.stock; }
      else { await bad('اضغط أحد الأزرار أعلاه.'); return true; }
      await wizardNext(ctx, { data: d }); return true;
    }
    return false;
  }

  // ───────────── الموزّع ─────────────
  async function handleCallback(ctx, data) {
    try {
      let m;
      if (data === 'shop_close') { answer(ctx); try { await ctx.deleteMessage(); } catch (_) { /* لا يهم */ } return true; }
      if ((m = /^shop_a_(.+)$/.exec(data))) {
        if (!isStaff(ctx)) { answer(ctx, '🚫', true); return true; }
        const a = m[1]; let x; answer(ctx);
        if (a === 'home') await adminHome(ctx);
        else if ((x = /^l_(\d{1,4})$/.exec(a))) await adminList(ctx, Number(x[1]));
        else if ((x = /^i_(\d{1,9})$/.exec(a))) await adminItem(ctx, Number(x[1]));
        else if ((x = /^t_(\d{1,9})$/.exec(a))) { const r = await shop().getItem(Number(x[1])); if (r) await shop().updateItem(r.item.id, { active: !r.item.active }); await adminItem(ctx, Number(x[1]), r ? (r.item.active ? '⚪ أُوقف المنتج.' : '🟢 فُعِّل المنتج.') : undefined); }
        else if ((x = /^e_(\d{1,9})_(name|price|stock|disc|limit|desc)$/.exec(a))) { await state().setState(numUid(ctx), { type: 'shop_step_edit', id: Number(x[1]), field: x[2] }); await prompt(ctx, '✏️ اكتب ' + FIELDS[x[2]][0] + ':'); }
        else if (a === 'n') await wizardNext(ctx, { data: {} });
        else if ((x = /^nc_(\w+)$/.exec(a))) { const st = await state().getStateAsync(numUid(ctx)); if (st && st.type === 'shop_step_new' && CATEGORIES[x[1]]) await wizardNext(ctx, { data: { ...st.data, category: x[1] } }); else await ctx.reply(EXP_MSG).catch(() => {}); }
        else if ((x = /^ne_(\w+)$/.exec(a))) { const st = await state().getStateAsync(numUid(ctx)); if (st && st.type === 'shop_step_new' && EFFECTS[x[1]]) await wizardNext(ctx, { data: { ...st.data, effect: x[1] } }); else await ctx.reply(EXP_MSG).catch(() => {}); }
        else if (a === 'x') { await state().delState(numUid(ctx)); await adminHome(ctx); }
        else if ((x = /^r_(0|1|7|30)$/.exec(a))) await adminReport(ctx, Number(x[1]));
        return true;
      }
      // مستخدم: legacy أولاً
      if ((m = /^shop_buy_(\d{1,9})_(\d{1,15})$/.exec(data))) { if (m[2] !== uidOf(ctx)) { answer(ctx, '🚫 هذه ليست قائمتك', true); return true; } answer(ctx); await item(ctx, m[2], Number(m[1])); return true; }
      if ((m = /^shop_back_(\d{1,15})$/.exec(data))) { if (m[1] !== uidOf(ctx)) { answer(ctx, '🚫 هذه ليست قائمتك', true); return true; } answer(ctx); await home(ctx, m[1]); return true; }
      const U = /^shop_(h|bag|hist)_(\d{1,15})$/.exec(data) || /^shop_c_(\d{1,15})_(\w+)$/.exec(data) || /^shop_i_(\d{1,15})_(\d{1,9})$/.exec(data) || /^shop_b_(\d{1,15})_(\d{1,9})_(\d{1,2})_(\d{1,9})$/.exec(data);
      if (!U) return false;
      const kind = U[0].split('_')[1], uid = kind === 'h' || kind === 'bag' || kind === 'hist' ? U[2] : U[1];
      if (uid !== uidOf(ctx)) { answer(ctx, '🚫 هذه ليست قائمتك', true); return true; }
      if (kind !== 'b') answer(ctx);
      if (kind === 'h') await home(ctx, uid); else if (kind === 'bag') await bagView(ctx, uid); else if (kind === 'hist') await historyView(ctx, uid);
      else if (kind === 'c') await category(ctx, uid, U[2]); else if (kind === 'i') await item(ctx, uid, Number(U[2]));
      else await purchase(ctx, uid, Number(U[2]), Number(U[3]), Number(U[4]));
      return true;
    } catch (e) { log('[ShopUi] ' + e.message); answer(ctx, '⚠️ حدث خطأ، حاول مجدداً', true); return true; }
  }
  async function showAdmin(ctx) { if (!isStaff(ctx)) return answer(ctx, '🚫', true); try { answer(ctx); return await adminHome(ctx); } catch (e) { log('[ShopUi] admin: ' + e.message); return answer(ctx, '⚠️ تعذّر فتح لوحة المتجر', true); } }

  return { showStore, showAdmin, handleCallback, handleText, MAX_QTY, ROWS_PER_PAGE };
}

module.exports = { createShopUi, ...createShopUi({ log: m => { try { require('./logger').error(m); } catch (_) { console.error(m); } } }) };
