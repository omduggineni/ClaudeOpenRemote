#!/usr/bin/env node
// The attachments plugin in Chromium, against a running test bridge (node test/browser-server.mjs; it must have the plugin on the computer):
// the cards for [[attachment:...]] markers, the viewer, the 📎 picker and thumbnails, the sent message with its images, the plugin switched
// off and on from Settings while a chat is open, and a computer that cannot answer (no request loop).
//   node test/browser-attachments.mjs https://127.0.0.1:7996
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { WORK } from './lib.mjs';
const require = createRequire('/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright-core/');
const { chromium } = require('playwright-core');
const base = process.argv[2] || 'https://127.0.0.1:7996';
let n = 0; const ok = (m) => console.log(`ok ${++n} - ${m}`);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// a session whose reply has markers: a text file, a real PNG, an unknown type, a missing file, one inside a code fence (must stay text)
const files = path.join(WORK, 'files'), proj = path.join(WORK, 'home', '.claude', 'projects', '-attproj'), SID = '5a5a5a5a-0000-4000-8000-0000000000a1';
fs.writeFileSync(path.join(files, 'real.png'), PNG);
fs.mkdirSync(proj, { recursive: true });
const L = JSON.stringify;
fs.writeFileSync(path.join(proj, SID + '.jsonl'), [L({ type: 'user', cwd: files, message: { content: 'send me the files' } }),
  L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Here you go:\n[[attachment:note.txt|The note]]\n[[attachment:real.png]]\n[[attachment:blob.xyz|Raw]]\n[[attachment:nope.txt]]\n```\n[[attachment:note.txt]]\n```\nbye' }] } })].join('\n') + '\n');

const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
async function open() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, serviceWorkers: 'block', acceptDownloads: true });
  await ctx.addInitScript(() => { localStorage.token = 'test'; });
  const page = await ctx.newPage(); const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', (e) => { if (!/sandboxed and lacks the 'allow-same-origin'/.test(e.message)) errors.push('pageerror: ' + e.message); }); // (the text viewer Chromium puts in the sandboxed iframe reads localStorage)
  await page.goto(base + '/'); await page.waitForSelector('.sess', { timeout: 15000 });
  return { page, errors, ctx };
}
const openChat = async (page) => { await page.click(`text=send me the files`); await page.waitForSelector('.att', { timeout: 10000 }); await page.waitForFunction(() => !document.querySelector('.att .ai')?.textContent.includes('⏳'), null, { timeout: 10000 }); };
const flip = (page, name, on) => page.evaluate(([n, o]) => window.pinwheel.inject('plugins-manager')[o ? 'enable' : 'disable'](n), [name, on]);

// 1. the cards
{ const { page, errors, ctx } = await open(); await openChat(page);
  const cards = await page.$$eval('.att', (a) => a.map((x) => ({ cls: x.className, text: x.innerText.replace(/\s+/g, ' ').trim(), img: !!x.querySelector('img') })));
  assert.equal(cards.length, 4, JSON.stringify(cards));
  assert.match(cards[0].text, /The note.*note\.txt · 20 B/); assert.ok(cards[1].img && /img/.test(cards[1].cls)); assert.match(cards[2].text, /Raw/);
  assert.match(cards[3].cls, /missing/); assert.match(cards[3].text, /File not found: nope\.txt/);
  assert.ok((await page.innerText('.cb')).includes('[[attachment:note.txt]]'), 'a marker inside a code fence stays text'); ok('markers become cards (text, image, file, missing); one inside a code fence stays text');
  assert.equal(await page.evaluate(async () => { const u = document.querySelector('.att.img img').src; const r = await fetch(u); return r.status + ':' + r.headers.get('content-type'); }), '200:image/png'); ok("the image card's link serves the file without a token");

  // 2. the viewer
  await page.click('.att .abtn'); await page.waitForSelector('.viewer iframe');
  assert.match(await page.innerText('.viewer .vbar b'), /note\.txt/); await page.click('.viewer .vbar button'); assert.equal(await page.$('.viewer'), null); ok('a card opens the viewer and closes it');
  await page.click('.att.img img'); await page.waitForSelector('.viewer img'); await page.click('.viewer .vbar button'); ok('an image opens in the viewer');
  const dl = await page.$eval('.att .adl', (a) => a.getAttribute('href')); assert.match(dl, /&download=1$/); ok('every card has a download link');

  // 3. the picker: a photo becomes a thumbnail, is removed, is sent with the message and shown in it
  await page.setInputFiles('#file', { name: 'p.png', mimeType: 'image/png', buffer: PNG }); await page.waitForSelector('#thumbs .th img');
  assert.equal(await page.$eval('#thumbs', (t) => t.hidden), false); assert.match(await page.$eval('#thumbs img', (i) => i.src), /^data:image\/jpeg;base64,/);
  await page.click('#thumbs .th button'); await page.waitForFunction(() => document.getElementById('thumbs').hidden); ok('the picker adds a thumbnail (downscaled JPEG) and the ✕ removes it');
  await page.setInputFiles('#file', { name: 'p.png', mimeType: 'image/png', buffer: PNG }); await page.waitForSelector('#thumbs .th img');
  await page.fill('#reply', 'look at this'); await page.click('#send'); await page.waitForSelector('.u .uimgs img');
  assert.equal(await page.$eval('#thumbs', (t) => t.hidden), true); assert.match(await page.$$eval('.u', (u) => u[u.length - 1].innerText), /look at this/); ok('the image goes with the message, shows in it, and the strip empties');
  await page.waitForFunction(() => document.body.innerText.includes('Hello world'), null, { timeout: 15000 });

  // 4. an image alone is a message; a /command refuses attachments
  await page.setInputFiles('#file', { name: 'p.png', mimeType: 'image/png', buffer: PNG }); await page.waitForSelector('#thumbs .th img');
  page.once('dialog', (d) => d.accept()); await page.fill('#reply', '/effort high'); await page.click('#send'); await page.waitForTimeout(300);
  assert.equal(await page.$$eval('#thumbs .th', (t) => t.length), 1, 'the picture stays while a /command is refused'); ok('a /command is refused while pictures are attached (they are kept)');
  assert.deepEqual(errors, []); await ctx.close(); }

// 5. switched off from Settings while the chat is open: plain markers, no 📎, no thumbnails; back on: cards again
{ const { page, errors, ctx } = await open(); await openChat(page);
  await flip(page, 'attachments', false); await page.waitForFunction(() => !document.querySelector('.att') && document.querySelector('.msgs')?.innerText.includes('[[attachment:note.txt|The note]]'), null, { timeout: 5000 });
  assert.equal(await page.$('#attach'), null); assert.equal(await page.$('#file'), null); ok('switched off: markers are plain text and the 📎 button is gone, live');
  await page.fill('#reply', 'no pictures'); await page.click('#send'); await page.waitForFunction(() => document.body.innerText.includes('Hello world'), null, { timeout: 15000 }); ok('a message still sends');
  await flip(page, 'attachments', true); await page.waitForSelector('.att'); await page.waitForSelector('#attach'); ok('switched back on: the cards and the button return, live');
  assert.deepEqual(errors, []); await ctx.close(); }

// 6. a computer that cannot resolve (its plugin off, offline ...): one request per path, then a note, never a loop
{ const { page, errors, ctx } = await open();
  await page.evaluate(() => { const host = window.pinwheel.inject('host'); window.__calls = 0; host.api = async (p, ...a) => { if (p === '/api/attachments') { window.__calls++; return { error: 'not found' }; } return Object.getPrototypeOf(host).api?.(p, ...a); }; });
  await page.click(`text=send me the files`); await page.waitForSelector('.att.missing', { timeout: 10000 }); await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => window.__calls), 1, 'asked once for the whole list'); assert.equal(await page.$$eval('.att.missing', (a) => a.length), 4);
  assert.match(await page.innerText('.att.missing'), /Could not load this file/); ok('a computer that cannot answer is asked once, and the cards say so');
  assert.deepEqual(errors, []); await ctx.close(); }

await browser.close(); console.log(`all ${n} passed`);
