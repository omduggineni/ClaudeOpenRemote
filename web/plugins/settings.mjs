// The Settings page: a gear in the home screen's header (slot `home-actions`) opens a page where every plugin can be switched on or off. The
// choice applies at once (plugins are loaded / disposed live by the `plugins-manager`, boot.mjs) and is kept for the next start. A plugin that
// others stand on brings them along (turning slash-bar off is fine; turning Solid off is not offered), and turning one on turns what it needs on.
import { createSignal, Index, Show, onCleanup } from 'solid-js';
import { render } from 'solid-js/web';
import html from 'solid-js/html';

export default function settings(ctx) {
  const mgr = ctx.require('plugins-manager');

  function Page(p) { // p: { close }
    const sorted = () => { const l = mgr.list(); return [...l.filter((r) => !r.locked), ...l.filter((r) => r.locked)]; }; // always-on plugins last
    const [rows, setRows] = createSignal(sorted()), [busy, setBusy] = createSignal(null), [note, setNote] = createSignal('');
    onCleanup(mgr.subscribe(() => setRows(sorted())));
    const onKey = (e) => { if (e.key === 'Escape') p.close(); };
    document.addEventListener('keydown', onKey); onCleanup(() => document.removeEventListener('keydown', onKey));
    const toggle = async (r) => {
      setBusy(r.name); setNote('');
      try {
        const ok = r.enabled ? await mgr.disable(r.name) : await mgr.enable(r.name);
        if (!ok) setNote(`${r.title} cannot be changed${mgr.safe ? ' in safe mode' : ''}.`);
      } finally { setBusy(null); setRows(sorted()); }
    };
    const status = (r) => (mgr.safe ? (r.essential ? 'On (safe mode)' : 'Off (safe mode)')
      : r.error && r.enabled ? `Failed to load: ${r.error}` : r.locked ? 'Always on' : r.loaded ? 'On' : r.enabled ? 'Starting\u2026'
      : `Off${(() => { const d = r.deps.filter((n) => !rows().find((x) => x.name === n)?.enabled); return d.length ? ` (needs ${d.join(', ')})` : ''; })()}`);
    const needsOff = (r) => (r.enabled ? '' : r.deps.filter((n) => !rows().find((x) => x.name === n)?.enabled).join(', '));
    return html`<div class="settings" role="dialog" aria-label="Settings">
      <div class="set-head"><button class="circle sm" id="set-back" aria-label="Back" onClick=${p.close}>\u2039</button><b>Settings</b><span class="sm-sp"></span></div>
      <div class="set-body">
        <${Show} when=${() => mgr.safe}><div class="note">Safe mode: only the essential plugins are running, and this choice is ignored until you <a href="/">leave safe mode</a>.</div><//>
        <div class="label">Plugins</div>
        <${Index} each=${rows}>${(r) => html`<div class="prow" data-plugin=${() => r().name} data-state=${() => (r().loaded ? 'on' : 'off')}>
          <div class="ptxt"><b>${() => r().title}</b><small>${() => r().description}</small><em class=${() => (r().error && r().enabled ? 'bad' : '')}>${() => status(r())}</em></div>
          <button class="switch" role="switch" aria-label=${() => r().title} aria-checked=${() => String(r().enabled)} disabled=${() => r().locked || mgr.safe || busy() !== null}
            title=${() => needsOff(r()) ? `Turning this on also turns on ${needsOff(r())}` : ''} onClick=${() => toggle(r())}><i></i></button>
        </div>`}<//>
        <${Show} when=${note}><div class="note" id="set-note">${note}</div><//>
        <div class="acts" style="margin-top:18px"><button class="deny" id="set-reset" disabled=${() => mgr.safe || busy() !== null} onClick=${async () => { setBusy('*'); try { await mgr.reset(); } finally { setBusy(null); setRows(sorted()); } }}>Reset to defaults</button></div>
        <div class="note">Changes apply immediately. If the app ever fails to start, open it with <code>/?safe=1</code> (it does this by itself after three failed starts).</div>
      </div>
    </div>`;
  }

  let dispose = null, host = null;
  // (its own container: Solid empties the element it rendered into when it is disposed, which must not be <body>)
  // (handlers take an argument: solid-js/html calls a zero-argument function passed as a prop, as an accessor)
  const hide = (_e) => { if (dispose) { const d = dispose, h = host; dispose = host = null; d(); h.remove(); } };
  const show = () => { if (!dispose) { host = document.createElement('div'); document.body.append(host); dispose = render(() => html`<${Page} close=${hide}/>`, host); } };
  ctx.effect(() => hide); // unloading this plugin closes the page

  const Gear = () => html`<button class="ic" id="settings" aria-label="Settings" title="Settings" onClick=${show}>
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg></button>`;
  ctx.add('slot:home-actions', 'settings', { component: Gear, order: 100 });
}
