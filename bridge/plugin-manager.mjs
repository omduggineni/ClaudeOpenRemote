// The plugin manager of one side (the device, or the coordinator): which store packages are installed, which of them run, and the rules for
// getting one installed. It is driven only from the machine itself: through the control socket of the running process (plugin-control.mjs,
// bridge/plugins-cli.mjs) or, with the process stopped, directly on the files. Nothing that arrives over the coordinator link reaches it.
//
// The rules (all enforced here, whoever asks):
//   - nothing is downloaded unless the owner turned `remote` on (default off);
//   - an install names the exact sha256 the owner approved: the package fetched must hash to it, or it is refused;
//   - a package that is not signed by a key the owner trusts needs an explicit acknowledgement (`ack.untrusted`); a signature that does not
//     verify is always refused;
//   - an update is a new install (new hash, approved again); nothing is ever updated by itself;
//   - before EVERY load the files on disk are hashed again and must equal the pinned hash; a folder that changed is not loaded (and the
//     plugin's error says so), the rest of the process carries on;
//   - installing does not enable: `enable` is its own step (or `install` with enable: true).
//
// `source` = how to reach the store: { list(params), fetch(sha256), publish(wire), unpublish(sha256) } (each may throw an error with .status); null when
//   there is no way (the process is stopped: only local operations work).
// `loader`  = how a verified package is started in this process: { load({ id, manifest, dir, config, dataDir, late }) -> { dispose() } }; null = nothing
//   runs now (the changes apply at the next start).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as B from './plugin-bundle.mjs';
import * as PS from './plugin-state.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
export const fail = (status, message) => Object.assign(new Error(message), { status });
export const REMOTE_OFF = 'remote plugins are off on this machine. Turn them on here (it is the owner\'s switch, not the coordinator\'s): node bridge/plugins-cli.mjs remote on';
const CALL_TIMEOUT_MS = 60000;

export function createPluginManager({ dir, role = 'device', source = null, loader = null, builtins = { all: [], loaded: () => [] }, isStarted = () => true, log = (m) => console.log(m),
  loadTimeoutMs = Number(process.env.CR_PLUGIN_LOAD_TIMEOUT_MS) || 15000 } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cacheDir = path.join(dir, 'cache'), dataRoot = path.join(dir, 'data');
  let state = PS.readState(dir, log);
  const live = new Map();     // id -> { sha256, handle }
  const errors = new Map();   // id -> why it did not load
  const recent = new Map();   // sha256 -> { wire, at }: a download waiting for its install (so approving does not download twice)
  let chain = Promise.resolve();
  const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };
  const save = () => PS.writeState(dir, state);
  const need = () => { if (!source) throw fail(503, 'this process is not running, so it cannot reach the store: start it, or use a local-only command'); return source; };
  const within = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(fail(504, 'the store did not answer')), CALL_TIMEOUT_MS).unref())]);
  const decode = (wire) => { try { return B.decodeBundle(wire); } catch (e) { throw fail(502, `the store sent a package that is not valid: ${e.message}`); } };

  // ---- what is shown
  function describe(id) {
    const e = state.installed[id], cur = live.get(id);
    return { id, version: e.version, description: e.description, sha256: e.sha256, enabled: e.enabled, loaded: !!cur && cur.sha256 === e.sha256, error: errors.get(id) || null,
      signature: e.signature, signer: e.signer, trusted: !!(e.signer && state.trusted[e.signer]), at: e.at, config: e.config };
  }
  const trustedList = () => Object.entries(state.trusted).map(([fingerprint, t]) => ({ fingerprint, note: t.note, at: t.at }));
  function status() {
    const loadedBuiltins = new Set(builtins.loaded());
    return { role, allowRemote: state.allowRemote, canReachStore: !!source, started: isStarted(), envOverride: role === 'device' && process.env.CR_PLUGINS !== undefined,
      trusted: trustedList(),
      builtins: builtins.all.map((id) => ({ id, enabled: !state.disabledBuiltins.includes(id), loaded: loadedBuiltins.has(id) })),
      plugins: Object.keys(state.installed).sort().map(describe) };
  }

  // ---- running what is pinned
  function unloadOne(id) {
    const cur = live.get(id); if (!cur) return;
    live.delete(id);
    try { cur.handle?.dispose?.(); log(`plugins: stopped ${id}`); } catch (x) { log(`plugins: ${id} did not stop cleanly: ${x.message}`); }
  }
  // A module that never finishes loading (a top-level await on something that never answers) must not hold the process up: start-up waits for it, and so
  // does every later install / enable / disable (they queue behind it), which would leave the owner unable to switch it off. So give up after a while,
  // say why, and throw away whatever it produces if it does finish later.
  function startWithin(attempt) {
    let timer, gaveUp = false;
    const late = Promise.resolve(attempt).then((h) => { if (gaveUp) { try { h?.dispose?.(); } catch {} } return h; });
    const limit = new Promise((_, reject) => { timer = setTimeout(() => { gaveUp = true; reject(new Error(`it did not finish starting within ${loadTimeoutMs >= 1000 ? `${Math.round(loadTimeoutMs / 1000)} s` : `${loadTimeoutMs} ms`}`)); }, loadTimeoutMs); });
    return Promise.race([late, limit]).finally(() => clearTimeout(timer));
  }
  async function loadOne(id) {
    const e = state.installed[id], cur = live.get(id);
    if (cur && cur.sha256 === e.sha256) return;
    unloadOne(id);
    try {
      const where = path.join(cacheDir, e.sha256), d = B.verifyDir(where, e.sha256); // (the bytes about to run are the bytes that were approved)
      if (d.manifest.id !== id || d.manifest.version !== e.version) throw new Error('the package does not match its entry');
      if (!d.manifest.parts[role]) throw new Error(`this package has no ${role} part`);
      const dataDir = path.join(dataRoot, id); fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const handle = await startWithin(loader.load({ id, manifest: d.manifest, dir: where, config: e.config, dataDir, late: isStarted() }));
      live.set(id, { sha256: e.sha256, handle }); errors.delete(id); log(`plugins: started ${id} ${e.version}`);
    } catch (x) { errors.set(id, x.message); log(`plugins: ${id} did not start: ${x.message}`); }
  }
  // Make what runs match the state: enabled ones run (the pinned version), everything else is stopped.
  async function reconcile(only) {
    if (!loader) return;
    for (const id of only ? [only] : Object.keys(state.installed)) { const e = state.installed[id]; if (e?.enabled) await loadOne(id); else { unloadOne(id); errors.delete(id); } }
    for (const id of [...live.keys()]) if (!state.installed[id]) unloadOne(id);
  }
  function gc() { // cache folders nothing points at (an install that was replaced, a crashed download)
    const keep = new Set(Object.values(state.installed).map((e) => e.sha256));
    let names = []; try { names = fs.readdirSync(cacheDir); } catch {}
    for (const n of names) if (!keep.has(n)) fs.rmSync(path.join(cacheDir, n), { recursive: true, force: true });
  }

  // ---- getting a package (only with remote on): a download is checked against the hash it was asked for
  async function fetchBundle(sha256) {
    const hit = recent.get(sha256);
    if (hit && Date.now() - hit.at < 120000) return hit.wire;
    const wire = await within(need().fetch(sha256));
    const d = decode(wire);
    if (d.hash !== sha256) throw fail(502, 'the store sent other bytes than the hash that was asked for: refusing');
    recent.set(sha256, { wire, at: Date.now() }); while (recent.size > 4) recent.delete(recent.keys().next().value);
    return wire;
  }
  async function resolveSha({ id, version, sha256 }) {
    if (sha256 != null) { if (!HEX64.test(sha256)) throw fail(400, 'sha256 must be 64 hex characters'); return sha256; }
    if (typeof id !== 'string') throw fail(400, 'say which package: an id or a sha256');
    const all = (await within(need().list({ id }))).packages.filter((p) => p.id === id && p.parts?.[role] && (!version || p.version === version));
    if (!all.length) throw fail(404, `the store has no "${id}"${version ? ` ${version}` : ''} with a ${role} part`);
    return all.sort((a, b) => B.cmpVersion(b.version, a.version))[0].sha256;
  }
  const policy = (d, wire) => {
    const sig = B.signatureState(d.hash, wire), fingerprint = sig === 'valid' ? B.fingerprintOf(wire.signer) : null;
    return { signature: sig, signer: fingerprint, trusted: !!fingerprint && !!state.trusted[fingerprint] };
  };

  const api = {
    status: async () => status(),

    // the store's packages, each marked with what is installed here
    async available() {
      if (!state.allowRemote) throw fail(403, REMOTE_OFF);
      const r = await within(need().list({}));
      return { packages: r.packages.filter((p) => p.parts?.[role]).map((p) => ({ ...p, installed: state.installed[p.id]?.sha256 === p.sha256, installedVersion: state.installed[p.id]?.version ?? null })) };
    },

    // everything a person needs to decide: downloads the package (does NOT install) and reports hash, signer, files, and what would change
    async inspect(p = {}) {
      if (!state.allowRemote) throw fail(403, REMOTE_OFF);
      const sha256 = await resolveSha(p), wire = await fetchBundle(sha256), d = decode(wire), pol = policy(d, wire);
      const prev = state.installed[d.manifest.id]; let diff = null;
      if (prev && prev.sha256 !== sha256) { try { diff = B.diffSummary(B.summarize(B.verifyDir(path.join(cacheDir, prev.sha256), prev.sha256)).files, B.summarize(d).files); } catch {} }
      return { ...B.summarize(d), ...pol, needsAck: !pol.trusted, hasPart: !!d.manifest.parts[role], installed: prev ? { version: prev.version, sha256: prev.sha256 } : null, diff };
    },
    async readFile(p = {}) { // one file of a package, for reading before deciding
      if (!state.allowRemote) throw fail(403, REMOTE_OFF);
      const wire = await fetchBundle(await resolveSha(p)), d = decode(wire);
      if (typeof p.file !== 'string' || !Object.hasOwn(d.files, p.file)) throw fail(404, `no file "${p.file}" in the package`);
      return { file: p.file, text: d.files[p.file].toString('utf8') };
    },

    install: (p = {}) => serial(async () => {
      if (!state.allowRemote) throw fail(403, REMOTE_OFF);
      if (typeof p.sha256 !== 'string' || !HEX64.test(p.sha256)) throw fail(400, 'an install names the sha256 that was approved');
      const wire = await fetchBundle(p.sha256), d = decode(wire), pol = policy(d, wire), { id, version } = d.manifest;
      if (pol.signature === 'invalid') throw fail(400, 'the package\'s signature does not verify: refusing');
      if (!d.manifest.parts[role]) throw fail(400, `this package has no ${role} part`);
      if (!pol.trusted && p.ack?.untrusted !== true) throw fail(403, pol.signer ? `signed by a key this machine does not trust (${pol.signer}): trust it first, or acknowledge installing it unverified` : 'the package is not signed: acknowledge installing it unverified');
      const target = path.join(cacheDir, p.sha256);
      let good = false; try { good = fs.existsSync(target) && !!B.verifyDir(target, p.sha256); } catch {}
      if (!good) {
        fs.rmSync(target, { recursive: true, force: true }); fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const tmp = path.join(cacheDir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
        try { B.extractTo(tmp, d.files); fs.renameSync(tmp, target); } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
      }
      const prev = state.installed[id];
      state.installed[id] = { version, description: d.manifest.description, sha256: p.sha256, enabled: !!prev?.enabled || p.enable === true, signer: pol.signer, signature: pol.signature, at: Date.now(), config: prev?.config ?? {} };
      save(); gc(); recent.delete(p.sha256);
      await reconcile(id);
      return { ...describe(id), updated: !!prev && prev.sha256 !== p.sha256, previous: prev ? { version: prev.version, sha256: prev.sha256 } : null };
    }),

    enable: (p = {}) => serial(async () => {
      if (role === 'device' && builtins.all.includes(p.id)) { state.disabledBuiltins = state.disabledBuiltins.filter((n) => n !== p.id); save(); return { id: p.id, builtin: true, restart: true }; }
      const e = state.installed[p.id]; if (!e) throw fail(404, `"${p.id}" is not installed`);
      e.enabled = true; save(); await reconcile(p.id); return describe(p.id);
    }),
    disable: (p = {}) => serial(async () => {
      if (role === 'device' && builtins.all.includes(p.id)) { if (!state.disabledBuiltins.includes(p.id)) state.disabledBuiltins.push(p.id); save(); return { id: p.id, builtin: true, restart: true }; }
      const e = state.installed[p.id]; if (!e) throw fail(404, `"${p.id}" is not installed`);
      e.enabled = false; save(); await reconcile(p.id); return describe(p.id);
    }),
    remove: (p = {}) => serial(async () => {
      if (!state.installed[p.id]) throw fail(404, `"${p.id}" is not installed`);
      unloadOne(p.id); delete state.installed[p.id]; errors.delete(p.id); save(); gc();
      if (p.purge === true) fs.rmSync(path.join(dataRoot, p.id), { recursive: true, force: true });
      return { id: p.id, removed: true, dataKept: p.purge !== true };
    }),
    config: (p = {}) => serial(async () => {
      const e = state.installed[p.id]; if (!e) throw fail(404, `"${p.id}" is not installed`);
      if (p.config !== undefined) {
        if (!p.config || typeof p.config !== 'object' || Array.isArray(p.config) || JSON.stringify(p.config).length > 16384) throw fail(400, 'config must be a JSON object (at most 16 KB)');
        e.config = p.config; save();
        if (live.has(p.id)) { unloadOne(p.id); await reconcile(p.id); } // (a running plugin gets its new settings by being started again)
      }
      return { id: p.id, config: e.config };
    }),

    trust: (p = {}) => serial(async () => {
      if (typeof p.fingerprint !== 'string' || !HEX64.test(p.fingerprint)) throw fail(400, 'a fingerprint is 64 hex characters (the full one)');
      state.trusted[p.fingerprint] = { note: String(p.note || '').slice(0, 100), at: Date.now() }; save(); return { trusted: trustedList() };
    }),
    untrust: (p = {}) => serial(async () => {
      if (!state.trusted[p.fingerprint]) throw fail(404, 'that key is not trusted here');
      delete state.trusted[p.fingerprint]; save(); return { trusted: trustedList() };
    }),
    remote: (p = {}) => serial(async () => { if (typeof p.on !== 'boolean') throw fail(400, 'on: true or false'); state.allowRemote = p.on; save(); return { allowRemote: state.allowRemote }; }),

    // ---- the publishing side (sending a package to the store; needs no permission here, since it installs nothing)
    async publish(wire) { try { B.decodeBundle(wire); } catch (e) { throw fail(400, e.message); } return within(need().publish(wire)); },
    async unpublish(p = {}) { if (typeof p.sha256 !== 'string' || !HEX64.test(p.sha256)) throw fail(400, 'sha256 required'); return within(need().unpublish(p.sha256)); },

    // ---- process lifecycle
    startup: () => serial(async () => {
      try { for (const n of fs.readdirSync(cacheDir)) if (n.startsWith('.tmp-')) fs.rmSync(path.join(cacheDir, n), { recursive: true, force: true }); } catch {}
      gc(); await reconcile();
    }),
    stopAll() { for (const id of [...live.keys()]) unloadOne(id); },
  };
  return api;
}

// The ops the control socket serves (plugin-control.mjs): exactly the manager's methods, by name.
export const controlHandlers = (m) => ({ status: m.status, available: m.available, inspect: m.inspect, read: m.readFile, install: m.install, enable: m.enable, disable: m.disable,
  remove: m.remove, config: m.config, trust: m.trust, untrust: m.untrust, remote: m.remote, publish: m.publish, unpublish: m.unpublish });

// A store reached over the coordinator link: `call(op, params) -> { status, body }` (the device's `coordinator.call`).
export function linkSource(call) {
  const unwrap = (r, what) => {
    if (r.status === 200) return r.body;
    const unknown = r.status === 404 && r.body?.error === 'unknown op';
    throw fail(unknown ? 501 : r.status, unknown ? 'this coordinator has no plugin store' : (r.body?.error || `${what} failed (${r.status})`));
  };
  return { list: async (p) => unwrap(await call('store.list', p), 'listing'), fetch: async (sha256) => unwrap(await call('store.fetch', { sha256 }), 'fetching'),
    publish: async (wire) => unwrap(await call('store.publish', wire), 'publishing'), unpublish: async (sha256) => unwrap(await call('store.remove', { sha256 }), 'unpublishing') };
}
