#!/usr/bin/env node
// The plugin manager (bridge/plugin-manager.mjs): the rules for getting a package installed and running, with a fake store and a fake loader.
//   remote off by default, installs pinned to the approved hash, the trust policy, verify-before-every-load, updates, removal, start-up with the
//   store unreachable, a damaged state file.   node test/plugin-manager.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as B from '../bridge/plugin-bundle.mjs';
import * as PS from '../bridge/plugin-state.mjs';
import { createPluginManager, REMOTE_OFF } from '../bridge/plugin-manager.mjs';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '.work', 'manager'); fs.rmSync(ROOT, { recursive: true, force: true });
let n = 0;
const pkg = (id, version, extra = {}, m = {}) => ({ 'plugin.json': JSON.stringify({ id, version, api: 1, description: `${id} plugin`, device: 'device.mjs', ...m }), 'device.mjs': `export default () => ({ name: '${id}' }); // ${version}\n`, ...extra });
const wireOf = (f, key) => { const w = { files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) }; return key ? { ...w, ...B.signHash(B.decodeBundle(w).hash, key.privatePem) } : w; };
const shaOf = (f) => B.decodeBundle(wireOf(f)).hash;

// a fake store + loader + manager in a fresh folder
function world({ loaderFails = new Set(), role = 'device', loader: customLoader = null, loadTimeoutMs = 0 } = {}) {
  const dir = path.join(ROOT, `w${++n}`), store = new Map(), calls = { fetch: 0, list: 0 }, loads = [], disposed = [], logs = [];
  let down = false;
  const source = {
    async list(p) {
      calls.list++; if (down) throw Object.assign(new Error('coordinator not connected'), { status: 503 });
      return { packages: [...store.values()].map((w) => ({ ...B.summarize(B.decodeBundle(w)), signer: w.signer ? B.fingerprintOf(w.signer) : null, signature: w.signer ? 'valid' : 'none' })).filter((x) => !p?.id || x.id === p.id) };
    },
    async fetch(sha) { calls.fetch++; if (down) throw Object.assign(new Error('coordinator not connected'), { status: 503 }); const w = store.get(sha); if (!w) throw Object.assign(new Error('no such package'), { status: 404 }); return w; },
    async publish() { return { ok: true }; }, async unpublish() { return { ok: true }; },
  };
  const loader = customLoader || { async load(x) { if (loaderFails.has(x.id)) throw new Error('boom from the plugin'); loads.push(x); return { dispose: () => disposed.push(x.id) }; } };
  const mk = () => createPluginManager({ dir, role, source, loader, builtins: { all: ['secrets', 'push'], loaded: () => ['secrets', 'push'] }, log: (m) => logs.push(m), isStarted: () => true, ...(loadTimeoutMs ? { loadTimeoutMs } : {}) });
  const w = { dir, store, calls, loads, disposed, logs, fails: loaderFails, down: (v) => { down = v; }, mk, m: mk() };
  w.add = (f, key) => { const wire = wireOf(f, key); store.set(B.decodeBundle(wire).hash, wire); return B.decodeBundle(wire).hash; };
  return w;
}
const rejects = (p, status, re) => assert.rejects(p, (e) => e.status === status && re.test(e.message), `${status} ${re}`);
const KEY = B.generateKeys(), KEY2 = B.generateKeys(), FP = B.fingerprintOf(KEY.signer);

test('remote plugins are off by default: nothing is listed, inspected, fetched or installed', async () => {
  const w = world(); const sha = w.add(pkg('hello', '1.0.0'));
  for (const f of [() => w.m.available(), () => w.m.inspect({ id: 'hello' }), () => w.m.inspect({ sha256: sha }), () => w.m.install({ sha256: sha, ack: { untrusted: true } }), () => w.m.readFile({ sha256: sha, file: 'device.mjs' })]) await rejects(f(), 403, /remote plugins are off/);
  assert.equal(w.calls.fetch + w.calls.list, 0, 'the store was never even asked');
  assert.match(REMOTE_OFF, /owner/);
  const st = await w.m.status(); assert.equal(st.allowRemote, false); assert.deepEqual(st.plugins, []);
});

test('with remote on: inspect shows what a person needs, install needs the approved hash and an acknowledgement when unsigned', async () => {
  const w = world(); const sha = w.add(pkg('hello', '1.0.0'));
  await w.m.remote({ on: true });
  const i = await w.m.inspect({ id: 'hello' });
  assert.equal(i.sha256, sha); assert.equal(i.signature, 'none'); assert.equal(i.needsAck, true); assert.equal(i.hasPart, true); assert.deepEqual(i.files.map((f) => f.path), ['device.mjs', 'plugin.json']); assert.equal(i.installed, null);
  assert.equal((await w.m.readFile({ sha256: sha, file: 'device.mjs' })).text.includes("name: 'hello'"), true); await rejects(w.m.readFile({ sha256: sha, file: 'nope.txt' }), 404, /no file/);
  await rejects(w.m.install({ sha256: sha }), 403, /not signed/);                                      // no acknowledgement
  await rejects(w.m.install({ id: 'hello' }), 400, /names the sha256/);                                // an id is not an approval: only the hash is
  await rejects(w.m.install({ sha256: 'abc' }), 400, /names the sha256/);
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', sha)), false, 'nothing was written');
  const r = await w.m.install({ sha256: sha, ack: { untrusted: true } });
  assert.deepEqual([r.id, r.version, r.enabled, r.loaded, r.signature], ['hello', '1.0.0', false, false, 'none']); assert.equal(w.loads.length, 0, 'installing does not start it');
  const st = JSON.parse(fs.readFileSync(path.join(w.dir, 'state.json'), 'utf8')); assert.equal(st.installed.hello.sha256, sha); assert.equal(st.allowRemote, true);
  assert.equal(fs.statSync(path.join(w.dir, 'state.json')).mode & 0o777, 0o600); assert.equal(fs.statSync(w.dir).mode & 0o777, 0o700);
});

test('the download must hash to what was approved; a signature that does not verify is always refused', async () => {
  const w = world(); await w.m.remote({ on: true });
  const a = pkg('alpha', '1.0.0'), shaA = w.add(a);
  // the store answers a fetch for alpha's hash with other bytes
  w.store.set(shaA, wireOf(pkg('evil', '6.6.6'))); await rejects(w.m.install({ sha256: shaA, ack: { untrusted: true } }), 502, /other bytes/);
  assert.equal(fs.existsSync(path.join(w.dir, 'cache')) ? fs.readdirSync(path.join(w.dir, 'cache')).length : 0, 0);
  // a tampered signature
  const good = wireOf(pkg('beta', '1.0.0'), KEY), forged = { ...good, sig: Buffer.alloc(64).toString('base64') }, shaB = B.decodeBundle(forged).hash; w.store.set(shaB, forged);
  await rejects(w.m.install({ sha256: shaB, ack: { untrusted: true } }), 400, /signature does not verify/);
  await w.m.trust({ fingerprint: FP, note: 'me' }); await rejects(w.m.install({ sha256: shaB, ack: { untrusted: true } }), 400, /signature does not verify/); // trust does not rescue it
  assert.deepEqual(Object.keys((await w.m.status()).plugins), []);
});

test('trust policy: a trusted signer installs without acknowledgement; another key is refused until trusted or acknowledged', async () => {
  const w = world(); await w.m.remote({ on: true });
  const shaK = w.add(pkg('kept', '1.0.0'), KEY), shaO = w.add(pkg('other', '1.0.0'), KEY2);
  await rejects(w.m.install({ sha256: shaK }), 403, new RegExp(FP));                                   // valid signature, but not trusted yet: the message names the key
  await rejects(w.m.trust({ fingerprint: 'abc' }), 400, /64 hex/);
  await w.m.trust({ fingerprint: FP, note: 'my mac' });
  const r = await w.m.install({ sha256: shaK }); assert.deepEqual([r.id, r.signature, r.trusted, r.signer], ['kept', 'valid', true, FP]);
  await rejects(w.m.install({ sha256: shaO }), 403, /does not trust/);
  assert.equal((await w.m.install({ sha256: shaO, ack: { untrusted: true } })).trusted, false, 'acknowledged: installed, shown as not trusted');
  const i = await w.m.inspect({ sha256: shaK }); assert.equal(i.needsAck, false); assert.equal(i.trusted, true);
  await w.m.untrust({ fingerprint: FP }); assert.equal((await w.m.status()).plugins.find((p) => p.id === 'kept').trusted, false, 'untrusting shows on what is installed');
  await rejects(w.m.untrust({ fingerprint: FP }), 404, /not trusted/);
});

test('enable starts the verified files; disable stops them; both are live and survive a new manager (a restart)', async () => {
  const w = world(); await w.m.remote({ on: true }); const sha = w.add(pkg('hello', '1.0.0'));
  await w.m.install({ sha256: sha, ack: { untrusted: true } });
  const e = await w.m.enable({ id: 'hello' }); assert.deepEqual([e.enabled, e.loaded, e.error], [true, true, null]);
  assert.equal(w.loads.length, 1); assert.equal(w.loads[0].id, 'hello'); assert.equal(w.loads[0].manifest.parts.device, 'device.mjs'); assert.ok(w.loads[0].dir.endsWith(path.join('cache', sha))); assert.ok(fs.statSync(w.loads[0].dataDir).isDirectory());
  await w.m.enable({ id: 'hello' }); assert.equal(w.loads.length, 1, 'enabling twice does not start it twice');
  const d = await w.m.disable({ id: 'hello' }); assert.deepEqual([d.enabled, d.loaded], [false, false]); assert.deepEqual(w.disposed, ['hello']);
  await rejects(w.m.enable({ id: 'nope' }), 404, /not installed/);
  await w.m.enable({ id: 'hello' });
  // restart: a new manager over the same folder, the store UNREACHABLE: it starts from the cache
  w.down(true); const m2 = w.mk(); await m2.startup();
  assert.equal(w.loads.length, 3); assert.equal((await m2.status()).plugins[0].loaded, true); assert.equal(w.calls.fetch, 1, 'start-up never asked the store');
});

test('every load re-checks the files against the pinned hash: a changed file is not started, the others are', async () => {
  const w = world(); await w.m.remote({ on: true });
  const s1 = w.add(pkg('one', '1.0.0')), s2 = w.add(pkg('two', '1.0.0'));
  for (const s of [s1, s2]) await w.m.install({ sha256: s, ack: { untrusted: true }, enable: true });
  assert.equal(w.loads.length, 2);
  w.m.stopAll(); fs.appendFileSync(path.join(w.dir, 'cache', s1, 'device.mjs'), '// added by someone\n');
  const m2 = w.mk(); await m2.startup();
  const st = await m2.status(), one = st.plugins.find((p) => p.id === 'one'), two = st.plugins.find((p) => p.id === 'two');
  assert.equal(one.loaded, false); assert.match(one.error, /do not match the approved hash/); assert.equal(two.loaded, true); assert.equal(one.enabled, true, 'still switched on: fixing it is a reinstall');
  assert.ok(w.logs.some((l) => /one did not start/.test(l)));
  // an extra file, a missing file
  fs.writeFileSync(path.join(w.dir, 'cache', s2, 'extra.txt'), 'x'); m2.stopAll(); const m3 = w.mk(); await m3.startup(); assert.match((await m3.status()).plugins.find((p) => p.id === 'two').error, /do not match/);
  // installing the same hash again repairs the cache
  await m3.install({ sha256: s1, ack: { untrusted: true } }); assert.equal((await m3.status()).plugins.find((p) => p.id === 'one').loaded, true);
});

test('a plugin that throws while starting is reported, not fatal; the error clears when it works again', async () => {
  const w = world({ loaderFails: new Set(['bad']) }); await w.m.remote({ on: true });
  const a = w.add(pkg('bad', '1.0.0')), b = w.add(pkg('good', '1.0.0'));
  await w.m.install({ sha256: a, ack: { untrusted: true }, enable: true }); await w.m.install({ sha256: b, ack: { untrusted: true }, enable: true });
  const st = await w.m.status(); assert.equal(st.plugins.find((p) => p.id === 'bad').error, 'boom from the plugin'); assert.equal(st.plugins.find((p) => p.id === 'good').loaded, true);
  w.fails.delete('bad'); await w.m.enable({ id: 'bad' }); const fixed = (await w.m.status()).plugins.find((p) => p.id === 'bad'); assert.deepEqual([fixed.loaded, fixed.error], [true, null]);
});

test('update = a new install of the new hash: approved again, swaps live, the old files are cleaned up', async () => {
  const w = world(); await w.m.remote({ on: true });
  const v1 = w.add(pkg('hello', '1.0.0')); await w.m.install({ sha256: v1, ack: { untrusted: true }, enable: true });
  const v2 = w.add(pkg('hello', '1.1.0', { 'extra.txt': 'more' }));
  assert.equal((await w.m.available()).packages.filter((p) => p.id === 'hello').length, 2);
  assert.equal((await w.m.status()).plugins[0].version, '1.0.0', 'publishing a newer version changes nothing here');
  const i = await w.m.inspect({ id: 'hello' }); assert.equal(i.sha256, v2, 'the latest version'); assert.deepEqual(i.installed, { version: '1.0.0', sha256: v1 }); assert.deepEqual(i.diff.added, ['extra.txt']); assert.deepEqual(i.diff.changed.sort(), ['device.mjs', 'plugin.json']);
  await rejects(w.m.install({ sha256: v2 }), 403, /not signed/);
  const r = await w.m.install({ sha256: v2, ack: { untrusted: true } });
  assert.deepEqual([r.updated, r.version, r.enabled, r.loaded, r.previous.version], [true, '1.1.0', true, true, '1.0.0']);
  assert.deepEqual(w.disposed, ['hello'], 'the old one was stopped'); assert.equal(w.loads.at(-1).dir.endsWith(v2), true);
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'cache')), [v2], 'the old files are gone');
  assert.equal((await w.m.inspect({ sha256: v1 })).installed.version, '1.1.0');
});

test('remove stops it, deletes the files, keeps its data unless purged', async () => {
  const w = world(); await w.m.remote({ on: true }); const sha = w.add(pkg('hello', '1.0.0'));
  await w.m.install({ sha256: sha, ack: { untrusted: true }, enable: true }); const data = w.loads[0].dataDir; fs.writeFileSync(path.join(data, 'note.txt'), 'kept');
  const r = await w.m.remove({ id: 'hello' }); assert.deepEqual([r.removed, r.dataKept], [true, true]); assert.deepEqual(w.disposed, ['hello']);
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', sha)), false); assert.equal(fs.readFileSync(path.join(data, 'note.txt'), 'utf8'), 'kept'); assert.deepEqual((await w.m.status()).plugins, []);
  await rejects(w.m.remove({ id: 'hello' }), 404, /not installed/);
  await w.m.install({ sha256: sha, ack: { untrusted: true } }); await w.m.remove({ id: 'hello', purge: true }); assert.equal(fs.existsSync(data), false);
});

test('a package without a part for this side is refused; config reaches a running plugin by restarting it', async () => {
  const w = world(); await w.m.remote({ on: true });
  const co = w.add(pkg('coonly', '1.0.0', { 'c.mjs': 'export const apply = () => {};' }, { device: undefined, coordinator: 'c.mjs' }));
  await rejects(w.m.install({ sha256: co, ack: { untrusted: true } }), 400, /no device part/);
  assert.deepEqual((await w.m.available()).packages.map((p) => p.id), [], 'and it is not offered either');
  const sha = w.add(pkg('hello', '1.0.0')); await w.m.install({ sha256: sha, ack: { untrusted: true }, enable: true });
  assert.deepEqual(w.loads[0].config, {}); await w.m.config({ id: 'hello', config: { greeting: 'hi' } });
  assert.deepEqual(w.loads.at(-1).config, { greeting: 'hi' }); assert.equal(w.loads.length, 2); assert.deepEqual(w.disposed, ['hello']);
  await rejects(w.m.config({ id: 'hello', config: [1] }), 400, /object/); await rejects(w.m.config({ id: 'hello', config: 'x' }), 400, /object/);
  assert.deepEqual((await w.m.config({ id: 'hello' })).config, { greeting: 'hi' });
});

test('built-in plugins: shown, switched off / on in the state (applies at the next start)', async () => {
  const w = world(); const st = await w.m.status();
  assert.deepEqual(st.builtins, [{ id: 'secrets', enabled: true, loaded: true }, { id: 'push', enabled: true, loaded: true }]);
  assert.deepEqual(await w.m.disable({ id: 'push' }), { id: 'push', builtin: true, restart: true });
  assert.deepEqual(PS.readState(w.dir).disabledBuiltins, ['push']); assert.equal((await w.m.status()).builtins[1].enabled, false);
  await w.m.enable({ id: 'push' }); assert.deepEqual(PS.readState(w.dir).disabledBuiltins, []);
});

test('the state file: damaged -> moved aside and the empty (closed) state; a hand-edited entry with a bad hash is ignored; a store that is down is a clear error', async () => {
  const w = world(); await w.m.remote({ on: true }); const sha = w.add(pkg('hello', '1.0.0')); await w.m.install({ sha256: sha, ack: { untrusted: true }, enable: true });
  const file = path.join(w.dir, 'state.json'), st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.installed.evil = { version: '1.0.0', sha256: 'zz', enabled: true }; st.installed.Bad_Id = { version: '1', sha256: sha, enabled: true }; fs.writeFileSync(file, JSON.stringify(st));
  w.m.stopAll(); let m2 = w.mk(); assert.deepEqual((await m2.status()).plugins.map((p) => p.id), ['hello']);
  fs.writeFileSync(file, '{ not json'); w.m.stopAll(); m2 = w.mk(); const s2 = await m2.status();
  assert.deepEqual([s2.allowRemote, s2.plugins.length], [false, 0]); assert.ok(fs.readdirSync(w.dir).some((f) => f.startsWith('state.json.corrupt-'))); assert.ok(w.logs.some((l) => /not valid JSON/.test(l)));
  const w2 = world(); await w2.m.remote({ on: true }); w2.down(true); await rejects(w2.m.available(), 503, /not connected/);
});

test('with no process to ask (no source / no loader) only local operations work', async () => {
  const dir = path.join(ROOT, 'local'); const m = createPluginManager({ dir, role: 'device', source: null, loader: null, log: () => {} });
  await m.remote({ on: true }); await rejects(m.available(), 503, /not running/); await m.trust({ fingerprint: FP }); assert.equal((await m.status()).trusted[0].fingerprint, FP); assert.equal((await m.status()).canReachStore, false);
  await m.startup(); // (nothing to run it with: no error)
});

test('concurrent control requests are applied one at a time', async () => {
  const w = world(); await w.m.remote({ on: true });
  const shas = ['a', 'b', 'c', 'd'].map((id) => w.add(pkg(id, '1.0.0')));
  await Promise.all(shas.map((s) => w.m.install({ sha256: s, ack: { untrusted: true }, enable: true })));
  assert.deepEqual((await w.m.status()).plugins.map((p) => [p.id, p.loaded]), [['a', true], ['b', true], ['c', true], ['d', true]]);
  assert.equal(Object.keys(PS.readState(w.dir).installed).length, 4);
});

test('a plugin that never finishes loading is given up on: start-up completes, the others run, commands still work, and a late finish is thrown away', { timeout: 20000 }, async () => {
  const thrownAway = []; let releaseTardy;
  const loader = { async load(x) {
    if (x.id === 'stuck') return new Promise(() => {});   // (a top-level await that never answers)
    if (x.id === 'tardy') return new Promise((resolve) => { releaseTardy = () => resolve({ dispose: () => thrownAway.push('tardy') }); });
    return { dispose: () => thrownAway.push(x.id) };
  } };
  const w = world({ loader, loadTimeoutMs: 150 }); await w.m.remote({ on: true });
  for (const id of ['stuck', 'tardy', 'fine']) await w.m.install({ sha256: w.add(pkg(id, '1.0.0')), ack: { untrusted: true }, enable: true });   // (each gives up after 150 ms)
  const m2 = w.mk(), t0 = Date.now(); await m2.startup(); const took = Date.now() - t0;   // a restart with all three switched on
  assert.ok(took < 3000, `start-up took ${took} ms`);
  const by = Object.fromEntries((await m2.status()).plugins.map((p) => [p.id, p]));
  assert.equal(by.fine.loaded, true); assert.equal(by.stuck.loaded, false); assert.match(by.stuck.error, /did not finish starting within 150 ms/); assert.match(by.tardy.error, /did not finish starting/);
  const t1 = Date.now(); await m2.disable({ id: 'stuck' }); assert.ok(Date.now() - t1 < 1000, 'switching it off is not queued behind the stuck load');
  assert.equal((await m2.status()).plugins.find((p) => p.id === 'stuck').enabled, false);
  releaseTardy(); await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(thrownAway.filter((x) => x === 'tardy'), ['tardy'], 'what a late finisher produced was disposed, not left running');
  assert.equal((await m2.status()).plugins.find((p) => p.id === 'tardy').loaded, false);
});
