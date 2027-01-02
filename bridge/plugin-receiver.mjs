// The device's half of the plugin system. Plugins are installed on the coordinator; the coordinator tells this computer what to run and the
// computer does it: there is nothing to approve here (the coordinator is trusted: whoever can reach it can already make an agent run code).
//
// `apply({ disabled, packages })` is what the coordinator sends (over the link: device op `link.plugins`; when it shares this process: a function call)
// when the device connects and whenever something changes:
//   disabled   ids of this computer's built-in plugins (attachments, secrets, push) that must not run
//   packages   installed packages that have a device part, each { id, version, sha256, config }
// The built-ins are started / stopped live; a package's files are fetched from the coordinator (`plugins.fetch`) when they are not in the cache, checked
// against the hash that was announced (an integrity check: a damaged or truncated download is never run), and started. The last list is kept in
// <dir>/synced.json with the files in <dir>/cache/<sha256>/, so a computer whose coordinator is away starts with the same plugins it had.
//
// builtins   [{ id, factory }]            the built-in plugins of bridge/plugins/
// start      (factory, { late }) -> handle         runs a hook-object plugin in the device kernel; handle.dispose() stops it
// startPackage({ id, manifest, dir, config, dataDir, late }) -> handle
// fetch      async (sha256) -> { status, body: { files } }   asks the coordinator for a package's files
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as B from './plugin-bundle.mjs';
import * as PS from './plugin-state.mjs';

export function createPluginReceiver({ dir, builtins, start, startPackage, fetch, isStarted = () => true, log = (m) => console.log(m) }) {
  const cacheDir = path.join(dir, 'cache'), dataRoot = path.join(dir, 'data');
  let synced = PS.readSynced(dir, log);
  const running = new Map();   // builtin id -> handle
  const pkgs = new Map();      // package id -> { sha256, key, handle }
  const errors = new Map();    // package id -> why it is not running
  let chain = Promise.resolve(), ready = null, markReady = () => {};
  ready = new Promise((r) => { markReady = r; });
  const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };

  const wantBuiltin = (id, s) => !s.disabled.includes(id);
  function syncBuiltins(s, late) {
    for (const { id, factory } of builtins) {
      const on = wantBuiltin(id, s), h = running.get(id);
      if (on && !h) { try { running.set(id, start(factory, { late })); } catch (e) { log(`plugins: ${id} did not start: ${e.message}`); } }
      else if (!on && h) { running.delete(id); try { h.dispose(); log(`plugins: stopped ${id}`); } catch (e) { log(`plugins: ${id} did not stop cleanly: ${e.message}`); } }
    }
  }
  const cached = (sha256) => { try { return B.verifyDir(path.join(cacheDir, sha256), sha256); } catch { return null; } };
  async function fetchInto(sha256) {
    const r = await fetch(sha256);
    if (r.status !== 200) throw new Error(`the coordinator would not send it (${r.status} ${r.body?.error || ''})`);
    const d = B.decodeBundle(r.body);
    if (d.hash !== sha256) throw new Error('the coordinator sent other bytes than the list announced: refusing');
    const target = path.join(cacheDir, sha256), tmp = path.join(cacheDir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 }); fs.rmSync(target, { recursive: true, force: true });
    try { B.extractTo(tmp, d.files); fs.renameSync(tmp, target); } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    return d;
  }
  function stopPackage(id) {
    const cur = pkgs.get(id); if (!cur) return;
    pkgs.delete(id);
    try { cur.handle?.dispose?.(); log(`plugins: stopped ${id}`); } catch (e) { log(`plugins: ${id} did not stop cleanly: ${e.message}`); }
  }
  // `online`: the files may be fetched (a list that just arrived); false: only what is in the cache (start-up)
  async function syncPackages(s, late, online) {
    const want = new Map(s.packages.map((p) => [p.id, p]));
    for (const id of [...pkgs.keys()]) if (!want.has(id)) stopPackage(id);
    for (const id of [...errors.keys()]) if (!want.has(id)) errors.delete(id);
    for (const p of want.values()) {
      const key = p.sha256 + JSON.stringify(p.config), cur = pkgs.get(p.id);
      if (cur && cur.key === key) continue;
      stopPackage(p.id);
      try {
        const d = cached(p.sha256) || (online ? await fetchInto(p.sha256) : null);
        if (!d) throw new Error('its files are not here yet (the coordinator has to be reachable once)');
        if (d.manifest.id !== p.id || d.manifest.version !== p.version) throw new Error('the package does not match what the coordinator announced');
        if (!d.manifest.parts.device) throw new Error('the package has no device part');
        const dataDir = path.join(dataRoot, p.id); fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        const handle = await startPackage({ id: p.id, manifest: d.manifest, dir: path.join(cacheDir, p.sha256), config: p.config, dataDir, late });
        pkgs.set(p.id, { sha256: p.sha256, key, handle }); errors.delete(p.id); log(`plugins: started ${p.id} ${p.version}`);
      } catch (e) { errors.set(p.id, e.message); log(`plugins: ${p.id} did not start: ${e.message}`); }
    }
  }
  function gc() {
    const keep = new Set(synced.packages.map((p) => p.sha256)); let names = [];
    try { names = fs.readdirSync(cacheDir); } catch {}
    for (const n of names) if (!keep.has(n)) fs.rmSync(path.join(cacheDir, n), { recursive: true, force: true });
  }

  return {
    // The built-ins, at once: they must be there when the device core starts taking calls. (`late`: the start event has passed.)
    loadBuiltins() { syncBuiltins(synced, false); },
    // Before anything else starts: the packages the coordinator last announced, from the cache.
    startup: () => serial(async () => { try { for (const n of fs.readdirSync(cacheDir)) if (n.startsWith('.tmp-')) fs.rmSync(path.join(cacheDir, n), { recursive: true, force: true }); } catch {} await syncPackages(synced, false, false); }),
    // The device core has started: a list that arrived earlier is applied now.
    started() { markReady(); },
    // What the coordinator sent. -> { ok, errors }
    apply: (set) => ready.then(() => serial(async () => { // (waits for the device core to have started; not inside `serial`, or start-up would queue behind it)
      const next = PS.normalizeSynced(set);
      syncBuiltins(next, isStarted()); await syncPackages(next, isStarted(), true);
      synced = next; PS.writeSynced(dir, synced); gc();
      return { ok: true, running: [...running.keys(), ...pkgs.keys()], errors: Object.fromEntries(errors) };
    })),
    status: () => ({ builtins: builtins.map((b) => ({ id: b.id, running: running.has(b.id) })), packages: synced.packages.map((p) => ({ id: p.id, version: p.version, running: pkgs.has(p.id), error: errors.get(p.id) || null })) }),
    stopAll() { for (const h of running.values()) { try { h.dispose(); } catch {} } running.clear(); for (const id of [...pkgs.keys()]) stopPackage(id); },
  };
}
