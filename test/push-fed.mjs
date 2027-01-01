#!/usr/bin/env node
// Push keys behind a coordinator: the coordinator owns ONE VAPID key and hands it to every device on connect (op link.pushKey), users cannot
// call link.* ops, and a device drops subscriptions made for another key when the key changes.   node test/push-fed.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fixtures, federated, sleep, WORK, H } from './lib.mjs';
import { generateVapidKeys, saveVapid, b64u } from '../bridge/webpush.mjs';

const fx = fixtures();
const srv = federated('pushfed', 7992, fx);
const COORD_KEY = path.join(WORK, 'data-pushfed', 'push-vapid.json'), DEV_KEY = path.join(srv.dirs.crhome, '.claude-remote', 'push-vapid.json');
const own = generateVapidKeys(); saveVapid(DEV_KEY, own); // the device had its own key before it ever connected
const PUSH = 'http://127.0.0.1:9/';
const info = async () => (await (await fetch(srv.base + '/api/info', { headers: H })).json()).push?.key;
const readKey = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
let ws;
const connectWs = async () => { ws?.close(); const rpc = await import('../web/rpc.mjs'); ws = rpc.connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test' }); };
const waitKey = async (k) => { for (let i = 0; i < 100; i++) { if ((await info()) === k) return true; await sleep(100); } return false; };
const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
const sub = { endpoint: PUSH + 'sub/1', keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } };

const DEV_ENV = { CR_PLUGINS: 'push', CR_PUSH_ALLOW_ENDPOINT: PUSH }; // push only: no secrets control socket holding the process (device-main must stay up by itself)
test.before(async () => { await srv.startCoordinator(); srv.startDevice(DEV_ENV); await srv.ready(); await connectWs(); });
test.after(async () => { ws?.close(); await srv.stop(); });

test('the device takes the coordinator\'s key (replacing its own) and saves it', async () => {
  const k = readKey(COORD_KEY);
  assert.notEqual(k.publicKey, own.publicKey);
  assert.ok(await waitKey(k.publicKey), 'device reports the coordinator key');
  assert.deepEqual(readKey(DEV_KEY), k, 'saved on the device'); assert.equal(fs.statSync(COORD_KEY).mode & 0o777, 0o600);
});

test('users cannot call link.* ops (call or stream)', async () => {
  assert.equal((await ws.remote.call('link.pushKey', generateVapidKeys())).status, 404);
  const r = await ws.remote.stream('link.pushKey', {}, { open() {}, write() {}, end() {} }); assert.equal(r.status, 404);
  assert.equal(await info(), readKey(COORD_KEY).publicKey, 'key unchanged');
});

test('a new coordinator key replaces the device\'s and drops subscriptions made for the old one', async () => {
  const old = readKey(COORD_KEY).publicKey;
  assert.deepEqual((await ws.remote.call('pushSubscribe', { subscription: sub, key: old })).body, { ok: true });
  await srv.stopCoordinator(); const nk = generateVapidKeys(); saveVapid(COORD_KEY, nk); await srv.startCoordinator(); await srv.ready(30000); await connectWs(); // (the device redials with backoff)
  assert.ok(await waitKey(nk.publicKey), 'device switched to the new key');
  assert.equal((await ws.remote.call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, false, 'old-key subscription dropped');
  assert.deepEqual((await ws.remote.call('pushSubscribe', { subscription: sub, key: nk.publicKey })).body, { ok: true });
  await srv.stopDevice(); srv.startDevice(DEV_ENV); await srv.ready(); await connectWs(); await sleep(300);
  assert.equal((await ws.remote.call('pushStatus', { endpoint: sub.endpoint })).body.subscribed, true, 'same key again: subscription kept across a device restart');
});
