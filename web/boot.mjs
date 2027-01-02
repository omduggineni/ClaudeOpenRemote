// Pinwheel PWA boot: the kernel (kernel.mjs), the plugins (plugins/index.mjs) and the app shell (app.js), in that order.
//   1. a root kernel context with the shell's registries
//   2. app.js setup(): provides the `host` service (no rendering yet)
//   3. every enabled plugin is loaded into its own scope; one that fails is logged and skipped
//   4. app.js start(): first render
// Plugins can be switched on and off at run time (the Settings page uses the `plugins-manager` service): the choice is kept in localStorage
// (`plugins.off`) and applies at once and at the next start. Plugins installed on the coordinator that have a web part are added to the list once the
// page is signed in (`syncRemote`): their on / off state is the coordinator's, not localStorage's, and their code comes over the WebSocket. Safe mode (?safe=1, or automatic after 3 boots that never reached the first
// screen) ignores that choice and loads only the essential plugins, so a broken plugin can never make the app unusable. If the shell itself
// fails to load, a recovery screen offers safe mode and a cache reset.
import { Context } from '/kernel.mjs';

const LS = localStorage, tries = Number(LS.bootTries || 0), forced = /[?&]safe(=1|=true)?(&|$)/.test(location.search);
const safe = forced || tries >= 3;
LS.bootTries = String(tries + 1);

const root = new Context(null, 'pinwheel'), handles = new Map(); // name -> plugin handle (dispose() switches a plugin off at run time)
root._s.log = (...a) => console.error(...a);
root.provide('safeMode', safe);
window.pinwheel = root; // for debugging and tests: window.pinwheel.registry('commands').keys()

function recovery(e) {
  console.error('Pinwheel failed to start', e);
  document.getElementById('app').innerHTML = `<div class="setup"><h1>Pinwheel</h1><p style="color:#ff9f0a">The app could not start${safe ? ' (even in safe mode)' : ''}.</p>
    <p style="opacity:.7;font-size:13px;word-break:break-word">${String(e?.message || e).replace(/[<&]/g, '')}</p>
    <div class="acts"><button class="allow" id="safe">Try safe mode</button><button class="deny" id="reset">Reset app cache</button></div></div>`;
  document.getElementById('safe').onclick = () => { location.href = '/?safe=1'; };
  document.getElementById('reset').onclick = async () => {
    for (const r of await navigator.serviceWorker?.getRegistrations?.() || []) await r.unregister();
    for (const k of await caches?.keys?.() || []) await caches.delete(k);
    delete LS.bootTries; location.href = '/';
  };
}

// ---- the plugin manager: which plugins are on, and switching them at run time
function createManager(staticDefs, { fetchWeb = null } = {}) {
  const defs = [...staticDefs]; // the built-in ones, then the coordinator's (added / dropped by syncRemote)
  const OFF = 'plugins.off', errors = new Map(), listeners = new Set(), loaded = []; // `loaded`: names in load order, the array `plugins` service
  const readOff = () => { try { return new Set(JSON.parse(LS[OFF] || '[]')); } catch { return new Set(); } };
  const writeOff = (s) => { if (s.size) LS[OFF] = JSON.stringify([...s]); else delete LS[OFF]; };
  const def = (n) => defs.find((d) => d.name === n);
  // A plugin the coordinator also lists (attachments, secrets, push: an app half and a computer half) is switched ONLY by the coordinator, so every phone agrees; the
  // rest of the page's own plugins are this browser's choice (localStorage).
  let coordState = new Map();
  const coordOn = (d) => { const c = coordState.get(d.name); return !c || c.enabled; };
  const wants = (d, off) => (safe ? !!d.essential : d.remote ? d.remoteOn : (d.locked || !off.has(d.name)) && coordOn(d));
  const effective = (d, off = readOff()) => wants(d, off) && (d.deps || []).every((n) => { const x = def(n); return x && effective(x, off); });
  const closure = (names, next) => { const out = new Set(); const walk = (n) => { if (out.has(n)) return; out.add(n); for (const m of next(n)) walk(m); }; names.forEach(walk); return out; };
  const dependents = (n) => defs.filter((d) => (d.deps || []).includes(n)).map((d) => d.name);
  const emit = () => { loaded.splice(0, loaded.length, ...defs.filter((d) => handles.has(d.name)).map((d) => d.name)); for (const f of [...listeners]) { try { f(); } catch (e) { console.error(e); } } };
  async function load(d) {
    if (handles.has(d.name)) return;
    try { const h = root.plugin({ name: d.name, apply: (await d.load()).default }); await h.ready; handles.set(d.name, h); errors.delete(d.name); }
    catch (e) { errors.set(d.name, String(e?.message || e)); console.error(`plugin ${d.name} failed to load:`, e); }
  }
  const unload = (d) => { const h = handles.get(d.name); if (h) { h.dispose(); handles.delete(d.name); } errors.delete(d.name); };
  // A plugin installed on the coordinator with a web part: one self-contained module, fetched over the socket and imported from a blob URL.
  const remoteDef = (w) => ({ name: w.id, title: w.id, description: w.description || '', remote: true, remoteOn: !!w.enabled, sha256: w.sha256, version: w.version, deps: [],
    async load() {
      const r = await fetchWeb(w.id); if (r?.status !== 200) throw new Error(r?.body?.error || `the coordinator would not send it (${r?.status})`);
      const url = URL.createObjectURL(new Blob([r.body.source], { type: 'text/javascript' }));
      try { return await import(url); } finally { URL.revokeObjectURL(url); }
    } });
  let syncing = null, lastSync = 0;
  async function syncRemote(web, plugins = []) { // web: [{ id, version, sha256, description, enabled }], plugins: the coordinator's whole list (op plugins.list)
    coordState = new Map(plugins.map((p) => [p.id, p]));
    const want = new Map(web.map((w) => [w.id, w])), off = readOff();
    let dropped = false; for (const id of coordState.keys()) if (off.delete(id)) dropped = true; if (dropped) writeOff(off); // (an old local choice for a plugin the coordinator owns is forgotten)
    for (const d of [...defs]) if (d.remote && (!want.has(d.name) || want.get(d.name).sha256 !== d.sha256)) { unload(d); defs.splice(defs.indexOf(d), 1); }
    for (const w of web) {
      if (defs.some((d) => d.name === w.id && !d.remote)) continue; // (a built-in's name: the coordinator refuses those, so this is only a guard)
      const cur = defs.find((d) => d.name === w.id);
      if (cur) { cur.remoteOn = !!w.enabled; continue; }
      defs.push(remoteDef(w));
    }
    for (const d of [...defs].reverse()) if (!effective(d, off) && handles.has(d.name)) unload(d);
    for (const d of defs) if (effective(d, off) && !handles.has(d.name) && !errors.has(d.name)) await load(d);
    emit();
  }
  return {
    safe,
    list: () => { const off = readOff(); return defs.map((d) => ({ name: d.name, title: d.title || d.name, description: d.description || '', essential: !!d.essential, locked: !!d.locked, remote: !!d.remote, coordinator: coordState.has(d.name), version: d.version || null, deps: d.deps || [],
      enabled: effective(d, off), loaded: handles.has(d.name), error: errors.get(d.name) || null })); },
    async start() { const off = readOff(); for (const d of defs) if (effective(d, off)) await load(d); emit(); },
    async enable(name) { // and what it needs
      if (safe || !def(name)) return false;
      const off = readOff(), set = closure([name], (n) => def(n)?.deps || []);
      for (const n of set) off.delete(n); writeOff(off);
      for (const d of defs) if ((set.has(d.name) || coordState.has(d.name)) && effective(d, off) && !handles.has(d.name)) await load(d); // (and the coordinator's own that were only off for want of it)
      emit(); return true;
    },
    async disable(name) { // and whatever needs it
      const d0 = def(name); if (safe || !d0 || d0.locked) return false;
      const set = closure([name], dependents), off = readOff();
      if ([...set].some((n) => def(n).locked)) return false; // a locked plugin stands on it
      for (const n of set) if (!coordState.has(n)) off.add(n); writeOff(off); // (a plugin the coordinator owns is not kept in the local list: it is off here because what it stands on is)
      for (const d of [...defs].reverse()) if (set.has(d.name)) unload(d);
      emit(); return true;
    },
    async reset() { if (safe) return false; writeOff(new Set()); const off = new Set(); for (const d of defs) if (effective(d, off)) await load(d); emit(); return true; },
    // Ask the coordinator which plugins are installed there and add / drop / switch this page's copies of them. At most once in a while unless `force`.
    async refreshRemote({ force = false } = {}) {
      if (safe || !fetchWeb) return null;
      if (syncing) return syncing;
      if (!force && Date.now() - lastSync < 60000) return null;
      lastSync = Date.now();
      return (syncing = (async () => {
        try { const r = await fetchWeb(null); if (r?.status === 200) { await syncRemote(r.body.web || [], r.body.plugins || []); return r.body; } } catch (e) { console.error('plugins: could not ask the coordinator', e); } finally { syncing = null; }
        return null;
      })());
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    loaded,
  };
}

try {
  const app = await import('/app.js'); app.setup(root);
  const { PLUGINS } = await import('/plugins/index.mjs');
  // fetchWeb(id): the code of one plugin's web part; fetchWeb(null): the coordinator's plugin list ({ plugins, web })
  const fetchWeb = (id) => root.require('host').call(id ? 'plugins.web' : 'plugins.list', id ? { id } : {}, '');
  const manager = createManager(PLUGINS, { fetchWeb });
  root.provide('plugins-manager', manager); root.provide('plugins', manager.loaded); // `plugins`: the names loaded now, in load order
  await manager.start();
  await app.start();
  root.on('app/info', () => { manager.refreshRemote(); }); // (signed in and talking to the coordinator: ask what is installed there)
  delete LS.bootTries; // the first screen is up: this boot counts as good
  if (safe) { const b = document.createElement('div'); b.className = 'safe-banner'; b.innerHTML = 'Safe mode: plugins are off. <a href="/">Leave</a>'; document.body.appendChild(b); }
} catch (e) { recovery(e); }
