#!/usr/bin/env node
// Plugins installed on the coordinator, end to end, with a real coordinator process and a real device process (and a standalone server for the
// in-process path): the operator installs a package on the coordinator with its CLI; the coordinator runs its coordinator part, sends its device part to
// the computer (live) and offers its web part to the PWA; every plugin can be switched on and off from the PWA's side (op plugins.set) and the parts go
// away live; installing is the operator's alone.
//   node test/plugin-install.mjs
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WebSocket as WS } from 'ws';
import { fixtures, federated, server, WORK, BRIDGE, H, sleep } from './lib.mjs';
import { connect } from '../web/rpc.mjs';

const fx = fixtures();
const STORE_DIR = path.join(WORK, 'store-dir'); fs.mkdirSync(STORE_DIR, { recursive: true });
process.env.CR_STORE_DIR = STORE_DIR;            // the coordinator installs from these folders

// ---- the packages
const HELLO = (ver) => ({
  'plugin.json': JSON.stringify({ id: 'hello', version: ver, api: 1, description: 'says hello', coordinator: 'coordinator.mjs', device: 'device.mjs', web: 'web.mjs' }),
  'coordinator.mjs': `export default ({ config, dataDir, started }) => ({ name: 'hello', ops: { 'hello.ping': async () => ({ status: 200, body: { pong: '${ver}', config, started } }) } });\n`,
  'device.mjs': `import fs from 'node:fs'; import path from 'node:path';
export default ({ config, dataDir }) => ({
  name: 'hello',
  info: () => ({ hello: '${ver}' }),
  ops: { hello: async (p) => ({ status: 200, body: { v: '${ver}', hi: p.who || 'there', greeting: config.greeting ?? null } }) },
  commands: { greet: { run: async () => ({ status: 200, body: { note: 'hello from the plugin ${ver}' } }) } },
  start() { fs.writeFileSync(path.join(dataDir, 'started'), '${ver}'); },
  stop() { fs.writeFileSync(path.join(dataDir, 'stopped'), '${ver}'); },
});\n`,
  'web.mjs': `export default (ctx) => { ctx.add('commands', 'hello-web', { description: 'hello from the page', run() {} }); };\n`,
});
const SECOND = { 'plugin.json': JSON.stringify({ id: 'second', version: '1.0.0', api: 1, description: 'a native device plugin', device: 'device.mjs' }),
  'device.mjs': `export function apply(ctx, api) { ctx.add('ops', 'second', async () => ({ status: 200, body: { native: true, started: api.started } })); }\n` };
const writeDir = (f, name) => { const d = path.join(STORE_DIR, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); for (const [n, c] of Object.entries(f)) fs.writeFileSync(path.join(d, n), c); };
writeDir(HELLO('1.0.0'), 'hello'); writeDir(SECOND, 'second');

const CLI = path.join(BRIDGE, 'plugins-cli.mjs');
const wsUser = (srv) => connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test', WebSocketImpl: WS, insecure: !srv.base.startsWith('https') });
const call = async (srv, op, params = {}) => { const c = wsUser(srv); try { return await c.remote.call(op, params); } finally { c.close(); } };
const until = async (fn, what, ms = 15000) => { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(100); } };

// One set of checks for both ways of running: two processes (a link between them) and one process (a function call).
function suite(label, srv, dataDir, devPlugins, crhome) {
  const cli = (args) => { const r = spawnSync(process.execPath, [CLI, '--data-dir', dataDir, ...args], { env: { ...process.env, CR_HOME: crhome }, encoding: 'utf8', input: '', timeout: 60000 }); return { code: r.status, out: r.stdout + r.stderr }; };
  const ok = (args) => { const r = cli(args); assert.equal(r.code, 0, `${args.join(' ')} -> ${r.out}`); return r.out; };
  const refused = (args, re) => { const r = cli(args); assert.notEqual(r.code, 0, `${args.join(' ')} should fail: ${r.out}`); assert.match(r.out, re); };
  const hello = (p) => call(srv, 'hello', p);
  const list = async () => (await call(srv, 'plugins.list')).body;
  const row = async (id) => (await list()).plugins.find((p) => p.id === id);
  const set = (id, enabled) => call(srv, 'plugins.set', { id, enabled });
  const gone = async (op) => (await call(srv, op)).status === 404;

  it(`${label}: nothing installed: the built-ins are listed with their parts; the operator's socket is private`, async () => {
    const l = await list(); assert.deepEqual(l.web, []);
    const by = Object.fromEntries(l.plugins.map((p) => [p.id, p]));
    assert.deepEqual(Object.keys(by).sort(), ['attachments', 'push', 'push-key', 'secrets', 'vault']);
    assert.deepEqual(by.secrets.parts, { coordinator: false, device: true, web: true }); assert.deepEqual(by.vault.parts, { coordinator: true, device: false, web: false });
    assert.ok(l.plugins.every((p) => p.enabled && p.config === undefined && p.sha256 === undefined), 'everything is on; the operator\'s config and hashes are not sent to the PWA');
    assert.equal(fs.statSync(path.join(dataDir, 'plugins.sock')).mode & 0o777, 0o600);
    assert.match(ok(['status']), /secrets\s+built-in\s+on\s+device\+web/);
    assert.match(ok(['available']), /hello\s+1\.0\.0.*coordinator\+device\+web/);
    assert.equal((await hello()).status, 404);
  });

  it(`${label}: install on the coordinator: its coordinator part runs, its device part reaches the computer live, its web part is offered to the PWA`, async () => {
    assert.match(ok(['install', 'hello']), /Installed hello 1\.0\.0 \(coordinator\+device\+web\)\. It is on\./);
    const r = await until(async () => { const x = await hello({ who: 'om' }); return x.status === 200 && x; }, 'the device part to arrive');
    assert.deepEqual(r.body, { v: '1.0.0', hi: 'om', greeting: null });
    assert.equal((await call(srv, 'info')).body.hello, '1.0.0', 'its info field is merged in');
    const cmds = await call(srv, 'commands', { detail: true }); assert.ok(cmds.body.plugin.includes('greet'));
    assert.equal(fs.readFileSync(path.join(devPlugins, 'data', 'hello', 'started'), 'utf8'), '1.0.0', 'start() ran on the computer');
    assert.equal((await call(srv, 'hello.ping')).body.pong, '1.0.0', 'the coordinator part answers ops on the coordinator');
    const w = (await list()).web; assert.equal(w.length, 1); assert.deepEqual([w[0].id, w[0].version, w[0].enabled], ['hello', '1.0.0', true]);
    const src = await call(srv, 'plugins.web', { id: 'hello' }); assert.equal(src.status, 200); assert.match(src.body.source, /hello-web/);
    assert.deepEqual((await row('hello')).parts, { coordinator: true, device: true, web: true });
    assert.ok(fs.existsSync(path.join(devPlugins, 'cache', w[0].sha256, 'device.mjs')), 'the computer cached what the coordinator sent');
    assert.equal(fs.existsSync(path.join(devPlugins, 'cache', w[0].sha256, 'web.mjs')), true, '(the whole package is sent; only the parts run)');
    assert.equal(fs.existsSync(path.join(devPlugins, 'state.json')), false, 'a computer keeps no state of its own about what to run (no approvals)');
  });

  it(`${label}: the switch for a plugin turns all its parts off, live, and on again (op plugins.set, what Settings calls)`, async () => {
    const a = await set('hello', false); assert.equal(a.status, 200); assert.equal(a.body.enabled, false);
    await until(() => hello().then((x) => x.status === 404), 'the device part to stop');
    assert.equal(await gone('hello.ping'), true, 'the coordinator part stopped'); assert.equal((await call(srv, 'plugins.web', { id: 'hello' })).status, 404, 'no web code for an off plugin');
    assert.equal((await list()).web[0].enabled, false, 'the PWA is told it is off');
    assert.equal((await call(srv, 'info')).body.hello, undefined);
    assert.equal(fs.readFileSync(path.join(devPlugins, 'data', 'hello', 'stopped'), 'utf8'), '1.0.0', 'stop() ran on the computer');
    assert.equal((await set('hello', true)).body.enabled, true);
    await until(() => hello().then((x) => x.status === 200), 'the device part to start again'); assert.equal((await call(srv, 'hello.ping')).status, 200);
    assert.equal((await row('hello')).loaded, true);
  });

  it(`${label}: the computer's built-ins switch off and on live too (secrets, push, attachments), and the coordinator's (push-key, vault)`, async () => {
    assert.equal((await call(srv, 'info')).body.secrets, true);
    assert.equal((await set('secrets', false)).status, 200);
    await until(async () => (await call(srv, 'info')).body.secrets === undefined, 'secrets to stop'); assert.equal((await call(srv, 'secrets', { sessionId: 'x' })).status, 404, 'its ops are gone');
    assert.equal((await row('secrets')).enabled, false); assert.equal((await call(srv, 'info')).body.attachments !== undefined, true, 'the others still run');
    await set('secrets', true); await until(async () => (await call(srv, 'info')).body.secrets === true, 'secrets to start again');
    assert.equal((await set('attachments', false)).status, 200); await until(async () => (await call(srv, 'info')).body.attachments === undefined, 'attachments to stop'); await set('attachments', true); await until(async () => (await call(srv, 'info')).body.attachments !== undefined, 'attachments');
    assert.equal((await set('push', false)).status, 200); await until(async () => (await call(srv, 'pushTest', {})).status === 404, 'push to stop'); await set('push', true); await until(async () => (await call(srv, 'pushTest', {})).status !== 404, 'push');
    assert.equal((await row('vault')).loaded, true); await set('vault', false); assert.deepEqual([(await row('vault')).enabled, (await row('vault')).loaded], [false, false]); await set('vault', true); assert.equal((await row('vault')).loaded, true);
    await set('push-key', false); assert.equal((await row('push-key')).loaded, false); await set('push-key', true); assert.equal((await row('push-key')).loaded, true);
    assert.match(ok(['status']), /secrets\s+built-in\s+on/);
  });

  it(`${label}: the PWA can switch plugins but cannot install, remove or configure them, nor call the coordinator's internal ops`, async () => {
    const before = fs.readFileSync(path.join(dataDir, 'plugins', 'state.json'), 'utf8');
    for (const op of ['plugins.install', 'plugins.remove', 'plugins.config', 'plugins.available', 'plugins.status', 'plugins.fetch', 'link.plugins', 'install', 'enable', 'disable', 'remove', 'config', 'store.publish', 'store.list']) {
      for (const params of [{}, { id: 'hello', dir: '/tmp', sha256: 'a'.repeat(64), enabled: false, files: {} }]) assert.equal((await call(srv, op, params)).status, 404, `${op} must not exist for a user`);
    }
    assert.equal((await call(srv, 'plugins.set', { id: 'nope', enabled: true })).status, 404);
    assert.equal((await call(srv, 'plugins.set', { id: 'hello' })).status, 400); assert.equal((await call(srv, 'plugins.set', { enabled: true })).status, 400);
    assert.equal((await call(srv, 'plugins.web', { id: 'secrets' })).status, 404, 'a built-in has no web code to send');
    for (const p of ['/api/plugins', '/api/plugins/install', '/api/plugins.set']) assert.equal((await fetch(srv.base + p, { method: 'POST', headers: H, body: '{}' })).status, 404, p);
    assert.equal(fs.readFileSync(path.join(dataDir, 'plugins', 'state.json'), 'utf8'), before, 'nothing changed');
  });

  it(`${label}: an update is swapped in live on the computer; config restarts the plugin with the new settings; the old files go`, async () => {
    const v1 = (await list()).web[0].sha256;
    writeDir(HELLO('1.1.0'), 'hello'); await sleep(50);
    assert.match(ok(['install', 'hello']), /Updated hello 1\.0\.0 -> 1\.1\.0/);
    await until(async () => (await hello()).body?.v === '1.1.0', 'the new version on the computer');
    assert.equal((await call(srv, 'hello.ping')).body.pong, '1.1.0'); assert.equal(fs.readFileSync(path.join(devPlugins, 'data', 'hello', 'stopped'), 'utf8'), '1.0.0', 'the old one was stopped');
    await until(() => !fs.existsSync(path.join(devPlugins, 'cache', v1)), 'the old files to go');
    ok(['config', 'hello', '{"greeting":"hi"}']);
    await until(async () => (await hello()).body?.greeting === 'hi', 'the config to reach the device'); assert.deepEqual((await call(srv, 'hello.ping')).body.config, { greeting: 'hi' });
    assert.equal(JSON.stringify(await list()).includes('greeting'), false, 'the config is not shown to the PWA');
  });

  it(`${label}: a native device plugin (apply) and remove`, async () => {
    ok(['install', 'second']); const r = await until(async () => { const x = await call(srv, 'second'); return x.status === 200 && x; }, 'second');
    assert.deepEqual(r.body, { native: true, started: true }, 'told the device had already started');
    assert.deepEqual((await list()).web.map((w) => w.id), ['hello'], 'no web part: not offered to the PWA');
    assert.match(ok(['remove', 'second']), /Removed second/); await until(async () => (await call(srv, 'second')).status === 404, 'second to stop');
    refused(['remove', 'second'], /not installed/); refused(['install', 'nope'], /no package "nope"/); refused(['install', '--dir', '/nonexistent'], /./);
    refused(['install', '--dir', 'relative/path'], /./);
  });
}

// ---------------------------------------------------------------- two processes
describe('coordinator + computer as two processes', () => {
  const srv = federated('pi', 7987, fx), dataDir = path.join(WORK, 'data-pi'), crhome = srv.dirs.crhome, devPlugins = path.join(crhome, '.claude-remote', 'plugins');
  before(async () => { await srv.start(); });
  suite('linked', srv, dataDir, devPlugins, crhome);

  it('linked: with the coordinator DOWN a restarted computer still runs what it was last told, from its cache; when the coordinator is back it is told again', async () => {
    const cli = (args) => spawnSync(process.execPath, [CLI, '--data-dir', dataDir, ...args], { env: { ...process.env, CR_HOME: crhome }, encoding: 'utf8', input: '' });
    await srv.stopCoordinator(); await srv.stopDevice(); srv.startDevice();
    // (no coordinator: the computer cannot be reached through it, so look at its own files and log)
    await until(() => /plugins: started hello 1\.1\.0/.test(fs.readFileSync(path.join(WORK, 'pi-dev.log'), 'utf8')), 'the computer to start hello from its cache');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(devPlugins, 'synced.json'), 'utf8')).packages.map((p) => p.id), ['hello']);
    await srv.startCoordinator(); await srv.ready(60000);
    assert.equal((await until(async () => { const x = await call(srv, 'hello'); return x.status === 200 && x; }, 'hello after the coordinator came back')).body.v, '1.1.0');
    // the operator changes things while the computer is away: it catches up when it reconnects
    await srv.stopDevice(); assert.equal(cli(['disable', 'hello']).status, 0); srv.startDevice(); await srv.ready();
    await until(async () => (await call(srv, 'hello')).status === 404, 'the disable to reach the reconnected computer');
    assert.equal(cli(['enable', 'hello']).status, 0); await until(async () => (await call(srv, 'hello')).status === 200, 'enable');
  });

  it('linked: files changed on the coordinator\'s disk are never run or sent; a coordinator part that never finishes loading is given up on', { timeout: 120000 }, async () => {
    const cli = (args) => spawnSync(process.execPath, [CLI, '--data-dir', dataDir, ...args], { env: { ...process.env, CR_HOME: crhome }, encoding: 'utf8', input: '' });
    const sha = (await call(srv, 'plugins.list')).body.web[0].sha256;
    await srv.stopCoordinator();
    fs.appendFileSync(path.join(dataDir, 'plugins', 'cache', sha, 'coordinator.mjs'), '\n// changed on disk\n');
    await srv.startCoordinator(); await srv.ready(60000);
    const s = cli(['status']).stdout; assert.match(s, /hello\s+1\.1\.0\s+ON but FAILED/); assert.match(s, /do not match the installed hash/);
    await until(async () => (await call(srv, 'hello')).status === 404, 'the computer to stop running code that no longer matches');
    assert.equal((await call(srv, 'plugins.web', { id: 'hello' })).status, 409, 'and the PWA is not sent it');
    assert.equal((await call(srv, 'info')).status, 200, 'everything else works');
    // reinstalling repairs it
    assert.equal(cli(['install', 'hello']).status, 0); await until(async () => (await call(srv, 'hello')).status === 200, 'hello repaired');
    // a coordinator part that never finishes loading
    writeDir({ 'plugin.json': JSON.stringify({ id: 'stuck', version: '1.0.0', api: 1, description: 'never finishes loading', coordinator: 'c.mjs' }), 'c.mjs': 'await new Promise(() => {});\nexport default () => ({ name: "stuck" });\n' }, 'stuck');
    await srv.stopCoordinator(); const wasTimeout = process.env.CR_PLUGIN_LOAD_TIMEOUT_MS; process.env.CR_PLUGIN_LOAD_TIMEOUT_MS = '1500';
    try { await srv.startCoordinator(); await srv.ready(60000);
      const i = cli(['install', 'stuck']); assert.equal(i.status, 0, i.stdout + i.stderr); assert.match(i.stdout, /did not start|did not finish starting/);
      assert.equal((await call(srv, 'info')).status, 200); assert.match(cli(['status']).stdout, /stuck\s+1\.0\.0\s+ON but FAILED/);
      const t = Date.now(); assert.equal(cli(['disable', 'stuck']).status, 0); assert.ok(Date.now() - t < 10000); assert.equal(cli(['remove', 'stuck']).status, 0);
    } finally { if (wasTimeout === undefined) delete process.env.CR_PLUGIN_LOAD_TIMEOUT_MS; else process.env.CR_PLUGIN_LOAD_TIMEOUT_MS = wasTimeout; }
  });

  it('linked: the operator can manage the coordinator\'s files with it stopped (status, disable, enable, remove)', async () => {
    const cli = (args) => spawnSync(process.execPath, [CLI, '--data-dir', dataDir, ...args], { env: { ...process.env, CR_HOME: crhome }, encoding: 'utf8', input: '' });
    await srv.stopCoordinator();
    let r = cli(['disable', 'hello']); assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stderr, /coordinator is not running/);
    r = cli(['install', 'hello']); assert.notEqual(r.status, 0); assert.match(r.stderr, /needs it/);
    assert.match(cli(['status']).stdout, /hello\s+1\.1\.0\s+off/);
    await srv.startCoordinator(); await srv.ready(60000);
    await until(async () => (await call(srv, 'hello')).status === 404, 'hello stays off after the restart'); assert.equal(cli(['enable', 'hello']).status, 0);
    await until(async () => (await call(srv, 'hello')).status === 200, 'enabled');
  });
  after(async () => { await srv.stop(); });
});

// ---------------------------------------------------------------- one process (no link: the coordinator half calls the device directly)
describe('standalone: coordinator and computer in one process', () => {
  const fx2 = { ...fx }, dataDir = path.join(WORK, 'data-solo');
  const srv = server('server.mjs', 'solo', 7988, fx2, { CR_DATA_DIR: dataDir, CR_STORE_DIR: STORE_DIR, CR_PLUGINS: 'attachments,secrets,push' });
  const crhome = srv.dirs.crhome, devPlugins = path.join(crhome, '.claude-remote', 'plugins');
  before(async () => { writeDir(HELLO('1.0.0'), 'hello'); writeDir(SECOND, 'second'); await srv.start(); });
  // (the standalone server answers the same ops over the same WebSocket)
  suite('standalone', srv, dataDir, devPlugins, crhome);
  after(async () => { await srv.stop(); });
});
