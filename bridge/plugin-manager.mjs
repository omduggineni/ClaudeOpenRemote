// The plugin manager: plugins are installed HERE, on the coordinator, and nowhere else. The coordinator is trusted (whoever can reach it can already
// make an agent run code), so there is no approval step: the operator installs a package, it is on, and the coordinator delivers its parts:
//   coordinator part  runs in this process (`loader.load`),
//   device part       is sent to every computer (`deviceSet()` says what they should run, `files(sha256)` is the bytes; the computer loads it),
//   web part          is sent to the PWA (`webSet()`, `webSource(id)`; the page loads it).
// Built-in plugins (a computer's attachments / secrets / push, the coordinator's push-key / vault) are listed and switched on and off here too.
//
// Who may do what. INSTALL and REMOVE are the operator's, on this machine: the control socket (plugin-control.mjs, bridge/plugins-cli.mjs). ENABLE /
// DISABLE (`set`) are also offered to the signed-in PWA (Settings): they only switch something already installed. The ops that hand out files are
// `files` (to a device over its link) and `webSource` (to the PWA): they serve installed packages only.
//
// `sources`     folders that hold packages (a folder per package, named by its id: plugin.json + files); `install({ id })` takes the newest of those.
// `loader`      how the coordinator part of a package starts in this process: { load({ id, manifest, dir, config, dataDir, late }) -> { dispose() } }; null = nothing
//               runs now (the changes apply at the next start).
// `builtins`    the plugins shipped with the bridge: { list: [{ id, title, description, parts: { coordinator?, device?, web? } }], apply(id, on) (the coordinator
//               ones start / stop live), loaded(id) }.
// `onChange`    called (without awaiting) after anything that a device or the PWA should hear about.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as B from './plugin-bundle.mjs';
import * as PS from './plugin-state.mjs';

export const fail = (status, message) => Object.assign(new Error(message), { status });
const HEX64 = /^[0-9a-f]{64}$/;

export function createPluginManager({ dir, sources = [], loader = null, builtins = { list: [], apply() {}, loaded: () => false }, isStarted = () => true, onChange = () => {},
  log = (m) => console.log(m), loadTimeoutMs = Number(process.env.CR_PLUGIN_LOAD_TIMEOUT_MS) || 15000 } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cacheDir = path.join(dir, 'cache'), dataRoot = path.join(dir, 'data');
  let state = PS.readState(dir, log);
  const live = new Map();     // id -> { sha256, handle }: the coordinator part that is running
  const errors = new Map();   // id -> why its coordinator part did not load
  let chain = Promise.resolve();
  const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };
  const save = () => PS.writeState(dir, state);
  const changed = () => { try { Promise.resolve(onChange()).catch((e) => log(`plugins: change notice failed: ${e?.message || e}`)); } catch (e) { log(`plugins: change notice failed: ${e?.message || e}`); } };
  const builtin = (id) => builtins.list.find((b) => b.id === id);
  const off = (id) => state.disabled.includes(id);

  // ---- what is shown: one row per plugin id, whatever parts it has
  function row(id) {
    const e = state.installed[id], b = builtin(id);
    if (e) {
      const cur = live.get(id), parts = e.parts;
      return { id, kind: 'package', title: id, description: e.description, version: e.version, sha256: e.sha256, parts: { coordinator: !!parts.coordinator, device: !!parts.device, web: !!parts.web },
        enabled: e.enabled, loaded: parts.coordinator ? !!cur && cur.sha256 === e.sha256 : null, error: errors.get(id) || null, config: e.config, at: e.at };
    }
    return { id, kind: 'builtin', title: b.title || id, description: b.description || '', version: null, sha256: null, parts: { coordinator: !!b.parts.coordinator, device: !!b.parts.device, web: !!b.parts.web },
      enabled: !off(id), loaded: b.parts.coordinator ? !!builtins.loaded(id) : null, error: null, config: null, at: 0 };
  }
  const list = () => [...builtins.list.map((b) => b.id), ...Object.keys(state.installed).sort()].map(row);
  const status = () => ({ started: isStarted(), canRun: !!loader, plugins: list() });

  // ---- running the coordinator part of what is installed
  function unloadOne(id) {
    const cur = live.get(id); if (!cur) return;
    live.delete(id);
    try { cur.handle?.dispose?.(); log(`plugins: stopped ${id}`); } catch (x) { log(`plugins: ${id} did not stop cleanly: ${x.message}`); }
  }
  // A module that never finishes loading (a top-level await on something that never answers) must not hold the process up: every later install / enable /
  // disable queues behind it, which would leave no way to switch it off. So give up after a while, say why, and throw away what it produces if it finishes later.
  function startWithin(attempt) {
    let timer, gaveUp = false;
    const late = Promise.resolve(attempt).then((h) => { if (gaveUp) { try { h?.dispose?.(); } catch {} } return h; });
    const limit = new Promise((_, reject) => { timer = setTimeout(() => { gaveUp = true; reject(new Error(`it did not finish starting within ${loadTimeoutMs >= 1000 ? `${Math.round(loadTimeoutMs / 1000)} s` : `${loadTimeoutMs} ms`}`)); }, loadTimeoutMs); });
    return Promise.race([late, limit]).finally(() => clearTimeout(timer));
  }
  // Reads the installed package back from its cache folder (and checks the files still are what was installed: a damaged copy is never run or sent on).
  function readPackage(id) {
    const e = state.installed[id]; if (!e) throw fail(404, `"${id}" is not installed`);
    const d = B.verifyDir(path.join(cacheDir, e.sha256), e.sha256);
    if (d.manifest.id !== id || d.manifest.version !== e.version) throw new Error('the package does not match its entry');
    return d;
  }
  async function loadOne(id) {
    const e = state.installed[id], cur = live.get(id);
    if (cur && cur.sha256 === e.sha256) return;
    unloadOne(id);
    try {
      const d = readPackage(id);
      if (!d.manifest.parts.coordinator) { errors.delete(id); return; }
      const where = path.join(cacheDir, e.sha256), dataDir = path.join(dataRoot, id); fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const handle = await startWithin(loader.load({ id, manifest: d.manifest, dir: where, config: e.config, dataDir, late: isStarted() }));
      live.set(id, { sha256: e.sha256, handle }); errors.delete(id); log(`plugins: started ${id} ${e.version}`);
    } catch (x) { errors.set(id, x.message); log(`plugins: ${id} did not start: ${x.message}`); }
  }
  // Make what runs here match the state: enabled ones run (the installed version), everything else is stopped.
  async function reconcile(only) {
    if (!loader) return;
    for (const id of only ? [only] : Object.keys(state.installed)) { const e = state.installed[id]; if (e?.enabled) await loadOne(id); else { unloadOne(id); errors.delete(id); } }
    for (const id of [...live.keys()]) if (!state.installed[id]) unloadOne(id);
  }
  function gc() { // cache folders nothing points at (an update that replaced one, a crashed install)
    const keep = new Set(Object.values(state.installed).map((e) => e.sha256));
    let names = []; try { names = fs.readdirSync(cacheDir); } catch {}
    for (const n of names) if (!keep.has(n)) fs.rmSync(path.join(cacheDir, n), { recursive: true, force: true });
  }

  // ---- packages that can be installed: the folders in `sources`
  function scan() {
    const out = [];
    for (const src of sources) {
      let l; try { l = fs.readdirSync(src, { withFileTypes: true }); } catch { continue; }
      for (const e of l) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const pdir = path.join(src, e.name);
        try { const wire = B.packDir(pdir), d = B.decodeBundle(wire); if (d.manifest.id !== e.name) throw new Error(`folder name "${e.name}" differs from its id "${d.manifest.id}"`); out.push({ dir: pdir, d }); }
        catch (x) { log(`plugins: skipping ${pdir}: ${x.message}`); }
      }
    }
    return out;
  }
  const available = () => scan().map(({ dir: from, d }) => ({ ...B.summarize(d), dir: from, installed: state.installed[d.manifest.id]?.sha256 === d.hash, installedVersion: state.installed[d.manifest.id]?.version ?? null }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : B.cmpVersion(b.version, a.version)));

  const api = {
    list,
    status: async () => status(),
    available: async () => ({ packages: available() }),

    // Install (or update to) a package: { id } (the newest in the source folders) or { dir } (an absolute path to a package folder). It starts right away unless enable is false.
    install: (p = {}) => serial(async () => {
      let d;
      if (typeof p.dir === 'string') { if (!path.isAbsolute(p.dir)) throw fail(400, 'dir must be an absolute path'); try { d = B.decodeBundle(B.packDir(p.dir)); } catch (e) { throw fail(400, e.message); } }
      else if (typeof p.id === 'string') {
        const all = scan().filter((x) => x.d.manifest.id === p.id && (!p.version || x.d.manifest.version === p.version)).sort((a, b) => B.cmpVersion(b.d.manifest.version, a.d.manifest.version));
        if (!all.length) throw fail(404, `no package "${p.id}"${p.version ? ` ${p.version}` : ''} in the store folders (${sources.join(', ') || 'none'}); or give a folder with dir`);
        d = all[0].d;
      } else throw fail(400, 'say which package: an id or a dir');
      const { id, version } = d.manifest;
      if (builtin(id)) throw fail(400, `"${id}" is a built-in plugin`);
      const target = path.join(cacheDir, d.hash);
      let good = false; try { good = fs.existsSync(target) && !!B.verifyDir(target, d.hash); } catch {}
      if (!good) {
        fs.rmSync(target, { recursive: true, force: true }); fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const tmp = path.join(cacheDir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
        try { B.extractTo(tmp, d.files); fs.renameSync(tmp, target); } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
      }
      const prev = state.installed[id];
      state.installed[id] = { version, description: d.manifest.description, sha256: d.hash, enabled: p.enable === false ? !!prev?.enabled : true, at: Date.now(), config: prev?.config ?? {},
        parts: { coordinator: !!d.manifest.parts.coordinator, device: !!d.manifest.parts.device, web: !!d.manifest.parts.web } };
      save(); gc();
      await reconcile(id); changed();
      return { ...row(id), updated: !!prev && prev.sha256 !== d.hash, previous: prev ? { version: prev.version, sha256: prev.sha256 } : null };
    }),

    // Switch one plugin (an installed package or a built-in) on or off, live, everywhere it has a part.
    set: (p = {}) => serial(async () => {
      if (typeof p.id !== 'string' || typeof p.enabled !== 'boolean') throw fail(400, 'id and enabled (true / false) are required');
      const e = state.installed[p.id];
      if (e) { e.enabled = p.enabled; save(); await reconcile(p.id); }
      else if (builtin(p.id)) {
        state.disabled = p.enabled ? state.disabled.filter((n) => n !== p.id) : [...new Set([...state.disabled, p.id])]; save();
        if (builtin(p.id).parts.coordinator) await builtins.apply(p.id, p.enabled);
      } else throw fail(404, `no plugin "${p.id}"`);
      changed(); return row(p.id);
    }),
    enable: (p = {}) => api.set({ id: p.id, enabled: true }),
    disable: (p = {}) => api.set({ id: p.id, enabled: false }),
    remove: (p = {}) => serial(async () => {
      if (!state.installed[p.id]) throw fail(404, `"${p.id}" is not installed`);
      unloadOne(p.id); delete state.installed[p.id]; errors.delete(p.id); save(); gc();
      if (p.purge === true) fs.rmSync(path.join(dataRoot, p.id), { recursive: true, force: true });
      changed(); return { id: p.id, removed: true, dataKept: p.purge !== true };
    }),
    config: (p = {}) => serial(async () => {
      const e = state.installed[p.id]; if (!e) throw fail(404, `"${p.id}" is not installed`);
      if (p.config !== undefined) {
        if (!p.config || typeof p.config !== 'object' || Array.isArray(p.config) || JSON.stringify(p.config).length > 16384) throw fail(400, 'config must be a JSON object (at most 16 KB)');
        e.config = p.config; save();
        if (live.has(p.id) || e.enabled) { unloadOne(p.id); await reconcile(p.id); } // (a running plugin gets its new settings by being started again; so does one that failed to start)
        changed();
      }
      return { id: p.id, config: e.config };
    }),

    // ---- what the other sides are told (coordinator-plugins/index.mjs hands these on)
    // For a computer: the built-ins it must not run, and the packages with a device part that are on.
    deviceSet() {
      const packages = [];
      for (const [id, e] of Object.entries(state.installed)) {
        if (!e.enabled) continue;
        if (!e.parts.device) continue;
        try { readPackage(id); packages.push({ id, version: e.version, sha256: e.sha256, config: e.config }); } catch (x) { errors.set(id, x.message); log(`plugins: not sending ${id}: ${x.message}`); }
      }
      return { disabled: state.disabled.filter((id) => builtin(id)?.parts.device), packages };
    },
    // The files of an installed package that has a device part (a computer asks for the ones it does not have yet). Only what is installed.
    files(sha256) {
      if (typeof sha256 !== 'string' || !HEX64.test(sha256)) throw fail(400, 'bad sha256');
      const id = Object.keys(state.installed).find((k) => state.installed[k].sha256 === sha256); if (!id) throw fail(404, 'no such package');
      let d; try { d = readPackage(id); } catch (x) { throw fail(409, x.message); }
      if (!d.manifest.parts.device) throw fail(404, 'that package has no device part');
      return { sha256, files: B.encodeFiles(d.files) };
    },
    // For the PWA: the installed packages with a web part (and whether each is on).
    webSet() {
      const out = [];
      for (const [id, e] of Object.entries(state.installed)) { if (!e.parts.web) continue; try { readPackage(id); out.push({ id, version: e.version, sha256: e.sha256, description: e.description, enabled: e.enabled }); } catch (x) { errors.set(id, x.message); } }
      return out;
    },
    webSource(id) {
      const e = state.installed[id]; if (!e || !e.enabled) throw fail(404, 'no such plugin is on');
      let d; try { d = readPackage(id); } catch (x) { throw fail(409, x.message); }
      const file = d.manifest.parts.web; if (!file) throw fail(404, 'that plugin has no web part');
      return { id, version: e.version, sha256: e.sha256, source: d.files[file].toString('utf8') };
    },
    isOff: off,

    // ---- process lifecycle
    startup: () => serial(async () => {
      try { for (const n of fs.readdirSync(cacheDir)) if (n.startsWith('.tmp-')) fs.rmSync(path.join(cacheDir, n), { recursive: true, force: true }); } catch {}
      gc(); await reconcile();
    }),
    stopAll() { for (const id of [...live.keys()]) unloadOne(id); },
  };
  return api;
}

// The ops the control socket serves (plugin-control.mjs): exactly the manager's operator methods, by name.
export const controlHandlers = (m) => ({ status: m.status, available: m.available, install: m.install, set: m.set, enable: m.enable, disable: m.disable, remove: m.remove, config: m.config });
