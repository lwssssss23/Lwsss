'use strict';
/* SECOPS-MANAGED:p3 — تبويب 🛡 Ops: بناء DOM فقط (لا HTML خام من نص خارجي). يستعمل API/$/toast من الصفحة. */
(function () {
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) { if (k === 'style') n.style.cssText = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n[k] = v; }
    for (const c of kids.flat()) if (c != null && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return n;
  };
  const svg = (tag, attrs) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v); return n; };
  const card = (...k) => el('div', { style: 'background:var(--s2);border:1px solid var(--border);border-radius:var(--r);padding:12px;margin:8px 0;overflow-wrap:anywhere' }, ...k);
  const title = (t) => el('div', { style: 'font-weight:800;font-size:13px;margin-bottom:8px' }, t);
  const btn = (t, f, st) => el('button', { onclick: f, style: 'padding:8px 12px;border-radius:10px;border:1px solid var(--border2);background:var(--s3);color:var(--text);font-size:12px;font-weight:700;margin:3px;cursor:pointer;' + (st || '') }, t);
  const sel = (opts, val, f) => { const s = el('select', { style: 'padding:8px;border-radius:10px;background:var(--s3);color:var(--text);border:1px solid var(--border2);font-size:12px;max-width:100%;margin:3px' }, opts.map(o => el('option', { value: o[0] }, o[1]))); s.value = val; s.addEventListener('change', () => f(s.value)); return s; };
  const small = (t) => el('div', { style: 'font-size:11px;color:var(--text2);line-height:1.7' }, t);
  const when = (x) => { const d = new Date(x); return isNaN(d) ? '' : d.toLocaleString('ar', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }); };
  const call = async (fn) => { try { return await fn(); } catch (e) { let m = 'تعذّر تنفيذ الطلب'; try { m = JSON.parse(e.message).error || m; } catch (_) {} toast(m, 'err'); return null; } };
  const S = { chat: '', mode: '', hours: 24, thr: 'confirmed' };

  function kpi(label, val) { return el('div', { style: 'background:var(--s2);border:1px solid var(--border);border-radius:var(--r-sm);padding:10px;text-align:center' }, el('div', { style: 'font-size:22px;font-weight:900;color:var(--accent)' }, val), small(label)); }
  function chart(hourly) {
    const W = 240, Hh = 70, max = Math.max(1, ...hourly.map(x => x.enforce + x.shadow)), s = svg('svg', { viewBox: '0 0 ' + W + ' ' + (Hh + 14), width: '100%', role: 'img' });
    hourly.forEach((x, i) => {
      const bw = W / 24, e = (x.enforce / max) * Hh, h2 = (x.shadow / max) * Hh;
      s.append(svg('rect', { x: i * bw + 1, y: Hh - e, width: bw - 2, height: e, fill: '#7c6fff' }), svg('rect', { x: i * bw + 1, y: Hh - e - h2, width: bw - 2, height: h2, fill: '#ffd740' }));
      if (i % 6 === 0) { const t = svg('text', { x: i * bw + 1, y: Hh + 11, fill: '#8888bb', 'font-size': '8' }); t.textContent = String(x.h); s.append(t); }
    });
    return s;
  }
  const box = (id) => el('div', { id });
  const fill = (id, ...k) => { const b = document.getElementById(id); if (b) b.replaceChildren(...k); };

  async function loadTimeline() {
    if (!S.chat) return fill('ops-tl', small('اختر قروباً.'));
    const r = await call(() => API.get('/admin/security/groups/' + S.chat + '/timeline?hours=' + S.hours + (S.mode ? '&mode=' + S.mode : '') + '&limit=100'));
    if (!r) return; fill('ops-tl', ...(r.items.length ? r.items.slice(0, 40).map(i => el('div', { style: 'font-size:12px;padding:5px 0;border-bottom:1px solid var(--border)' },
      (i.action_mode === 'shadow' ? '🕶 ' : i.action_mode === 'undo' ? '⏪ ' : '⚡ ') + when(i.to) + ' · ' + i.action_type + (i.rule_key ? ' · ' + i.rule_key : '') + (i.count > 1 ? ' ×' + i.count : '') + (i.undone ? ' (مُتراجَع)' : ''))) : [small('لا أحداث.')]));
  }
  async function loadDiff() {
    if (!S.chat) return fill('ops-df', small('اختر قروباً.'));
    const r = await call(() => API.get('/admin/security/groups/' + S.chat + '/snapshots')); if (!r) return;
    if (r.items.length < 2) return fill('ops-df', small('تلزم لقطتان على الأقل.'));
    const opts = r.items.map(x => [String(x.id), '#' + x.id + ' ' + x.label]), pick = { a: opts[1][0], b: opts[0][0] }, out = box('ops-dfo');
    fill('ops-df', small('قبل:'), sel(opts, pick.a, v => { pick.a = v; }), small('بعد:'), sel(opts, pick.b, v => { pick.b = v; }),
      btn('قارن', async () => { const d = await call(() => API.get('/admin/security/groups/' + S.chat + '/snapshots/diff?from=' + pick.a + '&to=' + pick.b)); if (!d) return;
        fill('ops-dfo', ...(d.changes.length ? d.changes.slice(0, 40).map(c => el('div', { style: 'font-size:12px;padding:4px 0' }, c.group + '.' + c.key + ': ' + JSON.stringify(c.from) + ' ← ' + JSON.stringify(c.to))) : [small('لا فروق.')])); }), out);
  }
  function undoView(r, final) {
    const lines = r.items.slice(0, 12).map(i => el('div', { style: 'font-size:12px;padding:3px 0' }, (i.status === 'revert' ? '↩️ ' : i.status === 'conflict' ? '⚠️ ' : '🚫 ') + i.type + (i.target ? ' #' + i.target : '') + ' — ' + (i.status === 'revert' ? (i.desc || '') : (i.reason || ''))));
    const head = small((final ? 'نُفِّذ: ' + r.applied + ' · فشل: ' + r.failed + ' · نُفِّذ سابقاً: ' + r.raced + ' | ' : '') + 'قابل: ' + r.counts.revert + ' · تعارض: ' + r.counts.conflict + ' · غير قابل: ' + r.counts.irreversible);
    const kids = [head, ...lines];
    if (!final && r.counts.revert > 0) {
      let armed = false, t = null;
      const b = btn('تنفيذ التراجع (' + r.counts.revert + ')', async () => {
        if (!armed) { armed = true; b.textContent = 'اضغط مجدداً للتأكيد'; b.style.background = 'var(--red)'; t = setTimeout(() => { armed = false; b.textContent = 'تنفيذ التراجع (' + r.counts.revert + ')'; b.style.background = 'var(--s3)'; }, 5000); return; }
        clearTimeout(t); b.disabled = true; const x = await call(() => API.post('/admin/security/groups/' + S.chat + '/undo', { minutes: 10, dryRun: false })); if (x) fill('ops-ud', undoView(x, true)); else b.disabled = false; });
      kids.push(b);
    }
    return el('div', {}, ...kids);
  }
  async function loadThreats() {
    const r = await call(() => API.get('/admin/security/threats?limit=30&status=' + S.thr)); if (!r) return;
    const owner = typeof _isOwner !== 'undefined' && _isOwner;
    fill('ops-th', ...(r.items.length ? r.items.map(t => el('div', { style: 'padding:7px 0;border-bottom:1px solid var(--border)' },
      el('div', { style: 'font-size:12px;font-weight:700' }, (t.kind === 'user' ? '👤 ' : t.kind === 'domain' ? '🌐 ' : '🧬 ') + t.fingerprint), small('حالة: ' + t.status + ' · قروبات: ' + t.groups + ' · رصدات: ' + t.hits + ' · ' + when(t.last_seen)),
      ...['confirmed:✅ تأكيد', 'dismissed:🚫 تجاهل', 'watch:👁 مراقبة'].map(x => { const [st, lb] = x.split(':'); const b = btn(lb, async () => { const o = await call(() => API.post('/admin/security/threats/' + t.id + '/status', { status: st })); if (o) { toast('تم', ''); loadThreats(); } }, 'padding:5px 9px;font-size:11px;' + (owner ? '' : 'opacity:.4')); b.disabled = !owner; return b; }))) : [small('لا نتائج.')]));
  }
  window.loadOps = async function () {
    const root = document.getElementById('pg'); root.replaceChildren(el('div', { className: 'spin' }));
    const o = await call(() => API.get('/admin/security/overview')); if (!o) return root.replaceChildren(card(small('تعذّر تحميل البيانات.')));
    if (!S.chat && o.groups.length) S.chat = o.groups[0].chat_id;
    const gsel = sel(o.groups.map(g => [g.chat_id, (g.title || g.chat_id) + ' — ' + g.score]), S.chat, v => { S.chat = v; loadTimeline(); loadDiff(); fill('ops-ud', small('اضغط «معاينة».')); });
    root.replaceChildren(
      el('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:8px 0' }, kpi('متوسط الدرجة', o.avgScore + '/100'), kpi('تهديدات نشطة 24س', o.kpi.threats24h), kpi('إجراءات Shadow 24س', o.kpi.shadow24h), kpi('إجراءات طوارئ 24س', o.kpi.emergency24h)),
      card(title('الإجراءات حسب الساعة (UTC) — ⚡ فعلي / 🕶 ظل'), chart(o.hourly)),
      card(title('القروب'), gsel, small(o.groupCount + ' قروب ظاهر لك · الدرجة غير المتحقَّق منها مسقوفة بـ70')),
      card(title('الخط الزمني'), sel([['', 'الكل'], ['enforce', 'فعلي'], ['shadow', 'ظل'], ['undo', 'تراجع']], S.mode, v => { S.mode = v; loadTimeline(); }), sel([['6', '6س'], ['24', '24س'], ['72', '72س']], String(S.hours), v => { S.hours = +v; loadTimeline(); }), box('ops-tl')),
      card(title('مقارنة اللقطات (قبل الاستعادة)'), box('ops-df')),
      card(title('⏪ تراجع آخر 10 دقائق'), btn('معاينة (Dry-Run)', async () => { if (!S.chat) return; const r = await call(() => API.post('/admin/security/groups/' + S.chat + '/undo', { minutes: 10, dryRun: true })); if (r) fill('ops-ud', undoView(r, false)); }), box('ops-ud')),
      card(title('التهديدات'), sel([['confirmed', 'مؤكَّدة'], ['watch', 'مراقبة'], ['dismissed', 'متجاهَلة'], ['all', 'الكل']], S.thr, v => { S.thr = v; loadThreats(); }), box('ops-th')));
    fill('ops-ud', small('اضغط «معاينة».')); loadTimeline(); loadDiff(); loadThreats();
  };
})();
