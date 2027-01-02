#!/usr/bin/env node
// Plugins installed on the coordinator, in the real PWA (Chromium): a package's web part is delivered to the page and loaded, the Settings page lists every plugin of
// every side with one switch each, switching turns the parts off live (page, computer, coordinator), and the coordinator's choice is the same for every phone.
// Starts its own standalone bridge (port 7997).   node test/browser-plugins.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fixtures, server, CERT, KEY, WORK, BRIDGE } from './lib.mjs';
const require = createRequire('/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright-core/');
const { chromium } = require('playwright-core');

const fx = fixtures();
const STORE = path.join(WORK, 'store-bpl'), DATA = path.join(WORK, 'data-bpl'); fs.mkdirSync(STORE, { recursive: true });
const HELLO = (ver, web) => ({
  'plugin.json': JSON.stringify({ id: 'hello', version: ver, api: 1, description: 'says hello everywhere', coordinator: 'c.mjs', device: 'd.mjs', web: 'w.mjs' }),
  'c.mjs': `export default () => ({ name: 'hello', ops: { 'hello.ping': async () => ({ status: 200, body: { v: '${ver}' } }) } });\n`,
  'd.mjs': `export default () => ({ name: 'hello', ops: { hello: async () => ({ status: 200, body: { v: '${ver}' } }) } });\n`,
  'w.mjs': web ?? `export default (ctx) => { ctx.add('commands', 'hello-web', { description: 'hello from the page ${ver}', run(arg, { note }) { note('page ${ver}'); } }); };\n`,
});
const put = (f, name) => { const d = path.join(STORE, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); for (const [k, v] of Object.entries(f)) fs.writeFileSync(path.join(d, k), v); };
put(HELLO('1.0.0'), 'hello');
const cli = (...args) => { const r = spawnSync(process.execPath, [path.join(BRIDGE, 'plugins-cli.mjs'), '--data-dir', DATA, ...args], { env: { ...process.env, CR_HOME: path.join(WORK, 'cr-b-pl'), CR_STORE_DIR: STORE }, encoding: 'utf8' }); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };

const srv = server('server.mjs', 'b-pl', 7997, fx, { CR_TLS_CERT: CERT, CR_TLS_KEY: KEY, CR_DATA_DIR: DATA, CR_STORE_DIR: STORE, CR_PLUGINS: 'attachments,secrets,push' });
await srv.start(); const base = srv.base;
const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
let n = 0; const ok = (m) => console.log(`ok ${++n} - ${m}`);
async function open(query = '') {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  await ctx.addInitScript(() => { localStorage.token = 'test'; });
  const page = await ctx.newPage(); const errors = []; page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(base + '/' + query); await page.waitForSelector('.sess', { timeout: 15000 }); return { page, errors, ctx };
}
const loaded = (page) => page.evaluate(() => window.pinwheel.inject('plugins'));
const op = (page, name, params = {}) => page.evaluate(([o, p]) => window.pinwheel.inject('host').call(o, p, '').then((r) => ({ status: r.status, body: r.body })), [name, params]);
const settings = async (page) => { await page.click('#settings'); await page.waitForSelector('.settings'); await page.waitForFunction(() => !document.querySelector('#set-coord'), null, { timeout: 5000 }); await page.waitForTimeout(300); };
const sw = (page, id) => page.$(`.prow[data-plugin="${id}"] button.switch`);
const on = async (page, id) => (await (await sw(page, id)).getAttribute('aria-checked')) === 'true';
const flip = async (page, id) => { await (await sw(page, id)).click(); await page.waitForTimeout(700); };
const text = (page, id) => page.innerText(`.prow[data-plugin="${id}"]`);
const until = async (fn, what, ms = 8000) => { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out: ' + what); await new Promise((r) => setTimeout(r, 100)); } };

// 1. nothing installed: the page lists its own plugins and the computers' / the coordinator's, each once
{ const { page, errors, ctx } = await open(); await settings(page);
  const rows = await page.$$eval('.prow', (r) => r.map((x) => x.dataset.plugin));
  for (const id of ['secrets', 'push', 'attachments', 'push-key', 'vault', 'voice', 'markdown']) assert.equal(rows.filter((x) => x === id).length, 1, id + ' is one row');
  assert.ok(!rows.includes('hello')); assert.equal(new Set(rows).size, rows.length, 'no row twice');
  assert.match(await text(page, 'secrets'), /app \+ computer/i); assert.match(await text(page, 'vault'), /coordinator/i); assert.match(await text(page, 'voice'), /\bapp\b/i);
  for (const id of ['push-key', 'vault', 'secrets', 'push', 'attachments']) { assert.equal(await on(page, id), true, id); assert.equal(await (await sw(page, id)).isDisabled(), false, id + ' can be switched'); }
  ok('Settings lists the app\'s, the computers\' and the coordinator\'s plugins, one row and one switch each'); assert.deepEqual(errors, []); await ctx.close(); }

// 2. the operator installs a package on the coordinator: its web part reaches the page (Settings asks), its device part runs on the computer, its coordinator part on the coordinator
{ const { page, errors, ctx } = await open(); cli('install', 'hello');
  await settings(page); await page.waitForSelector('.prow[data-plugin="hello"]');
  assert.equal(await on(page, 'hello'), true); assert.match(await text(page, 'hello'), /app \+ computer \+ coordinator/i); assert.match(await text(page, 'hello'), /v1\.0\.0/i); assert.match(await text(page, 'hello'), /\bOn\b/);
  assert.ok((await loaded(page)).includes('hello'), 'its web part was fetched over the socket and loaded');
  assert.equal(await page.evaluate(() => window.pinwheel.registry('commands').has('hello-web')), true, 'and it registered its command');
  assert.equal((await op(page, 'hello')).body.v, '1.0.0', 'the computer runs its device part'); assert.equal((await op(page, 'hello.ping')).body.v, '1.0.0', 'the coordinator its coordinator part');
  if (process.env.SHOTS) { await page.setViewportSize({ width: 390, height: 1900 }); await page.waitForTimeout(300); await page.screenshot({ path: path.join(process.env.SHOTS, 'settings.png') }); await page.setViewportSize({ width: 390, height: 844 }); }
  ok('an installed package shows up in Settings and all three parts run');

  // the switch: off -> every part stops, live
  await flip(page, 'hello'); assert.equal(await on(page, 'hello'), false);
  assert.ok(!(await loaded(page)).includes('hello')); assert.equal(await page.evaluate(() => window.pinwheel.registry('commands').has('hello-web')), false);
  await until(async () => (await op(page, 'hello')).status === 404, 'the computer to stop it'); assert.equal((await op(page, 'hello.ping')).status, 404);
  assert.match(await text(page, 'hello'), /\bOff\b/); ok('switching it off stops its page part, its computer part and its coordinator part');
  // a second phone sees the coordinator's choice, not its own
  { const b = await open(); await settings(b.page); assert.equal(await on(b.page, 'hello'), false, 'the coordinator\'s state'); assert.ok(!(await loaded(b.page)).includes('hello')); await b.ctx.close(); }
  await flip(page, 'hello'); assert.equal(await on(page, 'hello'), true); assert.ok((await loaded(page)).includes('hello'));
  await until(async () => (await op(page, 'hello')).status === 200, 'the computer to start it again'); assert.equal((await op(page, 'hello.ping')).status, 200);
  ok('switching it back on starts all three; another phone sees the same state'); assert.deepEqual(errors, []); await ctx.close(); }

// 3. one switch for a plugin that is on the computer AND in the app (secrets): both halves go
{ const { page, errors, ctx } = await open(); await settings(page);
  assert.equal((await op(page, 'info')).body.secrets, true); assert.ok((await loaded(page)).includes('secrets'));
  await flip(page, 'secrets'); assert.equal(await on(page, 'secrets'), false);
  assert.ok(!(await loaded(page)).includes('secrets'), 'the app half'); await until(async () => (await op(page, 'info')).body.secrets === undefined, 'the computer half to stop');
  assert.equal(await page.evaluate(() => window.pinwheel.registry('extensions').has('secrets')), false);
  // another phone sees the coordinator's choice for BOTH halves (not its own localStorage), and switching it back on there is seen here after a reload
  { const b = await open(); await settings(b.page); assert.equal(await on(b.page, 'secrets'), false); assert.match(await text(b.page, 'secrets'), /\bOff\b/, 'the row says Off, not "On" with the switch off');
    assert.ok(!(await loaded(b.page)).includes('secrets'), 'the app half is not loaded on the other phone either'); assert.equal(await b.page.evaluate(() => window.pinwheel.registry('extensions').has('secrets')), false);
    assert.equal(await b.page.evaluate(() => localStorage['plugins.off'] ?? null), null, 'and nothing was written to this browser\'s own list');
    await flip(b.page, 'secrets'); assert.equal(await on(b.page, 'secrets'), true); assert.ok((await loaded(b.page)).includes('secrets')); assert.match(await text(b.page, 'secrets'), /\bOn\b/);
    await b.ctx.close(); }
  await page.reload(); await page.waitForSelector('.sess'); await until(async () => (await loaded(page)).includes('secrets'), 'the first phone to follow the coordinator after a reload'); await until(async () => (await op(page, 'info')).body.secrets === true, 'the computer half to start');
  assert.equal(await page.evaluate(() => localStorage['plugins.off'] ?? null), null); await settings(page); assert.equal(await on(page, 'secrets'), true);
  // the coordinator's own built-ins
  await flip(page, 'vault'); assert.equal(await on(page, 'vault'), false); assert.match(await text(page, 'vault'), /\bOff\b/); await flip(page, 'vault'); assert.equal(await on(page, 'vault'), true);
  await flip(page, 'push-key'); assert.equal(await on(page, 'push-key'), false); await flip(page, 'push-key'); assert.equal(await on(page, 'push-key'), true);
  await flip(page, 'attachments'); assert.ok(!(await loaded(page)).includes('attachments')); await until(async () => (await op(page, 'info')).body.attachments === undefined, 'attachments off on the computer'); await flip(page, 'attachments'); assert.ok((await loaded(page)).includes('attachments'));
  ok('one switch for a plugin with an app half and a computer half turns both off and on; the coordinator\'s built-ins switch too'); assert.deepEqual(errors, []); await ctx.close(); }

// 4. an update installed by the operator replaces the page's copy; a web part that throws is reported in its row and breaks nothing; safe mode loads none of it
{ const { page, errors, ctx } = await open(); await settings(page); await page.waitForSelector('.prow[data-plugin="hello"]');
  put(HELLO('1.1.0'), 'hello'); cli('install', 'hello'); await page.click('#set-back'); await settings(page);
  await until(async () => /v1\.1\.0/i.test(await text(page, 'hello')), 'the new version in the row');
  assert.equal(await page.evaluate(() => window.pinwheel.registry('commands').get('hello-web')?.description), 'hello from the page 1.1.0', 'the page runs the new code'); ok('an update replaces the code the page runs');
  put(HELLO('1.2.0', 'export default () => { throw new Error("web part broke"); };\n'), 'hello'); cli('install', 'hello'); await page.click('#set-back'); await settings(page);
  await until(async () => /Failed to load/.test(await text(page, 'hello')), 'the failure in the row'); assert.match(await text(page, 'hello'), /web part broke/);
  assert.ok((await loaded(page)).includes('screen-home') && !(await loaded(page)).includes('hello'), 'the rest is fine');
  assert.ok(errors.some((e) => /web part broke/.test(e)), 'and it was logged'); ok('a web part that fails is reported in Settings and does not break the app');
  await ctx.close();
  const s = await open('?safe=1'); assert.ok(!(await loaded(s.page)).includes('hello')); assert.ok(!(await s.page.$('#settings'))); ok('safe mode loads no installed plugin'); await s.ctx.close(); }

// 5. removed by the operator: the page drops it the next time it asks
{ const { page, ctx } = await open(); await settings(page); cli('remove', 'hello'); await page.click('#set-back'); await settings(page);
  await until(async () => !(await page.$('.prow[data-plugin="hello"]')), 'the row to go'); assert.ok(!(await loaded(page)).includes('hello')); await until(async () => (await op(page, 'hello')).status === 404, 'the device part to go');
  ok('removing it on the coordinator removes it from the page and the computer'); await ctx.close(); }

await browser.close(); await srv.stop(); console.log(`all ${n} passed`); process.exit(0);
