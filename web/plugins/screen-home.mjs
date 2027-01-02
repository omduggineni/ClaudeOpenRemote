// The home screen: the list of sessions (all computers, filtered by the computer / folder pills, with search across chats), the new-chat box and the header's slot for plugin buttons.
export default function screenHome(ctx) {
  const host = ctx.require('host');
  const { LS, S, api, base, devName, devOn, esc, hDot, hOf, mountSlot, multiH, openChat, opts, refresh, render, save, selectDevice, setView, sidHarness } = host.app;
  const comp = () => ctx.inject('composer');
  const pillsHTML = () => `<div class="pills">
      ${S.devices.length > 1 ? `<label class="pill"><i class="devdot ${devOn(S.dev) ? 'on' : ''}"></i><select id="device" aria-label="Computer">${deviceOptions()}</select></label>` : ''}
      <label class="pill">📁 <select id="folder">${folderOptions()}</select></label></div>`;

  const deviceOptions = () => `<option value="" ${S.filters.dev ? '' : 'selected'}>All computers</option>` + S.devices.map((d) => `<option value="${esc(d.id)}" ${d.id === S.filters.dev ? 'selected' : ''}>${esc(d.name)}${d.connected ? '' : ' (offline)'}</option>`).join('');
  const folderOptions = () => `<option value="" ${S.filters.cwd ? '' : 'selected'}>All folders</option>` + (S.info?.folders || []).map((f) => `<option value="${esc(f)}" ${f === S.filters.cwd ? 'selected' : ''}>${esc(base(f))}</option>`).join('');
  const unified = () => !S.noAll && Array.isArray(S.all);
  const sessLabel = () => {
    if (unified()) return `Sessions${S.devices.length > 1 ? ` (${S.devices.length} computers)` : S.info?.name ? ` (${esc(S.info.name)})` : ''}${S.online ? '' : ` · ${esc(devName(S.dev) || 'computer')} offline`}`;
    const n = (S.devices.length > 1 && devName(S.dev)) || S.info?.name; return `Sessions${n ? ` (${esc(n)})` : ''}${S.online ? '' : ' · offline'}`;
  };
  const inFolder = (cwd, f) => !f || cwd === f || (cwd || '').startsWith(f + '/');
  const rowMatches = (s) => (!S.filters.dev || s.device === S.filters.dev) && inFolder(s.cwd, S.filters.cwd) && (!S.query || s.title.toLowerCase().includes(S.query.toLowerCase()));
  function rowHTML(s) {
    const tag = S.devices.length > 1 && (s.deviceName || devName(s.device)) ? `<span class="devtag-i">${esc(s.deviceName || devName(s.device))}</span> · ` : '';
    const hd = multiH() || sidHarness(s.id) !== 'claude' ? hDot(hOf(sidHarness(s.id))) : '';
    return `<button class="sess ${s.running ? 'live' : ''} ${s.offline ? 'off' : ''}" data-id="${esc(s.id)}" data-cwd="${esc(s.cwd || '')}" data-dev="${esc(s.device || '')}"><b>${s.running ? `<i class="live-dot ${s.waiting ? 'wait' : ''}"></i>` : ''}${hd}${esc(s.title)}</b><small>${s.running ? `<span class="live-tag ${s.waiting ? 'wait' : ''}">${s.waiting ? 'Needs approval' : 'Running'}</span> · ` : ''}${tag}${esc(base(s.cwd))} · ${new Date(s.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small></button>`;
  }
  function sessionsHTML() {
    const rows = unified() ? S.all.filter(rowMatches) : S.sessions.filter((s) => !S.query || s.title.toLowerCase().includes(S.query.toLowerCase())).map((s) => ({ ...s, device: S.dev }));
    return rows.map(rowHTML).join('') || `<div class="label">${S.all?.length && unified() ? 'No sessions match' : 'No sessions yet'}</div>`;
  }
  const mark = (t) => esc(t).replace(/‹/g, '<mark>').replace(/›/g, '</mark>');
  function hitsHTML() {
    if (!S.hits || (S.query || '').trim().length < 2) return '';
    const note = S.indexing && S.indexing.total && S.indexing.done < S.indexing.total ? `<div class="note">Indexing history… ${S.indexing.done}/${S.indexing.total} chats searchable</div>` : '';
    const rows = S.hits.map((h) => `<button class="sess hit ${h.offline ? 'off' : ''}" data-id="${esc(h.id)}" data-cwd="${esc(h.cwd || '')}" data-dev="${esc(h.device)}"><b>${esc(h.title)}</b>`
      + h.hits.map((x) => `<small class="snip">${x.role === 'user' ? 'You' : x.role === 'tool' ? 'Tool' : esc(hOf(sidHarness(h.id)).name)}: ${mark(x.snippet)}</small>`).join('')
      + `<small>${S.devices.length > 1 ? `<span class="devtag-i">${esc(h.deviceName)}</span> · ` : ''}${esc(base(h.cwd))} · ${new Date(h.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small></button>`).join('');
    return `<div class="label">Matches in chats</div>${note}${rows || '<div class="note">Nothing found in any chat</div>'}`;
  }
  function wireSessions() { document.querySelectorAll('.sess').forEach((b) => (b.onclick = () => openChat(b.dataset.id, b.dataset.cwd || S.folder, undefined, b.dataset.dev || undefined))); }
  let searchTimer = null, searchSeq = 0;
  function onSearchInput(v) {
    S.query = v; document.getElementById('sessions').innerHTML = sessionsHTML(); renderHits(); wireSessions();
    clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 300);
  }
  async function runSearch() {
    const q = (S.query || '').trim(), seq = ++searchSeq;
    if (q.length < 2 || S.noSearch) { S.hits = null; return renderHits(); }
    try {
      const r = await api(`/api/search?q=${encodeURIComponent(q)}${S.filters.dev ? `&only=${encodeURIComponent(S.filters.dev)}` : ''}${S.filters.cwd ? `&cwd=${encodeURIComponent(S.filters.cwd)}` : ''}`, undefined, '');
      if (seq !== searchSeq) return;
      if (!Array.isArray(r?.results)) { S.noSearch = true; S.hits = null; } else { S.hits = r.results; S.indexing = r.indexing || S.indexing; }
    } catch { return; }
    renderHits();
  }
  function renderHits() { const el = document.getElementById('hits'); if (el) { el.innerHTML = hitsHTML(); wireSessions(); } }
  function refilter() { document.getElementById('sessions').innerHTML = sessionsHTML(); renderHits(); wireSessions(); if (S.query) runSearch(); }
  function renderHome() { return document.getElementById('sessions') && !S.chat ? updateHome() : buildHome(); }
  function updateHome() {
    document.getElementById('sesslabel').innerHTML = sessLabel();
    document.getElementById('sessions').innerHTML = sessionsHTML(); renderHits(); wireSessions();
    document.querySelectorAll('.pills .dot').forEach((d) => d.classList.toggle('on', S.online));
    // the composer is built before /api/info arrives; fill in the folder list once it has
    const fs = document.getElementById('folder'), opts = folderOptions(); if (fs && fs.innerHTML !== opts) fs.innerHTML = opts;
    const dv = document.getElementById('device'), dopts = deviceOptions();
    if (!!dv !== S.devices.length > 1) return buildHome(); // the second computer just connected / the only other one was removed
    if (dv) { if (dv.innerHTML !== dopts) dv.innerHTML = dopts; dv.previousElementSibling?.classList.toggle('on', devOn(S.dev)); }
  }
  function buildHome() {
    const draft = document.getElementById('prompt')?.value || '';
    setView(`<div class="screen">
      <div class="header"><button class="circle" id="refresh" title="Refresh"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg></button>
        <div class="pillbar">${S.searching ? '' : '<span class="chat-actions" id="home-actions"></span>'}${S.searching ? `<input id="q" placeholder="Search sessions and chats" value="${esc(S.query)}">` : `<button class="ic" id="srch" aria-label="Search"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg></button>`}<button class="dots" id="menu" aria-label="${S.searching ? 'Close search' : 'Sign out'}">${S.searching ? '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>' : '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>'}</button></div></div>
      <div class="scroll"><h1>Code</h1>
        <div class="label" id="sesslabel">${sessLabel()}</div>
        <div id="sessions">${sessionsHTML()}</div>
        <div id="hits">${hitsHTML()}</div>
      </div>${comp()?.html('prompt', `Start a coding session${S.devices.length > 1 && !S.filters.dev && devName(S.dev) ? ` on ${esc(devName(S.dev))}` : ''}`, { above: pillsHTML() }) ?? ''}</div>`);
    document.getElementById('refresh').onclick = refresh;
    const srch = document.getElementById('srch'); if (srch) srch.onclick = () => { S.searching = true; buildHome(); document.getElementById('q').focus(); };
    const q = document.getElementById('q'); if (q) q.oninput = (e) => onSearchInput(e.target.value);
    mountSlot('home-actions', document.getElementById('home-actions'), {});
    document.getElementById('menu').onclick = () => { if (S.searching) { S.searching = false; S.query = ''; S.hits = null; buildHome(); } else if (confirm('Sign out and forget token?')) { fetch('/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${S.token}` } }).catch(() => {}); delete LS.token; S.token = ''; render(); } };
    wireSessions();
    comp()?.wire('prompt', (t) => openChat(null, S.folder, t));
    // the pills are filters of the list AND the target of a new chat: a concrete choice sets both, "All" only widens the list (a new chat then goes where it last did)
    const f = document.getElementById('folder'); if (f) f.onchange = (e) => { S.filters.cwd = e.target.value; if (e.target.value) save('folder', e.target.value); refilter(); };
    const dv = document.getElementById('device'); if (dv) dv.onchange = (e) => { S.filters.dev = e.target.value; S.filters.cwd = ''; if (e.target.value) { selectDevice(e.target.value); buildHome(); refresh(); } else { buildHome(); refilter(); } };
    if (draft) { const ta = document.getElementById('prompt'); ta.value = draft; ta.dispatchEvent(new Event('input')); }
  }
  ctx.add('screens', 'home', { order: 10, match: (S) => !!S.token && !S.chat, show: buildHome });
  ctx.on('view/home', (full) => (full ? buildHome() : renderHome()));
}
