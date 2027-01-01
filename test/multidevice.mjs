#!/usr/bin/env node
// Multi-device tests: one coordinator, several real device processes (each with its own HOME / runs dir / signing key / credential).
//   node test/multidevice.mjs
// Covers: the device list, isolation of sessions / runs / prompts between devices, routing (WebSocket params, HTTP query + header,
// signed file links), the default device, a device dying while another keeps streaming, same-id replacement, credentials bound to
// ids, a devices file that is edited while the coordinator runs, and devices-cli.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { WebSocket as WS } from 'ws';
import { connect, authProtocols } from '../web/rpc.mjs';
import { BRIDGE, WORK, CERT, KEY, TEST_DIR, sleep, SID, fixtures, H } from './lib.mjs';

const fx = fixtures();                                   // device "alpha": the standard fixture home (sessions SID / SID2)
const PORT = 7984, BASE = `https://127.0.0.1:${PORT}`, WSU = `wss://127.0.0.1:${PORT}`;
const TOK = { alpha: 'alpha-token-0123456789', beta: 'beta-token-0123456789a', gamma: 'gamma-token-0123456789' };
const DEVFILE = path.join(WORK, 'devices.json');
const writeDevices = (o) => fs.writeFileSync(DEVFILE, JSON.stringify(o));
writeDevices({ alpha: { token: TOK.alpha, name: 'Alpha Mac' }, beta: TOK.beta });

// "beta" has its own home with one different session, so isolation is visible
const BETA_SID = '5b5b5b5b-0000-4000-8000-0000000000bb';
const betaHome = path.join(WORK, 'home-beta'), betaProj = path.join(betaHome, '.claude', 'projects', '-betaproj');
fs.mkdirSync(betaProj, { recursive: true });
fs.writeFileSync(path.join(betaProj, BETA_SID + '.jsonl'), JSON.stringify({ type: 'user', cwd: '/betaproj', message: { content: 'only on beta' } }) + '\n');
const homes = { alpha: fx.home, beta: betaHome, gamma: path.join(WORK, 'home-gamma') }; fs.mkdirSync(homes.gamma, { recursive: true });

const children = new Set();
function spawnNode(script, env, name) {
  const log = fs.openSync(path.join(WORK, `md-${name}.log`), 'a');
  const c = spawn(process.execPath, [path.join(BRIDGE, script)], { cwd: BRIDGE, env: { ...process.env, ...env }, stdio: ['ignore', log, log] }); children.add(c); c.on('exit', () => children.delete(c)); return c;
}
const coordEnv = (extra = {}) => ({ BIND_HOST: '127.0.0.1', PORT: String(PORT), BRIDGE_TOKEN: 'test', SERVE_LOOPBACK: '1', CR_TLS_CERT: CERT, CR_TLS_KEY: KEY, CR_DEVICES_FILE: DEVFILE, CR_DATA_DIR: path.join(WORK, 'md-data'), ...extra });
let coord = null;
const startCoord = async (extra) => { coord = spawnNode('coordinator-main.mjs', coordEnv(extra), 'coord'); for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/', { method: 'POST' }); return; } catch { await sleep(100); } } throw new Error('coordinator did not start'); };
const stopCoord = async () => { coord?.kill('SIGTERM'); await sleep(300); };
const devProcs = {};
function startDevice(id, extra = {}) {
  const dirs = { runs: path.join(WORK, 'runs-' + id), crhome: path.join(WORK, 'cr-' + id) }; for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  devProcs[id] = spawnNode('device-main.mjs', { HOME: homes[id], CR_HOME: dirs.crhome, RUNS_DIR: dirs.runs, CR_HARNESSES: process.env.CR_HARNESSES ?? 'claude', CLAUDE_BIN: path.join(TEST_DIR, 'fake-claude.mjs'), CR_COORDINATOR: `${WSU}/device`, CR_DEVICE_TOKEN: TOK[id], CR_DEVICE_NAME: 'Name of ' + id,
    CR_CA_FILE: CERT, FAKE_PID_FILE: path.join(WORK, `btw-${id}.pid`), FAKE_TRIGGER: path.join(WORK, 'trigger-' + id), ...extra }, 'dev-' + id);
  return devProcs[id];
}
const stopDevice = async (id) => { devProcs[id]?.kill('SIGTERM'); await sleep(300); };
test.after(() => { for (const c of children) c.kill('SIGTERM'); });

const http = async (p, { device, hdr, ...init } = {}) => { const r = await fetch(BASE + p + (device ? (p.includes('?') ? '&' : '?') + 'device=' + device : ''), { headers: { ...H, ...hdr }, ...init }); return { status: r.status, body: await r.json().catch(() => null) }; };
const post = (p, body, o) => http(p, { ...o, method: 'POST', body: JSON.stringify(body) });
const devices = async () => (await http('/api/devices')).body;
async function until(fn, ms = 10000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await sleep(100); } }
const connected = async (...ids) => until(async () => { const d = (await devices())?.devices || []; return ids.every((i) => d.find((x) => x.id === i)?.connected) && d; });
// What happens to a raw /device connection attempt: 'hello' | 'close:<code>' | 'http:<status>'
function probe(url, token) {
  return new Promise((resolve) => {
    const ws = new WS(url, authProtocols(token)); const t = setTimeout(() => { ws.terminate(); resolve('timeout'); }, 5000);
    const done = (v) => { clearTimeout(t); try { ws.terminate(); } catch {} resolve(v); };
    ws.on('message', (d) => { try { if (JSON.parse(d.toString()).t === 'hello') done('hello'); } catch {} });
    ws.on('close', (code) => done('close:' + code)); ws.on('unexpected-response', (rq, res) => done('http:' + res.statusCode)); ws.on('error', () => {});
  });
}
async function collect(remote, op, params, until, ms = 8000) {
  const events = []; let sub, finish; const done = new Promise((r) => (finish = r)); let reason = 'ended';
  const sink = { open() {}, write(e) { events.push(e); if (until?.(events) && reason === 'ended') { reason = 'unsubscribed'; sub?.close(); finish(); } }, end() { finish(); } };
  const timer = setTimeout(() => { reason = 'timeout'; sub?.close(); finish(); }, ms);
  sub = await remote.stream(op, params, sink);
  if (!sub.close) { clearTimeout(timer); return { refused: sub }; }
  await done; clearTimeout(timer); return { events, reason };
}
const has = (k) => (ev) => ev.some((e) => e.kind === k);
const rid = () => crypto.randomUUID();
const ws = () => connect({ url: WSU + '/ws', token: 'test', WebSocketImpl: WS });

test('start: coordinator with two configured devices; neither connected yet', async () => {
  await startCoord();
  const d = await devices();
  assert.deepEqual(d.devices.map((x) => [x.id, x.name, x.connected]), [['alpha', 'Alpha Mac', false], ['beta', 'beta', false]]);
  assert.equal(d.default, null);
  assert.equal((await http('/api/info')).status, 503);                         // no default device yet
  assert.deepEqual((await http('/api/info', { device: 'alpha' })).body, { error: 'device offline: alpha' });
  assert.equal((await http('/api/devices', { hdr: { authorization: 'Bearer nope' } })).status, 401); // the list is for signed-in users only
});

test('devices connect; the list names them; the longest-connected one is the default', async () => {
  startDevice('alpha'); await connected('alpha'); startDevice('beta'); const d = await connected('alpha', 'beta');
  assert.equal(d.find((x) => x.id === 'alpha').name, 'Alpha Mac');           // the coordinator's name wins ...
  assert.equal(d.find((x) => x.id === 'beta').name, 'Name of beta');         // ... else the one the device announced
  assert.equal((await devices()).default, 'alpha');
});

test('sessions are isolated per device; no device named = default; unknown device = 404', async () => {
  const a = (await http('/api/sessions', { device: 'alpha' })).body, b = (await http('/api/sessions', { device: 'beta' })).body;
  assert.ok(a.some((s) => s.id === SID)); assert.ok(!a.some((s) => s.id === BETA_SID));
  assert.deepEqual(b.map((s) => s.id), [BETA_SID]);
  assert.deepEqual((await http('/api/sessions')).body, a);                    // default = alpha
  assert.deepEqual((await http('/api/sessions', { hdr: { 'x-cr-device': 'beta' } })).body, b); // header form
  assert.equal((await http('/api/sessions/' + SID, { device: 'beta' })).status, 404);          // alpha's session does not exist on beta
  assert.equal((await http('/api/sessions/' + BETA_SID, { device: 'beta' })).status, 200);
  const nope = await http('/api/sessions', { device: 'zeta' }); assert.equal(nope.status, 404); assert.match(nope.body.error, /unknown device: zeta/);
  assert.equal((await http('/api/sessions', { device: '../etc' })).status, 404);
});

test('WebSocket: `device` in the params routes, is stripped before the device sees it, and `devices` is answered by the coordinator', async () => {
  const c = ws();
  const a = await c.remote.call('sessions', {}), b = await c.remote.call('sessions', { device: 'beta' });
  assert.ok(a.body.some((s) => s.id === SID)); assert.deepEqual(b.body.map((s) => s.id), [BETA_SID]);
  assert.equal((await c.remote.call('info', { device: 'beta' })).body.name.length > 0, true);
  assert.equal((await c.remote.call('sessions', { device: 'zeta' })).status, 404);
  assert.equal((await c.remote.call('devices', {})).body.devices.length, 2);
  assert.equal((await c.remote.call('devices', { device: 'beta' })).body.devices.length, 2);   // not forwarded, whatever it names
  assert.equal((await c.remote.call('session', { id: BETA_SID, device: 'beta', limit: '5' })).status, 200);
  c.close();
});

test('a chat runs on the device it names; re-attach and prompts stay on that device', async () => {
  const c = ws(), id = rid();
  const first = await collect(c.remote, 'chat', { id, prompt: 'perm please', cwd: '/', device: 'beta', caps: [] }, has('permission'));
  assert.equal(first.reason, 'unsubscribed');
  const perm = first.events.find((e) => e.kind === 'permission');
  assert.ok((await c.remote.call('runs', { device: 'beta' })).body.some((r) => r.chatId === id));
  assert.ok(!(await c.remote.call('runs', { device: 'alpha' })).body.some((r) => r.chatId === id));      // not on alpha
  assert.equal((await c.remote.call('runs', {})).body.length, 0);                                       // nor on the default
  const re = await collect(c.remote, 'events', { id, after: 0, device: 'alpha' }, null, 2000); assert.equal(re.refused?.status, 404); // re-attach on the wrong device
  // answering on the wrong device reaches nothing; on the right one it does
  assert.equal((await c.remote.call('permission', { chatId: id, requestId: perm.requestId, allow: true, device: 'alpha' })).body.ok, false);
  assert.equal((await c.remote.call('permission', { chatId: id, requestId: perm.requestId, allow: true })).body.ok, false);
  assert.equal((await c.remote.call('permission', { chatId: id, requestId: perm.requestId, allow: true, device: 'beta' })).body.ok, true);
  const fin = await collect(c.remote, 'events', { id, after: 0, device: 'beta' }, has('done'));
  assert.equal(fin.events.find((e) => e.kind === 'done')?.text, 'listed');
  // the same chat over HTTP / SSE, device in the query
  const r = await fetch(`${BASE}/api/runs/${id}/events?after=0&device=beta`, { headers: H }); assert.equal(r.status, 200); assert.match(await r.text(), /"kind":"done"/); // (finished runs stay replayable)
  assert.equal((await fetch(`${BASE}/api/runs/${id}/events?after=0&device=alpha`, { headers: H })).status, 404);
  c.close();
});

test('signed file links: tagged with the device, signed by that device\'s own key', async () => {
  const f = path.join(fx.files, 'note.txt');
  const viaBeta = (await post('/api/attachments', { paths: [f], cwd: fx.files }, { device: 'beta' })).body[0];
  const viaAlpha = (await post('/api/attachments', { paths: [f], cwd: fx.files }, { device: 'alpha' })).body[0];
  const untagged = (await post('/api/attachments', { paths: [f], cwd: fx.files })).body[0];
  assert.match(viaBeta.url, /&d=beta$/); assert.match(viaAlpha.url, /&d=alpha$/); assert.doesNotMatch(untagged.url, /&d=/); // no device named: byte-for-byte what a single-device setup returns
  const get = async (u) => (await fetch(BASE + u)).status;                                               // no bearer: the signature is the credential
  assert.equal(await get(viaBeta.url), 200); assert.equal(await get(viaAlpha.url), 200);
  assert.equal(await get(untagged.url), 200);                                                              // default device = alpha: its untagged links keep working
  assert.equal(await get(viaBeta.url.replace(/&d=beta$/, '&d=alpha')), 401);                              // beta's signature is not alpha's
  assert.equal(await get(viaBeta.url.replace(/&d=beta$/, '')), 401);                                      // ... nor is it the default's
  assert.equal(await get(viaBeta.url.replace(/&d=beta$/, '&d=zeta')), 404);
  assert.equal(await get(viaBeta.url.replace(/&d=beta$/, '&d=')), 401);                                   // empty = default
  const range = await fetch(BASE + viaBeta.url, { headers: { range: 'bytes=2-5' } }); assert.equal(range.status, 206); assert.equal(await range.text(), '2345');
});

test('one device dying leaves the other\'s open stream alone; the dead one answers 503 and comes back', async () => {
  const c = ws(), idA = rid();
  const got = []; let subA, doneA; const finished = new Promise((r) => (doneA = r));
  subA = await c.remote.stream('chat', { id: idA, prompt: 'slow', cwd: '/', device: 'alpha', caps: [] }, { open() {}, write(e) { got.push(e); }, end() { doneA(); } });
  await until(() => got.some((e) => e.kind === 'delta'));
  await stopDevice('beta');
  const gone = await until(async () => { const b = (await devices()).devices.find((x) => x.id === 'beta'); return !b.connected && b; });
  assert.equal(gone.connected, false, 'still listed (offline), not forgotten');
  assert.deepEqual((await http('/api/sessions', { device: 'beta' })).body, { error: 'device offline: beta' }); assert.equal((await http('/api/sessions', { device: 'beta' })).status, 503);
  assert.equal((await c.remote.call('sessions', { device: 'beta' })).status, 503);
  assert.equal((await http('/api/sessions', { device: 'alpha' })).status, 200);
  assert.equal(got.some((e) => e.kind === 'done'), false);                                                // alpha's stream is still open ...
  await c.remote.call('cancel', { requestId: idA, device: 'alpha' });                                   // ... and still controllable: cancel ends it
  assert.equal(await Promise.race([finished.then(() => 'ended'), sleep(5000).then(() => 'timeout')]), 'ended');
  startDevice('beta'); await connected('beta');
  assert.equal((await http('/api/sessions', { device: 'beta' })).status, 200);
  assert.equal((await devices()).default, 'alpha');                                                       // beta reconnecting does not steal the default
  c.close();
});

test('the default never moves to another computer: while it is away, untagged requests get 503', async () => {
  assert.equal((await devices()).default, 'alpha');
  await stopDevice('alpha'); await until(async () => !(await devices()).devices.find((x) => x.id === 'alpha').connected);
  const r = await http('/api/sessions'); assert.equal(r.status, 503); assert.equal(r.body.error, 'default device offline: alpha');   // beta is up, and is NOT used
  assert.equal((await post('/api/cancel', { requestId: rid() })).status, 503);
  assert.equal((await devices()).default, 'alpha');
  assert.equal((await http('/api/sessions', { device: 'beta' })).status, 200);                                  // tagged requests are unaffected
  startDevice('alpha'); await connected('alpha', 'beta');
  assert.equal((await http('/api/sessions')).status, 200); assert.ok((await http('/api/sessions')).body.some((s) => s.id === SID));
});

test('credentials are bound to ids: a wrong / user / unknown token is refused; a second connection with the same token replaces the first', async () => {
  const u = WSU + '/device';
  assert.equal(await probe(u, 'wrong-token-0123456789'), 'close:4401');
  assert.equal(await probe(u, 'test'), 'close:4401');                                                     // the user token is no device credential
  assert.equal(await probe(u, TOK.gamma), 'close:4401');                                                  // not configured (yet)
  const dlog = (id) => fs.readFileSync(path.join(WORK, `md-dev-${id}.log`), 'utf8');
  assert.equal(await probe(WSU + '/device?id=alpha', TOK.beta), 'hello');                                 // claiming another id in the URL changes nothing: it is beta's token, so it is beta ...
  const a = (await devices()).devices.find((x) => x.id === 'alpha'); assert.equal(a.connected, true); assert.equal(a.name, 'Alpha Mac'); // ... and alpha is untouched
  // that connection took the real beta process's place; 4000 is final for the loser, so the two do not tug at each other forever
  await until(() => /Not reconnecting/.test(dlog('beta')));
  await sleep(2500);                                                                                       // (it would have been back within ~1 s)
  assert.equal((await devices()).devices.find((x) => x.id === 'beta').connected, false);
  // a second raw connection with the same token is just another replacement; the first one is told 4000
  const r1 = new WS(u, authProtocols(TOK.beta)); await new Promise((r) => r1.once('message', r));
  const r2 = new WS(u, authProtocols(TOK.beta)); await new Promise((r) => r2.once('message', r));
  assert.equal(await new Promise((r) => r1.once('close', r)), 4000);
  assert.equal((await devices()).devices.find((x) => x.id === 'beta').connected, true);
  r2.terminate(); await until(async () => !(await devices()).devices.find((x) => x.id === 'beta').connected);
  await stopDevice('beta'); startDevice('beta'); await connected('alpha', 'beta');                         // the operator restarts it
});

test('the devices file is live: add a device without a restart; revoke one and its connection is dropped', async () => {
  writeDevices({ alpha: { token: TOK.alpha, name: 'Alpha Mac' }, beta: TOK.beta, gamma: { token: TOK.gamma, name: 'Gamma' } });
  startDevice('gamma'); await connected('alpha', 'beta', 'gamma');
  assert.equal((await http('/api/sessions', { device: 'gamma' })).status, 200);
  writeDevices({ alpha: { token: TOK.alpha, name: 'Alpha Mac' }, gamma: { token: TOK.gamma, name: 'Gamma' } });   // beta revoked
  const d = await until(async () => { const l = (await devices()).devices; return !l.some((x) => x.id === 'beta') && l; });
  assert.deepEqual(d.map((x) => x.id), ['alpha', 'gamma']);
  assert.equal((await http('/api/sessions', { device: 'beta' })).status, 404);
  assert.equal(await probe(WSU + '/device', TOK.beta), 'close:4401');
  fs.writeFileSync(DEVFILE, '{ not json');                                                                  // a broken edit is ignored, the last good config stays
  await sleep(2500); assert.equal((await http('/api/sessions', { device: 'gamma' })).status, 200);
  assert.equal(await probe(WSU + '/device', TOK.gamma), 'hello');                                          // (this took gamma's place: restart it)
  await stopDevice('gamma'); startDevice('gamma'); await connected('gamma');
  writeDevices({ alpha: { token: TOK.alpha, name: 'Alpha Mac' }, beta: TOK.beta, gamma: { token: TOK.gamma, name: 'Gamma' } });
  startDevice('beta'); await connected('alpha', 'beta', 'gamma');
});

test('CR_DEFAULT_DEVICE picks the default; everything reconnects after a coordinator restart', async () => {
  await stopCoord(); await startCoord({ CR_DEFAULT_DEVICE: 'gamma' });
  await connected('alpha', 'beta', 'gamma');
  assert.equal((await devices()).default, 'gamma');
  assert.equal((await http('/api/info')).status, 200);
  const sessions = (await http('/api/sessions')).body; assert.ok(!sessions.some((s) => s.id === SID));      // gamma has none of alpha's sessions
  assert.ok((await http('/api/sessions', { device: 'alpha' })).body.some((s) => s.id === SID));
  await stopDevice('gamma'); await until(async () => !(await devices()).devices.find((x) => x.id === 'gamma').connected);
  const off = await http('/api/sessions'); assert.equal(off.status, 503); assert.equal(off.body.error, 'default device offline: gamma'); // explicit default: no fallback to alpha / beta
  startDevice('gamma'); await connected('gamma'); assert.equal((await http('/api/sessions')).status, 200);
});

test('devices-cli: add / list / remove, and a bad token length is rejected by the coordinator file reader', async () => {
  const file = path.join(WORK, 'cli-devices.json'); fs.rmSync(file, { force: true });
  const cli = (...a) => spawnSync(process.execPath, [path.join(BRIDGE, 'devices-cli.mjs'), ...a], { env: { ...process.env, CR_DEVICES_FILE: file }, encoding: 'utf8' });
  const add = cli('add', 'laptop', 'My', 'Laptop'); assert.equal(add.status, 0); assert.match(add.stdout, /CR_DEVICE_TOKEN=[0-9a-f]{48}/);
  assert.equal((fs.statSync(file).mode & 0o777), 0o600);
  assert.equal(cli('add', 'laptop').status, 1); assert.equal(cli('add', 'Bad Id').status, 1);
  assert.match(cli('list').stdout, /laptop {2}\(My Laptop\)/); assert.doesNotMatch(cli('list').stdout, /[0-9a-f]{48}/);
  assert.equal(cli('remove', 'laptop').status, 0); assert.equal(cli('list').stdout.trim(), ''); assert.equal(cli('remove', 'laptop').status, 1);
  fs.writeFileSync(file, JSON.stringify({ short: 'abc' })); assert.match(cli('list').stderr, /at least 16/);
});

test('stop', async () => { for (const id of Object.keys(devProcs)) await stopDevice(id); await stopCoord(); });
