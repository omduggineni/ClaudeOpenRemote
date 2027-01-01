#!/usr/bin/env node
// The PWA on the kernel, in Chromium, against a running test bridge (node test/browser-server.mjs): plugins load into scopes and can be
// added / removed at run time, safe mode, a broken plugin, a broken shell, and the service worker's offline file list.
//   node test/browser-kernel.mjs https://127.0.0.1:7996
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire('/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright-core/');
const { chromium } = require('playwright-core');
const base = process.argv[2] || 'https://127.0.0.1:7996', WEB = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'web');
const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
let n = 0; const ok = (m) => console.log(`ok ${++n} - ${m}`);

async function open(query = '', { route, boots } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  await ctx.addInitScript((b) => { localStorage.token = 'test'; if (b != null) localStorage.bootTries = String(b); }, boots ?? null);
  const page = await ctx.newPage(); const errors = []; page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  if (route) await route(page);
  await page.goto(base + '/' + query); return { page, errors, ctx };
}
const home = async (page) => { await page.waitForSelector('.sess', { timeout: 15000 }); await page.click('.sess'); await page.waitForSelector('textarea'); await page.waitForTimeout(300); };
const bar = (page) => page.$$eval('#slashbar button', (b) => b.map((x) => x.textContent));
const plugins = (page) => page.evaluate(() => window.pinwheel.inject('plugins'));

// 1. normal boot: every plugin loaded, no errors
{ const { page, errors, ctx } = await open(); await home(page);
  assert.deepEqual(await plugins(page), ['solid-ui', 'builtin-commands', 'extensions', 'slash-bar', 'extensions-menu']); assert.deepEqual(errors, []); ok('all plugins load in their scopes, no errors');
  assert.equal(await page.evaluate(() => localStorage.bootTries), undefined); ok('the boot counter is cleared once the first screen is up');

  // 2. a plugin added at run time: a client command + it shows in the slash bar and runs
  await page.evaluate(() => { window.__p = window.pinwheel.plugin((ctx) => { ctx.add('commands', 'hello', { description: 'say hi', run: (arg, { note }) => note('hi ' + arg) }); }); });
  await page.fill('textarea', '/hel'); await page.waitForTimeout(200); assert.deepEqual(await bar(page), ['/hello']); ok('a command added at run time appears in the slash bar');
  await page.fill('textarea', '/hello om'); await page.click('#send'); await page.waitForFunction(() => document.querySelector('.msgs')?.innerText.includes('hi om')); ok('and runs in the client (no round trip to the agent)');
  // 3. disposing it removes it
  await page.evaluate(() => window.__p.dispose()); await page.fill('textarea', '/hel'); await page.waitForTimeout(200);
  assert.ok(!(await bar(page)).includes('/hello')); ok('disposing the plugin removes the command again');

  // 4. switching a UI plugin off live: the 🧩 button goes away, the slash bar keeps working
  assert.ok(await page.$('#exts')); await page.evaluate(() => window.pinwheel.inject('pluginHandles').get('extensions-menu').dispose());
  await page.waitForTimeout(150); assert.ok(!(await page.$('#exts')) && !(await page.$('.xmenu'))); ok('unloading extensions-menu removes the button from the live screen');
  await page.fill('textarea', '/'); await page.waitForTimeout(200); assert.ok((await bar(page)).length > 5); ok('the slash bar is unaffected');
  await page.evaluate(() => window.pinwheel.inject('pluginHandles').get('slash-bar').dispose()); await page.waitForTimeout(150);
  assert.deepEqual(await bar(page), []); ok('unloading slash-bar empties its slot');
  await ctx.close(); }

// 5. safe mode: only the essential plugin; the classic app still works, including client commands and the approval flow
{ const { page, errors, ctx } = await open('?safe=1'); await home(page);
  assert.deepEqual(await plugins(page), ['builtin-commands']); assert.ok(await page.$('.safe-banner')); assert.ok(!(await page.$('#exts')));
  await page.fill('textarea', '/'); await page.waitForTimeout(200); assert.deepEqual(await bar(page), []); ok('safe mode: only the essential plugin, no slash bar or 🧩, banner shown');
  await page.fill('textarea', '/model'); await page.click('#send'); await page.waitForFunction(() => /\/model/.test(document.querySelector('.msgs')?.innerText || '')); ok('safe mode: /model still works (essential plugin)');
  await page.fill('textarea', 'perm please'); await page.click('#send'); await page.waitForSelector('.perm .allow'); await page.click('.perm .allow');
  await page.waitForFunction(() => document.body.innerText.includes('listed')); ok('safe mode: a full chat with an approval works'); assert.deepEqual(errors, []); await ctx.close(); }

// 6. three boots that never reached the first screen switch to safe mode by themselves
{ const { page, ctx } = await open('', { boots: 3 }); await home(page); assert.deepEqual(await plugins(page), ['builtin-commands']); ok('3 failed boots in a row: safe mode automatically'); await ctx.close(); }

// 7. a plugin that fails to load is skipped; everything else works
{ const { page, errors, ctx } = await open('', { route: (p) => p.route('**/plugins/slash-bar.mjs', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'export default (ctx) => { throw new Error("broken on purpose"); };' })) });
  await home(page); assert.deepEqual(await plugins(page), ['solid-ui', 'builtin-commands', 'extensions', 'extensions-menu']);
  assert.ok(errors.some((e) => /slash-bar failed to load/.test(e) || /broken on purpose/.test(e))); assert.ok(await page.$('#exts'));
  await page.fill('textarea', 'perm please'); await page.click('#send'); await page.waitForSelector('.perm .allow'); await page.click('.perm .allow'); await page.waitForFunction(() => document.body.innerText.includes('listed'));
  ok('a broken plugin is skipped and logged; the rest of the app works'); await ctx.close(); }

// 8. Solid itself cannot load: the app still runs without the Solid plugins
{ const { page, ctx } = await open('', { route: (p) => p.route('**/vendor/solid.js', (r) => r.fulfill({ status: 404, body: 'no' })) });
  await home(page); const got = await plugins(page); assert.ok(got.includes('builtin-commands') && !got.includes('solid-ui') && !got.includes('slash-bar'), got.join());
  await page.fill('textarea', '/model'); await page.click('#send'); await page.waitForFunction(() => /\/model/.test(document.querySelector('.msgs')?.innerText || '')); ok('without Solid the classic app and client commands still work'); await ctx.close(); }

// 9. the shell itself is broken: a recovery screen, not a blank page
{ const { page, ctx } = await open('', { route: (p) => p.route('**/app.js', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'throw new Error("shell broke");' })) });
  await page.waitForSelector('#reset'); assert.ok(await page.$('#safe')); assert.match(await page.innerText('#app'), /could not start/); ok('a broken shell shows the recovery screen (safe mode / reset cache)'); await ctx.close(); }

// 10. the phone workflow: a run is waiting for approval, the browser goes away, a NEW browser opens that chat from the notification's link
// (/#open=<json>, what sw.js opens when no window is left) and approves.
{ const a = await open(''); await a.page.waitForSelector('.sess'); await a.page.fill('#prompt', 'perm please'); await a.page.click('#send');
  await a.page.waitForSelector('.perm .allow');
  const runs = await (await a.page.request.get(base + '/api/runs', { headers: { authorization: 'Bearer test' } })).json(); assert.equal(runs.length, 1, 'one live run'); await a.ctx.close(); // gone without answering: the run must wait
  // (a real claude writes the session's transcript as soon as the run starts; the fake one does not, so put one where the bridge looks)
  const proj = path.join(WEB, '..', 'test', '.work', 'home', '.claude', 'projects', '-run'); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, runs[0].sessionId + '.jsonl'), JSON.stringify({ type: 'user', cwd: runs[0].cwd, message: { content: 'perm please' } }) + '\n');
  const link = '#open=' + encodeURIComponent(JSON.stringify({ sessionId: runs[0].sessionId, cwd: runs[0].cwd })), b = await open(link);
  await b.page.waitForSelector('.perm .allow', { timeout: 15000 }); assert.ok(await b.page.$('#exts'), 'the chat header has its 🧩 button');
  await b.page.click('.perm .allow'); await b.page.waitForSelector('.perm .allow', { state: 'detached' });
  // (the approval must reach the agent: its run finishes. What the re-attached chat prints afterwards is the same as before the kernel: not asserted)
  for (let i = 0; i < 50; i++) { const r = await (await b.page.request.get(base + '/api/runs', { headers: { authorization: 'Bearer test' } })).json(); if (!r.length) break; await b.page.waitForTimeout(200); }
  assert.equal((await (await b.page.request.get(base + '/api/runs', { headers: { authorization: 'Bearer test' } })).json()).length, 0, 'the run finished after the approval');
  assert.deepEqual(b.errors, []); ok('a new browser opening the notification link: the waiting approval and the 🧩 button are there, approving finishes the run'); await b.ctx.close(); }

// 11. the service worker's offline list only names files that exist, and covers every module the boot needs
{ const sw = fs.readFileSync(path.join(WEB, 'sw.js'), 'utf8'), list = JSON.parse(sw.match(/const SHELL = (\[[^\]]*\])/)[1].replace(/'/g, '"'));
  for (const f of list) if (f !== '/') assert.ok(fs.existsSync(path.join(WEB, f)), `sw.js lists ${f} but it does not exist`);
  const need = ['/boot.mjs', '/kernel.mjs', '/app.js', '/rpc.mjs', '/plugins/index.mjs', ...fs.readdirSync(path.join(WEB, 'plugins')).map((f) => '/plugins/' + f), ...fs.readdirSync(path.join(WEB, 'vendor')).filter((f) => f.endsWith('.js')).map((f) => '/vendor/' + f), ...fs.readdirSync(path.join(WEB, 'ext')).map((f) => '/ext/' + f)];
  for (const f of new Set(need)) assert.ok(list.includes(f), `sw.js does not cache ${f}`); ok('sw.js: every listed file exists and every boot module is listed'); }

await browser.close(); console.log(`all ${n} passed`);
