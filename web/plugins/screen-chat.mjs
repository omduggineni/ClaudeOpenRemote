// The chat screen: the header, the message list (messages, tool cards, permission and question cards, the spinner), loading earlier messages, and the box to reply in. A `chat-view` plugin may draw the list incrementally; renderers, `md-blocks` and the like are other plugins'.
export default function screenChat(ctx) {
  const host = ctx.require('host');
  const { ICON, S, answerPerm, answerQuestion, base, chatHarness, closeChat, curH, devName, esc, extLeave, hDot, hOf, kernel, loadOlder, mountSlot, multiH, opts, refresh, sendChat, setView, viewScope } = host.app;
  const comp = () => ctx.inject('composer');
  const md = (t) => ctx.inject('markdown')?.md(t) ?? esc(t);

  function toolHTML(m, open) {
    const kids = m.kids?.length ? `<div class="kids">${m.kids.map((k) => `<div class="kid ${k.err ? 'err' : ''}"><span class="st">${k.res == null ? '…' : k.err ? '✕' : '✓'}</span><b>${esc(k.name)}</b><span class="arg">${esc(k.t)}</span></div>`).join('')}</div>` : '';
    const cnt = m.kids?.length ? `<span class="cnt">${m.kids.length} step${m.kids.length > 1 ? 's' : ''}</span>` : '';
    return `<details class="tool ${m.err ? 'err' : ''}" data-id="${esc(m.id)}" ${open ? 'open' : ''}><summary><span class="st">${m.res == null ? '…' : m.err ? '✕' : '✓'}</span><span class="nm">${esc(m.name)}</span><span class="arg">${esc(m.t)}</span>${cnt}</summary><pre>${esc(m.t)}</pre>${kids}${m.res != null ? `<pre class="res">${esc(m.res)}</pre>` : ''}</details>`;
  }
  function customHTML(m, c) {
    const reg = kernel?.registry('renderers'); if (!reg?.size) return undefined;
    const fn = reg.get(m.r === 't' ? `tool:${m.name}` : `msg:${m.r}`); if (!fn) return undefined;
    try { const h = fn(m, { esc, md, open: c.open.has(m.id), chat: c }); return typeof h === 'string' ? h : undefined; } catch (e) { console.error('renderer failed', e); return undefined; }
  }
  function msgsParts() {
    const c = S.chat; c.open ||= new Set();
    const items = c.msgs.map((m) => customHTML(m, c) ?? (m.r === 'u' ? `<div class="u">${esc(m.t)}</div>` : m.r === 'a' ? `<div class="a">${md(m.t)}</div>`
      : m.r === 'c' ? `<div class="divider"><span>${esc(m.t)}</span></div>` : m.r === 's' ? `<div class="note">${esc(m.t)}</div>`
      : m.r === 'b' ? `<div class="btw"><div class="bq"><b>/btw</b> ${esc(m.q)}<button class="bx" data-x="${c.msgs.indexOf(m)}" aria-label="Dismiss">✕</button></div>${m.loading ? '<div class="spin">●●●</div>' : `<div class="${m.err ? 'err-t' : 'a'}">${md(m.a || '')}</div>`}</div>`
      : toolHTML(m, c.open.has(m.id))));
    const qs = (c.questions || []).map(questionHTML).join('');
    const perms = c.pending.map((p) => `<div class="perm" data-rid="${esc(p.requestId)}"><h3>Allow ${esc(p.tool)}?</h3>${p.description ? `<div style="color:var(--sec);margin-bottom:6px">${esc(p.description)}</div>` : ''}<code>${esc(p.detail)}</code>
      <div class="acts"><button class="allow" data-a="1">Allow</button>${p.canRemember ? '<button data-a="1" data-r="1">Always allow</button>' : ''}<button class="deny" data-a="0">Deny</button></div></div>`).join('');
    const older = c.histStart > 0 ? `<button class="older" id="older">${c.loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages'}</button>` : '';
    return { older, items, rest: `${perms}${qs}${c.running && !c.pending.length && !c.questions?.length ? `<div class="spin">${c.status ? esc(c.status) + ' ' : ''}●●●</div>` : ''}${c.error ? `<div class="err-t">${esc(c.error)}</div>` : ''}` };
  }
  const msgsHTML = () => { const p = msgsParts(); return p.older + p.items.join('') + p.rest; };
  function renderChat(keepScroll) { return document.getElementById('msgs') ? updateMsgs(keepScroll) : buildChat(); }
  const chatTitleHTML = (c) => (multiH() || chatHarness(c) !== 'claude' ? hDot(hOf(chatHarness(c))) : '') + esc(base(c.cwd)) + (S.devices.length > 1 && devName(c.dev) ? `<small class="devtag">${esc(devName(c.dev))}</small>` : '');
  function buildChat() {
    const c = S.chat;
    setView(`<div class="screen"><div class="chat-head"><button class="circle sm" id="back" aria-label="Back">‹</button><b>${chatTitleHTML(c)}</b><span class="chat-actions" id="chat-actions"></span></div>
      <div class="msgs" id="msgs"></div>${(comp()?.html('reply', 'Reply') ?? '')}</div>`);
    const m = document.getElementById('msgs');
    m.addEventListener('scroll', () => { if (m.scrollTop < 400 && S.chat?.histStart && !S.chat.histErr) loadOlder(); }, { passive: true });
    m.addEventListener('toggle', (e) => { const d = e.target; if (d.matches?.('details.tool')) (d.open ? S.chat.open.add(d.dataset.id) : S.chat.open.delete(d.dataset.id)); }, true);
    document.getElementById('back').onclick = closeChat;
    mountSlot('chat-actions', document.getElementById('chat-actions'), { chat: S.chat, info: () => S.info });
    comp()?.wire('reply', sendChat);
    updateMsgs(false);
  }
  function updateMsgs(keepScroll) {
    const c = S.chat, m = document.getElementById('msgs');
    const stick = m.scrollHeight - m.scrollTop - m.clientHeight < 80;
    const top = m.scrollTop;
    const view = kernel?.inject('chat-view'); // a plugin may draw the list (and redraw only what changed)
    if (view) view.update(m, msgsParts(), viewScope()); else m.innerHTML = msgsHTML();
    m.scrollTop = stick || !keepScroll ? m.scrollHeight : top;
    wireQuestions(m);
    const ob = document.getElementById('older'); if (ob) ob.onclick = () => { c.histErr = false; loadOlder(); };
    if (c.histStart && !c.histErr && !c.loadingOlder && m.scrollTop < 400) setTimeout(loadOlder); // first page doesn't fill the screen
    kernel?.emit('chat/rendered', c, m); // plugins wire what they drew into the list (e.g. attachment cards)
    m.querySelectorAll('.bx').forEach((b) => (b.onclick = () => { c.msgs.splice(Number(b.dataset.x), 1); renderChat(true); }));
    m.querySelectorAll('.perm:not(.qcard) button').forEach((b) => (b.onclick = () => answerPerm(b.closest('.perm').dataset.rid, b.dataset.a === '1', b.dataset.r === '1')));
    const send = document.getElementById('send'); const want = c.running ? 'stop' : 'up';
    if (send && send.dataset.icon !== want) { send.innerHTML = c.running ? ICON.stop : ICON.up; send.dataset.icon = want; }
    const t = document.querySelector('.chat-head b'); if (t) t.innerHTML = chatTitleHTML(c);
  }
  function questionHTML(q) {
    const st = (q.state ||= { sel: {}, other: {} });
    const body = q.questions.map((qq, i) => {
      const sel = (st.sel[i] ||= new Set());
      const opts = qq.options.map((o) => `<button class="qopt ${sel.has(o.label) ? 'sel' : ''}" data-q="${i}" data-l="${esc(o.label)}"><b>${esc(o.label)}</b>${o.description ? `<small>${esc(o.description)}</small>` : ''}</button>`).join('');
      return `<div class="qq">${qq.header ? `<span class="chip">${esc(qq.header)}</span>` : ''}<div class="qt">${esc(qq.question)}${qq.multiSelect ? ' <small>(choose any)</small>' : ''}</div>${opts}
        <input class="qother" data-q="${i}" placeholder="Other…" value="${esc(st.other[i] || '')}"></div>`;
    }).join('');
    const ready = q.questions.every((qq, i) => st.sel[i]?.size || (st.other[i] || '').trim());
    return `<div class="perm qcard" data-rid="${esc(q.requestId)}"><h3>${esc(curH().name)} has a question</h3>${body}
      <div class="acts"><button class="allow" data-act="submit" ${ready ? '' : 'disabled'}>Submit</button><button class="deny" data-act="dismiss">Skip</button></div></div>`;
  }
  function wireQuestions(root) {
    const c = S.chat;
    root.querySelectorAll('.qcard').forEach((card) => {
      const q = c.questions.find((x) => x.requestId === card.dataset.rid); if (!q) return;
      const refresh = () => { card.querySelector('[data-act=submit]').disabled = !q.questions.every((qq, i) => q.state.sel[i]?.size || (q.state.other[i] || '').trim()); };
      card.querySelectorAll('.qopt').forEach((b) => (b.onclick = () => {
        const i = +b.dataset.q, l = b.dataset.l, sel = q.state.sel[i];
        if (q.questions[i].multiSelect) sel.has(l) ? sel.delete(l) : sel.add(l); else { sel.clear(); sel.add(l); q.state.other[i] = ''; card.querySelector(`.qother[data-q="${i}"]`).value = ''; }
        card.querySelectorAll(`.qopt[data-q="${i}"]`).forEach((x) => x.classList.toggle('sel', sel.has(x.dataset.l))); refresh();
      }));
      card.querySelectorAll('.qother').forEach((inp) => (inp.oninput = () => {
        const i = +inp.dataset.q; q.state.other[i] = inp.value;
        if (inp.value && !q.questions[i].multiSelect) { q.state.sel[i].clear(); card.querySelectorAll(`.qopt[data-q="${i}"]`).forEach((x) => x.classList.remove('sel')); }
        refresh();
      }));
      card.querySelector('[data-act=submit]').onclick = () => {
        const answers = {};
        q.questions.forEach((qq, i) => { const v = [...q.state.sel[i]]; const o = (q.state.other[i] || '').trim(); if (o) v.push(o); answers[qq.question] = qq.multiSelect ? v : v[0]; });
        answerQuestion(q.requestId, answers);
      };
      card.querySelector('[data-act=dismiss]').onclick = () => answerQuestion(q.requestId, null);
    });
  }
  ctx.add('screens', 'chat', { order: 5, match: (S) => !!S.chat, show: buildChat });
  ctx.on('view/chat', (keep) => { if (S.chat) renderChat(keep); }); // (plugins ask for a redraw when they come and go, also when no chat is open)
  ctx.effect(() => () => { if (host.app.S.chat) host.app.render(); });
}
