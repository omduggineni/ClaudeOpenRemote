#!/usr/bin/env node
// Every screen is a plugin: with none loaded the page is empty, and the sign-in / home / chat screens, the message box, markdown, code blocks,
// the model button and voice each come and go with their own plugin (live, from Settings' plugin manager).
//   node test/browser-screens.mjs https://127.0.0.1:7996   (against node test/browser-server.mjs)
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { WORK } from './lib.mjs';
const require = createRequire('/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright-core/');
const { chromium } = require('playwright-core');
const base = process.argv[2] || 'https://127.0.0.1:7996';
let n = 0; const ok = (m) => console.log(`ok ${++n} - ${m}`);
const files = path.join(WORK, 'files'), proj = path.join(WORK, 'home', '.claude', 'projects', '-scrproj'), SID = '5a5a5a5a-0000-4000-8000-0000000000b1';
fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, SID + '.jsonl'), [JSON.stringify({ type: 'user', cwd: files, message: { content: 'screens please' } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Some **bold** words\n\n```js\nconst x = 1;\n```\n\n- one\n- two' }] } })].join('\n') + '\n');
const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
// `list`: the PLUGINS of the app (names from the real list), or null = all of them
const ENTRIES = { 'solid-ui': {}, markdown: {}, 'code-blocks': { deps: ['markdown'] }, composer: {}, options: { deps: ['solid-ui', 'composer'] }, voice: { deps: ['solid-ui', 'composer'] },
  'screen-setup': {}, 'screen-home': {}, 'screen-chat': {}, 'builtin-commands': {} };
const only = (names) => `export const PLUGINS = [${names.map((nm) => `{ name: '${nm}', deps: ${JSON.stringify(ENTRIES[nm].deps || [])}, load: () => import('/plugins/${nm}.mjs') }`).join(',')}];`;
async function open({ token = true, list = null, query = '' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  await ctx.addInitScript((t) => { if (t) localStorage.token = 'test'; }, token);
  const page = await ctx.newPage(); const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  if (list) await page.route('**/plugins/index.mjs', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: only(list) }));
  await page.goto(base + '/' + query); return { page, errors, ctx };
}
const text = (page) => page.evaluate(() => document.getElementById('app').innerHTML.trim());
const flip = (page, name, on) => page.evaluate(([nm, o]) => window.pinwheel.inject('plugins-manager')[o ? 'enable' : 'disable'](nm), [name, on]);

// 1. no plugins at all: nothing is drawn (not even a sign-in box), and nothing breaks
{ const { page, errors, ctx } = await open({ list: [] }); await page.waitForTimeout(1500);
  assert.equal(await text(page), ''); assert.deepEqual(errors, []); ok('with no plugin the page is empty');
  await ctx.close(); }
{ const { page, errors, ctx } = await open({ list: [], token: false }); await page.waitForTimeout(1000); assert.equal(await text(page), ''); assert.deepEqual(errors, []); ok('... also when signed out'); await ctx.close(); }

// 2. each screen alone
{ const { page, errors, ctx } = await open({ list: ['screen-setup'], token: false }); await page.waitForSelector('.setup #tok'); assert.deepEqual(errors.filter((e) => !/404/.test(e)), []); // (a standalone bridge has no /auth/config: the browser logs that 404) ok('the sign-in screen is the screen-setup plugin');
  await ctx.close(); }
{ const { page, errors, ctx } = await open({ list: ['screen-home'] }); await page.waitForSelector('.sess'); assert.equal(await page.$('textarea'), null, 'no message box without the composer plugin'); 
  ok('the home screen alone lists sessions (no message box without the composer plugin)'); assert.deepEqual(errors, []);
  await ctx.close(); }
{ const { page, errors, ctx } = await open({ list: ['screen-home'] }); await page.waitForSelector('.sess'); await page.click('text=screens please'); await page.waitForTimeout(500); assert.deepEqual(errors, []);
  assert.equal(await text(page), '', 'no chat screen plugin: nothing to show'); ok('opening a chat with no chat-screen plugin shows nothing (and breaks nothing)'); await ctx.close(); }

// 3. screens + nothing else: plain text messages; each extra plugin adds its part, live
{ const { page, errors, ctx } = await open({ list: ['solid-ui', 'screen-home', 'screen-chat', 'builtin-commands', 'markdown', 'code-blocks', 'composer', 'options', 'voice'] });
  await page.waitForSelector('.sess'); await page.click('text=screens please'); await page.waitForSelector('#reply'); await page.waitForSelector('.cb');
  assert.ok(await page.$('#opts') && await page.$('#mic') && await page.$('#voice') && await page.$('.msgs b')); ok('chat with composer, options, voice, markdown and code blocks');
  await flip(page, 'code-blocks', false); await page.waitForFunction(() => !document.querySelector('.cb') && document.querySelector('.msgs pre code')); ok('code blocks off: a plain <pre>, live');
  await flip(page, 'markdown', false); await page.waitForFunction(() => !document.querySelector('.msgs b') && document.querySelector('.msgs')?.innerText.includes('**bold**')); ok('markdown off: the reply is plain text, live');
  await flip(page, 'markdown', true); await page.waitForSelector('.msgs b'); ok('markdown back on');
  await flip(page, 'voice', false); await page.waitForFunction(() => !document.getElementById('mic')); ok('voice off: no mic / waveform buttons');
  await flip(page, 'options', false); await page.waitForFunction(() => !document.getElementById('opts')); ok('options off: no model button');
  await flip(page, 'composer', false); await page.waitForFunction(() => !document.getElementById('reply') && !document.getElementById('send')); assert.ok(await page.$('.msgs')); ok('composer off: the chat has no message box, the messages stay');
  await flip(page, 'composer', true); await page.waitForSelector('#reply'); await page.fill('#reply', 'hello again'); await page.click('#send'); await page.waitForFunction(() => document.body.innerText.includes('Hello world'), null, { timeout: 15000 }); ok('composer back on: a message sends');
  await page.click('#back'); await page.waitForSelector('.sess'); assert.ok(await page.$('#prompt')); ok('back to the home screen, whose new-chat box is the composer too');
  assert.deepEqual(errors, []); await ctx.close(); }

await browser.close(); console.log(`all ${n} passed`);
