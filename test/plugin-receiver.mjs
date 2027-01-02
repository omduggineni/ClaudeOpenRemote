#!/usr/bin/env node
// The device's half (bridge/plugin-receiver.mjs): what the coordinator says is what runs, built-ins switch live, packages are fetched once, checked against the hash the
// coordinator announced, cached, and started again from the cache when the coordinator is away.   node test/plugin-receiver.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as B from '../bridge/plugin-bundle.mjs';
import * as PS from '../bridge/plugin-state.mjs';
import { createPluginReceiver } from '../bridge/plugin-receiver.mjs';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '.work', 'receiver'); fs.rmSync(ROOT, { recursive: true, force: true });
let n = 0;
const pkg = (id, version, extra = {}) => ({ 'plugin.json': JSON.stringify({ id, version, api: 1, device: 'device.mjs' }), 'device.mjs': `export default () => ({ name: '${id}' }); // ${version}\n`, ...extra });
const wireOf = (f) => ({ files: B.encodeFiles(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Buffer.from(v)]))) });
const shaOf = (f) => B.decodeBundle(wireOf(f)).hash;
const entry = (id, version, f, config = {}) => ({ id, version, sha256: shaOf(f), config });

function world() {
  const dir = path.join(ROOT, `w${++n}`), store = new Map(), started = [], stopped = [], fetches = [], logs = [];
  let down = false;
  const mk = () => createPluginReceiver({ dir, builtins: [{ id: 'secrets', factory: 'F-secrets' }, { id: 'push', factory: 'F-push' }],
    start: (factory, { late }) => { started.push([factory, late]); return { dispose: () => stopped.push(factory) }; },
    async startPackage(x) { if (x.config.fail) throw new Error('boom'); started.push([x.id, x.late, x.config]); return { dispose: () => stopped.push(x.id) }; },
    async fetch(sha) { fetches.push(sha); if (down) return { status: 503, body: { error: 'coordinator not connected' } }; const w = store.get(sha); return w ? { status: 200, body: w } : { status: 404, body: { error: 'no such package' } }; },
    isStarted: () => true, log: (m) => logs.push(m) });
  const w = { dir, store, started, stopped, fetches, logs, mk, r: mk(), down: (v) => { down = v; } };
  w.serve = (f) => { store.set(shaOf(f), wireOf(f)); return f; };
  return w;
}
const names = (w) => w.started.map((s) => s[0]);

test('the built-ins start with the device and switch off and on live, as the coordinator says', async () => {
  const w = world(); w.r.loadBuiltins(); assert.deepEqual(names(w), ['F-secrets', 'F-push']); w.r.started();
  await w.r.apply({ disabled: ['push'], packages: [] }); assert.deepEqual(w.stopped, ['F-push']);
  await w.r.apply({ disabled: ['push'], packages: [] }); assert.deepEqual(w.stopped, ['F-push'], 'the same list again changes nothing');
  await w.r.apply({ disabled: [], packages: [] }); assert.deepEqual(names(w), ['F-secrets', 'F-push', 'F-push']); assert.equal(w.started.at(-1)[1], true, 'started after the device started: told it is late');
  await w.r.apply({ disabled: ['secrets', 'push', 'nonsense', 5, 'Bad Id'], packages: [] }); assert.deepEqual(w.stopped, ['F-push', 'F-secrets', 'F-push']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.dir, 'synced.json'), 'utf8')).disabled, ['secrets', 'push', 'nonsense'], 'remembered (without what is not an id)');
  // the next start begins with the same built-ins off, before the coordinator has said anything
  const w2 = { ...w, started: [] }; const r2 = createPluginReceiver({ dir: w.dir, builtins: [{ id: 'secrets', factory: 'F-secrets' }, { id: 'push', factory: 'F-push' }], start: (f) => { w2.started.push(f); return { dispose() {} }; }, startPackage: async () => ({ dispose() {} }), fetch: async () => ({ status: 503, body: {} }), log: () => {} });
  r2.loadBuiltins(); assert.deepEqual(w2.started, []);
});

test('a list that arrives before the device has started waits for it', async () => {
  const w = world(); w.r.loadBuiltins(); let done = false; const p = w.r.apply({ disabled: ['push'], packages: [] }).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 50)); assert.equal(done, false); assert.deepEqual(w.stopped, []);
  await w.r.startup(); assert.equal(done, false, 'start-up is not held up by it'); w.r.started(); await p; assert.deepEqual(w.stopped, ['F-push']);
});

test('a package is fetched once, checked against the announced hash, cached, and started with its config; a new config restarts it; a missing one stops it and its files go', async () => {
  const w = world(); w.r.loadBuiltins(); w.r.started(); const f1 = w.serve(pkg('hello', '1.0.0'));
  const r = await w.r.apply({ disabled: [], packages: [entry('hello', '1.0.0', f1, { a: 1 })] }); assert.deepEqual(r.errors, {}); assert.deepEqual(w.started.at(-1), ['hello', true, { a: 1 }]); assert.equal(w.fetches.length, 1);
  assert.ok(fs.existsSync(path.join(w.dir, 'cache', shaOf(f1), 'device.mjs')));
  await w.r.apply({ disabled: [], packages: [entry('hello', '1.0.0', f1, { a: 1 })] }); assert.equal(w.fetches.length, 1, 'cached and already running: nothing fetched, nothing restarted'); assert.equal(w.stopped.length, 0);
  await w.r.apply({ disabled: [], packages: [entry('hello', '1.0.0', f1, { a: 2 })] }); assert.deepEqual(w.stopped, ['hello']); assert.deepEqual(w.started.at(-1), ['hello', true, { a: 2 }]); assert.equal(w.fetches.length, 1, 'a config change needs no download');
  const f2 = w.serve(pkg('hello', '1.1.0')); await w.r.apply({ disabled: [], packages: [entry('hello', '1.1.0', f2)] }); assert.equal(w.fetches.length, 2); assert.deepEqual(fs.readdirSync(path.join(w.dir, 'cache')), [shaOf(f2)], 'the old version\'s files are gone');
  await w.r.apply({ disabled: [], packages: [] }); assert.equal(w.stopped.at(-1), 'hello'); assert.deepEqual(fs.readdirSync(path.join(w.dir, 'cache')), []);
});

test('bytes that are not the announced package are never run or kept: a lying or confused coordinator, an error, a package for another id', async () => {
  const w = world(); w.r.loadBuiltins(); w.r.started(); const real = w.serve(pkg('hello', '1.0.0')), other = pkg('other', '1.0.0');
  w.store.set(shaOf(real), wireOf(other));                                                                   // asked for hello's hash, sent another package
  let r = await w.r.apply({ disabled: [], packages: [entry('hello', '1.0.0', real)] }); assert.match(r.errors.hello, /other bytes than the list announced/); assert.ok(!names(w).includes('hello'));
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', shaOf(real))), false);
  w.store.set(shaOf(real), { files: { 'plugin.json': 'not base64!!' } }); r = await w.r.apply({ disabled: [], packages: [entry('hello', '1.0.0', real)] }); assert.match(r.errors.hello, /not valid|base64|package/);
  r = await w.r.apply({ disabled: [], packages: [{ id: 'ghost', version: '1.0.0', sha256: 'a'.repeat(64), config: {} }] }); assert.match(r.errors.ghost, /would not send it \(404/);
  const f = pkg('named', '1.0.0'); w.serve(f); r = await w.r.apply({ disabled: [], packages: [{ ...entry('named', '1.0.0', f), id: 'liar' }] }); assert.match(r.errors.liar, /does not match what the coordinator announced/);
  const g = pkg('named', '2.0.0'); w.serve(g); r = await w.r.apply({ disabled: [], packages: [{ ...entry('named', '2.0.0', g), version: '1.0.0' }] }); assert.match(r.errors.named, /does not match/);
  const noDev = { 'plugin.json': JSON.stringify({ id: 'weblike', version: '1.0.0', api: 1, web: 'w.mjs' }), 'w.mjs': 'x' }; w.serve(noDev); r = await w.r.apply({ disabled: [], packages: [entry('weblike', '1.0.0', noDev)] }); assert.match(r.errors.weblike, /no device part/);
  assert.ok(w.logs.some((l) => /hello did not start/.test(l)), 'and it is said');
  r = await w.r.apply({ disabled: [], packages: [] }); assert.deepEqual(r.errors, {}, 'a package that is no longer listed stops being an error');
});

test('one package failing (it throws, a download fails) does not stop the others or the built-ins', async () => {
  const w = world(); w.r.loadBuiltins(); w.r.started(); const a = w.serve(pkg('a', '1.0.0')), b = w.serve(pkg('b', '1.0.0')), c = pkg('c', '1.0.0');
  const r = await w.r.apply({ disabled: ['push'], packages: [entry('a', '1.0.0', a, { fail: true }), entry('c', '1.0.0', c), entry('b', '1.0.0', b)] });
  assert.match(r.errors.a, /boom/); assert.match(r.errors.c, /404/); assert.deepEqual(r.running.sort(), ['b', 'secrets']);
  await w.r.apply({ disabled: [], packages: [entry('a', '1.0.0', a, {}), entry('b', '1.0.0', b)] }); assert.deepEqual(w.r.status().packages.map((p) => [p.id, p.running]), [['a', true], ['b', true]], 'fixing the config starts it (no download)');
});

test('restart with the coordinator away: the last list runs from the cache; what is not in the cache says so and starts when it can be fetched', async () => {
  const w = world(); w.r.loadBuiltins(); w.r.started(); const a = w.serve(pkg('a', '1.0.0')), b = w.serve(pkg('b', '1.0.0'));
  await w.r.apply({ disabled: [], packages: [entry('a', '1.0.0', a)] });
  // the list names a second package that never got downloaded (the link dropped mid-way)
  fs.writeFileSync(path.join(w.dir, 'synced.json'), JSON.stringify({ disabled: [], packages: [entry('a', '1.0.0', a), entry('b', '1.0.0', b)] }));
  let away = true; const started = []; const r2 = createPluginReceiver({ dir: w.dir, builtins: [], start: () => ({ dispose() {} }), startPackage: async (x) => { started.push(x.id); return { dispose() {} }; },
    fetch: async (s) => { w.fetches.push(s); return away ? { status: 503, body: { error: 'down' } } : { status: 200, body: w.store.get(s) }; }, log: (m) => w.logs.push(m) });
  const before = w.fetches.length; await r2.startup(); assert.deepEqual(started, ['a'], 'a runs from the cache'); assert.equal(w.fetches.length, before, 'start-up never asks the network');
  assert.match(r2.status().packages.find((p) => p.id === 'b').error, /not here yet/);
  away = false; r2.started(); await r2.apply({ disabled: [], packages: [entry('a', '1.0.0', a), entry('b', '1.0.0', b)] }); assert.deepEqual(started.sort(), ['a', 'b']);
  assert.equal(r2.status().packages.find((p) => p.id === 'b').running, true, 'b starts once the coordinator answers');
});

test('a changed file in the cache is not run; a damaged state file is set aside; the list is sanitised', async () => {
  const w = world(); w.r.loadBuiltins(); w.r.started(); const a = w.serve(pkg('a', '1.0.0')); await w.r.apply({ disabled: [], packages: [entry('a', '1.0.0', a)] });
  fs.appendFileSync(path.join(w.dir, 'cache', shaOf(a), 'device.mjs'), '// sneaky\n');
  const started = []; const r2 = createPluginReceiver({ dir: w.dir, builtins: [], start: () => ({ dispose() {} }), startPackage: async (x) => { started.push(x.id); return { dispose() {} }; }, fetch: async (s) => ({ status: 200, body: w.store.get(s) }), log: (m) => w.logs.push(m) });
  await r2.startup(); assert.deepEqual(started, [], 'the changed code did not run'); assert.match(r2.status().packages[0].error, /not here yet/);
  r2.started(); await r2.apply({ disabled: [], packages: [entry('a', '1.0.0', a)] }); assert.deepEqual(started, ['a'], 'told again: it is fetched again, and the files are whole');
  assert.deepEqual(PS.normalizeSynced({ disabled: ['ok', 'Bad', 3], packages: [{ id: 'x', version: '1', sha256: 'zz' }, { id: 'y', version: '1', sha256: 'a'.repeat(64), config: [1] }, null, 5] }), { disabled: ['ok'], packages: [{ id: 'y', version: '1', sha256: 'a'.repeat(64), config: {} }] });
  assert.deepEqual(PS.normalizeSynced(null), { disabled: [], packages: [] });
  fs.writeFileSync(path.join(w.dir, 'synced.json'), '{ nope'); const logs = []; assert.deepEqual(PS.readSynced(w.dir, (m) => logs.push(m)), { disabled: [], packages: [] }); assert.match(logs[0], /not valid JSON/); assert.ok(fs.readdirSync(w.dir).some((f) => f.startsWith('synced.json.corrupt-')));
});
