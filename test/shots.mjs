#!/usr/bin/env node
// Drives the real PWA in Chromium against a running test bridge (node test/browser-server.mjs) and records screenshots + DOM facts for the
// screens that matter: home, a chat, the slash bar, the Extensions menu, an approval card, and the result after approving.
//   node test/shots.mjs <base url> <out dir>       e.g. node test/shots.mjs https://127.0.0.1:7996 ../kernel-logs/shots-base
// Use a FRESH test bridge (browser-kernel.mjs leaves runs behind that this would trip over).
// Prints the DOM facts as JSON (compare two runs with diff) and exits non-zero when an expected element is missing.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire('/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright-core/');
const { chromium } = require('playwright-core');
const [base = 'https://127.0.0.1:7996', out = 'shots'] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
await ctx.addInitScript(() => { localStorage.token = 'test'; });
const page = await ctx.newPage(); const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message)); page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
const facts = {}; const shot = (n) => page.screenshot({ path: path.join(out, n + '.png') });
const texts = (sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent.trim().replace(/\s+/g, ' ')));
await page.goto(base); await page.waitForSelector('.sess', { timeout: 15000 }); await page.waitForTimeout(500);
facts.home = { sessions: (await texts('.sess')).length, title: await page.title() }; await shot('1-home');
await page.click('.sess'); await page.waitForSelector('textarea', { timeout: 10000 }); await page.waitForTimeout(800); await shot('2-chat');
facts.chatMessages = (await texts('.msgs > :not(.part), .msgs > .part > *')).length;
await page.fill('textarea', '/'); await page.waitForSelector('#slashbar:not([hidden])'); facts.slashAll = await texts('#slashbar button'); await shot('3-slash');
await page.fill('textarea', '/bt'); await page.waitForTimeout(150); facts.slashBt = await texts('#slashbar button');
await page.click('#slashbar button'); facts.slashPicked = await page.inputValue('textarea');
await page.fill('textarea', '');
if (await page.$('#exts')) { await page.click('#exts'); await page.waitForSelector('.xmenu'); facts.extMenu = await texts('.xmenu button'); await shot('4-extmenu'); await page.mouse.click(5, 300); await page.waitForTimeout(200); facts.extMenuClosed = !(await page.$('.xmenu')); } else facts.extMenu = null;
await page.fill('textarea', 'perm please'); await page.click('#send'); await page.waitForSelector('.perm .allow', { timeout: 15000 }); facts.perm = await texts('.perm h3'); await shot('5-approval');
await page.click('.perm .allow'); await page.waitForFunction(() => document.body.innerText.includes('listed'), null, { timeout: 15000 }); await page.waitForTimeout(400); await shot('6-after');
facts.afterHasListed = true; facts.errors = errors;
console.log(JSON.stringify(facts, null, 1)); await browser.close(); process.exit(errors.length ? 2 : 0);
