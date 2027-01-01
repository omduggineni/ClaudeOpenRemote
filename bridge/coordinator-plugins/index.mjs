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
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb, tx } from '../db.mjs';

const ok = (body) => ({ status: 200, body });
const NAME_RE = /^[a-z][a-z0-9-]*$/;
const UNKNOWN = { status: 404, body: { error: 'unknown op' } };

export async function createPluginHost({ dataDir, log = console.log, names = (process.env.CR_COORDINATOR_PLUGINS ?? 'push-key,vault') } = {}) {
  const list = Array.isArray(names) ? names : String(names).split(',').map((s) => s.trim()).filter(Boolean);
  const live = new Map(); // `${account}\0${device}` -> peer (the device link), for callDevice
  const k = (account, device) => `${account}\0${device}`;
  const callDevice = async (account, device, op, params) => {
    const peer = live.get(k(account, device)); if (!peer) return { status: 503, body: { error: 'device offline' } };
    try { return await peer.remote.call(op, params); } catch { return { status: 503, body: { error: 'device disconnected' } }; }
  };
  const ctxFor = (name) => ({ dataDir, log, callDevice, tx, openDb: (schema) => openDb(path.join(dataDir, `${name}.db`), schema) });
  const plugins = [], linkOps = new Map(), userOps = new Map();
  for (const n of list) {
    let spec;
    if (path.isAbsolute(n)) spec = pathToFileURL(n).href;
    else if (NAME_RE.test(n) && n !== 'index') spec = `./${n}.mjs`;
    else throw new Error(`CR_COORDINATOR_PLUGINS: "${n}" is neither a plugin name nor an absolute path`);
    const f = (await import(new URL(spec, import.meta.url).href)).default;
    if (typeof f !== 'function') throw new Error(`CR_COORDINATOR_PLUGINS: ${n} has no default-exported factory`);
    const p = f(ctxFor(NAME_RE.test(n) ? n : path.basename(n, '.mjs')));
    if (!p || !NAME_RE.test(p.name || '')) throw new Error(`coordinator plugin ${n}: needs a name like "my-plugin"`);
    if (plugins.some((x) => x.name === p.name)) throw new Error(`coordinator plugin ${p.name}: loaded twice`);
    for (const [table, into, what] of [[p.linkOps, linkOps, 'linkOps'], [p.ops, userOps, 'ops']]) {
      for (const [op, fn] of Object.entries(table || {})) {
        if (!op.startsWith(`${p.name}.`) || op === `${p.name}.`) throw new Error(`coordinator plugin ${p.name}: ${what} op "${op}" must be named "${p.name}.<op>"`);
        if (into.has(op)) throw new Error(`coordinator plugin ${p.name}: op "${op}" is already taken`);
        into.set(op, fn);
      }
    }
    plugins.push(p);
  }
  const each = (hook, ...a) => { for (const p of plugins) if (p[hook]) try { const r = p[hook](...a); r?.catch?.((e) => log(`coordinator plugin ${p.name}: ${hook} failed: ${e.message}`)); } catch (e) { log(`coordinator plugin ${p.name}: ${hook} failed: ${e.message}`); } };
  const run = async (fn, params, who, name) => { try { return await fn(params ?? {}, who); } catch (e) { log(`coordinator plugin op ${name} failed: ${e.message}`); return { status: 500, body: { error: 'plugin error' } }; } };

  return {
    plugins,
    start() { each('start'); },
    // ---- a device's link (coordinator.mjs)
    // peer: the createPeer() object of the link. Returns the handler to give createPeer for the calls the device makes.
    deviceLinked({ account, device }, peer) {
      live.set(k(account, device), peer);
      each('onDeviceLink', { account, device, call: (op, params) => callDevice(account, device, op, params) });
    },
    deviceGone({ account, device }, peer) {
      if (live.get(k(account, device)) !== peer) return; // replaced by a newer link
      live.delete(k(account, device)); each('onDeviceGone', { account, device });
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
