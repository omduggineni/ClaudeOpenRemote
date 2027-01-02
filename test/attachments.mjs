#!/usr/bin/env node
// The attachments plugin (bridge/plugins/attachments.mjs) on the device, with and without it:
//   with     info.attachments, op `attachments` (resolve paths into signed links), /api/file serving (Range, download, bad signature),
//            the marker text in the agent's system prompt (every run, whatever the client announces)
//   without  none of that: info has no `attachments`, the op and a link answer 404, the prompt keeps only the core line; images the
//            user sends are still handed to the agent (that part is the core's)        node test/attachments.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixtures, server } from './lib.mjs';

const fx = fixtures();
const on = server('server.mjs', 'att-on', 7963, fx, { CR_PLUGINS: 'attachments,secrets' });
const off = server('server.mjs', 'att-off', 7964, fx, { CR_PLUGINS: 'secrets' });
const H = { authorization: 'Bearer test', 'content-type': 'application/json' };
const api = async (s, method, p, body) => { const r = await fetch(s.base + p, { method, headers: H, body: body && JSON.stringify(body) }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b }; };
async function chat(s, params) { // a quick fake-claude chat; returns the CLI's system prompt
  const r = await fetch(s.base + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ prompt: 'hi', cwd: fx.files, ...params }) });
  const text = await r.text(), id = JSON.parse(text.split('\n').find((l) => l.startsWith('data: ')).slice(6)).requestId;
  const meta = JSON.parse(fs.readFileSync(path.join(s.dirs.runs, id, 'meta.json'), 'utf8'));
  const i = meta.args.indexOf('--append-system-prompt');
  return { prompt: meta.args[i + 1] };
}
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test.before(async () => { await on.start(); await off.start(); });
test.after(async () => { await on.stop(); await off.stop(); });

test('with the plugin: info says so, paths become signed links, missing files are marked', async () => {
  assert.equal((await api(on, 'GET', '/api/info')).body.attachments, true);
  const r = await api(on, 'POST', '/api/attachments', { cwd: fx.files, paths: ['note.txt', 'pic.png', 'blob.xyz', 'nope.txt', '~/in-home.md'] });
  assert.equal(r.status, 200); assert.deepEqual(r.body.map((x) => x.kind || (x.missing && 'missing')), ['text', 'image', 'file', 'missing', 'text']);
  assert.match(r.body[0].url, /^\/api\/file\?p=.*&exp=\d+&sig=[0-9a-f]{64}$/); assert.equal(r.body[0].size, 20);
});

test('with the plugin: a link serves the file (Range, download, type), a tampered one is refused', async () => {
  const [note] = (await api(on, 'POST', '/api/attachments', { cwd: fx.files, paths: ['note.txt'] })).body;
  const get = (u, h = {}) => fetch(on.base + u, { headers: h }); // (no bearer: the signature is the credential)
  let r = await get(note.url); assert.equal(r.status, 200); assert.equal(await r.text(), '0123456789abcdefghij'); assert.match(r.headers.get('content-disposition'), /^inline/);
  r = await get(note.url, { range: 'bytes=2-5' }); assert.equal(r.status, 206); assert.equal(await r.text(), '2345'); assert.equal(r.headers.get('content-range'), 'bytes 2-5/20');
  r = await get(note.url + '&download=1'); assert.match(r.headers.get('content-disposition'), /^attachment/);
  assert.equal((await get(note.url.replace(/sig=./, 'sig=0'))).status, 401);
  assert.equal((await get(note.url.replace(/exp=\d+/, 'exp=1'))).status, 401);
  const [blob] = (await api(on, 'POST', '/api/attachments', { cwd: fx.files, paths: ['blob.xyz'] })).body;
  assert.match((await get(blob.url)).headers.get('content-disposition'), /^attachment/, 'an unknown type is always a download');
});

test('with the plugin: every run gets the marker text, whatever the client announces', async () => {
  for (const params of [{}, { caps: ['question'], extensions: ['secrets'] }]) {
    const { prompt } = await chat(on, params);
    assert.match(prompt, /^You are being used through "Pinwheel"/); assert.match(prompt, /\[\[attachment:\/absolute\/path\/to\/file\|Optional caption\]\]/);
  }
});

test('without the plugin: no info flag, no op, no links, and the prompt keeps only the core line', async () => {
  assert.equal('attachments' in (await api(off, 'GET', '/api/info')).body, false);
  assert.equal((await api(off, 'POST', '/api/attachments', { cwd: fx.files, paths: ['note.txt'] })).status, 404);
  const [note] = (await api(on, 'POST', '/api/attachments', { cwd: fx.files, paths: ['note.txt'] })).body; // a link the other computer would have signed with the same token
  assert.equal((await fetch(off.base + note.url)).status, 404);
  const { prompt } = await chat(off, {});
  assert.match(prompt, /^You are being used through "Pinwheel"/); assert.doesNotMatch(prompt, /attachment/);
});

test('without the plugin: the images a user attaches are still accepted (the core validates them)', async () => {
  for (const s of [on, off]) {
    const run = async (body) => { const r = await fetch(s.base + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ cwd: fx.files, ...body }) }); return { status: r.status, text: await r.text() }; };
    const ok = await run({ images: [{ mediaType: 'image/png', data: PNG }] }); // (no text: the image alone is a message)
    assert.equal(ok.status, 200); assert.match(ok.text, /"kind":"done"/);
  }
});
