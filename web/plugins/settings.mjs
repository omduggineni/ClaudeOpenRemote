// The Settings page: a gear in the home screen's header (slot `home-actions`) opens a page where every plugin can be switched on or off, whether it runs in the
// app, on the computers or on the coordinator. One row per plugin id:
//   app plugins (web/plugins/index.mjs)   switched by the `plugins-manager` (boot.mjs) and remembered in this browser (localStorage);
//   plugins of the computers and the coordinator, and the packages installed on the coordinator   switched by the coordinator (op `plugins.set`), live, for every computer
//   and every open app; their state is the coordinator's, so it is the same on every phone. An id that is both (attachments, secrets, push) is one row and one switch.
// A plugin that others stand on brings them along (turning slash-bar off is fine; turning Solid off is not offered), and turning one on turns what it needs on.
// Packages are installed on the coordinator by its operator (bridge/plugins-cli.mjs), never from here.
import { createSignal, Index, Show, onCleanup } from 'solid-js';
import { render } from 'solid-js/web';
import html from 'solid-js/html';

export default function settings(ctx) {
  const mgr = ctx.require('plugins-manager'), host = ctx.require('host');
  // the coordinator's list (null: it did not answer, e.g. an older coordinator) merged into the app's
  const askCoordinator = async () => { try { const r = await host.call('plugins.list', {}, ''); return r?.status === 200 ? r.body : null; } catch { return null; } };
  const PART = { coordinator: 'coordinator', device: 'computer', web: 'app' }, ORDER = ['web', 'device', 'coordinator']; // (where it runs, in the order a person thinks of it)
  function merge(web, coord) {
    const byId = new Map((coord?.plugins || []).map((c) => [c.id, c])), seen = new Set(), out = [];
    for (const w of web) {
      const c = byId.get(w.name); seen.add(w.name);
      const enabled = (c ? c.enabled : true) && w.enabled;
      out.push({ ...w, id: w.name, coord: c || null, parts: ORDER.filter((k) => k === 'web' || (c && c.parts[k])),
        enabled, loaded: w.loaded && (c ? c.loaded !== false : true), error: w.error || c?.error || null, remoteRow: !!w.remote });
    }
    for (const c of coord?.plugins || []) if (!seen.has(c.id)) out.push({ id: c.id, name: c.id, title: c.title || c.id, description: c.description || '', version: c.version, essential: false, locked: false, deps: [], remote: false,
      coord: c, parts: ORDER.filter((k) => c.parts[k]), enabled: c.enabled, loaded: c.loaded !== false && c.enabled, error: c.error || null });
    return out;
  }

  function Page(p) { // p: { close }
    let coord = null;
    const sorted = () => { const l = merge(mgr.list(), coord); return [...l.filter((r) => !r.locked), ...l.filter((r) => r.locked)]; }; // always-on plugins last
    const [rows, setRows] = createSignal(sorted()), [busy, setBusy] = createSignal(null), [note, setNote] = createSignal(''), [coordOk, setCoordOk] = createSignal(true);
    const reload = async (force = true) => { const r = await (force ? mgr.refreshRemote({ force: true }) : null) || await askCoordinator(); coord = r; setCoordOk(!!r); setRows(sorted()); };
    reload();
    onCleanup(mgr.subscribe(() => setRows(sorted())));
    const onKey = (e) => { if (e.key === 'Escape') p.close(); };
    document.addEventListener('keydown', onKey); onCleanup(() => document.removeEventListener('keydown', onKey));
    const toggle = async (r) => {
      setBusy(r.name); setNote('');
      try {
        const want = !r.enabled; let ok = true;
        if (r.coord) { // (the coordinator first: its answer says whether the computers and the coordinator took it)
          const a = await host.call('plugins.set', { id: r.id, enabled: want }, '');
          if (a?.status !== 200) { setNote(`${r.title}: ${a?.body?.error || 'the coordinator did not answer'}.`); return; }
        }
        const w = mgr.list().find((x) => x.name === r.name);
        if (r.coord && !r.remoteRow) await mgr.refreshRemote({ force: true }); // (its app half follows the coordinator's answer, on every phone)
        if (w && !r.remoteRow && !w.coordinator && !r.coord) ok = want ? await mgr.enable(r.name) : await mgr.disable(r.name);
        else if (w && r.coord && !r.remoteRow && want) ok = await mgr.enable(r.name); // (on: also what it stands on, and forget an old local "off")
        if (!ok) setNote(`${r.title} cannot be changed${mgr.safe ? ' in safe mode' : ''}.`);
        await reload();
      } finally { setBusy(null); setRows(sorted()); }
    };
    const status = (r) => (mgr.safe && !r.coord ? (r.essential ? 'On (safe mode)' : 'Off (safe mode)')
      : r.error && r.enabled ? `Failed to load: ${r.error}` : r.locked ? 'Always on' : r.loaded || (r.enabled && r.coord && !r.parts.includes('web')) ? 'On' : r.enabled ? 'Starting\u2026'
      : `Off${(() => { const d = r.deps.filter((n) => !rows().find((x) => x.name === n)?.enabled); return d.length ? ` (needs ${d.join(', ')})` : ''; })()}`);
    const needsOff = (r) => (r.enabled ? '' : r.deps.filter((n) => !rows().find((x) => x.name === n)?.enabled).join(', '));
    return html`<div class="settings" role="dialog" aria-label="Settings">
      <div class="set-head"><button class="circle sm" id="set-back" aria-label="Back" onClick=${p.close}>\u2039</button><b>Settings</b><span class="sm-sp"></span></div>
      <div class="set-body">
        <${Show} when=${() => mgr.safe}><div class="note">Safe mode: only the essential plugins are running, and this choice is ignored until you <a href="/">leave safe mode</a>.</div><//>
        <div class="label">Plugins</div>
        <${Index} each=${rows}>${(r) => html`<div class="prow" data-plugin=${() => r().name} data-state=${() => (r().loaded ? 'on' : 'off')}>
          <div class="ptxt"><b>${() => r().title}</b><small>${() => r().description}</small><small class="parts">${() => r().parts.map((k) => PART[k]).join(' + ')}${() => (r().version ? ` \u00b7 v${r().version}` : '')}</small><em class=${() => (r().error && r().enabled ? 'bad' : '')}>${() => status(r())}</em></div>
          <button class="switch" role="switch" aria-label=${() => r().title} aria-checked=${() => String(r().enabled)} disabled=${() => r().locked || (mgr.safe && !r().coord) || busy() !== null}
            title=${() => needsOff(r()) ? `Turning this on also turns on ${needsOff(r())}` : ''} onClick=${() => toggle(r())}><i></i></button>
        </div>`}<//>
        <${Show} when=${() => !coordOk()}><div class="note" id="set-coord">The coordinator\u2019s plugins (computers, installed packages) are not shown: it did not answer.</div><//>
        <${Show} when=${note}><div class="note" id="set-note">${note}</div><//>
        <div class="acts" style="margin-top:18px"><button class="deny" id="set-reset" disabled=${() => mgr.safe || busy() !== null} onClick=${async () => { setBusy('*'); try { await mgr.reset(); } finally { setBusy(null); setRows(sorted()); } }}>Reset to defaults</button></div>
        <div class="note">Changes apply immediately. If the app ever fails to start, open it with <code>/?safe=1</code> (it does this by itself after three failed starts).</div>
      </div>
    </div>`;
  }

  let dispose = null, box = null;
  // (its own container: Solid empties the element it rendered into when it is disposed, which must not be <body>)
  // (handlers take an argument: solid-js/html calls a zero-argument function passed as a prop, as an accessor)
  const hide = (_e) => { if (dispose) { const d = dispose, h = box; dispose = box = null; d(); h.remove(); } };
  const show = () => { if (!dispose) { box = document.createElement('div'); document.body.append(box); dispose = render(() => html`<${Page} close=${hide}/>`, box); } };
  ctx.effect(() => hide); // unloading this plugin closes the page

  const Gear = () => html`<button class="ic" id="settings" aria-label="Settings" title="Settings" onClick=${show}>
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg></button>`;
  ctx.add('slot:home-actions', 'settings', { component: Gear, order: 100 });
}
