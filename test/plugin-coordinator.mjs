#!/usr/bin/env node
// The coordinator's plugin host (bridge/coordinator-plugins/index.mjs) with the manager: a package installed with the operator's CLI runs its coordinator part,
// is announced to every computer that is linked (or shares the process), can be switched from the PWA's side, and the built-ins of this side start and stop live.
//   node test/plugin-coordinator.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const TEST_DIR = path.dirname(new URL(import.meta.url).pathname), BRIDGE = path.join(TEST_DIR, '..', 'bridge');
const WORK = path.join(TEST_DIR, '.work', 'co'); fs.rmSync(WORK, { recursive: true, force: true });
const STORE = path.join(WORK, 'store'), DATA = path.join(WORK, 'd'); fs.mkdirSync(STORE, { recursive: true });
process.env.CR_STORE_DIR = STORE;

const COHELLO = (ver) => ({
  'plugin.json': JSON.stringify({ id: 'cohello', version: ver, api: 1, description: 'a coordinator plugin', coordinator: 'coordinator.mjs', device: 'device.mjs' }),
  'device.mjs': 'export default () => ({ name: "cohello" });\n',
  'coordinator.mjs': `import fs from 'node:fs'; import path from 'node:path';
export default ({ config, dataDir, started }) => ({
  name: 'cohello',
  ops: { 'cohello.hi': async (p, { account }) => ({ status: 200, body: { hi: account, v: '${ver}', greeting: config.greeting ?? null } }) },
  linkOps: { 'cohello.dev': async (p, { account, device }) => ({ status: 200, body: { account, device } }) },
  start() { fs.writeFileSync(path.join(dataDir, 'started'), String(started)); },
  stop() { fs.writeFileSync(path.join(dataDir, 'stopped'), '1'); },
});\n` });
const writeDir = (f, name) => { const d = path.join(STORE, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); for (const [n, c] of Object.entries(f)) fs.writeFileSync(path.join(d, n), c); };
writeDir(COHELLO('1.0.0'), 'cohello');

const { createPluginHost } = await import('../bridge/coordinator-plugins/index.mjs');
const logs = [];
const open = async () => { const h = await createPluginHost({ dataDir: DATA, admin: true, log: (m) => logs.push(m) }); return h; };
let host = await open(); host.start();
const CLI = path.join(BRIDGE, 'plugins-cli.mjs');
const cli = (args) => new Promise((res) => execFile(process.execPath, [CLI, '--data-dir', DATA, ...args], { timeout: 60000, env: { ...process.env, CR_HOME: WORK } }, (err, so, se) => res({ code: err ? (err.code ?? 1) : 0, out: so + se })));
const ok = async (args) => { const r = await cli(args); assert.equal(r.code, 0, `${args.join(' ')} -> ${r.out}`); return r.out; };
const refused = async (args, re) => { const r = await cli(args); assert.notEqual(r.code, 0, r.out); assert.match(r.out, re); };
const user = (op, params = {}) => host.userCall(op, params, { account: 'me' });
const state = () => JSON.parse(fs.readFileSync(path.join(DATA, 'plugins', 'state.json'), 'utf8'));
const hi = async () => (host.hasOp('cohello.hi') ? user('cohello.hi') : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
test.after(async () => { await host.close(); });

test('the operator\'s control socket is private; the list shows the built-ins of every side', async () => {
  assert.equal(fs.statSync(path.join(DATA, 'plugins.sock')).mode & 0o777, 0o600);
  const s = await ok(['status']); for (const id of ['attachments', 'secrets', 'push', 'push-key', 'vault']) assert.match(s, new RegExp(`${id}\\s+built-in\\s+on`)); assert.match(s, /push-key\s+built-in\s+on\s+coordinator/);
  assert.match(await ok(['available']), /cohello\s+1\.0\.0\s+coordinator\+device/); assert.equal(await hi(), null);
  const l = (await user('plugins.list')).body; assert.deepEqual(l.plugins.map((p) => p.id), ['attachments', 'secrets', 'push', 'push-key', 'vault']); assert.deepEqual(l.web, []);
});

test('install: on at once, the coordinator part runs; the PWA\'s ops list it, switch it and read its web code (there is none); a computer fetches its files', async () => {
  assert.match(await ok(['install', 'cohello']), /Installed cohello 1\.0\.0 \(coordinator\+device\)\. It is on\./);
  const r = await hi(); assert.deepEqual([r.status, r.body], [200, { hi: 'me', v: '1.0.0', greeting: null }]);
  assert.equal(fs.readFileSync(path.join(DATA, 'plugins', 'data', 'cohello', 'started'), 'utf8'), 'true', 'installed after the start event: told so');
  const link = host.linkHandler({ account: 'a', device: 'd' }); assert.deepEqual((await link.call('cohello.dev', {})).body, { account: 'a', device: 'd' });
  const row = (await user('plugins.list')).body.plugins.find((p) => p.id === 'cohello'); assert.deepEqual([row.enabled, row.loaded, row.parts], [true, true, { coordinator: true, device: true, web: false }]);
  const f = await link.call('plugins.fetch', { sha256: state().installed.cohello.sha256 }); assert.equal(f.status, 200); assert.deepEqual(Object.keys(f.body.files).sort(), ['coordinator.mjs', 'device.mjs', 'plugin.json']);
  assert.equal((await link.call('plugins.fetch', { sha256: 'a'.repeat(64) })).status, 404, 'only installed packages are sent'); assert.equal((await link.call('plugins.fetch', { sha256: 'x' })).status, 400);
  assert.equal((await user('plugins.web', { id: 'cohello' })).status, 404, 'no web part');
  assert.equal((await user('plugins.set', { id: 'cohello', enabled: false })).body.enabled, false); assert.equal(await hi(), null); assert.equal((await link.call('cohello.dev', {})).status, 404);
  assert.ok(fs.existsSync(path.join(DATA, 'plugins', 'data', 'cohello', 'stopped')), 'stop() ran'); assert.equal((await link.call('plugins.fetch', { sha256: state().installed.cohello.sha256 })).status, 200, '(a switched-off package can still be fetched: it is installed)');
  assert.equal((await user('plugins.set', { id: 'cohello', enabled: true })).body.loaded, true); assert.equal((await hi()).status, 200);
  await ok(['config', 'cohello', '{"greeting":"hey"}']); assert.equal((await hi()).body.greeting, 'hey', 'a running plugin restarts with its new config');
});

test('computers are told what to run: when they link, on every change, and the one sharing the process by a function call', async () => {
  const calls = [], peer = { remote: { call: async (op, p) => { if (op === 'link.plugins') calls.push([op, p]); return { status: 200, body: {} }; } } }; // (only the plugin lists; the push key is sent too)
  host.deviceLinked({ account: 'a', device: 'd' }, peer); await sleep(50);
  const sha = state().installed.cohello.sha256;
  assert.deepEqual(calls.at(-1), ['link.plugins', { disabled: [], packages: [{ id: 'cohello', version: '1.0.0', sha256: sha, config: { greeting: 'hey' } }] }]);
  const local = []; await host.attachLocalDevice(async (set) => { local.push(set); return { status: 200, body: {} }; }); assert.equal(local.length, 1, 'the shared-process device is told at once');
  await user('plugins.set', { id: 'secrets', enabled: false }); await sleep(50);
  assert.deepEqual(calls.at(-1)[1].disabled, ['secrets']); assert.deepEqual(local.at(-1).disabled, ['secrets']);
  await user('plugins.set', { id: 'vault', enabled: false }); await sleep(50); assert.deepEqual(calls.at(-1)[1].disabled, ['secrets'], 'a coordinator-only built-in is not the computers\' business'); await user('plugins.set', { id: 'vault', enabled: true });
  await user('plugins.set', { id: 'secrets', enabled: true }); await sleep(50); assert.deepEqual(calls.at(-1)[1].disabled, []);
  await ok(['disable', 'cohello']); await sleep(50); assert.deepEqual(calls.at(-1)[1].packages, [], 'the CLI\'s change reaches them too'); await ok(['enable', 'cohello']);
  host.deviceGone({ account: 'a', device: 'd' }, peer); const n = calls.length; await user('plugins.set', { id: 'push', enabled: false }); await sleep(50); assert.equal(calls.length, n, 'a computer that left is not called'); await user('plugins.set', { id: 'push', enabled: true });
  // a computer that answers badly (an older one: 404, or one that throws) does not break anything
  const bad = { remote: { call: async () => { throw new Error('link dropped'); } } }; host.deviceLinked({ account: 'b', device: 'e' }, bad); await sleep(30); await user('plugins.set', { id: 'push', enabled: true }); host.deviceGone({ account: 'b', device: 'e' }, bad);
  await host.attachLocalDevice(null);
});

test('the coordinator\'s own built-ins start and stop live (push-key, vault): their ops come and go', async () => {
  const link = host.linkHandler({ account: 'a', device: 'd' });
  assert.equal(host.hasOp('vault.get') || (await link.call('vault.get', {})).status !== 404, true, 'vault is on');
  await user('plugins.set', { id: 'vault', enabled: false }); assert.equal((await link.call('vault.get', {})).status, 404, 'its link ops are gone');
  assert.equal((await user('plugins.list')).body.plugins.find((p) => p.id === 'vault').loaded, false);
  await user('plugins.set', { id: 'vault', enabled: true }); assert.notEqual((await link.call('vault.get', {})).status, 404);
  assert.deepEqual(state().disabled, []);
});

test('a new coordinator starts what was installed and on, and built-ins left off stay off; changed files are refused and the rest carries on', async () => {
  await user('plugins.set', { id: 'push-key', enabled: false }); await host.close();
  host = await open(); host.start();
  assert.equal((await hi()).status, 200, 'running again straight after creation'); assert.equal(fs.readFileSync(path.join(DATA, 'plugins', 'data', 'cohello', 'started'), 'utf8'), 'false', 'it loaded before the start event');
  assert.equal((await user('plugins.list')).body.plugins.find((p) => p.id === 'push-key').loaded, false, 'switched off: not started');
  await user('plugins.set', { id: 'push-key', enabled: true });
  await host.close(); fs.appendFileSync(path.join(DATA, 'plugins', 'cache', state().installed.cohello.sha256, 'coordinator.mjs'), '\n// changed\n');
  host = await open(); await host.start();
  assert.ok(!logs.some((l) => /no admin socket/.test(l)), 'the closed host did not keep the socket: ' + logs.join('|'));
  assert.equal(await hi(), null, 'the changed code did not run'); assert.equal((await user('plugins.list')).status, 200);
  assert.match(await ok(['status']), /cohello\s+1\.0\.0\s+ON but FAILED[\s\S]*do not match the installed hash/);
  assert.deepEqual(host.manager.deviceSet().packages, [], 'and it is not sent on');
  await ok(['install', 'cohello']); assert.equal((await hi()).status, 200, 'reinstalling repairs it');
});

test('users and computers cannot install or remove: the manager\'s operator ops are on no network table', async () => {
  const before = fs.readFileSync(path.join(DATA, 'plugins', 'state.json'), 'utf8'), link = host.linkHandler({ account: 'a', device: 'd' });
  for (const op of ['install', 'enable', 'disable', 'remove', 'config', 'available', 'status', 'plugins.install', 'plugins.remove', 'plugins.config', 'plugins.available', 'store.list', 'store.install', 'cohello.install']) {
    assert.equal(host.hasOp(op), false, op); assert.equal((await link.call(op, { id: 'cohello', dir: '/tmp', on: true })).status, 404, op);
  }
  assert.equal((await link.call('plugins.set', { id: 'cohello', enabled: false })).status, 404, 'a computer cannot switch plugins either (only `plugins.fetch` is on its table)');
  assert.equal(fs.readFileSync(path.join(DATA, 'plugins', 'state.json'), 'utf8'), before);
  await refused(['install', 'nope'], /no package "nope"/); await ok(['remove', 'cohello']); assert.equal(await hi(), null); assert.deepEqual(fs.readdirSync(path.join(DATA, 'plugins', 'cache')), []);
});

test('with no --data-dir the CLI looks where the running coordinator keeps its socket, and says which files it touches when none runs', async () => {
  // coordinator-main.mjs keeps its data in bridge/data unless CR_DATA_DIR says otherwise (server.mjs: <home>/.claude-remote/coordinator): a bare default could aim at files nobody reads
  const BRIDGE_DATA = path.join(BRIDGE, 'data'); assert.equal(fs.existsSync(BRIDGE_DATA), false, 'the test expects bridge/data to be absent (it is git-ignored)');
  const run = (args) => new Promise((res) => execFile(process.execPath, [CLI, ...args], { timeout: 60000, env: { ...process.env, CR_HOME: WORK, CR_DATA_DIR: '' } }, (err, so, se) => res({ code: err ? 1 : 0, out: so + se })));
  const h2 = await createPluginHost({ dataDir: BRIDGE_DATA, admin: true, log: () => {} }); await h2.start();
  try {
    const r = await run(['status']); assert.equal(r.code, 0, r.out); assert.match(r.out, /vault\s+built-in/); assert.doesNotMatch(r.out, /not running/, 'it reached the running coordinator');
    await h2.close();
    const r2 = await run(['status']); assert.match(r2.out, /not running: nothing at \S*bridge\/data\/plugins\.sock\. This only changes the files in \S*bridge\/data\/plugins,/, 'its state folder is still there, so that is the one it names');
  } finally { await h2.close(); fs.rmSync(BRIDGE_DATA, { recursive: true, force: true }); }
  const r3 = await run(['status']); assert.match(r3.out, new RegExp(`nothing at ${path.join(WORK, '.claude-remote', 'coordinator', 'plugins.sock').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'with nothing anywhere: the standalone server\'s default');
});
