#!/usr/bin/env node
// Plugins from the coordinator's store, end to end, with a real coordinator process and a real device process: the owner installs and switches
// plugins on with the CLI on the device; the coordinator can offer packages but cannot install, enable or change anything.
//   node test/plugin-install.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WebSocket as WS } from 'ws';
import { fixtures, federated, WORK, BRIDGE, H, sleep } from './lib.mjs';
import { connect } from '../web/rpc.mjs';
import * as B from '../bridge/plugin-bundle.mjs';

const fx = fixtures();
const STORE_DIR = path.join(WORK, 'store-dir'); fs.mkdirSync(STORE_DIR, { recursive: true });
process.env.CR_STORE_DIR = STORE_DIR;            // the coordinator serves these folders as packages
const KEY = B.generateKeys(), FP = B.fingerprintOf(KEY.signer);

// ---- the packages
const HELLO = (ver) => ({
  'plugin.json': JSON.stringify({ id: 'hello', version: ver, api: 1, description: 'says hello', device: 'device.mjs' }),
  'device.mjs': `import fs from 'node:fs'; import path from 'node:path';
export default ({ config, dataDir }) => ({
  name: 'hello',
  info: () => ({ hello: '${ver}' }),
  ops: { hello: async (p) => ({ status: 200, body: { v: '${ver}', hi: p.who || 'there', greeting: config.greeting ?? null } }) },
  commands: { greet: { run: async () => ({ status: 200, body: { note: 'hello from the plugin ${ver}' } }) } },
  start() { fs.writeFileSync(path.join(dataDir, 'started'), '${ver}'); },
  stop() { fs.writeFileSync(path.join(dataDir, 'stopped'), '${ver}'); },
});\n`,
});
const SECOND = { 'plugin.json': JSON.stringify({ id: 'second', version: '1.0.0', api: 1, description: 'a native plugin', device: 'device.mjs' }),
  'device.mjs': `export function apply(ctx, api) { ctx.add('ops', 'second', async () => ({ status: 200, body: { native: true, started: api.started } })); }\n` };
const writeDir = (f, name, sig) => { const d = path.join(STORE_DIR, name); fs.mkdirSync(d, { recursive: true }); for (const [n, c] of Object.entries(f)) fs.writeFileSync(path.join(d, n), c); if (sig) fs.writeFileSync(path.join(d, '.signature'), JSON.stringify(sig)); };
const hashOf = (f) => B.decodeBundle({ files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) }).hash;
writeDir(HELLO('1.0.0'), 'hello', B.signHash(hashOf(HELLO('1.0.0')), KEY.privatePem)); // signed by KEY
writeDir(SECOND, 'second');                                                             // unsigned
const SHA_HELLO = hashOf(HELLO('1.0.0')), SHA_SECOND = hashOf(SECOND);

const srv = federated('pi', 7987, fx);
const STATE = () => path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'state.json');
const SOCK = () => path.join(srv.dirs.crhome, '.claude-remote', 'plugins.sock');
const readState = () => JSON.parse(fs.readFileSync(STATE(), 'utf8'));
const CLI = path.join(BRIDGE, 'plugins-cli.mjs');
const cli = (args, { env = {} } = {}) => { const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, CR_HOME: srv.dirs.crhome, ...env }, encoding: 'utf8', input: '', timeout: 60000 }); return { code: r.status, out: r.stdout + r.stderr }; };
const ok = (args) => { const r = cli(args); assert.equal(r.code, 0, `${args.join(' ')} -> ${r.out}`); return r.out; };
const refused = (args, re) => { const r = cli(args); assert.notEqual(r.code, 0, `${args.join(' ')} should fail: ${r.out}`); assert.match(r.out, re); return r.out; };
const wsUser = () => connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test', WebSocketImpl: WS });
const userCall = async (op, params = {}) => { const c = wsUser(); try { return await c.remote.call(op, params); } finally { c.close(); } };
const status = () => { const o = ok(['status']); return o; };
const running = (id) => new RegExp(`${id}\\s+\\S+\\s+running`).test(cli(['status']).out);

test.before(async () => { await srv.start(); });
test.after(async () => { await srv.stop(); });

test('a device with nothing installed: remote plugins off, the socket is private, the store is not even listed', async () => {
  const s = ok(['status']);
  assert.match(s, /remote plugins off/); assert.match(s, /secrets\s+on/); assert.match(s, /push\s+on/); assert.match(s, /Installed from the store: none/);
  assert.equal(fs.statSync(SOCK()).mode & 0o777, 0o600, 'the socket is the owner\'s only'); assert.equal(fs.statSync(path.dirname(SOCK())).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(STATE()), false, 'no state is written until something changes');
  refused(['available'], /remote plugins are off/); refused(['show', 'hello'], /remote plugins are off/); refused(['install', 'hello', '--sha256', SHA_HELLO, '--allow-unsigned'], /remote plugins are off/);
  assert.equal((await userCall('hello')).status, 404, 'and the op does not exist');
});

test('remote on: the store is listed; an install needs the approved hash (no terminal here, so it must be passed)', async () => {
  ok(['remote', 'on']); assert.equal(readState().allowRemote, true);
  const a = ok(['available']); assert.match(a, /hello\s+1\.0\.0.*signed/); assert.match(a, /second\s+1\.0\.0.*unsigned/);
  const sh = ok(['show', 'hello']); assert.match(sh, new RegExp(SHA_HELLO)); assert.match(sh, new RegExp(`signed by key ${FP}.*NOT trusted`)); assert.match(sh, /device\.mjs/);
  assert.match(ok(['show', 'hello', 'device.mjs']), /export default/, 'the source can be read before deciding');
  refused(['install', 'hello'], /No terminal.*--sha256/);                                                  // no approval possible
  refused(['install', 'hello', '--sha256', '0'.repeat(64)], /not the 0{64} you approved/);                   // a hash other than the one offered
  refused(['install', 'hello', '--sha256', SHA_HELLO], /not signed by a key you trust|--allow-unsigned/);   // the right hash, but a signer not trusted yet
  assert.equal(fs.existsSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache')), false, 'nothing was written by the refusals');
  assert.deepEqual(Object.keys(readState().installed), []);
});

test('trust the signing key: the install of the approved hash goes through; installing does not start it', async () => {
  refused(['trust', 'nope'], /64 hex/); ok(['trust', FP, 'test key']);
  assert.match(ok(['install', 'hello', '--sha256', SHA_HELLO]), /Installed hello 1\.0\.0\. It is not running/);
  const st = readState().installed.hello; assert.deepEqual([st.sha256, st.enabled, st.signer], [SHA_HELLO, false, FP]);
  assert.equal((await userCall('hello')).status, 404, 'not running: the op is not there');
  assert.ok(fs.existsSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache', SHA_HELLO, 'device.mjs')));
});

test('enable is live (no restart): op, command and info field appear; disable removes them and runs stop()', async () => {
  const data = path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'data', 'hello');
  assert.match(ok(['enable', 'hello']), /hello is running/);
  assert.equal(fs.readFileSync(path.join(data, 'started'), 'utf8'), '1.0.0', 'start() ran');
  const r = await userCall('hello', { who: 'om' }); assert.deepEqual([r.status, r.body], [200, { v: '1.0.0', hi: 'om', greeting: null }]);
  assert.equal((await userCall('info')).body.hello, '1.0.0', 'the plugin\'s info field is merged in');
  const cmds = await userCall('commands', { detail: true }); assert.ok(cmds.body.names.includes('greet') && cmds.body.plugin.includes('greet'));
  assert.equal((await userCall('command', { name: 'greet' })).body.note, 'hello from the plugin 1.0.0');
  assert.match(ok(['disable', 'hello']), /hello is off/);
  assert.equal((await userCall('hello')).status, 404); assert.equal((await userCall('info')).body.hello, undefined); assert.equal(fs.readFileSync(path.join(data, 'stopped'), 'utf8'), '1.0.0', 'stop() ran');
  ok(['config', 'hello', '{"greeting":"hi"}']); ok(['enable', 'hello']);
  assert.equal((await userCall('hello')).body.greeting, 'hi', 'the plugin got its config');
});

test('a restart with the coordinator DOWN still starts what was installed and enabled, from the verified cache', async () => {
  await srv.stopCoordinator(); await srv.stopDevice(); srv.startDevice();
  for (let i = 0; i < 50 && !running('hello'); i++) await sleep(200);
  assert.equal(running('hello'), true, cli(['status']).out);
  assert.match(cli(['show', 'hello']).out, /disconnected|not connected/, 'asking the store itself fails clearly while it is down, it does not hang');
  await srv.startCoordinator(); await srv.ready();
  assert.equal((await userCall('hello')).body.greeting, 'hi');
});

test('an unsigned package needs the acknowledgement; a native (apply) plugin sees started=false when it loads at start-up and true when enabled live', async () => {
  refused(['install', 'second', '--sha256', SHA_SECOND], /not signed by a key you trust|--allow-unsigned/);
  assert.match(ok(['install', 'second', '--sha256', SHA_SECOND, '--allow-unsigned', '--enable']), /Installed second 1\.0\.0 and running/);
  assert.deepEqual((await userCall('second')).body, { native: true, started: true }, 'enabled on a running device: it is told the device already started');
  await srv.restartDevice(); assert.equal(running('second'), true);
  assert.deepEqual((await userCall('second')).body, { native: true, started: false }, 'loaded before the device\'s start event');
});

test('a changed file in the cache is refused at start-up (and said so); the device and the other plugins are unaffected; reinstalling repairs it', async () => {
  await srv.stopDevice();
  fs.appendFileSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache', SHA_HELLO, 'device.mjs'), '\n// added behind the owner\'s back\n');
  srv.startDevice(); await srv.ready();
  const s = cli(['status']).out; assert.match(s, /hello\s+1\.0\.0\s+ON but FAILED/); assert.match(s, /do not match the approved hash/); assert.equal(running('second'), true, s);
  assert.equal((await userCall('hello')).status, 404, 'the tampered code did not run');
  assert.equal((await userCall('info')).status, 200, 'the device itself is fine');
  ok(['install', 'hello', '--sha256', SHA_HELLO]); assert.equal(running('hello'), true, 'repaired, and running again because it is still switched on');
  assert.equal((await userCall('hello')).status, 200);
});

test('publishing from the device: a new version is offered, never applied by itself; updating swaps it live and needs approval again', async () => {
  const src = path.join(WORK, 'pkg-hello-v2'); fs.rmSync(src, { recursive: true, force: true }); fs.mkdirSync(src, { recursive: true });
  for (const [n, c] of Object.entries(HELLO('1.1.0'))) fs.writeFileSync(path.join(src, n), c);
  const SHA2 = hashOf(HELLO('1.1.0'));
  refused(['publish', src], /No publisher key/);                       // signing is the default: without a key, say so
  const pk = ok(['keygen']); const PUBFP = pk.match(/[0-9a-f]{64}/)[0]; assert.equal(fs.statSync(path.join(srv.dirs.crhome, '.claude-remote', 'publisher.key')).mode & 0o777, 0o600);
  assert.match(ok(['pack', src]), new RegExp(SHA2));
  assert.match(ok(['publish', src]), new RegExp(`Published: hello 1\\.1\\.0\\nsha256 ${SHA2}\\nsigned by ${PUBFP}`));
  assert.match(ok(['publish', src]), /Already in the store/, 'the same bytes again');
  assert.equal((await userCall('hello')).body.v, '1.0.0', 'still the approved version');
  assert.match(ok(['available']), /hello\s+1\.1\.0/); assert.match(ok(['show', 'hello']), /changes from the installed version: changed device\.mjs, plugin\.json/);
  refused(['update', 'hello', '--sha256', SHA2], /not signed by a key you trust|--allow-unsigned/);   // signed by a key this device has not trusted
  assert.match(ok(['update', 'hello', '--sha256', SHA2, '--allow-unsigned']), /Updated hello 1\.0\.0 -> 1\.1\.0 and running/);
  assert.equal((await userCall('hello')).body.v, '1.1.0', 'swapped live');
  assert.deepEqual(fs.readdirSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache')).sort(), [SHA_SECOND, SHA2].sort(), 'the old files are gone');
  refused(['update', 'hello'], /Already on the latest/);
  // the store keeps what was published across a coordinator restart
  await srv.stopCoordinator(); await srv.startCoordinator(); await srv.ready(60000);
  for (let i = 0; i < 50; i++) { if (/1\.1\.0/.test(cli(['available']).out)) break; await sleep(200); }
  assert.match(ok(['available']), /hello\s+1\.1\.0\s+installed/);
  // removing it from the store does not touch an installed copy
  ok(['unpublish', SHA2]); assert.doesNotMatch(ok(['available']), /1\.1\.0\s+installed/); assert.equal((await userCall('hello')).body.v, '1.1.0');
});

test('the coordinator and the PWA cannot install, enable, trust or change anything: no such ops, and the state does not move', async () => {
  const before = fs.readFileSync(STATE(), 'utf8'), cacheBefore = fs.readdirSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache')).sort().join();
  const c = wsUser();
  try {
    for (const op of ['available', 'inspect', 'read', 'install', 'enable', 'disable', 'remove', 'config', 'trust', 'untrust', 'remote', 'publish', 'unpublish', 'plugins', 'plugins.install', 'plugins.enable', 'store.install', 'store.enable', 'store.fetch', 'store.publish', 'store.remove']) {
      for (const params of [{}, { id: 'hello', sha256: SHA_SECOND, on: true, fingerprint: FP, ack: { untrusted: true }, files: {} }]) {
        const r = await c.remote.call(op, params); assert.equal(r.status, 404, `${op} ${JSON.stringify(params).slice(0, 40)} -> ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
      }
    }
    const s = await c.remote.call('status', {}); assert.equal(s.body.plugins, undefined, '`status` is the session status, not the plugins\'');
    assert.equal((await c.remote.call('store.list', {})).status, 200, 'the PWA can read the store (display only)');
  } finally { c.close(); }
  // the HTTP routes know none of these either
  for (const p of ['/api/plugins', '/api/plugins/install', '/api/store', '/api/install', '/api/enable']) assert.ok([404].includes((await fetch(srv.base + p, { method: 'POST', headers: H, body: '{}' })).status), p);
  assert.equal(fs.readFileSync(STATE(), 'utf8'), before, 'state.json is byte for byte the same');
  assert.equal(fs.readdirSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache')).sort().join(), cacheBefore);
  assert.equal(fs.existsSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache', SHA_SECOND)), true);
});

test('built-in plugins can be switched off by the owner (applies at the next start); CR_PLUGINS, when set, wins', async () => {
  assert.match(ok(['disable', 'push']), /push is disabled; it takes effect at the next restart/);
  assert.deepEqual(readState().disabledBuiltins, ['push']); assert.match(ok(['status']), /push\s+off\s+\(stops at the next restart\)/);
  await srv.restartDevice(); assert.match(ok(['status']), /push\s+off\s*\n/); assert.match(ok(['status']), /secrets\s+on/);
  ok(['enable', 'push']); await srv.restartDevice(); assert.match(ok(['status']), /push\s+on\s*\n/);
  // CR_PLUGINS in the device's environment decides the built-ins whatever the state says, and the CLI says so
  await srv.stopDevice(); srv.startDevice({ CR_PLUGINS: 'secrets' }); await srv.ready();
  const env = ok(['status']); assert.match(env, /CR_PLUGINS is set/); assert.match(env, /push\s+on\s+\(starts at the next restart\)/, 'on in the state, but not what runs');
  await srv.restartDevice();
});

test('remove stops it and deletes its files; a stopped device can still be managed locally', async () => {
  assert.match(ok(['remove', 'second']), /Removed second \(its data folder is kept/); assert.equal((await userCall('second')).status, 404);
  assert.equal(fs.existsSync(path.join(srv.dirs.crhome, '.claude-remote', 'plugins', 'cache', SHA_SECOND)), false);
  refused(['remove', 'second'], /not installed/);
  await srv.stopDevice();
  const o = ok(['disable', 'hello']); assert.match(o, /device process is not running/); assert.equal(readState().installed.hello.enabled, false);
  refused(['available'], /process is not running/); refused(['install', 'hello', '--sha256', SHA_HELLO, '--allow-unsigned'], /process is not running/);
  srv.startDevice(); await srv.ready(); assert.equal((await userCall('hello')).status, 404, 'it was switched off while the device was down, so it stays off');
});

test('a plugin whose module never finishes loading does not keep the computer from coming up: it is given up on, said so, and the owner can switch it off', { timeout: 120000 }, async () => {
  const STUCK = { 'plugin.json': JSON.stringify({ id: 'stuck', version: '1.0.0', api: 1, description: 'never finishes loading', device: 'device.mjs' }), 'device.mjs': 'await new Promise(() => {});\nexport default () => ({ name: "stuck" });\n' };
  writeDir(STUCK, 'stuck'); const SHA_STUCK = hashOf(STUCK); await sleep(2300);   // (the coordinator re-reads its store folders every 2 s)
  const SHORT = { CR_PLUGIN_LOAD_TIMEOUT_MS: '1500' };
  await srv.stopDevice(); srv.startDevice(SHORT); await srv.ready(); ok(['remote', 'on']);
  const i = ok(['install', 'stuck', '--sha256', SHA_STUCK, '--allow-unsigned', '--enable']); assert.match(i, /on, but it did not start/); assert.match(i, /did not finish starting/);
  // restart the device with it switched on: the device still comes up, promptly, and the rest works
  await srv.stopDevice(); const t0 = Date.now(); srv.startDevice(SHORT); await srv.ready();
  assert.ok(Date.now() - t0 < 30000, `the device took ${Date.now() - t0} ms to come up`);
  assert.match(ok(['status']), /stuck\s+1\.0\.0\s+ON but FAILED\s+sha256 [0-9a-f]{12}…\s+unsigned\s+error: it did not finish starting/);
  assert.equal((await userCall('info')).status, 200, 'the device answers');
  const t1 = Date.now(); assert.match(ok(['disable', 'stuck']), /stuck is off/); assert.ok(Date.now() - t1 < 10000, 'switching it off is not queued behind the stuck load');
  assert.match(ok(['remove', 'stuck']), /Removed stuck/);
  await srv.stopDevice(); srv.startDevice(); await srv.ready();   // (back to the normal settings for the tests after this one)
});

// A terminal for the CLI: python's pty module runs it with a real tty and types one answer each time a "[y/N]" prompt appears.
const PTY = `import os, pty, sys, select
cmd, answers = sys.argv[1:], os.environ.get('ANSWERS', '').split('|')
pid, fd = pty.fork()
if pid == 0: os.execvp(cmd[0], cmd)
out, sent = b'', 0
while True:
    r, _, _ = select.select([fd], [], [], 20)
    if not r: break
    try: d = os.read(fd, 4096)
    except OSError: break
    if not d: break
    out += d
    while sent < len(answers) and out.count(b'[y/N]') > sent:
        os.write(fd, (answers[sent] + '\\n').encode()); sent += 1
os.waitpid(pid, 0); sys.stdout.buffer.write(out)`;
const hasPython = spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status === 0;
test('interactive approval on a terminal: the prompt shows the package; "n" installs nothing, "y" installs exactly what was shown', { skip: !hasPython && 'needs python3 for a pty' }, async () => {
  const run = (answers) => spawnSync('python3', ['-c', PTY, process.execPath, CLI, 'install', 'second'], { env: { ...process.env, CR_HOME: srv.dirs.crhome, ANSWERS: answers }, encoding: 'utf8', timeout: 90000 }).stdout;
  let o = run('n'); assert.match(o, /sha256\s+[0-9a-f]{64}/); assert.match(o, /Install exactly this package\?/); assert.match(o, /Not installed/); assert.equal('second' in readState().installed, false);
  o = run('y|n'); assert.match(o, /NOT signed\. Install it anyway\?/); assert.match(o, /Not installed/); assert.equal('second' in readState().installed, false, 'approving the hash is not enough for an unsigned package');
  o = run('y|y'); assert.match(o, /Installed second 1\.0\.0/); assert.equal(readState().installed.second.sha256, SHA_SECOND);
});
