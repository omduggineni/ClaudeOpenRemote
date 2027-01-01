#!/usr/bin/env node
// OIDC (tsidp) mode tests: a coordinator whose users and devices log in with a Tailscale account, against a fake tsidp that behaves like the
// real one (/authorize approves without a click for whoever `idp.who` currently is, single-use codes, PKCE, RS256 ID tokens, a JWKS).
// The point is isolation, so the fake runs TWO accounts (alice, bob): a user must only ever see, reach and get defaults among the devices
// that logged in with the same account, through every route (HTTP, WebSocket, streams, signed file links, the default device).
//   node test/oidc.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocket as WS } from 'ws';
import { connect, authProtocols } from '../web/rpc.mjs';
import { deviceLogin } from '../bridge/device-login.mjs';
import { BRIDGE, WORK, TEST_DIR, sleep, SID, fixtures } from './lib.mjs';
import { createFakeTsidp, IDENTITIES, CLIENT as C } from './fake-tsidp.mjs';
const { id: C_ID, secret: C_SECRET } = C;

const fx = fixtures();                                               // alice's computer: the standard fixture home (sessions SID / SID2)
const PORT = 7985, BASE = `http://127.0.0.1:${PORT}`, WSU = `ws://127.0.0.1:${PORT}`;
const DATA = path.join(WORK, 'oidc-data');
const BOB_SID = '5b5b5b5b-0000-4000-8000-0000000000bb';
const homeOf = (name) => { const h = path.join(WORK, 'home-' + name), pr = path.join(h, '.claude', 'projects', '-p'); fs.mkdirSync(pr, { recursive: true }); return { h, pr }; };
const bobHome = homeOf('bob'); fs.writeFileSync(path.join(bobHome.pr, BOB_SID + '.jsonl'), JSON.stringify({ type: 'user', cwd: '/bob', message: { content: 'only on bob' } }) + '\n');
const bobHome2 = homeOf('bob2'), aliceHome2 = homeOf('alice2');

// ------------------------------------------------------------------ the fake tsidp (test/fake-tsidp.mjs)
const { idp, close: closeIdp } = await createFakeTsidp({ redirects: [`${BASE}/auth/callback`, `${BASE}/auth/device/callback`] });
const ALICE = IDENTITIES.alice, ALICE2 = IDENTITIES.alice2, BOB = IDENTITIES.bob, BOB_SAMEID = IDENTITIES.bobsame, TAGGED = IDENTITIES.tagged;
const CLIENT = { id: C_ID, secret: C_SECRET };

// ------------------------------------------------------------------ processes
const children = new Set();
function spawnNode(script, env, name) {
  const log = fs.openSync(path.join(WORK, `oidc-${name}.log`), 'a');
  const c = spawn(process.execPath, [path.join(BRIDGE, script)], { cwd: BRIDGE, env: { ...process.env, ...env }, stdio: ['ignore', log, log] }); children.add(c); c.on('exit', () => children.delete(c)); return c;
}
let coord = null;
const startCoord = async (extra = {}) => {
  coord = spawnNode('coordinator-main.mjs', { BIND_HOST: '127.0.0.1', PORT: String(PORT), SERVE_LOOPBACK: '1', CR_OIDC_ISSUER: idp.url, CR_OIDC_CLIENT_ID: CLIENT.id, CR_OIDC_CLIENT_SECRET: CLIENT.secret,
    CR_PUBLIC_URL: BASE, CR_DATA_DIR: DATA, BRIDGE_TOKEN: 'test', CR_DEVICE_TOKEN: 'device-token-0123456789', ...extra }, 'coord');
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/auth/config'); return; } catch { await sleep(100); } }
  throw new Error('coordinator did not start');
};
const stopCoord = async () => { coord?.kill('SIGTERM'); await sleep(400); };
const devProcs = {};
// A device logs in as whoever the fake tsidp says at that moment (`who`), so start one at a time.
async function startDevice(tag, who, home, extra = {}) {
  idp.who = who; const runs = path.join(WORK, 'runs-' + tag), crhome = path.join(WORK, 'cr-' + tag); fs.mkdirSync(runs, { recursive: true }); fs.mkdirSync(crhome, { recursive: true });
  devProcs[tag] = spawnNode('device-main.mjs', { HOME: home, CR_HOME: crhome, RUNS_DIR: runs, CR_HARNESSES: process.env.CR_HARNESSES ?? 'claude', CLAUDE_BIN: path.join(TEST_DIR, 'fake-claude.mjs'), CR_COORDINATOR: `${WSU}/device`, CR_INSECURE_WS: '1', CR_DEVICE_NAME: 'Name of ' + tag,
    CR_DEVICE_TOKEN: '', FAKE_PID_FILE: path.join(WORK, `btw-${tag}.pid`), FAKE_TRIGGER: path.join(WORK, 'trigger-' + tag), ...extra }, 'dev-' + tag);
  return devProcs[tag];
}
test.after(() => { for (const c of children) c.kill('SIGTERM'); closeIdp(); });

// ------------------------------------------------------------------ helpers
// A browser signing in: /auth/login -> tsidp /authorize -> /auth/callback, with the cookie jar of one browser.
async function browserLogin(who, { jar = null, tamper = (u) => u } = {}) {
  idp.who = who;
  const r1 = await fetch(BASE + '/auth/login', { redirect: 'manual' }), cookie = jar ?? (r1.headers.get('set-cookie') || '').split(';')[0];
  const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
  const back = tamper(r2.headers.get('location'));
  const r3 = await fetch(back, { headers: cookie ? { cookie } : {}, redirect: 'manual' }), html = await r3.text();
  return { status: r3.status, token: /data-t="([^"]+)"/.exec(html)?.[1] || null, html, back, cookie, setCookie: r3.headers.get('set-cookie') };
}
const apiGet = async (token, p, device) => { const r = await fetch(BASE + p + (device ? (p.includes('?') ? '&' : '?') + 'device=' + encodeURIComponent(device) : ''), { headers: { authorization: 'Bearer ' + token } }); return { status: r.status, body: await r.json().catch(() => null) }; };
const apiPost = async (token, p, body, device) => { const r = await fetch(BASE + p + (device ? '?device=' + encodeURIComponent(device) : ''), { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const listOf = async (token) => (await apiGet(token, '/api/devices')).body;
async function until(fn, ms = 12000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await sleep(100); } }
const online = (token, ...ids) => until(async () => { const d = (await listOf(token))?.devices || []; return ids.every((i) => d.find((x) => x.id === i)?.connected) && d; });
const wsUser = (token) => connect({ url: WSU + '/ws', token, WebSocketImpl: WS, insecure: true, reconnect: false });
function probe(url, token) { // what a raw WebSocket attempt does: 'hello' | 'close:<code>' | 'http:<status>'
  return new Promise((resolve) => {
    const ws = new WS(url, authProtocols(token)); const t = setTimeout(() => { ws.terminate(); resolve('timeout'); }, 5000);
    const done = (v) => { clearTimeout(t); try { ws.terminate(); } catch {} resolve(v); };
    ws.on('message', (d) => { try { if (JSON.parse(d.toString()).t === 'hello') done('hello'); } catch {} });
    ws.on('close', (code) => done('close:' + code)); ws.on('unexpected-response', (rq, res) => done('http:' + res.statusCode)); ws.on('error', () => {});
  });
}
async function collect(remote, op, params, until_, ms = 6000) {
  const events = []; let sub, finish; const done = new Promise((r) => (finish = r)); let reason = 'ended';
  const sink = { open() {}, write(e) { events.push(e); if (until_?.(events) && reason === 'ended') { reason = 'unsubscribed'; sub?.close(); finish(); } }, end() { finish(); } };
  const timer = setTimeout(() => { reason = 'timeout'; sub?.close(); finish(); }, ms);
  sub = await remote.stream(op, params, sink);
  if (!sub.close) { clearTimeout(timer); return { refused: sub }; }
  await done; clearTimeout(timer); return { events, reason };
}
let A, B; // user sessions

// ------------------------------------------------------------------ tests
test('OIDC mode: the coordinator announces it, and no static token works anywhere', async () => {
  await startCoord();
  const cfg = await (await fetch(BASE + '/auth/config')).json();
  assert.equal(cfg.mode, 'oidc'); assert.equal(cfg.clientId, CLIENT.id); assert.equal(cfg.deviceRedirectUri, `${BASE}/auth/device/callback`);
  assert.equal((await apiGet('test', '/api/devices')).status, 401);                          // BRIDGE_TOKEN is set in the environment, and ignored
  assert.equal((await apiGet('device-token-0123456789', '/api/devices')).status, 401);
  assert.equal(await probe(WSU + '/ws', 'test'), 'close:4401');
  assert.equal(await probe(WSU + '/device', 'device-token-0123456789'), 'close:4401');
  assert.equal((await apiGet('', '/api/devices')).status, 401);
});

test('browser login: a session per account; nothing of tsidp leaks to the page', async () => {
  const a = await browserLogin(ALICE); assert.equal(a.status, 200); assert.match(a.token, /^cru_/); A = a.token;
  assert.equal(a.setCookie.includes('cr_oauth=;'), true);                                    // the one-time cookie is cleared
  assert.ok(!a.html.includes(CLIENT.secret)); assert.ok(!a.html.includes('rt'.repeat(1) + '"'));
  const b = await browserLogin(BOB); assert.equal(b.status, 200); B = b.token; assert.notEqual(A, B);
  assert.deepEqual((await listOf(A)).devices, []); assert.deepEqual((await listOf(B)).devices, []);
  assert.equal((await apiGet(A, '/api/info')).body.error, 'no device connected');
});

test('login CSRF: a callback that did not start in this browser is refused, and a state works once', async () => {
  // the attacker starts a login (their cookie), signs in as themselves, and gets the victim's browser to open the callback URL
  idp.who = BOB;
  const r1 = await fetch(BASE + '/auth/login', { redirect: 'manual' }), attackerCookie = r1.headers.get('set-cookie').split(';')[0];
  const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' }), back = r2.headers.get('location');
  const victim = await fetch(back, { headers: { cookie: 'cr_oauth=' + 'x'.repeat(32) }, redirect: 'manual' }); assert.equal(victim.status, 400); assert.ok(!/data-t=/.test(await victim.text()));
  const noCookie = await fetch(back, { redirect: 'manual' }); assert.equal(noCookie.status, 400);
  assert.equal((await fetch(back, { headers: { cookie: attackerCookie }, redirect: 'manual' })).status, 400);   // the state was burned by the failed attempts
  // a normal login, replayed
  const ok = await browserLogin(ALICE); assert.equal(ok.status, 200);
  assert.equal((await fetch(ok.back, { headers: { cookie: ok.cookie }, redirect: 'manual' })).status, 400);       // same state again
  assert.equal((await fetch(BASE + '/auth/callback?code=abc&state=forged', { headers: { cookie: ok.cookie }, redirect: 'manual' })).status, 400);
});

test('a bad ID token never logs anyone in (audience, issuer, expiry, nonce, signature, alg none)', async () => {
  for (const fault of ['aud', 'iss', 'expired', 'nonce', 'sig', 'alg']) {
    idp.fault = fault; const r = await browserLogin(ALICE); idp.fault = null;
    assert.equal(r.token, null, `fault ${fault} produced a session`); assert.ok(r.status >= 400, `fault ${fault}: HTTP ${r.status}`);
    idp.fault = fault; await assert.rejects(deviceLogin({ coordinatorUrl: WSU + '/device' }), /refused the login/); idp.fault = null;
  }
  idp.who = ALICE; assert.ok((await deviceLogin({ coordinatorUrl: WSU + '/device' })).token);       // and with no fault it works
});

test('device login: code theft, replay and nonce games do not work; GET on the device callback does nothing', async () => {
  idp.who = ALICE;
  const get = async () => { // the first half of a device login, by hand
    const cfg = await (await fetch(BASE + '/auth/config')).json(), verifier = 'v'.repeat(43), nonce = 'n'.repeat(22);
    const u = new URL(cfg.issuer + '/authorize'); for (const [k, v] of Object.entries({ response_type: 'code', client_id: cfg.clientId, redirect_uri: cfg.deviceRedirectUri, scope: cfg.scope, state: 's', nonce, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })) u.searchParams.set(k, v);
    const code = new URL((await fetch(u, { redirect: 'manual' })).headers.get('location')).searchParams.get('code'); return { code, verifier, nonce };
  };
  const post = (b) => fetch(BASE + '/auth/device', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  let x = await get(); assert.equal((await post({ ...x, verifier: 'w'.repeat(43) })).status, 401);   // right code, wrong PKCE verifier
  x = await get(); assert.equal((await post({ ...x, nonce: 'm'.repeat(22) })).status, 401);          // right code, someone else's nonce
  x = await get(); const ok = await post(x); assert.equal(ok.status, 200); const j = await ok.json(); assert.match(j.token, /^crd_/); assert.equal(j.id, 'alpha-mac'); assert.equal(j.account, 'alice@example.com');
  assert.equal((await post(x)).status, 401);                                                         // the code is single use
  assert.equal((await post({ code: 'x' })).status, 400); assert.equal((await post({})).status, 400);
  const cb = await fetch(BASE + '/auth/device/callback?code=' + x.code + '&state=s'); assert.equal(cb.status, 400); assert.ok(!(await cb.text()).includes('crd_')); // a crafted link cannot finish a device login
  assert.equal((await fetch(BASE + '/auth/device', { method: 'POST', body: '{not json' })).status, 400);
  // a device credential is not a user session, and vice versa
  assert.equal((await apiGet(j.token, '/api/devices')).status, 401);
  assert.equal(await probe(WSU + '/device', A), 'close:4401');
  assert.equal(await probe(WSU + '/ws', j.token), 'close:4401');
});

test('a tagged node cannot log in (tsidp refuses: no owner)', async () => {
  idp.who = TAGGED; await assert.rejects(deviceLogin({ coordinatorUrl: WSU + '/device' }), /access_denied|tag/);
  const r = await browserLogin(TAGGED); assert.equal(r.token, null); assert.equal(r.status, 403);
});

test('devices log in by themselves and show up only for their own account', async () => {
  await startDevice('alice', ALICE, fx.home); await online(A, 'alpha-mac');
  await startDevice('bob', BOB, bobHome.h); await online(B, 'bobs-laptop');
  const la = (await listOf(A)), lb = (await listOf(B));
  assert.deepEqual(la.devices.map((d) => d.id), ['alpha-mac']); assert.deepEqual(lb.devices.map((d) => d.id), ['bobs-laptop']);
  assert.equal(la.default, 'alpha-mac'); assert.equal(lb.default, 'bobs-laptop');                   // each account has its own default
  assert.equal(la.devices[0].name, 'Name of alice');
});

test('isolation over HTTP: alice cannot list, route to, or default into bob\'s computer (and the reverse)', async () => {
  const a = (await apiGet(A, '/api/sessions')).body, b = (await apiGet(B, '/api/sessions')).body;
  assert.ok(a.some((s) => s.id === SID)); assert.ok(!a.some((s) => s.id === BOB_SID));
  assert.deepEqual(b.map((s) => s.id), [BOB_SID]);
  for (const [tok, theirs] of [[A, 'bobs-laptop'], [B, 'alpha-mac']]) {
    for (const p of ['/api/sessions', '/api/info', '/api/runs', '/api/secrets', '/api/commands']) { const r = await apiGet(tok, p, theirs); assert.equal(r.status, 404, `${p} as ${tok.slice(0, 6)} named ${theirs}`); assert.match(r.body.error, /unknown device/); }
    assert.equal((await apiGet(tok, '/api/sessions/' + (theirs === 'bobs-laptop' ? BOB_SID : SID), theirs)).status, 404);
    assert.equal((await apiPost(tok, '/api/cancel', { id: crypto.randomUUID() }, theirs)).status, 404);
    assert.equal((await apiPost(tok, '/api/permission', { chatId: crypto.randomUUID(), requestId: 'x', allow: true }, theirs)).status, 404);
    assert.equal((await apiPost(tok, '/api/chat', { id: crypto.randomUUID(), prompt: 'hi', cwd: '/' }, theirs)).status, 404);
    assert.equal((await apiGet(tok, '/api/runs/' + crypto.randomUUID() + '/events?after=0', theirs)).status, 404);
  }
  const hdr = await fetch(BASE + '/api/sessions', { headers: { authorization: 'Bearer ' + A, 'x-cr-device': 'bobs-laptop' } }); assert.equal(hdr.status, 404); // header form
  for (const evil of ['../bobs-laptop', userKeyOf('bobs-laptop'), 'bobs-laptop ', 'BOBS-LAPTOP']) assert.equal((await apiGet(A, '/api/sessions', evil)).status, 404, evil);
});
function userKeyOf(id) { return crypto.createHash('sha256').update('userid:2').digest('hex').slice(0, 16) + '~' + id; } // bob's internal device key

test('isolation over WebSocket: every op, streams included, stays inside the account', async () => {
  const ca = wsUser(A), cb = wsUser(B);
  assert.deepEqual((await ca.remote.call('devices', {})).body.devices.map((d) => d.id), ['alpha-mac']);
  assert.deepEqual((await cb.remote.call('devices', {})).body.devices.map((d) => d.id), ['bobs-laptop']);
  assert.deepEqual((await cb.remote.call('devices', { device: 'alpha-mac' })).body.devices.map((d) => d.id), ['bobs-laptop']); // `devices` ignores the name
  for (const [c, theirs] of [[ca, 'bobs-laptop'], [cb, 'alpha-mac']]) {
    for (const op of ['sessions', 'info', 'runs', 'secrets', 'commands', 'session', 'cancel', 'permission', 'answer', 'btw']) { const r = await c.remote.call(op, { device: theirs, id: 'x', chatId: 'x' }); assert.equal(r.status, 404, op); }
    const s = await collect(c.remote, 'chat', { id: crypto.randomUUID(), prompt: 'perm please', cwd: '/', device: theirs, caps: [] }, null, 2000); assert.equal(s.refused?.status, 404);
    const e = await collect(c.remote, 'events', { id: crypto.randomUUID(), after: 0, device: theirs }, null, 2000); assert.equal(e.refused?.status, 404);
  }
  // their own computer works, with a chat that can be prompted and answered
  const id = crypto.randomUUID();
  const first = await collect(ca.remote, 'chat', { id, prompt: 'perm please', cwd: '/', device: 'alpha-mac', caps: [] }, (ev) => ev.some((e) => e.kind === 'permission'));
  const perm = first.events.find((e) => e.kind === 'permission'); assert.ok(perm);
  assert.equal((await cb.remote.call('permission', { chatId: id, requestId: perm.requestId, allow: true })).body.ok, false);          // bob's default is his own computer: nothing there
  assert.equal((await cb.remote.call('permission', { chatId: id, requestId: perm.requestId, allow: true, device: 'alpha-mac' })).status, 404);
  assert.equal((await ca.remote.call('permission', { chatId: id, requestId: perm.requestId, allow: true })).body.ok, true);
  assert.ok((await collect(ca.remote, 'events', { id, after: 0 }, (ev) => ev.some((e) => e.kind === 'done'))).events.some((e) => e.kind === 'done'));
  ca.close(); cb.close();
});

test('signed file links carry the device, are tagged per account, and cannot be pointed at another account\'s device', async () => {
  const f = path.join(fx.files, 'note.txt');
  const la = (await apiPost(A, '/api/attachments', { paths: [f], cwd: fx.files }, 'alpha-mac')).body[0];
  assert.match(la.url, /&d=[0-9a-f]{16}~alpha-mac$/);
  const ok = await fetch(BASE + la.url); assert.equal(ok.status, 200); assert.equal(await ok.text(), '0123456789abcdefghij');
  // the same link, re-aimed at bob's computer: bob's device does not know alice's signature
  const aimed = la.url.replace(/&d=.*$/, '&d=' + encodeURIComponent(userKeyOf('bobs-laptop'))), r = await fetch(BASE + aimed);
  assert.notEqual(r.status, 200); assert.ok(!(await r.text()).includes('0123456789'));
  assert.equal((await fetch(BASE + la.url.replace(/&d=.*$/, '&d=nobody~nothing'))).status, 404);
  assert.equal((await fetch(BASE + la.url.replace(/&d=.*$/, ''))).status, 404);                     // no default device for an unauthenticated link
  const bf = path.join(bobHome.h, 'b.txt'); fs.writeFileSync(bf, 'bob only');
  const lb = (await apiPost(B, '/api/attachments', { paths: [bf], cwd: bobHome.h }, 'bobs-laptop')).body[0]; assert.equal(await (await fetch(BASE + lb.url)).text(), 'bob only');
});

test('the same node name in two accounts is two devices; neither replaces nor sees the other', async () => {
  const before = (await listOf(A)).devices.find((d) => d.id === 'alpha-mac').since;
  await startDevice('bob-same', BOB_SAMEID, bobHome2.h); await online(B, 'alpha-mac', 'bobs-laptop');
  const sa = (await apiGet(A, '/api/sessions', 'alpha-mac')).body, sb = (await apiGet(B, '/api/sessions', 'alpha-mac')).body;
  assert.ok(sa.some((s) => s.id === SID)); assert.ok(!sb.some((s) => s.id === SID));               // bob's "alpha-mac" is his, not alice's
  assert.equal((await listOf(A)).devices.find((d) => d.id === 'alpha-mac').since, before);         // alice's connection was left alone
  assert.deepEqual((await listOf(A)).devices.map((d) => d.id), ['alpha-mac']);
  devProcs['bob-same'].kill('SIGTERM'); await sleep(500);
});

test('a second computer of the same account joins that account (two devices, one login)', async () => {
  await startDevice('alice2', ALICE2, aliceHome2.h); const d = await online(A, 'alpha-mac', 'work-pc');
  assert.equal(d.length, 2); assert.deepEqual((await listOf(B)).devices.map((x) => x.id).sort(), ['alpha-mac', 'bobs-laptop']);   // (bob's offline "alpha-mac" is still his)
  assert.equal((await listOf(A)).default, 'alpha-mac');
});

test('logging out revokes the session; credentials are stored only as hashes', async () => {
  const extra = (await browserLogin(ALICE)).token; assert.equal((await apiGet(extra, '/api/devices')).status, 200);
  assert.equal((await fetch(BASE + '/auth/logout', { method: 'POST', headers: { authorization: 'Bearer ' + extra } })).status, 200);
  assert.equal((await apiGet(extra, '/api/devices')).status, 401); assert.equal(await probe(WSU + '/ws', extra), 'close:4401');
  await sleep(300);
  const f = path.join(DATA, 'credentials.json'), raw = fs.readFileSync(f, 'utf8');
  assert.ok(!raw.includes(A) && !raw.includes(B) && !raw.includes('cru_') && !raw.includes('crd_'));
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(DATA, 'known-devices.json'), 'utf8').includes(A));
});

test('a restart keeps sessions and remembers devices; connected devices come back with their credential', async () => {
  await stopCoord(); await startCoord();
  assert.equal((await apiGet(A, '/api/devices')).status, 200);                                       // alice's session survived
  assert.ok((await listOf(A)).devices.some((d) => d.id === 'alpha-mac'));
  await online(A, 'alpha-mac', 'work-pc'); await online(B, 'bobs-laptop');                            // devices reconnected on their own
  assert.deepEqual((await apiGet(B, '/api/sessions', 'bobs-laptop')).body.map((s) => s.id), [BOB_SID]);
});

test('only CR_ALLOWED_USERS may sign in, users and devices alike', async () => {
  await stopCoord(); await startCoord({ CR_ALLOWED_USERS: 'alice@example.com' });
  assert.equal((await browserLogin(ALICE)).status, 200);
  const nope = await browserLogin(BOB); assert.equal(nope.status, 403); assert.equal(nope.token, null);
  idp.who = BOB; await assert.rejects(deviceLogin({ coordinatorUrl: WSU + '/device' }), /refused the login/);
  idp.who = ALICE; assert.ok((await deviceLogin({ coordinatorUrl: WSU + '/device' })).token);
});

test('expiry: a user session ends (401 / 4401); a device is closed and signs in again by itself', async () => {
  for (const c of [devProcs.alice, devProcs.bob, devProcs.alice2]) c.kill('SIGTERM'); await sleep(500);
  await stopCoord(); await startCoord({ CR_USER_TTL_S: '3', CR_DEVICE_TTL_S: '4' });
  const u = (await browserLogin(ALICE)).token; assert.equal((await apiGet(u, '/api/devices')).status, 200);
  const live = wsUser(u); await live.ready(); assert.equal(live.status, 'open');
  const closed = new Promise((r) => { const iv = setInterval(() => { if (live.status !== 'open') { clearInterval(iv); r(live.status); } }, 100); });
  await startDevice('alice', ALICE, fx.home); await online(u, 'alpha-mac'); const since = (await listOf(u)).devices[0].since;
  assert.equal(await closed, 'unauthorized');                                                       // the PWA's socket was closed with 4401 when its session ran out
  await sleep(500); assert.equal((await apiGet(u, '/api/devices')).status, 401);
  const u2 = (await browserLogin(ALICE)).token;
  await until(async () => { const d = (await listOf(u2)).devices.find((x) => x.id === 'alpha-mac'); return d?.connected && d.since > since; }, 15000); // relogin + reconnect
  assert.match(fs.readFileSync(path.join(WORK, 'oidc-dev-alice.log'), 'utf8'), /login expired; signing in again/);
});

test('tsidp unreachable at startup: the coordinator still serves, sign-in fails cleanly', async () => {
  await stopCoord(); await startCoord({ CR_OIDC_ISSUER: 'http://127.0.0.1:1' });
  assert.equal((await fetch(BASE + '/auth/config')).status, 200);
  const r = await fetch(BASE + '/auth/login', { redirect: 'manual' }); assert.equal(r.status, 502);
  assert.equal((await fetch(BASE + '/')).status, 200);
});
