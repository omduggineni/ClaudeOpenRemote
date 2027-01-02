// The model / effort / permissions button in the message box and the sheet it opens.
export default function options(ctx) {
  const host = ctx.require('host');
  const { EFFORTS, ICON, MODELS, PERMS, S, curH, esc, hDot, harnesses, modelKey, modelOf, modelsOf, multiH, save } = host.app;

  const optsLabel = () => {
    const h = curH(), m = modelsOf(h.id)[modelOf(h.id)] || (h.id === 'claude' ? MODELS.sonnet : 'Default model');
    return `${multiH() ? hDot(h) : ''}<span>${esc(m)}</span>${h.features?.effort ? `<em>${esc(EFFORTS[S.effort])}</em>` : ''}${ICON.chev}`;
  };
  function openOptions() {
    const sec = (title, key, map) => `<div class="sec"><h4>${title}</h4>${Object.entries(map).map(([k, v]) => `<button class="opt ${S[key] === k ? 'sel' : ''}" data-k="${key}" data-v="${esc(k)}"><span>${esc(v)}</span><i>✓</i></button>`).join('')}</div>`;
    const el = document.createElement('div'); el.className = 'sheetbg';
    const h = curH(), canPick = multiH() && !S.chat?.sessionId; // a session stays with the harness it was started in
    const hsec = canPick ? `<div class="sec"><h4>Agent</h4>${harnesses().map((x) => `<button class="opt ${x.id === h.id ? 'sel' : ''}" data-k="harness" data-v="${esc(x.id)}"><span>${hDot(x)}${esc(x.name)}</span><i>✓</i></button>`).join('')}</div>` : '';
    const models = h.id === 'claude' ? MODELS : { '': 'Default', ...modelsOf(h.id) };
    const msec = `<div class="sec"><h4>Model${multiH() ? ` (${esc(h.name)})` : ''}</h4>${Object.entries(models).map(([k, v]) => `<button class="opt ${modelOf(h.id) === k ? 'sel' : ''}" data-k="${esc(modelKey(h.id))}" data-v="${esc(k)}"><span>${esc(v)}</span><i>✓</i></button>`).join('')}</div>`;
    el.innerHTML = `<div class="sheet"><div class="grab"></div>${hsec}${msec}${h.features?.effort ? sec('Effort', 'effort', EFFORTS) : ''}${sec('Permissions', 'perm', PERMS)}</div>`;
    el.onclick = (e) => {
      const b = e.target.closest('.opt');
      if (b && b.dataset.k === 'harness') { save('harness', b.dataset.v); if (S.chat && !S.chat.sessionId) S.chat.harness = b.dataset.v; S.cmdsFor = null; el.remove(); openOptions(); const o = document.getElementById('opts'); if (o) o.innerHTML = optsLabel(); }
      else if (b) { save(b.dataset.k, b.dataset.v); b.parentElement.querySelectorAll('.opt').forEach((x) => x.classList.toggle('sel', x === b)); const o = document.getElementById('opts'); if (o) o.innerHTML = optsLabel(); }
      else if (e.target === el) el.remove();
    };
    document.body.appendChild(el);
  }
  ctx.add('slot:composer-tools', 'options', { order: 0, mount(el) {
    const b = document.createElement('button'); b.className = 'mdl'; b.id = 'opts'; b.title = 'Model, effort & permissions'; b.innerHTML = optsLabel(); b.onclick = openOptions; el.appendChild(b);
    const refresh = () => { b.innerHTML = optsLabel(); }, offs = [ctx.on('view/opts', refresh), ctx.on('app/info', refresh)];
    return () => { offs.forEach((f) => f()); b.remove(); };
  } });
}
