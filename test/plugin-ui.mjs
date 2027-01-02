#!/usr/bin/env node
// The local plugin manager page (bridge/plugins-ui.mjs, opened by `plugins-cli.mjs ui`).
//   A. the HTTP surface, in-process against a fake backend: loopback only, a one-time sign-in, DNS rebinding, cross-site requests, the op allowlist,
//      body limits, the private launcher file.
//   B. the real CLI + a real manager behind a real control socket, driven in Chromium: review a package (XSS-laden text stays text), install exactly
//      what was reviewed, start / configure / update / remove, trust a key, quit; and the sign-in through the launcher file.
//   node test/plugin-ui.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import * as B from '../bridge/plugin-bundle.mjs';
import { serveUi, UI_OPS } from '../bridge/plugins-ui.mjs';
import { createPluginManager, controlHandlers } from '../bridge/plugin-manager.mjs';
import { serveControl } from '../bridge/plugin-control.mjs';

const TEST_DIR = path.dirname(new URL(import.meta.url).pathname), CLI = path.join(TEST_DIR, '..', 'bridge', 'plugins-cli.mjs');
const W = path.join(TEST_DIR, '.work', 'ui'); fs.rmSync(W, { recursive: true, force: true }); fs.mkdirSync(W, { recursive: true });
const OPENER = path.join(TEST_DIR, 'plugins', 'ui-opener.mjs'), OPENED = path.join(TEST_DIR, '.work', 'ui-opened.json');
process.env.CR_HOME = W; process.env.CR_UI_OPENER = OPENER;   // (a test must never start the real browser opener)
const cleanups = []; test.after(async () => { for (const f of cleanups.reverse()) { try { await f(); } catch {} } });

// ------------------------------------------------------------------------------------------------ A. the HTTP surface
const get = (port, { method = 'GET', path: p = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  });
  r.on('error', reject); if (body !== undefined) r.write(body); r.end();
});
async function fakeUi(opts = {}) {
  const calls = [], said = [];
  const ui = await serveUi({ call: async (op, params) => { calls.push([op, params]); if (opts.handler) return opts.handler(op, params); return { ok: true, op }; }, open: false, say: (m) => said.push(m), ...opts.ui });
  cleanups.push(() => ui.close());
  const tokenOf = (ui.url.match(/\?t=([0-9a-f]{64})$/) || [])[1];
  return { ui, calls, said, port: ui.port, token: tokenOf };
}
const cookieFrom = (r) => String(r.headers['set-cookie']?.[0] || '').split(';')[0];
async function signedIn(u) { const r = await get(u.port, { path: `/?t=${u.token}` }); assert.equal(r.status, 302); return cookieFrom(r); }
const API = (cookie, extra = {}) => ({ Cookie: cookie, Origin: '', 'X-CR-UI': '1', 'Content-Type': 'application/json', ...extra });
const api = (u, cookie, op, params = {}, extra = {}) => get(u.port, { method: 'POST', path: `/api/${op}`, body: JSON.stringify(params), headers: { ...API(cookie, { Origin: `http://127.0.0.1:${u.port}` }), ...extra } });

test('A1 it listens on the loopback address only, and nothing answers without the one-time sign-in', async () => {
  const u = await fakeUi();
  assert.equal(u.ui.address.address, '127.0.0.1'); assert.equal(u.ui.address.family, 'IPv4');
  for (const p of ['/', '/app.js', '/app.css', '/?t=' + 'a'.repeat(64), '/?t=', '/?t=' + u.token.slice(0, 63), '/api/status', '/anything']) assert.equal((await get(u.port, { path: p })).status, 403, p);
  assert.equal((await get(u.port, { method: 'POST', path: '/api/status', body: '{}', headers: { 'X-CR-UI': '1', 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${u.port}` } })).status, 403);
  assert.equal((await get(u.port, { method: 'POST', path: '/api/status', body: '{}', headers: { Cookie: 'crp=' + 'b'.repeat(64), 'X-CR-UI': '1', 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${u.port}` } })).status, 403, 'a made-up session');
  assert.deepEqual(u.calls, [], 'the backend was never asked anything');
  // a request for a path that tries to point somewhere else
  assert.equal((await get(u.port, { path: '//evil.example/x' })).status, 400);
});

test('A2 the link works once; the session cookie is HttpOnly + SameSite=Strict; the page carries a strict content policy', async () => {
  const u = await fakeUi();
  const r = await get(u.port, { path: `/?t=${u.token}` });
  assert.equal(r.status, 302); assert.equal(r.headers.location, '/');
  assert.match(String(r.headers['set-cookie']), /^crp=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal((await get(u.port, { path: `/?t=${u.token}` })).status, 403, 'a second browser cannot use the same link');
  const cookie = cookieFrom(r);
  const page = await get(u.port, { path: '/', headers: { Cookie: cookie } });
  assert.equal(page.status, 200); assert.match(page.headers['content-type'], /text\/html/);
  const csp = page.headers['content-security-policy']; assert.match(csp, /default-src 'none'/); assert.match(csp, /script-src 'self'/); assert.match(csp, /frame-ancestors 'none'/); assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(page.headers['cache-control'], /no-store/); assert.equal(page.headers['x-content-type-options'], 'nosniff'); assert.equal(page.headers['x-frame-options'], 'DENY'); assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['access-control-allow-origin'], undefined, 'no CORS: another site can never read an answer');
  for (const f of ['/app.js', '/app.css']) assert.equal((await get(u.port, { path: f, headers: { Cookie: cookie } })).status, 200, f);
  assert.equal((await get(u.port, { path: `/?t=${u.token}`, headers: { Cookie: cookie } })).status, 302, 'a browser that pre-loads the link and then follows it still gets in');
  // the page script builds everything with textContent
  const js = (await get(u.port, { path: '/app.js', headers: { Cookie: cookie } })).body;
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|\.html\(/);
});

test('A3 the sign-in form (what the launcher file posts): the origin is checked, the token is one-time', async () => {
  const u = await fakeUi(); const form = (t) => `t=${t}`, h = { 'Content-Type': 'application/x-www-form-urlencoded' };
  assert.equal((await get(u.port, { method: 'POST', path: '/login', body: form(u.token), headers: { ...h, Origin: 'https://evil.example' } })).status, 403, 'a web page cannot post to it');
  assert.equal((await get(u.port, { method: 'POST', path: '/login', body: form('0'.repeat(64)), headers: { ...h, Origin: 'null' } })).status, 403, 'wrong token');
  const ok = await get(u.port, { method: 'POST', path: '/login', body: form(u.token), headers: { ...h, Origin: 'null' } });
  assert.equal(ok.status, 200); assert.match(ok.body, /http-equiv="refresh"/); assert.match(String(ok.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  assert.equal((await get(u.port, { method: 'POST', path: '/login', body: form(u.token), headers: { ...h, Origin: 'null' } })).status, 403, 'used once');
  assert.equal((await get(u.port, { path: `/?t=${u.token}` })).status, 403, 'and not through the other door either');
});

test('A4 DNS rebinding and cross-site requests are refused even with a valid session', async () => {
  const u = await fakeUi(), cookie = await signedIn(u);
  for (const host of ['evil.example:' + u.port, 'localhost:' + u.port, '127.0.0.1', '127.0.0.1:' + (u.port + 1), '[::1]:' + u.port]) {
    assert.equal((await get(u.port, { path: '/', headers: { Host: host, Cookie: cookie } })).status, 403, `Host: ${host}`);
    assert.equal((await get(u.port, { method: 'POST', path: '/api/status', body: '{}', headers: { Host: host, ...API(cookie, { Origin: `http://127.0.0.1:${u.port}` }) } })).status, 403, `API with Host: ${host}`);
  }
  const raw = await new Promise((resolve) => { const c = net.connect(u.port, '127.0.0.1'); let b = ''; c.on('data', (d) => { b += d; }); c.on('close', () => resolve(b)); c.write(`GET / HTTP/1.0\r\nCookie: ${cookie}\r\n\r\n`); });
  assert.match(raw, /^HTTP\/1\.1 403/, 'no Host header at all');
  const bad = async (extra, why) => { const r = await api(u, cookie, 'status', {}, extra); assert.ok(r.status === 403 || r.status === 415, `${why}: ${r.status}`); };
  await bad({ Origin: 'https://evil.example' }, 'another origin'); await bad({ Origin: 'null' }, 'a null origin'); await bad({ Origin: `http://127.0.0.1:${u.port + 1}` }, 'another port');
  await bad({ 'X-CR-UI': '0' }, 'no custom header'); await bad({ 'Sec-Fetch-Site': 'cross-site' }, 'cross-site'); await bad({ 'Sec-Fetch-Site': 'same-site' }, 'same-site (another port)');
  await bad({ 'Content-Type': 'text/plain' }, 'a "simple" content type');
  const noOrigin = await get(u.port, { method: 'POST', path: '/api/status', body: '{}', headers: { Cookie: cookie, 'X-CR-UI': '1', 'Content-Type': 'application/json' } }); assert.equal(noOrigin.status, 403, 'no Origin at all');
  assert.equal((await get(u.port, { path: '/', headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.notEqual((await get(u.port, { path: '/api/status', headers: { Cookie: cookie } })).status, 200, 'GET is not an API call');
  assert.deepEqual(u.calls, [], 'none of them reached the backend');
  assert.equal((await api(u, cookie, 'status', {}, { 'Sec-Fetch-Site': 'same-origin' })).status, 200, 'the page itself works');
});

test('A5 only the listed ops pass through: not publish / unpublish, not object-prototype names', async () => {
  const u = await fakeUi(), cookie = await signedIn(u);
  assert.deepEqual([...UI_OPS].sort(), ['available', 'config', 'disable', 'enable', 'inspect', 'install', 'read', 'remote', 'remove', 'status', 'trust', 'untrust']);
  for (const op of ['publish', 'unpublish', '_nope', 'constructor', '__proto__', 'hasOwnProperty', 'toString', 'Install', 'status/../publish', 'status%2f..%2fpublish', '', 'keygen', 'pack']) assert.ok([403, 404].includes((await api(u, cookie, op, { sha256: 'a'.repeat(64) })).status), op);
  assert.deepEqual(u.calls, []);
  for (const op of UI_OPS) { const r = await api(u, cookie, op, { id: 'x', n: 1 }); assert.equal(r.status, 200, op); assert.deepEqual(JSON.parse(r.body), { ok: true, op }); }
  assert.deepEqual(u.calls.map((c) => c[0]), UI_OPS); assert.deepEqual(u.calls[0][1], { id: 'x', n: 1 });
});

test('A6 bodies and errors: too large, not JSON, not an object; backend errors keep their status; a stack trace never leaves', async () => {
  const u = await fakeUi({ handler: (op) => { if (op === 'enable') throw Object.assign(new Error('nope, not that'), { status: 403 }); if (op === 'disable') throw new Error('boom at /secret/place'); return {}; } }), cookie = await signedIn(u);
  assert.equal((await get(u.port, { method: 'POST', path: '/api/config', body: 'x'.repeat(1100 * 1024), headers: API(cookie, { Origin: `http://127.0.0.1:${u.port}` }) })).status, 413);
  assert.equal((await get(u.port, { method: 'POST', path: '/api/config', body: '{not json', headers: API(cookie, { Origin: `http://127.0.0.1:${u.port}` }) })).status, 400);
  assert.equal((await api(u, cookie, 'config', [1, 2])).status, 400); assert.equal((await api(u, cookie, 'config', 'text')).status, 400);
  assert.deepEqual(u.calls, []);
  const a = await api(u, cookie, 'enable', { id: 'x' }); assert.equal(a.status, 403); assert.deepEqual(JSON.parse(a.body), { error: 'nope, not that' });
  const b = await api(u, cookie, 'disable', { id: 'x' }); assert.equal(b.status, 500); assert.deepEqual(JSON.parse(b.body), { error: 'failed: boom at /secret/place' }); assert.doesNotMatch(b.body, /\bat .*\.mjs|stack/i);
});

test('A7 Quit closes it for good; without use it closes itself', async () => {
  const u = await fakeUi(), cookie = await signedIn(u);
  assert.equal((await api(u, cookie, '_quit')).status, 200); await u.ui.closed;
  await assert.rejects(get(u.port, { path: '/' }), /ECONNREFUSED/);
  const idle = await fakeUi({ ui: { idleMs: 200 } }); await Promise.race([idle.ui.closed, new Promise((_, rej) => setTimeout(() => rej(new Error('did not close by itself')), 5000))]);
  assert.ok(idle.said.some((m) => /nobody used it/.test(m)));
});

test('A8 the launcher file: private, holds the token, is the only place it goes, and is gone once used', async () => {
  fs.rmSync(OPENED, { force: true });
  const said = [];
  const ui = await serveUi({ call: async () => ({}), open: true, say: (m) => said.push(m) }); cleanups.push(() => ui.close());
  for (let i = 0; i < 100 && !fs.existsSync(OPENED); i++) await new Promise((r) => setTimeout(r, 50));
  const o = JSON.parse(fs.readFileSync(OPENED, 'utf8')), token = ui.url.match(/\?t=([0-9a-f]{64})$/)[1];
  assert.equal(o.mode, 0o600, 'only the owner can read it'); assert.deepEqual(o.argv, [o.path], 'the browser is given a file path, never the token');
  assert.ok(o.path.startsWith(path.join(W, '.claude-remote')), 'in the private folder'); assert.ok(fs.existsSync(o.path));
  assert.ok(o.html.includes(`action="http://127.0.0.1:${ui.port}/login"`) && o.html.includes(`value="${token}"`) && /method="post"/.test(o.html));
  assert.ok(!said.join('\n').includes(token), 'the token is not printed in this mode'); assert.ok(said.join('\n').includes(`http://127.0.0.1:${ui.port}/`));
  const r = await get(ui.port, { method: 'POST', path: '/login', body: `t=${token}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null' } }); assert.equal(r.status, 200);
  assert.equal(fs.existsSync(o.path), false, 'deleted as soon as it was used');
  // and when nobody uses it, closing removes it
  const again = await serveUi({ call: async () => ({}), open: true, say: () => {} }); cleanups.push(() => again.close());
  for (let i = 0; i < 100 && JSON.parse(fs.readFileSync(OPENED, 'utf8')).path === o.path; i++) await new Promise((r) => setTimeout(r, 50));
  const o2 = JSON.parse(fs.readFileSync(OPENED, 'utf8')); assert.notEqual(o2.path, o.path); assert.ok(fs.existsSync(o2.path)); again.close(); await again.closed; assert.equal(fs.existsSync(o2.path), false);
});

// ------------------------------------------------------------------------------------------------ B. the real thing, in Chromium
let playwright = null; try { playwright = createRequire('/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright-core/')('playwright-core'); } catch {}
const pkg = (id, version, description, extra = {}) => ({ 'plugin.json': JSON.stringify({ id, version, api: 1, description, device: 'device.mjs' }), 'device.mjs': `// ${version}\nexport default () => ({ name: '${id}' });\n// </script><img src=x onerror="window.__xss=3">\n`, ...extra });
const wireOf = (f, key) => { const w = { files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) }; return key ? { ...w, ...B.signHash(B.decodeBundle(w).hash, key.privatePem) } : w; };
const XSS = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script> & <b>bold</b>';
const KEY = B.generateKeys(), FP = B.fingerprintOf(KEY.signer);
const STORE = new Map(), shaOf = (w) => B.decodeBundle(w).hash;
for (const w of [wireOf(pkg('hello', '1.0.0', XSS)), wireOf(pkg('hello', '2.0.0', 'the second one')), wireOf(pkg('signed', '1.0.0', 'signed by a key that is not trusted yet'), KEY)]) STORE.set(shaOf(w), w);
const SHA = { hello1: shaOf(wireOf(pkg('hello', '1.0.0', XSS))), hello2: shaOf(wireOf(pkg('hello', '2.0.0', 'the second one'))), signed: shaOf(wireOf(pkg('signed', '1.0.0', 'signed by a key that is not trusted yet'), KEY)) };
const loads = [], disposed = [];
const source = {
  async list() { return { packages: [...STORE.values()].map((w) => ({ ...B.summarize(B.decodeBundle(w)), signer: w.signer ? B.fingerprintOf(w.signer) : null, signature: w.signer ? 'valid' : 'none' })) }; },
  async fetch(sha) { const w = STORE.get(sha); if (!w) throw Object.assign(new Error('no such package'), { status: 404 }); return w; },
  async publish() { return {}; }, async unpublish() { return {}; },
};
const loader = { async load(x) { loads.push(x); return { dispose: () => disposed.push(x.id) }; } };
const manager = createPluginManager({ dir: path.join(W, 'plugins'), role: 'device', source, loader, builtins: { all: ['secrets', 'push'], loaded: () => ['secrets', 'push'] }, isStarted: () => true, log: () => {} });
const SOCK = path.join(W, 'p.sock');
const control = await serveControl({ sock: SOCK, handlers: controlHandlers(manager) }); cleanups.push(() => control.close());

function startCli(args, env = {}) {
  const child = spawn(process.execPath, [CLI, 'ui', ...args], { env: { ...process.env, CR_HOME: W, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { text: '', code: null }; child.stdout.on('data', (d) => { out.text += d; }); child.stderr.on('data', (d) => { out.text += d; }); child.on('exit', (c) => { out.code = c; });
  cleanups.push(() => child.kill());
  const exited = new Promise((r) => child.on('exit', r));
  return { child, out, exited };
}
const REAL = ['--socket', SOCK, '--dir', path.join(W, 'plugins')];
const until = async (f, ms = 8000) => { const t = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 40)); } };

test('B1 in Chromium: review, install exactly what was reviewed, start, configure, update, trust, remove; page text never becomes markup', { skip: !playwright && 'no Chromium here' }, async () => {
  const cli = startCli([...REAL, '--no-open']); const link = (await until(() => cli.out.text.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{64}/)))[0];
  const browser = await playwright.chromium.launch(); cleanups.push(() => browser.close());
  const page = await (await browser.newContext()).newPage(); const errors = []; page.on('pageerror', (e) => errors.push(e.message)); page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(link); await page.waitForSelector('h1');
  assert.equal(await page.textContent('h1'), 'Plugins on this computer'); assert.equal(page.url(), link.replace(/\?t=.*/, ''), 'the token is gone from the address bar');
  assert.equal(await page.evaluate(() => document.cookie), '', 'the session cookie is not readable by script');
  const shot = async (name) => { if (process.env.CR_TEST_SHOTS) { fs.mkdirSync(process.env.CR_TEST_SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.CR_TEST_SHOTS, name + '.png'), fullPage: true }); } };   // (CR_TEST_SHOTS=<dir> keeps pictures of the page)
  const sec = page.locator('section');
  const section = (title) => sec.filter({ has: page.locator('h2', { hasText: title }) });
  const banner = (re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector('.banner')?.textContent || ''), re.source, { timeout: 8000 });
  assert.match(await section('Built in').textContent(), /secrets[\s\S]*on[\s\S]*push/); assert.match(await section('Remote plugins').textContent(), /OFF/); assert.equal(await section('Offered by the store').count(), 0, 'no store listing while remote is off');

  // remote on -> the store is listed; the hostile description is shown as text
  await section('Remote plugins').getByRole('button', { name: 'Turn on' }).click(); await banner(/Remote plugins are on/);
  const offered = section('Offered by the store'); await offered.waitFor(); await shot('ui-1-offered');
  const text = await offered.textContent(); assert.ok(text.includes(XSS), 'the description is shown literally: ' + text.slice(0, 200));
  assert.equal(await page.evaluate(() => window.__xss), undefined); assert.equal(await page.locator('img').count(), 0); assert.equal(await page.locator('main b').count(), 0, 'no markup from the description');

  // review hello 1.0.0: hash, files, the source as text; install needs the acknowledgement (it is unsigned)
  await offered.locator('li.plugin', { hasText: /^\s*hello\s*1\.0\.0/ }).getByRole('button', { name: 'Review' }).click();
  const review = page.locator('section.review'); await review.locator('code.hash').waitFor(); assert.equal(await review.locator('code.hash').textContent(), SHA.hello1);
  assert.match(await review.textContent(), /unsigned/); const view = (f) => review.locator('li.row', { hasText: f }).getByRole('button', { name: /^View/ });
  await view('plugin.json').click(); await page.waitForSelector('pre.source'); assert.ok((await page.textContent('pre.source')).includes(JSON.stringify(XSS).slice(1, -1)), 'the manifest, with the hostile description, is shown as text');
  await view('device.mjs').click(); await page.waitForFunction(() => /export default/.test(document.querySelector('pre.source')?.textContent || ''));
  assert.match(await page.textContent('pre.source'), /<\/script><img src=x onerror="window\.__xss=3">/); assert.equal(await page.evaluate(() => window.__xss), undefined); assert.equal(await page.locator('img').count(), 0);
  await shot('ui-2-review'); const install = review.getByRole('button', { name: /Install exactly this package/ }); assert.equal(await install.isDisabled(), true, 'not without the acknowledgement');
  await review.getByText(/It is not signed, and I want to install it anyway/).click(); await page.waitForFunction(() => !document.querySelector('section.review button.primary').disabled);
  await review.getByRole('button', { name: /Install exactly this package/ }).click(); await banner(/Installed hello 1\.0\.0\. It is not running yet/);
  let st = await manager.status(); assert.deepEqual(st.plugins.map((p) => [p.id, p.version, p.sha256, p.enabled, p.loaded]), [['hello', '1.0.0', SHA.hello1, false, false]]); assert.equal(loads.length, 0, 'installing did not start it');

  // start it, give it settings (it restarts with them)
  const installed = section('Installed from the store');
  await installed.getByRole('button', { name: 'Start' }).click(); await banner(/hello is running/); assert.equal(loads.length, 1);
  await installed.getByRole('button', { name: 'Settings' }).click(); await installed.locator('textarea').fill('{"greeting":"hi"}'); await installed.getByRole('button', { name: 'Save settings' }).click(); await banner(/settings saved/);
  assert.equal(loads.length, 2); assert.deepEqual(loads[1].config, { greeting: 'hi' });
  await installed.getByRole('button', { name: 'Settings' }).click(); await installed.locator('textarea').fill('{nope'); await installed.getByRole('button', { name: 'Save settings' }).click(); await banner(/not valid JSON/);

  // the update: a newer package is offered next to the installed one and is reviewed like any other
  await installed.getByRole('button', { name: 'Review 2.0.0' }).click(); await review.locator('code.hash').waitFor(); assert.equal(await review.locator('code.hash').textContent(), SHA.hello2);
  assert.match(await review.textContent(), /Installed now: 1\.0\.0\. Changes: .*changed/);
  await review.getByText(/It is not signed/).click(); await page.waitForFunction(() => !document.querySelector('section.review button.primary').disabled);
  await review.getByRole('button', { name: /Install exactly this package/ }).click(); await banner(/Updated hello 2\.0\.0 and it is running/);
  await shot('ui-3-installed'); assert.equal(await installed.getByRole('button', { name: /^Review / }).count(), 0, 'an older version is not offered as an update'); assert.equal(await section('Offered by the store').locator('li.plugin', { hasText: /^\s*hello\s*1\.0\.0/ }).getByRole('button', { name: 'Review' }).count(), 1, 'but can still be reviewed from the store list');
  st = await manager.status(); assert.equal(st.plugins[0].sha256, SHA.hello2); assert.equal(loads.at(-1).config.greeting, 'hi', 'settings survive an update');

  // trust: a signed package from a key nobody trusted yet; trusting its key removes the acknowledgement
  await section('Offered by the store').locator('li.plugin', { hasText: /^\s*signed\s*1\.0\.0/ }).getByRole('button', { name: 'Review' }).click(); await review.locator('code.hash').waitFor();
  assert.match(await review.textContent(), /not trusted/); await review.getByRole('button', { name: 'Trust this key' }).click(); await banner(/Key trusted/);
  await review.locator('code.hash').waitFor(); assert.equal(await review.getByText(/I want to install it anyway/).count(), 0, 'signed by a trusted key: no acknowledgement'); assert.equal((await manager.status()).trusted[0].fingerprint, FP);
  await review.getByRole('button', { name: /Install exactly this package/ }).click(); await banner(/Installed signed 1\.0\.0/);
  assert.match(await section('Trusted signing keys').textContent(), new RegExp(FP));

  // remove (two steps), untrust
  await installed.locator('li.plugin', { hasText: /^\s*signed\s*1\.0\.0/ }).getByRole('button', { name: 'Remove' }).click(); await installed.getByRole('button', { name: 'Yes, remove' }).click(); await banner(/signed was removed/);
  assert.deepEqual((await manager.status()).plugins.map((p) => p.id), ['hello']);
  await section('Trusted signing keys').getByRole('button', { name: 'Stop trusting' }).click(); await banner(/No longer trusted/); assert.deepEqual((await manager.status()).trusted, []);

  // what the page itself cannot do: publish, or anything without its own headers
  const probe = await page.evaluate(async () => {
    const post = (op, headers) => fetch('/api/' + op, { method: 'POST', headers, body: '{}' }).then((r) => r.status);
    return { publish: await post('publish', { 'Content-Type': 'application/json', 'X-CR-UI': '1' }), noHeader: await post('status', { 'Content-Type': 'application/json' }), ok: await post('status', { 'Content-Type': 'application/json', 'X-CR-UI': '1' }) };
  });
  assert.deepEqual(probe, { publish: 404, noHeader: 403, ok: 200 });
  assert.deepEqual(errors.filter((e) => !/404|403/.test(e)), [], 'no script errors');
  assert.equal(await page.evaluate(() => window.__xss), undefined);

  // quit
  await page.getByRole('button', { name: 'Quit' }).click(); await page.waitForFunction(() => /is closed/.test(document.body.textContent)); await Promise.race([cli.exited, new Promise((_, rej) => setTimeout(() => rej(new Error('the command did not exit after Quit')), 8000))]); assert.equal(cli.out.code, 0);
  await manager.remove({ id: 'hello', purge: true }); await manager.remote({ on: false });
});

test('B2 in Chromium: the browser signs in through the launcher file, with no token in any address', { skip: !playwright && 'no Chromium here' }, async () => {
  fs.rmSync(OPENED, { force: true });
  const cli = startCli(REAL); await until(() => fs.existsSync(OPENED)); const o = JSON.parse(fs.readFileSync(OPENED, 'utf8'));
  assert.ok(!/t=[0-9a-f]{64}/.test(cli.out.text), 'the terminal never shows the token in this mode'); assert.equal(o.mode, 0o600);
  const browser = await playwright.chromium.launch(); cleanups.push(() => browser.close());
  const ctx = await browser.newContext(), page = await ctx.newPage(); const urls = []; page.on('framenavigated', (f) => { if (f === page.mainFrame()) urls.push(f.url()); });
  await page.goto('file://' + o.path); await page.waitForSelector('h1', { timeout: 10000 });
  assert.equal(await page.textContent('h1'), 'Plugins on this computer'); assert.ok(urls.at(-1).match(/^http:\/\/127\.0\.0\.1:\d+\/$/), urls.join(' > ')); assert.ok(urls.every((u) => !/[?&]t=|[0-9a-f]{64}/.test(u.replace(/^file:.*/, ''))), urls.join(' > '));
  assert.equal(fs.existsSync(o.path), false, 'the launcher file is gone'); assert.equal(await page.evaluate(() => document.cookie), '');
  const c = (await ctx.cookies()).find((k) => k.name === 'crp'); assert.ok(c && c.httpOnly && c.sameSite === 'Strict', JSON.stringify(c));
  // a second browser that reads the same file's contents (which is gone) or reuses the link gets nothing
  const other = await (await browser.newContext()).newPage(); await other.goto(urls.at(-1)); assert.match(await other.textContent('body'), /one-time link/);
  await page.getByRole('button', { name: 'Quit' }).click(); await Promise.race([cli.exited, new Promise((_, rej) => setTimeout(() => rej(new Error('no exit')), 8000))]);
});

test('B3 the page works when the device process is not running: local things work, the rest says why', async () => {
  const cli = startCli(['--no-open', '--socket', path.join(W, 'nobody-here.sock'), '--dir', path.join(W, 'offline')]); const m = (await until(() => cli.out.text.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]{64})/)));
  const port = Number(m[1]), cookie = cookieFrom(await get(port, { path: `/?t=${m[2]}` })), call = (op, params = {}) => get(port, { method: 'POST', path: `/api/${op}`, body: JSON.stringify(params), headers: API(cookie, { Origin: `http://127.0.0.1:${port}` }) });
  const s = await call('status'); assert.equal(s.status, 200); assert.equal(JSON.parse(s.body).role, 'device');
  assert.equal((await call('remote', { on: true })).status, 200);
  const a = await call('available'); assert.equal(a.status, 503); assert.match(JSON.parse(a.body).error, /not running/);
  assert.equal((await call('status')).status, 200, 'the page is still alive after a failed call');
  await call('_quit'); await Promise.race([cli.exited, new Promise((_, rej) => setTimeout(() => rej(new Error('no exit')), 8000))]);
});

test('B4 --port chooses the port (so an ssh forward with the same port number works); a bad port is refused', async () => {
  const free = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const offline = ['--socket', path.join(W, 'nobody-here.sock'), '--dir', path.join(W, 'offline2')];
  const cli = startCli(['--no-open', '--port', String(free), ...offline]); const m = await until(() => cli.out.text.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]{64})/));
  assert.equal(Number(m[1]), free);
  const r = await get(free, { path: `/?t=${m[2]}` }); assert.equal(r.status, 302);
  assert.equal((await get(free, { method: 'POST', path: '/api/status', body: '{}', headers: API(cookieFrom(r), { Origin: `http://127.0.0.1:${free}` }) })).status, 200, 'Host 127.0.0.1:<that port> is the one it accepts');
  await get(free, { method: 'POST', path: '/api/_quit', body: '{}', headers: API(cookieFrom(r), { Origin: `http://127.0.0.1:${free}` }) }); await cli.exited;
  for (const bad of ['abc', '70000', '-1']) { const b = startCli(['--no-open', '--port', bad, ...offline]); await b.exited; assert.notEqual(b.out.code, 0, bad); assert.match(b.out.text, /--port must be a port number/, bad); }
});
