// Secrets extension (PWA side of bridge/plugins/secrets.mjs): the dialog the agent opens to ask for a password / API key, and the
// "Session secrets" list in the chat's Extensions menu. The value goes straight from the dialog's input to the bridge (over the
// wss:// link on the tailnet); it is never put in the chat model, localStorage or the DOM outside the input, and the input is
// cleared on submit. See app.js ("extensions") for the API this uses; listed in web/ext/index.mjs.
export default function secretsExtension({ api, esc }) {
  const dialogs = new Map(); // requestId -> overlay element
  function close(rid) { const d = dialogs.get(rid); if (d) { d.querySelectorAll('input').forEach((i) => (i.value = '')); d.remove(); dialogs.delete(rid); } }
  const closeAll = () => [...dialogs.keys()].forEach(close);

  function showDialog(c, e) {
    if (dialogs.has(e.requestId)) return;
    const d = document.createElement('div'); d.className = 'sdlg';
    d.innerHTML = `<form class="sbox" autocomplete="off"><h3>🔑 The agent is asking for a secret</h3>
    <div class="sname"><code>$${esc(e.name)}</code>${e.replace ? ' <small>(replace existing)</small>' : ''}</div>
    ${e.description ? `<div class="sdesc">${esc(e.description)}</div>` : ''}
    <div class="srow"><input class="sval" type="password" name="cr-secret-${Math.random().toString(36).slice(2)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" placeholder="Paste or type the value"><button type="button" class="sshow" aria-label="Show">👁</button></div>
    <label class="skeep"><input type="checkbox" class="spersist" checked> Remember for this session (encrypted on your Mac)</label>
    <div class="snote">The agent can use it in commands as <code>$${esc(e.name)}</code> but never sees the value. Only enter it if you expected this request.</div>
    <div class="acts"><button class="allow" type="submit" disabled>Save</button><button class="deny" type="button" data-no>Decline</button></div></form>`;
    document.body.appendChild(d); dialogs.set(e.requestId, d);
    const inp = d.querySelector('.sval'), save = d.querySelector('[type=submit]');
    inp.oninput = () => (save.disabled = !inp.value);
    d.querySelector('.sshow').onclick = () => (inp.type = inp.type === 'password' ? 'text' : 'password');
    const send = async (body) => { close(e.requestId); try { await api('/api/secret', { chatId: c.reqId, requestId: e.requestId, ...body }, c.dev); } catch {} };
    d.querySelector('form').onsubmit = (ev) => { ev.preventDefault(); if (!inp.value) return; const value = inp.value, persist = d.querySelector('.spersist').checked; inp.value = ''; send({ value, persist }); };
    d.querySelector('[data-no]').onclick = () => send({ cancel: true });
    setTimeout(() => inp.focus(), 50);
  }

  async function showList(c) {
    if (!c.sessionId) return alert('No secrets yet: the agent will ask when it needs one.');
    const list = await api('/api/secrets?sessionId=' + encodeURIComponent(c.sessionId), undefined, c.dev).catch(() => []);
    const d = document.createElement('div'); d.className = 'sdlg';
    const draw = () => { d.innerHTML = `<div class="sbox"><h3>🔑 Session secrets</h3>${list.length ? list.map((x, i) => `<div class="srow2"><div><code>$${esc(x.name)}</code><small>${esc(x.desc || '')}${x.persist ? '' : ' · memory only'}</small></div><button data-del="${i}" class="deny">Forget</button></div>`).join('') : '<div class="sdesc">None saved for this session. Claude asks when it needs one.</div>'}<div class="snote">Values are never shown. They are injected into Claude's shell commands and scrubbed from all output.</div><div class="acts"><button data-close>Close</button></div></div>`;
      d.querySelector('[data-close]').onclick = () => d.remove();
      d.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { const x = list[+b.dataset.del]; await api('/api/secrets/delete', { sessionId: c.sessionId, name: x.name }, c.dev); list.splice(+b.dataset.del, 1); draw(); })); };
    draw(); document.body.appendChild(d);
  }

  return {
    id: 'secrets', name: 'Secrets',
    available: (info) => !!info?.secrets,           // the computer has the secrets plugin
    events: { secret: (c, e, visible) => { if (visible) showDialog(c, e); } }, // never stored in c.msgs / localStorage
    promptKinds: ['secret'],
    menu: (c) => [{ icon: '🔑', label: 'Session secrets', run: () => showList(c) }],
    onCancel: (c, rid) => close(rid),                // permission_cancelled: answered elsewhere, or the agent gave up
    onLeave: closeAll,                               // chat closed or its run ended
  };
}
