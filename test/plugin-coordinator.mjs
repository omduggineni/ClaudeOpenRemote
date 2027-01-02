#!/usr/bin/env node
// Plugins on the COORDINATOR side: installed by its operator with `plugins-cli.mjs --coordinator`, only from the store folders (never from a package a
// device published), verified and pinned like on a device, live on/off, and invisible to everyone else.   node test/plugin-coordinator.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import * as B from '../bridge/plugin-bundle.mjs';

const TEST_DIR = path.dirname(new URL(import.meta.url).pathname), BRIDGE = path.join(TEST_DIR, '..', 'bridge');
const WORK = path.join(TEST_DIR, '.work', 'co'); fs.rmSync(WORK, { recursive: true, force: true });
const STORE = path.join(WORK, 'store'), DATA = path.join(WORK, 'd'); fs.mkdirSync(STORE, { recursive: true });
process.env.CR_STORE_DIR = STORE;

const wire = (f) => ({ files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) });
const hashOf = (f) => B.decodeBundle(wire(f)).hash;
const COHELLO = (ver) => ({
  'plugin.json': JSON.stringify({ id: 'cohello', version: ver, api: 1, description: 'a coordinator plugin', coordinator: 'coordinator.mjs' }),
  'coordinator.mjs': `import fs from 'node:fs'; import path from 'node:path';
export default ({ config, dataDir, started }) => ({
  name: 'cohello',
  ops: { 'cohello.hi': async (p, { account }) => ({ status: 200, body: { hi: account, v: '${ver}', greeting: config.greeting ?? null } }) },
  linkOps: { 'cohello.dev': async (p, { account, device }) => ({ status: 200, body: { account, device } }) },
  start() { fs.writeFileSync(path.join(dataDir, 'started'), String(started)); },
  stop() { fs.writeFileSync(path.join(dataDir, 'stopped'), '1'); },
});\n` });
const DEVONLY = { 'plugin.json': JSON.stringify({ id: 'devonly', version: '1.0.0', api: 1, device: 'device.mjs' }), 'device.mjs': 'export default () => ({ name: "devonly" });\n' };
const writeDir = (f, name) => { const d = path.join(STORE, name); fs.mkdirSync(d, { recursive: true }); for (const [n, c] of Object.entries(f)) fs.writeFileSync(path.join(d, n), c); };
writeDir(COHELLO('1.0.0'), 'cohello'); writeDir(DEVONLY, 'devonly');
const SHA = hashOf(COHELLO('1.0.0'));

const { createPluginHost } = await import('../bridge/coordinator-plugins/index.mjs');
const logs = [];
let host = await createPluginHost({ dataDir: DATA, names: ['store'], admin: true, log: (m) => logs.push(m) }); host.start();
const CLI = path.join(BRIDGE, 'plugins-cli.mjs');
const cli = (args) => new Promise((res) => execFile(process.execPath, [CLI, '--coordinator', '--data-dir', DATA, ...args], { timeout: 60000, env: { ...process.env, CR_HOME: WORK } }, (err, so, se) => res({ code: err ? (err.code ?? 1) : 0, out: so + se })));
const ok = async (args) => { const r = await cli(args); assert.equal(r.code, 0, `${args.join(' ')} -> ${r.out}`); return r.out; };
const refused = async (args, re) => { const r = await cli(args); assert.notEqual(r.code, 0, r.out); assert.match(r.out, re); };
const state = () => JSON.parse(fs.readFileSync(path.join(DATA, 'plugins', 'state.json'), 'utf8'));
const hi = async () => host.hasOp('cohello.hi') ? host.userCall('cohello.hi', {}, { account: 'me' }) : null;
test.after(async () => { await host.close(); });

test('the operator\'s control socket is private; remote plugins are off until the operator turns them on', async () => {
  assert.equal(fs.statSync(path.join(DATA, 'plugins.sock')).mode & 0o777, 0o600);
  assert.match(await ok(['status']), /The coordinator: remote plugins off/);
  await refused(['available'], /remote plugins are off/); await refused(['install', 'cohello', '--sha256', SHA, '--allow-unsigned'], /remote plugins are off/);
  assert.equal(await hi(), null);
});

test('only the store FOLDERS are offered, and only packages with a coordinator part; a package a device published is never offered', async () => {
  await ok(['remote', 'on']);
  // a device of some account publishes a coordinator package through the store plugin
  const dev = host.linkHandler({ account: 'acct', device: 'mac' }), pub = COHELLO('9.9.9');
  assert.equal((await dev.call('store.publish', wire(pub))).status, 200);
  const a = await ok(['available']); assert.match(a, /cohello\s+1\.0\.0/); assert.doesNotMatch(a, /9\.9\.9/, 'the published one is not offered to the coordinator'); assert.doesNotMatch(a, /devonly/);
  await refused(['install', hashOf(pub), '--sha256', hashOf(pub), '--allow-unsigned'], /no such package/);
  await refused(['install', hashOf(DEVONLY), '--sha256', hashOf(DEVONLY), '--allow-unsigned'], /no such package|no coordinator part/);
  await refused(['publish', path.join(STORE, 'cohello')], /store folders|put the package/);   // publishing makes no sense here
});

test('install needs the approved hash; it is not started until enabled; enable / disable are live', async () => {
  await refused(['install', 'cohello'], /No terminal.*--sha256/); await refused(['install', 'cohello', '--sha256', SHA], /not signed|--allow-unsigned/);
  assert.match(await ok(['install', 'cohello', '--sha256', SHA, '--allow-unsigned']), /Installed cohello 1\.0\.0\. It is not running/);
  assert.equal(await hi(), null, 'installed but off');
  assert.match(await ok(['enable', 'cohello']), /cohello is running/);
  const r = await hi(); assert.deepEqual([r.status, r.body], [200, { hi: 'me', v: '1.0.0', greeting: null }]);
  const data = path.join(DATA, 'plugins', 'data', 'cohello'); assert.equal(fs.readFileSync(path.join(data, 'started'), 'utf8'), 'true', 'it was switched on after the start event and was told so');
  const link = host.linkHandler({ account: 'a', device: 'd' }); assert.deepEqual((await link.call('cohello.dev', {})).body, { account: 'a', device: 'd' });
  await ok(['config', 'cohello', '{"greeting":"hey"}']); assert.equal((await hi()).body.greeting, 'hey', 'a running plugin restarts with its new config');
  assert.match(await ok(['disable', 'cohello']), /cohello is off/); assert.equal(await hi(), null); assert.equal((await link.call('cohello.dev', {})).status, 404); assert.ok(fs.existsSync(path.join(data, 'stopped')), 'stop() ran');
  assert.ok(host.hasOp('store.list'), 'the built-in store plugin is untouched');
});

test('a new coordinator starts what was installed and enabled, verified against the pin; a changed file is refused and the rest carries on', async () => {
  await ok(['enable', 'cohello']); await host.close();
  host = await createPluginHost({ dataDir: DATA, names: ['store'], admin: true, log: (m) => logs.push(m) }); host.start();   // (not awaited, and closed at once below: that must not leave the control socket listening)
  assert.equal((await hi()).status, 200, 'running again straight after creation, before any start event');
  assert.equal(fs.readFileSync(path.join(DATA, 'plugins', 'data', 'cohello', 'started'), 'utf8'), 'false', 'it loaded before the start event');
  await host.close(); fs.appendFileSync(path.join(DATA, 'plugins', 'cache', SHA, 'coordinator.mjs'), '\n// changed\n');
  host = await createPluginHost({ dataDir: DATA, names: ['store'], admin: true, log: (m) => logs.push(m) }); await host.start();
  assert.equal(fs.existsSync(path.join(DATA, 'plugins.sock')), true); assert.ok(!logs.some((l) => /no admin socket/.test(l)), 'the closed host did not keep the socket: ' + logs.join('|'));
  assert.equal(await hi(), null, 'the changed code did not run'); assert.ok(host.hasOp('store.list'));
  assert.match(await ok(['status']), /cohello\s+1\.0\.0\s+ON but FAILED[\s\S]*do not match the approved hash/);
  await ok(['install', 'cohello', '--sha256', SHA, '--allow-unsigned']); assert.equal((await hi()).status, 200, 'reinstalling the same hash repairs it');
});

test('users and devices cannot manage coordinator plugins: the manager has no op on either table', async () => {
  const before = fs.readFileSync(path.join(DATA, 'plugins', 'state.json'), 'utf8'), link = host.linkHandler({ account: 'a', device: 'd' });
  for (const op of ['install', 'enable', 'disable', 'remove', 'trust', 'remote', 'config', 'plugins.install', 'store.install', 'store.enable', 'cohello.install']) {
    assert.equal(host.hasOp(op), false, op); assert.equal((await link.call(op, { id: 'cohello', sha256: SHA, on: true })).status, 404, op);
  }
  assert.equal(fs.readFileSync(path.join(DATA, 'plugins', 'state.json'), 'utf8'), before);
  await ok(['remove', 'cohello']); assert.equal(await hi(), null); assert.equal(fs.existsSync(path.join(DATA, 'plugins', 'cache', SHA)), false);
});

test('with no --data-dir the CLI looks where the running coordinator keeps its socket, and says which files it touches when none runs', async () => {
  // coordinator-main.mjs keeps its data in bridge/data unless CR_DATA_DIR says otherwise (server.mjs: <home>/.claude-remote/coordinator): a bare default could aim at files nobody reads
  const BRIDGE_DATA = path.join(BRIDGE, 'data'); assert.equal(fs.existsSync(BRIDGE_DATA), false, 'the test expects bridge/data to be absent (it is git-ignored)');
  const run = (args) => new Promise((res) => execFile(process.execPath, [CLI, '--coordinator', ...args], { timeout: 60000, env: { ...process.env, CR_HOME: WORK, CR_DATA_DIR: '' } }, (err, so, se) => res({ code: err ? 1 : 0, out: so + se })));
  const h2 = await createPluginHost({ dataDir: BRIDGE_DATA, names: ['store'], admin: true, log: () => {} }); await h2.start();
  try {
    const r = await run(['status']); assert.equal(r.code, 0, r.out); assert.match(r.out, /The coordinator: remote plugins/); assert.doesNotMatch(r.out, /not running/, 'it reached the running coordinator');
    await h2.close();
    const r2 = await run(['status']); assert.match(r2.out, /not running: nothing at \S*bridge\/data\/plugins\.sock\. This only changes the files in \S*bridge\/data\/plugins,/, 'its state folder is still there, so that is the one it names');
  } finally { await h2.close(); fs.rmSync(BRIDGE_DATA, { recursive: true, force: true }); }
  const r3 = await run(['status']); assert.match(r3.out, new RegExp(`nothing at ${path.join(WORK, '.claude-remote', 'coordinator', 'plugins.sock').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'with nothing anywhere: the standalone server\'s default');
});
