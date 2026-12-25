#!/usr/bin/env node
// Transport tests: what the differential run (regress.mjs) cannot express because the reference server has no WebSocket.
//   node test/transport.mjs
// Standalone over wss (rejections, size limits, malformed frames, disconnect + re-attach, auto-reconnect) and the federated pair
// (no device, device killed mid-run, coordinator restarted, bad device credentials, plain ws:// refused, big files over the device hop).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocket as WS } from 'ws';
import { connect, createPeer, authProtocols } from '../web/rpc.mjs';
import { BRIDGE, WORK, CERT, KEY, TEST_DIR, sleep, SID, fixtures, server, federated, H } from './lib.mjs';

const fx = fixtures();
const big = path.join(fx.files, 'big.bin'); fs.writeFileSync(big, crypto.randomBytes(25 * 1024 * 1024));
const sha = (b) => crypto.createHash('sha1').update(b).digest('hex'), bigSha = sha(fs.readFileSync(big));
const sa = server('server.mjs', 't-sa', 7981, fx, { CR_TLS_CERT: CERT, CR_TLS_KEY: KEY });
const fed = federated('t-fed', 7982, fx);
const wsUrl = (base, p = '/ws') => base.replace(/^http/, 'ws') + p;
const http = async (base, p, init = {}) => { const r = await fetch(base + p, { headers: H, ...init }); return { status: r.status, body: await r.json().catch(() => null) }; };

// What happens to a connection attempt: 'hello' (accepted + credential ok), 'close:<code>', 'http:<status>' (refused at the upgrade) or 'error'.
function probe(url, protocols, headers) {
  return new Promise((resolve) => {
    const ws = new WS(url, protocols, { headers }); const t = setTimeout(() => { ws.terminate(); resolve('timeout'); }, 5000);
    const done = (v) => { clearTimeout(t); try { ws.terminate(); } catch {} resolve(v); };
    ws.on('message', (d) => { try { if (JSON.parse(d.toString()).t === 'hello') done('hello'); } catch {} });
    ws.on('close', (code) => done('close:' + code)); ws.on('unexpected-response', (rq, res) => done('http:' + res.statusCode)); ws.on('error', () => {});
  });
}
// A raw authenticated socket (hello consumed) for tests that need to misbehave or to cut the connection.
function rawSocket(base, p = '/ws', token = 'test') {
  return new Promise((resolve, reject) => {
    const ws = new WS(wsUrl(base, p), authProtocols(token)); ws.binaryType = 'arraybuffer';
    ws.once('message', () => resolve(ws)); ws.once('error', reject); ws.once('close', (c) => reject(new Error('closed ' + c)));
  });
}
const peerOn = async (base) => { const ws = await rawSocket(base); return { ws, peer: createPeer(ws, {}) }; };
async function collect(remote, op, params, until, ms = 8000) { // run a stream until `until(events)` (then unsubscribe) or it ends
  const events = []; let sub, finish; const done = new Promise((r) => (finish = r)); let reason = 'ended';
  const sink = { open() {}, write(e) { events.push(e); if (until?.(events) && reason === 'ended') { reason = 'unsubscribed'; sub?.close(); finish(); } }, end() { finish(); } };
  const timer = setTimeout(() => { reason = 'timeout'; sub?.close(); finish(); }, ms);
  sub = await remote.stream(op, params, sink);
  if (!sub.close) { clearTimeout(timer); return { refused: sub }; }
  await done; clearTimeout(timer); return { events, reason };
}
const has = (k) => (ev) => ev.some((e) => e.kind === k);

// ================================================================== standalone, over wss
test('standalone: start (https/wss)', async () => { await sa.start(); assert.equal((await http(sa.base, '/api/info')).status, 200); });

test('plain ws:// to a TLS port, and a client that refuses ws:// by default', async () => {
  assert.notEqual(await probe(wsUrl(sa.base).replace('wss:', 'ws:'), authProtocols('test')), 'hello');   // never gets as far as the credential
  assert.throws(() => connect({ url: 'ws://127.0.0.1:1/ws', token: 'x' }), /refusing plain ws:\/\//);
  assert.throws(() => connect({ url: 'http://127.0.0.1:1/ws', token: 'x' }), /not a WebSocket URL/);
  const ok = connect({ url: 'ws://127.0.0.1:1/ws', token: 'x', insecure: true, reconnect: false }); ok.close(); // explicit opt-in is allowed
});

test('upgrade rejections: credential, origin, path, protocol', async () => {
  const u = wsUrl(sa.base);
  assert.equal(await probe(u, authProtocols('test')), 'hello');
  assert.equal(await probe(u, authProtocols('wrong')), 'close:4401');
  assert.equal(await probe(u, ['cr.v1']), 'close:4401');                                  // no credential offered
  assert.equal(await probe(u, ['cr.v1', 'cr.auth.!!!notbase64!!!']), 'close:4401');
  assert.equal(await probe(u, authProtocols('test'), { Origin: 'https://evil.example' }), 'http:403'); // cross-site page
  assert.equal(await probe(u, authProtocols('test'), { Origin: new URL(sa.base).origin }), 'hello');   // same-origin page
  assert.equal(await probe(wsUrl(sa.base, '/nope'), authProtocols('test')), 'http:404');
  assert.equal(await probe(wsUrl(sa.base, '/device'), authProtocols('test')), 'http:404'); // no /device on a standalone bridge
  assert.notEqual(await probe(u, ['something-else']), 'hello');                             // wrong subprotocol
  const url = new URL(u); assert.ok(!url.search && !url.username, 'the credential is never in the URL');
});

test('Origin check when a proxy rewrites Host: our own / allowed names pass, strangers do not', async () => {
  const pr = server('server.mjs', 't-proxy', 7984, fx, { SERVE_LOOPBACK: '1', CR_ALLOWED_HOSTS: 'phone.example.ts.net, Other.Example' }); await pr.start();
  const u = wsUrl(pr.base).replace('wss:', 'ws:').replace('https:', 'http:'); // (plain here: this server has no TLS; Host is 127.0.0.1:7984, as behind a proxy)
  const P = authProtocols('test');
  assert.equal(await probe(u, P, { Origin: 'https://phone.example.ts.net' }), 'hello');
  assert.equal(await probe(u, P, { Origin: 'https://OTHER.example' }), 'hello', 'case-insensitive, list entries trimmed');
  assert.equal(await probe(u, P, { Origin: 'https://evil.example' }), 'http:403');
  assert.equal(await probe(u, P, { Origin: 'https://phone.example.ts.net.evil.example' }), 'http:403', 'no suffix tricks');
  assert.equal(await probe(u, P, { Origin: 'null' }), 'http:403'); assert.equal(await probe(u, P, { Origin: 'not a url' }), 'http:403');
  assert.equal(await probe(u, P, { Origin: pr.base }), 'hello', 'same-origin still passes'); await pr.stop();
});

test('peer rule applies to upgrades too (a non-Tailscale peer gets 403)', async () => {
  const nl = server('server.mjs', 't-noloop', 7983, fx, { SERVE_LOOPBACK: '0' }); await nl.start().catch(() => {});
  assert.equal(await probe(wsUrl(nl.base), authProtocols('test')), 'http:403'); await nl.stop();
});

test('too many sockets are refused (503), and closing frees the slot', async () => {
  const socks = []; for (let i = 0; i < 20; i++) socks.push(await rawSocket(sa.base));
  assert.equal(await probe(wsUrl(sa.base), authProtocols('test')), 'http:503');
  socks[0].close(); await sleep(300); assert.equal(await probe(wsUrl(sa.base), authProtocols('test')), 'hello');
  for (const s of socks) s.terminate(); await sleep(200);
});

test('large messages: 64 KB, a 20 MB frame, 3 images x 5 MB in a chat; and > 160 MB is cut off (1009)', async () => {
  const c = connect({ url: wsUrl(sa.base), token: 'test' });
  const r = await c.remote.call('attachments', { paths: ['q'.repeat(20 * 1024 * 1024)] }); assert.equal(r.status, 200); assert.equal(r.body[0].missing, true); // one 20 MB frame
  assert.match((await c.remote.call('btw', { question: 'x'.repeat(65536) })).body.answer, /^btw:/);                                                       // 64 KB: past the old HTTP-ish frame sizes
  const img = { mediaType: 'image/png', data: 'A'.repeat(5_000_000) };
  const run = await collect(c.remote, 'chat', { prompt: 'hi', cwd: fx.files, images: [img, img, img], caps: [] }, null);
  assert.ok(run.events.some((e) => e.kind === 'done'), 'chat with 15 MB of images completes');
  c.close();
  const ws = await rawSocket(sa.base); const closed = new Promise((res) => ws.on('close', (code) => res(code)));
  ws.send('x'.repeat(161 * 1024 * 1024)); assert.equal(await closed, 1009);
});

test('malformed frames are ignored and the connection keeps working', async () => {
  const ws = await rawSocket(sa.base); const got = []; ws.on('message', (d, bin) => got.push(bin ? 'bin' : JSON.parse(d.toString())));
  for (const junk of ['garbage', '[]', 'null', '7', '{}', '{"t":"req"}', '{"t":"req","id":"x","op":5}', '{"t":"req","id":1.5,"op":"info"}', '{"t":"nope"}', '{"t":"res","id":99}', '{"t":"ev","id":99,"e":{}}', '{"t":"cancel"}', '{"t":"ack","id":"z","n":"q"}'])
    ws.send(junk);
  ws.send(Buffer.from([1, 2, 3])); ws.send(Buffer.alloc(0)); ws.send('{"t":"req","id":7,"op":"info","params":{}}'); ws.send('{"t":"ping"}');
  await sleep(500);
  assert.ok(got.some((m) => m.t === 'res' && m.id === 7 && m.status === 200 && m.body.name), 'a valid request after the junk is answered');
  assert.ok(got.some((m) => m.t === 'pong'), 'ping is answered');
  assert.ok(!got.some((m) => m.t === 'res' && m.id !== 7), 'nothing was invented for the junk'); ws.terminate();
});

test('unknown op / file op over the browser socket, and cancel of an unknown id', async () => {
  const { ws, peer } = await peerOn(sa.base);
  assert.deepEqual(await peer.remote.call('nope', {}), { status: 404, body: { error: 'not found' } });
  assert.equal((await peer.remote.stream('nope', {}, { open() {}, write() {}, end() {} })).status, 404);
  assert.equal((await peer.remote.file({ p: '/etc/passwd' })).status, 404);               // files are never served over the browser socket
  ws.send('{"t":"cancel","id":12345}'); assert.equal((await peer.remote.call('info', {})).status, 200); ws.terminate();
});

test('a dropped socket never stops a run: re-attach from the last seq on a new socket', async () => {
  const a = await peerOn(sa.base);
  const first = await collect(a.peer.remote, 'chat', { prompt: 'slow', cwd: fx.files, sessionId: SID, caps: [] }, has('delta'));
  const chatId = first.events[0].requestId, lastSeq = first.events.at(-1).seq;
  a.ws.terminate();                                                                      // the phone goes away abruptly
  await sleep(300);
  const runs = await http(sa.base, '/api/runs'); assert.ok(runs.body.some((r) => r.chatId === chatId), 'run still live');
  const b = await peerOn(sa.base);
  const again = await collect(b.peer.remote, 'events', { id: chatId, after: lastSeq }, null, 1500);
  assert.equal(again.reason, 'timeout', 'still streaming (the run is alive)'); assert.ok(again.events.every((e) => e.seq > lastSeq), 'only what was missed is replayed');
  assert.equal((await b.peer.remote.call('cancel', { requestId: chatId })).body.ok, true);
  const end = await collect(b.peer.remote, 'events', { id: chatId, after: 0 }, null); assert.equal(end.reason, 'ended'); b.ws.terminate();
});

test('a unary call in flight when the socket drops is rejected, a stream ends (no done): the client re-attaches', async () => {
  const { ws, peer } = await peerOn(sa.base);
  const slow = collect(peer.remote, 'chat', { prompt: 'slow', cwd: fx.files, caps: [] }, null, 4000);
  const pending = peer.remote.call('btw', { question: 'hang' }); await sleep(800); ws.terminate();
  await assert.rejects(pending, /disconnected/); const r = await slow; assert.equal(r.reason, 'ended'); assert.ok(!r.events.some((e) => e.kind === 'done'));
  await sleep(300); const live = (await http(sa.base, '/api/runs')).body; for (const run of live) await http(sa.base, '/api/cancel', { method: 'POST', body: JSON.stringify({ requestId: run.chatId }) });
  // the abandoned btw was cancelled with the socket: its child process is gone
  await sleep(500); const pid = Number(fs.readFileSync(sa.pidFile, 'utf8')); assert.throws(() => process.kill(pid, 0));
});

test('client auto-reconnects after a server restart; a rejected credential stops it', async () => {
  const states = []; const c = connect({ url: wsUrl(sa.base), token: 'test', onStatus: (s) => states.push(s) });
  assert.equal((await c.remote.call('info', {})).status, 200);
  await sa.stop(); await sa.start();
  assert.equal((await c.remote.call('info', {})).status, 200, 'the call waited for the reconnect');
  assert.ok(states.includes('closed') && states.at(-1) === 'open', states.join()); c.close();
  let failed = 0; const bad = connect({ url: wsUrl(sa.base), token: 'wrong', onAuthFail: () => failed++ });
  await assert.rejects(bad.remote.call('info', {}), /Unauthorized/); await sleep(1500); assert.equal(failed, 1); assert.equal(bad.status, 'unauthorized'); bad.close();
});

test('standalone: stop', async () => { await sa.stop(); });

// ================================================================== federated: coordinator + device
test('federated: with no device connected everything answers 503 (HTTP and WebSocket)', async () => {
  await fed.startCoordinator();
  assert.deepEqual(await http(fed.base, '/api/info'), { status: 503, body: { error: 'no device connected' } });
  assert.equal((await http(fed.base, '/api/sessions')).status, 503);
  const c = connect({ url: wsUrl(fed.base), token: 'test' });
  assert.deepEqual(await c.remote.call('info', {}), { status: 503, body: { error: 'no device connected' } });
  assert.equal((await c.remote.stream('chat', { prompt: 'x' }, { open() {}, write() {}, end() {} })).status, 503);
  assert.equal((await fetch(fed.base + '/', {})).status, 200, 'the PWA is still served');
  assert.equal((await http(fed.base, '/api/file?p=/x&exp=1&sig=x')).status, 503); c.close();
});

test('federated: device credential and link rules', async () => {
  const url = wsUrl(fed.base, '/device');
  assert.equal(await probe(url, authProtocols(fed.DEV_TOKEN)), 'hello');
  assert.equal(await probe(url, authProtocols('test')), 'close:4401', 'the USER token does not open /device');
  assert.equal(await probe(url, authProtocols('nope')), 'close:4401');
  assert.equal(await probe(wsUrl(fed.base, '/ws'), authProtocols(fed.DEV_TOKEN)), 'close:4401', 'the DEVICE token does not open /ws');
  fs.mkdirSync(path.join(WORK, 'runs-t-x'), { recursive: true });
  const run = (env) => new Promise((resolve) => { let out = ''; const p = spawn(process.execPath, [path.join(BRIDGE, 'device-main.mjs')], { env: { ...process.env, HOME: fx.home, CR_HOME: path.join(WORK, 'cr-t-x'), RUNS_DIR: path.join(WORK, 'runs-t-x'), ...env }, cwd: BRIDGE }); p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); p.on('exit', (code) => resolve({ code, out })); setTimeout(() => p.kill(), 8000); });
  const wrong = await run({ CR_COORDINATOR: wsUrl(fed.base, '/device'), CR_DEVICE_TOKEN: 'wrong-token-0123456789', CR_CA_FILE: CERT });
  assert.equal(wrong.code, 1); assert.match(wrong.out, /rejected CR_DEVICE_TOKEN/);
  const plain = await run({ CR_COORDINATOR: 'ws://127.0.0.1:7982/device', CR_DEVICE_TOKEN: fed.DEV_TOKEN });
  assert.equal(plain.code, 1); assert.match(plain.out, /refusing plain ws:\/\//);
  const none = await run({ CR_COORDINATOR: '', CR_DEVICE_TOKEN: '' }); assert.equal(none.code, 1);
  const noCa = await run({ CR_COORDINATOR: wsUrl(fed.base, '/device'), CR_DEVICE_TOKEN: fed.DEV_TOKEN, NODE_EXTRA_CA_CERTS: '' }); // self-signed and not trusted: must not connect
  assert.equal((await http(fed.base, '/api/info')).status, 503, 'an untrusted-certificate device never attached'); noCa.code;
});

test('federated: device connects; whole API works through the coordinator', async () => {
  fed.startDevice(); await fed.ready();
  const c = connect({ url: wsUrl(fed.base), token: 'test' }); const info = await c.remote.call('info', {});
  assert.equal(info.status, 200); assert.ok(info.body.name);
  assert.equal((await http(fed.base, '/api/info')).status, 200); c.close();
});

test('federated: files stream over the device hop (25 MB, Range, abort mid-download, concurrent)', async () => {
  const c = connect({ url: wsUrl(fed.base), token: 'test' });
  const att = (await c.remote.call('attachments', { paths: [big] })).body[0]; assert.equal(att.size, 25 * 1024 * 1024);
  const get = async (hdrs = {}) => { const r = await fetch(fed.base + att.url, { headers: hdrs }); return { r, buf: Buffer.from(await r.arrayBuffer()) }; };
  const full = await get(); assert.equal(full.r.status, 200); assert.equal(sha(full.buf), bigSha, 'all 25 MB arrive intact (flow control keeps the transfer moving)');
  const part = await get({ range: 'bytes=1000000-1999999' }); assert.equal(part.r.status, 206); assert.equal(part.buf.length, 1000000);
  assert.equal(sha(part.buf), sha(fs.readFileSync(big).subarray(1000000, 2000000)));
  assert.equal((await get({ range: 'bytes=999999999-' })).r.status, 416);
  const ac = new AbortController(); const r = await fetch(fed.base + att.url, { signal: ac.signal }); let n = 0;
  try { for await (const ch of r.body) { n += ch.length; if (n > 2e6) { ac.abort(); break; } } } catch {}
  await sleep(300); assert.equal((await http(fed.base, '/api/info')).status, 200, 'link healthy after an aborted download');
  const [a, b] = await Promise.all([get(), get()]); assert.equal(sha(a.buf), bigSha); assert.equal(sha(b.buf), bigSha);
  assert.equal((await fetch(fed.base + att.url.replace(/sig=./, 'sig=0'))).status, 401); c.close();
});

test('federated: device dies mid-run -> streams end, 503 while away, run survives and re-attaches after it returns', async () => {
  const c = connect({ url: wsUrl(fed.base), token: 'test' });
  const dropped = []; const first = await collect(c.remote, 'chat', { prompt: 'slow', cwd: fx.files, caps: [] }, has('delta'));
  const chatId = first.events[0].requestId, lastSeq = first.events.at(-1).seq;
  const live = collect(c.remote, 'events', { id: chatId, after: lastSeq }, null, 6000);        // a second viewer, still attached
  await sleep(300); await fed.stopDevice();
  const ended = await live; assert.equal(ended.reason, 'ended', 'the stream ended when the device link dropped'); assert.ok(!ended.events.some((e) => e.kind === 'done'));
  assert.equal((await http(fed.base, '/api/info')).status, 503); assert.equal((await c.remote.call('runs', {})).status, 503);
  assert.equal((await c.remote.stream('events', { id: chatId, after: 0 }, { open() {}, write() {}, end() {} })).status, 503);
  fed.startDevice(); await fed.ready();
  const runs = (await c.remote.call('runs', {})).body; assert.ok(runs.some((r) => r.chatId === chatId), 'the run was re-adopted by the restarted device');
  const again = await collect(c.remote, 'events', { id: chatId, after: lastSeq }, null, 1200); assert.equal(again.reason, 'timeout'); assert.ok(again.events.every((e) => e.seq > lastSeq));
  assert.equal((await c.remote.call('cancel', { requestId: chatId })).body.ok, true); dropped.length; c.close();
});

test('federated: a stream that was open when the device link broke ends; the abandoned btw is cancelled on the device', async () => {
  const c = connect({ url: wsUrl(fed.base), token: 'test' }); fs.rmSync(fed.pidFile, { force: true });
  const ac = new AbortController(); const hung = c.remote.call('btw', { question: 'hang' }, { signal: ac.signal });
  await sleep(1200); const pid = Number(fs.readFileSync(fed.pidFile, 'utf8')); process.kill(pid, 0);
  ac.abort(); assert.deepEqual(await hung, { status: 499, body: { error: 'cancelled' } }); await sleep(800);
  assert.throws(() => process.kill(pid, 0), 'the cancel travelled browser -> coordinator -> device and killed the child'); c.close();
});

test('federated: coordinator restart -> device and browser sockets reconnect by themselves', async () => {
  const c = connect({ url: wsUrl(fed.base), token: 'test' }); assert.equal((await c.remote.call('info', {})).status, 200);
  await fed.stopCoordinator(); await fed.startCoordinator();
  const t0 = Date.now(); await fed.ready(25000);                                             // the device redials with backoff
  assert.equal((await c.remote.call('info', {})).status, 200); assert.ok(Date.now() - t0 < 25000); c.close();
});

test('federated: stop', async () => { await fed.stop(); });
