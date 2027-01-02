#!/usr/bin/env node
// The plugin manager (bridge/plugin-manager.mjs): what installing, switching and delivering a plugin does, with a fake loader. There is nothing to approve: the
// coordinator is trusted. What is checked is that the files that run / are sent are the files that were installed, and that only what is installed is sent.
//   node test/plugin-manager.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as B from '../bridge/plugin-bundle.mjs';
import * as PS from '../bridge/plugin-state.mjs';
import { createPluginManager } from '../bridge/plugin-manager.mjs';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '.work', 'manager'); fs.rmSync(ROOT, { recursive: true, force: true });
let n = 0;
const pkg = (id, version, parts = ['coordinator', 'device', 'web'], extra = {}) => ({
  'plugin.json': JSON.stringify({ id, version, api: 1, description: `${id} plugin`, ...Object.fromEntries(parts.map((p) => [p, `${p}.mjs`])) }),
  ...Object.fromEntries(parts.map((p) => [`${p}.mjs`, `export default () => ({ name: '${id}' }); // ${p} ${version}\n`])), ...extra });
const CATALOG = [{ id: 'secrets', title: 'Secrets', description: 's', parts: { device: true, web: true } }, { id: 'vault', title: 'Vault', description: 'v', parts: { coordinator: true } }];

function world({ loader: custom = null, loadTimeoutMs = 0, onChange = null } = {}) {
  const dir = path.join(ROOT, `w${++n}`), src = path.join(dir, 'store'), loads = [], disposed = [], applied = [], changes = [], logs = [];
  fs.mkdirSync(src, { recursive: true });
  const loader = custom || { async load(x) { if (x.config.fail) throw new Error('boom from the plugin'); loads.push(x); return { dispose: () => disposed.push(x.id) }; } };
  const mk = () => createPluginManager({ dir: path.join(dir, 'state'), sources: [src], loader, builtins: { list: CATALOG, apply: async (id, on) => { applied.push([id, on]); }, loaded: () => true },
    onChange: onChange || (() => { changes.push(1); }), log: (m) => logs.push(m), ...(loadTimeoutMs ? { loadTimeoutMs } : {}) });
  const w = { dir, src, loads, disposed, applied, changes, logs, mk, m: mk(), state: path.join(dir, 'state') };
  w.put = (f, name) => { const d = path.join(src, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); for (const [k, v] of Object.entries(f)) fs.writeFileSync(path.join(d, k), v); return B.decodeBundle(B.packDir(d)).hash; };
  return w;
}
const rejects = (p, status, re) => assert.rejects(p, (e) => e.status === status && re.test(e.message), `${status} ${re}`);

test('install is on at once: the coordinator part runs, the device and web parts are offered; nothing asks for approval', async () => {
  const w = world(); const sha = w.put(pkg('hello', '1.0.0'), 'hello');
  assert.deepEqual((await w.m.available()).packages.map((p) => [p.id, p.installed]), [['hello', false]]);
  const r = await w.m.install({ id: 'hello' });
  assert.deepEqual([r.id, r.version, r.enabled, r.loaded, r.sha256], ['hello', '1.0.0', true, true, sha]); assert.deepEqual(r.parts, { coordinator: true, device: true, web: true });
  assert.equal(w.loads.length, 1); assert.equal(w.loads[0].id, 'hello'); assert.equal(fs.existsSync(path.join(w.loads[0].dir, 'coordinator.mjs')), true);
  assert.equal(w.changes.length, 1, 'the others are told');
  assert.deepEqual(w.m.deviceSet(), { disabled: [], packages: [{ id: 'hello', version: '1.0.0', sha256: sha, config: {} }] });
  assert.deepEqual(w.m.webSet().map((x) => [x.id, x.enabled]), [['hello', true]]);
  assert.match(w.m.webSource('hello').source, /web 1\.0\.0/);
  assert.equal(Object.keys(w.m.files(sha).files).length, 4, 'the files of an installed package go to a computer');
  assert.deepEqual((await w.m.available()).packages.map((p) => p.installed), [true]);
});

test('install from a folder by path; --off installs without starting; what does not make a package is refused', async () => {
  const w = world(); const d = path.join(w.dir, 'elsewhere'); fs.mkdirSync(d); for (const [k, v] of Object.entries(pkg('other', '0.1.0', ['device']))) fs.writeFileSync(path.join(d, k), v);
  const r = await w.m.install({ dir: d, enable: false }); assert.deepEqual([r.id, r.enabled, r.loaded], ['other', false, null], 'no coordinator part: nothing to run here'); assert.deepEqual(w.m.deviceSet().packages, [], 'off: not sent');
  await w.m.set({ id: 'other', enabled: true }); assert.deepEqual(w.m.deviceSet().packages.map((p) => p.id), ['other']);
  await rejects(w.m.install({ dir: 'relative' }), 400, /absolute/); await rejects(w.m.install({ dir: path.join(w.dir, 'nope') }), 400, /./); await rejects(w.m.install({}), 400, /say which package/);
  await rejects(w.m.install({ id: 'nope' }), 404, /no package "nope"/);
  const bad = path.join(w.dir, 'bad'); fs.mkdirSync(bad); fs.writeFileSync(path.join(bad, 'plugin.json'), JSON.stringify({ id: 'secrets', version: '1.0.0', api: 1, device: 'd.mjs' })); fs.writeFileSync(path.join(bad, 'd.mjs'), 'x');
  await rejects(w.m.install({ dir: bad }), 400, /uses itself/, 'a package cannot take a built-in\'s name (nor one of the page\'s)');
  const broken = path.join(w.src, 'broken'); fs.mkdirSync(broken); fs.writeFileSync(path.join(broken, 'plugin.json'), 'nope');
  assert.deepEqual((await w.m.available()).packages, []); assert.ok(w.logs.some((l) => /skipping .*broken/.test(l)), 'a folder that is not a package is skipped, and said so');
});

test('set: switches an installed package or a built-in, live; unknown ids and bad arguments are refused', async () => {
  const w = world(); w.put(pkg('hello', '1.0.0'), 'hello'); await w.m.install({ id: 'hello' });
  const off = await w.m.set({ id: 'hello', enabled: false }); assert.deepEqual([off.enabled, off.loaded], [false, false]); assert.deepEqual(w.disposed, ['hello']);
  assert.deepEqual(w.m.deviceSet().packages, []); assert.equal(w.m.webSet()[0].enabled, false, 'still listed for the page, marked off'); assert.throws(() => w.m.webSource('hello'), /no such plugin is on/);
  const on = await w.m.set({ id: 'hello', enabled: true }); assert.equal(on.loaded, true); assert.equal(w.loads.length, 2);
  const b = await w.m.set({ id: 'secrets', enabled: false }); assert.equal(b.enabled, false); assert.deepEqual(w.m.deviceSet().disabled, ['secrets']); assert.deepEqual(w.applied, [], 'no coordinator part: the process has nothing to stop');
  await w.m.set({ id: 'vault', enabled: false }); assert.deepEqual(w.applied, [['vault', false]], 'a coordinator built-in is stopped in process'); assert.deepEqual(w.m.deviceSet().disabled, ['secrets'], 'and a coordinator-only one is not the computers\' business');
  await w.m.set({ id: 'secrets', enabled: true }); await w.m.set({ id: 'vault', enabled: true }); assert.deepEqual(w.m.deviceSet().disabled, []); assert.deepEqual(w.applied.at(-1), ['vault', true]);
  await rejects(w.m.set({ id: 'nope', enabled: true }), 404, /no plugin/); await rejects(w.m.set({ id: 'hello' }), 400, /required/); await rejects(w.m.set({ enabled: true }), 400, /required/); await rejects(w.m.set({ id: 'hello', enabled: 'yes' }), 400, /required/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.state, 'state.json'), 'utf8')).disabled, [], 'remembered');
  assert.deepEqual((await w.m.status()).plugins.map((p) => [p.id, p.kind]), [['secrets', 'builtin'], ['vault', 'builtin'], ['hello', 'package']]);
});

test('an update replaces the installed version (old files deleted); config restarts a running plugin; remove deletes files, --purge data', async () => {
  const w = world(); const s1 = w.put(pkg('hello', '1.0.0'), 'hello'); await w.m.install({ id: 'hello' });
  const s2 = w.put(pkg('hello', '1.1.0'), 'hello'); const u = await w.m.install({ id: 'hello' });
  assert.deepEqual([u.updated, u.previous.version, u.version], [true, '1.0.0', '1.1.0']); assert.deepEqual(w.disposed, ['hello'], 'the old one was stopped'); assert.equal(w.loads.at(-1).manifest.version, '1.1.0');
  assert.deepEqual(fs.readdirSync(path.join(w.state, 'cache')), [s2]); assert.notEqual(s1, s2);
  const c = await w.m.config({ id: 'hello', config: { greeting: 'hi' } }); assert.deepEqual(c.config, { greeting: 'hi' }); assert.deepEqual(w.loads.at(-1).config, { greeting: 'hi' }); assert.deepEqual(w.m.deviceSet().packages[0].config, { greeting: 'hi' });
  await rejects(w.m.config({ id: 'hello', config: [] }), 400, /JSON object/); await rejects(w.m.config({ id: 'nope' }), 404, /not installed/);
  fs.writeFileSync(path.join(w.state, 'data', 'hello', 'keep.txt'), 'x');
  assert.deepEqual(await w.m.remove({ id: 'hello' }), { id: 'hello', removed: true, dataKept: true }); assert.equal(fs.existsSync(path.join(w.state, 'data', 'hello', 'keep.txt')), true); assert.deepEqual(fs.readdirSync(path.join(w.state, 'cache')), []);
  await w.m.install({ id: 'hello' }); await w.m.remove({ id: 'hello', purge: true }); assert.equal(fs.existsSync(path.join(w.state, 'data', 'hello')), false);
  await rejects(w.m.remove({ id: 'hello' }), 404, /not installed/);
});

test('files that changed on disk are never run and never sent (integrity), and the others carry on; reinstalling repairs', async () => {
  const w = world(); const sha = w.put(pkg('hello', '1.0.0'), 'hello'); w.put(pkg('fine', '1.0.0'), 'fine'); await w.m.install({ id: 'hello' }); await w.m.install({ id: 'fine' });
  fs.appendFileSync(path.join(w.state, 'cache', sha, 'coordinator.mjs'), '\n// changed behind our back\n');
  assert.throws(() => w.m.files(sha), (e) => e.status === 409 && /do not match/.test(e.message)); assert.throws(() => w.m.webSource('hello'), (e) => e.status === 409);
  assert.deepEqual(w.m.deviceSet().packages.map((p) => p.id), ['fine'], 'not offered to the computers'); assert.deepEqual(w.m.webSet().map((p) => p.id), ['fine'], 'nor to the page');
  const m2 = w.mk(); await m2.startup(); const st = await m2.status(); const h = st.plugins.find((p) => p.id === 'hello');
  assert.deepEqual([h.enabled, h.loaded], [true, false]); assert.match(h.error, /do not match the installed hash/); assert.equal(st.plugins.find((p) => p.id === 'fine').loaded, true);
  await rejects(Promise.resolve().then(() => m2.files('f'.repeat(64))), 404, /no such package/); assert.throws(() => m2.files('zz'), (e) => e.status === 400);
  await m2.install({ id: 'hello' }); assert.equal((await m2.status()).plugins.find((p) => p.id === 'hello').loaded, true, 'reinstalling the same package repairs it');
});

test('start-up runs what is installed and on, and only that; a damaged state file is set aside, not trusted', async () => {
  const w = world(); w.put(pkg('a', '1.0.0'), 'a'); w.put(pkg('b', '1.0.0'), 'b'); await w.m.install({ id: 'a' }); await w.m.install({ id: 'b', enable: false });
  const m2 = w.mk(); assert.equal(w.loads.length, 1); await m2.startup(); assert.deepEqual(w.loads.map((l) => l.id), ['a', 'a'], 'the second start-up runs a, not b');
  fs.writeFileSync(path.join(w.state, 'state.json'), '{ not json'); const logs = []; const m3 = createPluginManager({ dir: w.state, sources: [], loader: w.m && { load: async () => ({ dispose() {} }) }, log: (m) => logs.push(m) });
  assert.deepEqual((await m3.status()).plugins.filter((p) => p.kind === 'package'), []); assert.ok(logs.some((l) => /not valid JSON; moved to/.test(l))); assert.ok(fs.readdirSync(w.state).some((f) => f.startsWith('state.json.corrupt-')));
  // an entry with a bad hash is dropped, never loaded; unknown fields are ignored
  const s = PS.readState(w.dir, () => {}); assert.deepEqual(s, PS.emptyState());
  fs.mkdirSync(path.join(w.dir, 'x')); fs.writeFileSync(path.join(w.dir, 'x', 'state.json'), JSON.stringify({ installed: { ok: { version: '1.0.0', sha256: 'a'.repeat(64) }, bad: { version: '1', sha256: 'zz' }, 'Bad Id': { version: '1', sha256: 'a'.repeat(64) } }, disabled: ['secrets', 5, 'Bad Id'] }));
  const t = PS.readState(path.join(w.dir, 'x')); assert.deepEqual(Object.keys(t.installed), ['ok']); assert.deepEqual(t.disabled, ['secrets']); assert.equal(t.installed.ok.enabled, true);
});

test('a plugin that fails to start is reported and stays switched on; one that never finishes is given up on, and can still be switched off', async () => {
  const w = world(); w.put(pkg('hello', '1.0.0'), 'hello'); await w.m.install({ id: 'hello' });
  await w.m.config({ id: 'hello', config: { fail: true } }); const f = (await w.m.status()).plugins.find((p) => p.id === 'hello'); assert.deepEqual([f.enabled, f.loaded], [true, false]); assert.match(f.error, /boom from the plugin/);
  assert.equal((await w.m.config({ id: 'hello', config: {} })).config.fail, undefined); assert.equal((await w.m.status()).plugins.find((p) => p.id === 'hello').loaded, true, 'fixing the config starts it');
  let disposedLate = 0; const slow = world({ loadTimeoutMs: 100, loader: { load: () => new Promise((res) => setTimeout(() => res({ dispose: () => { disposedLate++; } }), 400)) } });
  slow.put(pkg('slow', '1.0.0'), 'slow'); const t0 = Date.now(); const r = await slow.m.install({ id: 'slow' }); assert.ok(Date.now() - t0 < 350); assert.match(r.error, /did not finish starting within 100 ms/);
  const o = await slow.m.set({ id: 'slow', enabled: false }); assert.equal(o.enabled, false); await new Promise((res) => setTimeout(res, 500)); assert.equal(disposedLate, 1, 'what it produced after giving up is thrown away');
});

test('a change notice is sent after install / set / config / remove, and a failing listener does not break the change', async () => {
  const seen = []; const w = world({ onChange: () => { seen.push(1); throw new Error('listener broke'); } }); w.put(pkg('hello', '1.0.0'), 'hello');
  await w.m.install({ id: 'hello' }); await w.m.set({ id: 'hello', enabled: false }); await w.m.config({ id: 'hello', config: { a: 1 } }); await w.m.set({ id: 'secrets', enabled: false }); await w.m.remove({ id: 'hello' });
  assert.equal(seen.length, 5); assert.ok(w.logs.some((l) => /change notice failed: listener broke/.test(l)));
  await w.m.config({ id: 'hello' }).catch(() => {}); assert.equal(seen.length, 5, 'a read is not a change');
});
