// Pinwheel PWA boot: the kernel (kernel.mjs), the plugins (plugins/index.mjs) and the app shell (app.js), in that order.
//   1. a root kernel context with the shell's registries
//   2. app.js setup(): provides the `host` service (no rendering yet)
//   3. every plugin is loaded into its own scope; one that fails is logged and skipped
//   4. app.js start(): first render
// Safe mode (?safe=1, or automatic after 3 boots that never reached the first screen) loads only the essential plugins, so a broken plugin
// can never make the app unusable. If the shell itself fails to load, a recovery screen offers to reset the app's cache.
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

try {
  const app = await import('/app.js'); app.setup(root);
  const { PLUGINS } = await import('/plugins/index.mjs'), loaded = [];
  for (const def of PLUGINS) {
    if (safe && !def.essential) continue;
    try { const h = root.plugin({ name: def.name, apply: (await def.load()).default }); await h.ready; loaded.push(def.name); handles.set(def.name, h); }
    catch (e) { console.error(`plugin ${def.name} failed to load:`, e); }
  }
  root.provide('plugins', loaded); root.provide('pluginHandles', handles);
  await app.start();
  delete LS.bootTries; // the first screen is up: this boot counts as good
  if (safe) { const b = document.createElement('div'); b.className = 'safe-banner'; b.innerHTML = 'Safe mode: plugins are off. <a href="/">Leave</a>'; document.body.appendChild(b); }
} catch (e) { recovery(e); }
