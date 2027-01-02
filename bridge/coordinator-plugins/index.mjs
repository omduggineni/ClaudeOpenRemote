// Coordinator plugins: optional features that live on the coordinator half (the network side), the counterpart of the device plugins in
// ../plugins. A plugin can keep per-account data for the computers of an account, talk to a device over its link, and offer ops to the PWA.
// It works the same when the coordinator runs in its own process (coordinator-main.mjs) and when it shares one with the device
// (standalone, server.mjs): there the device reaches it by a plain function call, with the identity { account: 'local', device: 'local' }.
//
// A plugin is an ES module running in the coordinator process (no sandbox: it is trusted like the coordinator itself). Its default export is
// a factory: create(ctx) -> plugin object. Which plugins load: CR_COORDINATOR_PLUGINS, comma-separated, default "push-key,vault"; empty =
// none. Each entry is a name (this folder's `<name>.mjs`) or an absolute path to a module elsewhere.
//
// ctx:
//   dataDir                    the coordinator's state folder (CR_DATA_DIR; standalone: ~/.claude-remote/coordinator). Keep files under a
//                              sub-folder named after the plugin, mode 0600 / 0700.
//   log(msg)                   console log
//   openDb(schema)             this plugin's SQLite database, <dataDir>/<module name>.db: the same node:sqlite API the coordinator itself uses
//                              (DatabaseSync: prepare / exec / ...; WAL, private file; `schema` is run on open, use CREATE TABLE IF NOT EXISTS).
//   tx(db, fn)                 run fn() in one transaction
//   callDevice(account, device, op, params) -> Promise<{ status, body }>   call an op on a connected device (503 when it is not connected)
//
// Identity. Everything a plugin learns about WHO is calling comes from the connection, never from a request's params:
//   account   the tsidp account of the user / device (OIDC mode), 'default' in token mode, 'local' standalone
//   device    the device id (unique within an account)
//
// plugin object (every member optional except `name`; name = /^[a-z][a-z0-9-]*$/):
//   name
//   start()                    once, before the first connection
//   onDeviceLink({ account, device, call })   a device connected (or reconnected); call(op, params) calls that device. Old devices and
//                              devices without the matching plugin answer 404: that is fine. Not called standalone (no link exists).
//   onDeviceGone({ account, device })         its link closed (a newer link with the same id replaced it: not called for the old one)
//   linkOps: { 'name.op': async (params, { account, device }) -> { status, body } }
//                              ops a DEVICE calls on the coordinator (device plugins use ctx.coordinator.call). Op names start with `<name>.`.
//   ops: { 'name.op': async (params, { account }) -> { status, body } }
//                              ops a USER (the PWA, over its WebSocket) calls; `account` is the caller's. Op names start with `<name>.`,
//                              so they can never shadow a device op. There is no HTTP route for them.
// Users can never call linkOps, and a device can only call linkOps: the two tables are separate.
//
// The host runs on the kernel (../../web/kernel.mjs): each plugin lives in its own scope, its hooks are listeners of the kernel events
// `coordinator/start`, `device/link` ({ account, device, call }) and `device/gone` ({ account, device }), and its ops are entries of the
// registries `link-ops` and `ops` (user ops), so disposing a plugin's scope (host.unload(name)) takes all of it away again.
// A plugin may also be written natively: export `apply(ctx, { dataDir, log, callDevice, openDb, tx })` (plus `name`) instead of a default factory,
// and use ctx.on / ctx.add('link-ops', 'name.op', fn) / ctx.add('ops', 'name.op', fn) / ctx.provide directly.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb, tx } from '../db.mjs';
import { Context } from '../../web/kernel.mjs';
import { createPluginManager, controlHandlers } from '../plugin-manager.mjs';
import { serveControl } from '../plugin-control.mjs';
import { storeDirs } from '../store-dirs.mjs';
import { BUILTIN_CATALOG } from '../plugin-catalog.mjs';

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const UNKNOWN = { status: 404, body: { error: 'unknown op' } };
const ok = (body) => ({ status: 200, body });

// `admin`: also serve the owner's control socket (<dataDir>/plugins.sock, for `plugins-cli.mjs`); the coordinator's own processes pass true.
export async function createPluginHost({ dataDir, log = console.log, names = (process.env.CR_COORDINATOR_PLUGINS ?? 'push-key,vault'), admin = false } = {}) {
  const list = Array.isArray(names) ? names : String(names).split(',').map((s) => s.trim()).filter(Boolean);
  const kernel = new Context(), linkOps = kernel.registry('link-ops'), userOps = kernel.registry('ops');
  kernel._s.log = (...a) => log(a.join(' '));
  const live = new Map(); // `${account}\0${device}` -> peer (the device link), for callDevice
  const k = (account, device) => `${account}\0${device}`;
  const callDevice = async (account, device, op, params) => {
    const peer = live.get(k(account, device)); if (!peer) return { status: 503, body: { error: 'device offline' } };
    try { return await peer.remote.call(op, params); } catch { return { status: 503, body: { error: 'device disconnected' } }; }
  };
  const ctxFor = (name, extra = {}) => ({ dataDir, log, callDevice, tx, openDb: (schema) => openDb(path.join(dataDir, `${name}.db`), schema), ...extra });
  const plugins = [], handles = new Map();
  let started = false, adminServer = null, adminUp = null;
  // the ops of a plugin: every op must be named `<plugin>.<op>`, and no two plugins may share one
  const addOps = (ctx, name, table, registry, what) => {
    for (const [op, fn] of Object.entries(table || {})) {
      if (!op.startsWith(`${name}.`) || op === `${name}.`) throw new Error(`coordinator plugin ${name}: ${what} op "${op}" must be named "${name}.<op>"`);
      if (registry.has(op)) throw new Error(`coordinator plugin ${name}: op "${op}" is already taken`);
      ctx.add(registry.name, op, fn);
    }
  };
  linkOps.name = 'link-ops'; userOps.name = 'ops';
  // Adds a plugin module (a default factory, or a native apply) in its own scope. `extra` goes into its ctx (a store package gets its own dataDir and config);
  // `label` names it in errors; `expectName`: a store package's plugin must be called by its id. -> { name, dispose } (dispose = host.unload)
  async function attach(mod, modName, label, extra = {}, expectName = null) {
    if (typeof mod.default !== 'function' && typeof mod.apply !== 'function') throw new Error(`${label} has no default-exported factory`);
    let name = null;
    const handle = kernel.plugin((ctx) => {
      if (typeof mod.apply === 'function' && typeof mod.default !== 'function') { // native: apply(ctx, host) registers what it needs itself
        name = mod.name ?? modName; if (!NAME_RE.test(name)) throw new Error(`coordinator plugin ${label}: needs a name like "my-plugin"`);
        if (expectName && name !== expectName) throw new Error(`coordinator plugin ${label}: its name must be "${expectName}"`);
        ctx.name = `coordinator plugin ${name}`; if (handles.has(name)) throw new Error(`coordinator plugin ${name}: loaded twice`);
        const r = mod.apply(ctx, ctxFor(modName, { started, ...extra })); handles.set(name, { dispose: () => ctx.dispose() }); plugins.push({ name }); return r;
      }
      const p = mod.default(ctxFor(modName, extra));
      if (!p || !NAME_RE.test(p.name || '')) throw new Error(`coordinator plugin ${label}: needs a name like "my-plugin"`);
      if (expectName && p.name !== expectName) throw new Error(`coordinator plugin ${label}: its name must be "${expectName}"`);
      if (handles.has(p.name)) throw new Error(`coordinator plugin ${p.name}: loaded twice`);
      name = p.name; ctx.name = `coordinator plugin ${p.name}`;
      addOps(ctx, p.name, p.linkOps, linkOps, 'linkOps'); addOps(ctx, p.name, p.ops, userOps, 'ops');
      if (p.start) ctx.on('coordinator/start', () => p.start());
      if (started && p.start) Promise.resolve().then(() => p.start()).catch((e) => log(`coordinator plugin ${p.name}: start failed: ${e?.message || e}`)); // (switched on after the start event)
      if (p.stop) ctx.effect(() => () => p.stop());
      if (p.onDeviceLink) ctx.on('device/link', (d) => p.onDeviceLink(d));
      if (p.onDeviceGone) ctx.on('device/gone', (d) => p.onDeviceGone(d));
      handles.set(p.name, { dispose: () => ctx.dispose() }); plugins.push(p);
    }, undefined);
    await handle.ready;
    return { name, dispose: () => unload(name) };
  }
  function unload(name) { const h = handles.get(name); if (!h) return false; h.dispose(); handles.delete(name); const i = plugins.findIndex((p) => p.name === name); if (i >= 0) plugins.splice(i, 1); return true; }

  // The manager (plugin-manager.mjs): what is installed on this coordinator and what is switched on. The built-ins of this side are started from `list`
  // (unless switched off) and can be started and stopped again live; a computer's built-ins and the packages are handed to the computers below.
  const sources = storeDirs();
  const mods = new Map(); // built-in name -> how to attach it again
  let manager = null;
  const loader = { async load({ id, manifest, dir, config, dataDir: pdata, late }) {
    const mod = await import(pathToFileURL(path.join(dir, manifest.parts.coordinator)).href);
    return attach(mod, id, `plugin package ${id}`, { config, dataDir: pdata, started: late }, id);
  } };
  const builtins = {
    list: BUILTIN_CATALOG,
    loaded: (id) => handles.has(id),
    async apply(id, on) {
      const m = mods.get(id); if (!m) return;
      if (on && !handles.has(id)) await attach(m.mod, m.modName, m.label);
      else if (!on) unload(id);
    },
  };
  manager = createPluginManager({ dir: path.join(dataDir, 'plugins'), sources, loader, builtins, isStarted: () => started, log, onChange: () => pushPlugins() });

  for (const n of list) {
    let spec;
    if (path.isAbsolute(n)) spec = pathToFileURL(n).href;
    else if (NAME_RE.test(n) && n !== 'index') spec = `./${n}.mjs`;
    else throw new Error(`CR_COORDINATOR_PLUGINS: "${n}" is neither a plugin name nor an absolute path`);
    const mod = await import(new URL(spec, import.meta.url).href), modName = NAME_RE.test(n) ? n : path.basename(n, '.mjs'), label = `CR_COORDINATOR_PLUGINS: ${n}`;
    mods.set(modName, { mod, modName, label });
    if (!manager.isOff(modName)) await attach(mod, modName, label);
  }
  await manager.startup(); // (installed packages that are switched on are running before the first connection)

  // ---- delivery: a computer is told what to run (over its link, or by a function call when it shares this process) whenever it connects and whenever
  // something changes; it asks back for the files it does not have (`plugins.fetch`). The PWA asks for the list and for the code of a web part.
  let localDevice = null;
  const tell = async (send) => { try { const r = await send(manager.deviceSet()); if (r && r.status && r.status !== 200 && r.status !== 404) log(`plugins: a computer refused its plugin list (${r.status} ${r.body?.error || ''})`); } catch {} };
  function pushPlugins() {
    const jobs = [...live.values()].map((peer) => tell((set) => peer.remote.call('link.plugins', set)));
    if (localDevice) jobs.push(tell((set) => localDevice(set)));
    return Promise.all(jobs);
  }
  const publicRow = ({ config, at, sha256, ...r }) => r; // (the operator's config for a plugin is not for the PWA)
  kernel.plugin((ctx) => {
    ctx.name = 'plugin manager';
    ctx.add('link-ops', 'plugins.fetch', async (p) => { try { return ok(manager.files(p?.sha256)); } catch (e) { return { status: e.status || 500, body: { error: e.status ? e.message : 'internal error' } }; } });
    ctx.add('ops', 'plugins.list', async () => ok({ plugins: manager.list().map(publicRow), web: manager.webSet() }));
    ctx.add('ops', 'plugins.set', async (p) => { try { return ok(publicRow(await manager.set({ id: p?.id, enabled: p?.enabled }))); } catch (e) { return { status: e.status || 500, body: { error: e.status ? e.message : 'internal error' } }; } });
    ctx.add('ops', 'plugins.web', async (p) => { try { return ok(manager.webSource(p?.id)); } catch (e) { return { status: e.status || 500, body: { error: e.status ? e.message : 'internal error' } }; } });
  });
  const run = async (fn, params, who, name) => { try { return await fn(params ?? {}, who); } catch (e) { log(`coordinator plugin op ${name} failed: ${e.message}`); return { status: 500, body: { error: 'plugin error' } }; } };

  return {
    plugins, kernel, manager,
    // Returns a promise that settles (never rejects) once the operator's control socket is up, or could not be opened.
    start() {
      started = true; kernel.notify('coordinator/start');
      if (admin && !adminUp) adminUp = serveControl({ sock: path.join(dataDir, 'plugins.sock'), handlers: controlHandlers(manager), log }).then((c) => { adminServer = c; }, (e) => log(`plugins: no admin socket (${e.message}); manage plugins with this process stopped`));
      return adminUp;
    },
    // (waits for a socket that is still being opened, so a close right after start() cannot leave it listening)
    close: async () => { manager.stopAll(); await adminUp; await adminServer?.close(); adminServer = null; adminUp = null; },
    // Switch a plugin off at run time: its ops, listeners and services go away. (manager.set brings a built-in back.)
    unload,
    // The computer that shares this process (standalone): `apply(set)` gets the same list a linked computer is sent over its link.
    attachLocalDevice(apply) { localDevice = apply; return pushPlugins(); },
    // ---- a device's link (coordinator.mjs)
    // peer: the createPeer() object of the link. Returns the handler to give createPeer for the calls the device makes.
    deviceLinked({ account, device }, peer) {
      live.set(k(account, device), peer);
      tell((set) => peer.remote.call('link.plugins', set)); // (older computers answer 404: they have no plugin delivery)
      kernel.notify('device/link', { account, device, call: (op, params) => callDevice(account, device, op, params) });
    },
    deviceGone({ account, device }, peer) {
      if (live.get(k(account, device)) !== peer) return; // replaced by a newer link
      live.delete(k(account, device)); kernel.notify('device/gone', { account, device });
    },
    // what a device asks of the coordinator: only linkOps
    linkHandler(identity) {
      return {
        call: async (op, params) => { const fn = linkOps.get(op); return fn ? run(fn, params, { account: identity.account, device: identity.device }, op) : UNKNOWN; },
        stream: async () => UNKNOWN, file: async () => UNKNOWN,
      };
    },
    // the same, for the device sharing this process (standalone): a function call with a fixed identity
    inProcess(identity) { const h = this.linkHandler(identity); return { call: (op, params) => h.call(op, params) }; },
    // ---- users (coordinator.mjs)
    hasOp: (op) => userOps.has(op),
    userCall: (op, params, { account }) => run(userOps.get(op), params, { account }, op),
  };
}
