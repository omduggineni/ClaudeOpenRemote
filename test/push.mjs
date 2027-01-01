#!/usr/bin/env node
// Web Push: the aes128gcm encryption against RFC 8291's worked example, the endpoint allowlist, and the push plugin end to end (a fake
// push service on localhost decrypts what the device sends, as a browser would, and checks the VAPID JWT).   node test/push.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fixtures, server, sleep } from './lib.mjs';
import { encrypt, b64u, unb64u, endpointAllowed, vapidHeader, generateVapidKeys } from '../bridge/webpush.mjs';

test('aes128gcm encryption matches RFC 8291 section 5 / appendix A', () => {
  const body = encrypt(unb64u('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24'),
    { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
    { salt: unb64u('DGv6ra1nlYgDCS1FRnbzlw'), asPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' });
  assert.equal(b64u(body.subarray(0, 86)), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  assert.equal(b64u(body.subarray(86)), '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ');
});

test('only known push services are accepted as endpoints', () => {
  for (const u of ['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QK', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://db5p.notify.windows.com/w/?token=x'])
    assert.ok(endpointAllowed(u), u);
  for (const u of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://evil.example/push.apple.com', 'https://push.apple.com.evil.example/', 'https://127.0.0.1/', 'https://user@fcm.googleapis.com/x', 'ftp://x', 42, null])
    assert.ok(!endpointAllowed(u), String(u));
});

test('VAPID JWT verifies with the public key', () => {
  const k = generateVapidKeys(), h = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', k, 'mailto:x@example.com');
  const [, t, kk] = h.match(/^vapid t=([^,]+), k=(.+)$/); assert.equal(kk, k.publicKey);
  verifyJwt(t, k.publicKey, 'https://fcm.googleapis.com');
});

// ---- end to end
function verifyJwt(t, pub, aud) {
  const [h, p, s] = t.split('.'), raw = unb64u(pub);
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, unb64u(s)), 'JWT signature');
  const claims = JSON.parse(unb64u(p)); assert.equal(claims.aud, aud); assert.ok(claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 86400); assert.match(claims.sub, /^(mailto|https):/);
}
function decrypt(body, ua, auth) { // what the browser does (RFC 8291), with the subscription's private key
  const salt = body.subarray(0, 16), idlen = body[20], as = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const hk = (ikm, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
  const ikm = hk(ua.computeSecret(as), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), as]), 32);
  const d = crypto.createDecipheriv('aes-128-gcm', hk(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hk(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  d.setAuthTag(ct.subarray(-16)); const pt = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  assert.equal(pt.at(-1), 2); return JSON.parse(pt.subarray(0, -1).toString());
}
const got = []; let answer = 201, answerBody = '';
const push = http.createServer((req, res) => { const b = []; req.on('data', (c) => b.push(c)); req.on('end', () => { got.push({ url: req.url, headers: req.headers, body: Buffer.concat(b) }); res.writeHead(answer); res.end(answerBody); }); });
await new Promise((r) => push.listen(0, '127.0.0.1', r));
const PUSH = `http://127.0.0.1:${push.address().port}/`;
const fx = fixtures();
const srv = server('server.mjs', 'push', 7994, fx, { CR_PLUGINS: 'secrets,push', CR_PUSH_ALLOW_ENDPOINT: PUSH });
const H = { authorization: 'Bearer test', 'content-type': 'application/json' };
const ua = crypto.createECDH('prime256v1'); ua.generateKeys(); const auth = crypto.randomBytes(16);
const sub = { endpoint: PUSH + 'sub/1', keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } };
let ws, key;
const call = async (op, p) => ws.remote.call(op, p);
async function chat(prompt, id = crypto.randomUUID()) { // runs a fake-claude chat; returns when the stream closes (or after `ms` for prompts that wait)
  const ac = new AbortController(), r = await fetch(srv.base + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ id, prompt, cwd: fx.files, caps: ['question'] }), signal: ac.signal });
  const rd = r.body.getReader(); let t = '';
  while (true) { const x = await Promise.race([rd.read(), sleep(3000).then(() => ({ done: true, timeout: true }))]); if (x.done) { if (x.timeout) ac.abort(); break; } t += new TextDecoder().decode(x.value); if (prompt === 'perm' && t.includes('"permission"')) { ac.abort(); break; } }
  return id;
}
const waitGot = async (n) => { for (let i = 0; i < 100 && got.length < n; i++) await sleep(50); return got.length; };

test.before(async () => { await srv.start(); const rpc = await import('../web/rpc.mjs'); ws = rpc.connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test', insecure: true }); });
test.after(async () => { ws?.close(); await srv.stop(); push.close(); });

test('info advertises the VAPID key, stored 0600', async () => {
  key = (await (await fetch(srv.base + '/api/info', { headers: H })).json()).push?.key;
  assert.equal(unb64u(key).length, 65);
  const f = path.join(srv.dirs.crhome, '.claude-remote', 'push-vapid.json');
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).publicKey, key); assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test('subscribe validates key, endpoint and subscription keys', async () => {
  assert.match((await call('pushSubscribe', { subscription: sub, key: generateVapidKeys().publicKey })).body.error, /another VAPID key/);
  assert.match((await call('pushSubscribe', { subscription: { ...sub, endpoint: 'https://evil.example/x' }, key })).body.error, /known push service/);
  assert.match((await call('pushSubscribe', { subscription: { ...sub, keys: { p256dh: 'AAAA', auth: sub.keys.auth } }, key })).body.error, /bad subscription keys/);
  assert.equal((await call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, false);
  assert.equal(got.length, 0, 'nothing sent without a subscription');
  assert.deepEqual((await call('pushSubscribe', { subscription: sub, key, dev: 'mac', label: 'test' })).body, { ok: true });
  assert.equal((await call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, true);
  assert.equal(fs.statSync(path.join(srv.dirs.crhome, '.claude-remote', 'push-subs.json')).mode & 0o777, 0o600);
});

test('a finished run is pushed, encrypted for the subscription, with a valid VAPID JWT', async () => {
  const n = got.length, id = await chat('hi');
  assert.equal(await waitGot(n + 1), n + 1);
  const g = got[n]; assert.equal(g.url, '/sub/1'); assert.equal(g.headers['content-encoding'], 'aes128gcm'); assert.ok(+g.headers.ttl > 0);
  const [, t, k] = g.headers.authorization.match(/^vapid t=([^,]+), k=(.+)$/); assert.equal(k, key); verifyJwt(t, key, new URL(PUSH).origin);
  const p = decrypt(g.body, ua, auth);
  assert.match(p.title, /^Claude finished · files$/); assert.equal(p.body, 'Hello world'); assert.equal(p.tag, `d-${id}`);
  assert.equal(p.chat.chatId, id); assert.equal(p.chat.dev, 'mac'); assert.equal(p.chat.cwd, fx.files);
});

test('permission prompts are pushed with high urgency', async () => {
  const n = got.length, id = await chat('perm');
  assert.ok(await waitGot(n + 1) > n);
  const g = got[n], p = decrypt(g.body, ua, auth);
  assert.equal(g.headers.urgency, 'high'); assert.match(p.title, /^Approve Bash\? · files$/); assert.doesNotMatch(JSON.stringify(p), /ls -la/, 'no raw tool input');
  await fetch(srv.base + '/api/cancel', { method: 'POST', headers: H, body: JSON.stringify({ requestId: id }) });
});

test('the chat on screen is not pushed; others are; hidden = pushed again', async () => {
  const mine = crypto.randomUUID();
  assert.equal((await call('pushPresence', { endpoint: sub.endpoint, visible: true, chatId: mine })).body.ok, true);
  let n = got.length; await chat('hi', mine); await sleep(500); assert.equal(got.length, n, 'on screen: not pushed');
  await chat('hi'); assert.equal(await waitGot(n + 1), n + 1, 'another chat: pushed');
  const next = crypto.randomUUID(); // (a chat id cannot be reused while its run is retained)
  await call('pushPresence', { endpoint: sub.endpoint, visible: true, chatId: next }); await call('pushPresence', { endpoint: sub.endpoint, visible: false });
  n = got.length; await chat('hi', next); assert.equal(await waitGot(n + 1), n + 1, 'app hidden: pushed');
  assert.equal((await call('pushPresence', { endpoint: PUSH + 'nope', visible: true, chatId: mine })).body.ok, false, 'unknown endpoint ignored');
});

test('test notification, and a gone subscription (410) is removed', async () => {
  let n = got.length; const r = (await call('pushTest', { endpoint: sub.endpoint })).body;
  assert.equal(r.ok, true); assert.match(decrypt(got[n].body, ua, auth).title, /^Test from /);
  answer = 403; answerBody = '{"reason":"BadJwtToken"}';
  assert.deepEqual((await call('pushTest', { endpoint: sub.endpoint })).body, { ok: false, status: 403, reason: 'BadJwtToken' }, 'the service\'s reason reaches the dialog');
  answerBody = '';
  assert.equal((await call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, true, '403 does not drop the subscription');
  answer = 410; n = got.length; await chat('hi'); await waitGot(n + 1); await sleep(200);
  assert.equal((await call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, false);
  answer = 201; n = got.length; await chat('hi'); await sleep(500); assert.equal(got.length, n, 'nothing sent after removal');
});

test('a run adopted after a bridge restart is not pushed again (replayed events)', async () => {
  await call('pushSubscribe', { subscription: sub, key });
  let n = got.length; const id = await chat('perm'); assert.equal(await waitGot(n + 1), n + 1, 'live permission pushed');
  ws.close(); await srv.stop(); await srv.start();
  const rpc = await import('../web/rpc.mjs'); ws = rpc.connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test', insecure: true });
  assert.equal((await call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, true, 'subscription kept across restarts');
  assert.ok((await (await fetch(srv.base + '/api/runs', { headers: H })).json()).some((r) => r.chatId === id), 'run adopted');
  await sleep(700); assert.equal(got.length, n + 1, 'no push for the replayed permission');
  await fetch(srv.base + '/api/cancel', { method: 'POST', headers: H, body: JSON.stringify({ requestId: id }) });
});

test('unsubscribe', async () => {
  await call('pushSubscribe', { subscription: sub, key });
  assert.equal((await call('pushUnsubscribe', { endpoint: sub.endpoint })).body.ok, true);
  assert.equal((await call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, false);
});
