#!/usr/bin/env node
// The control socket (bridge/plugin-control.mjs): private, one request per connection, and it must never leave the process's umask changed.
//   node test/plugin-control.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { serveControl, controlCall } from '../bridge/plugin-control.mjs';

const W = path.join(path.dirname(new URL(import.meta.url).pathname), '.work', 'control'); fs.rmSync(W, { recursive: true, force: true }); fs.mkdirSync(W, { recursive: true });
const open = []; test.after(async () => { for (const c of open) await c.close(); });
const serve = async (name, handlers = { ping: async (p) => ({ pong: p.n ?? null }) }) => { const c = await serveControl({ sock: path.join(W, name, 's.sock'), handlers }); open.push(c); return c; };

test('two sockets started together in one process leave the umask as it was (a tightened umask would strip the execute bit from every directory made later)', async () => {
  const before = process.umask(0o022);   // a known value to come back to
  try {
    await Promise.all([serve('a'), serve('b'), serve('c')]);
    const d = path.join(W, 'made-later'); fs.mkdirSync(d); fs.writeFileSync(path.join(W, 'made-later.txt'), 'x');
    assert.equal(fs.statSync(d).mode & 0o777, 0o755, 'a directory made afterwards is still traversable');
    assert.equal(fs.statSync(path.join(W, 'made-later.txt')).mode & 0o777, 0o644);
    assert.equal(process.umask(0o022), 0o022, 'the umask is exactly what it was');
  } finally { process.umask(before); }
});

test('the socket is private (0600) in a private folder (0700), whatever the umask', async () => {
  const before = process.umask(0o000);
  try { const c = await serve('p'); assert.equal(fs.statSync(c.sock).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(c.sock)).mode & 0o777, 0o700); assert.equal(process.umask(0o000), 0o000); }
  finally { process.umask(before); }
});

test('one request per connection; unknown ops, bad JSON and prototype names are refused; a stale socket file is replaced but a live one is not', async () => {
  const c = await serve('q');
  assert.deepEqual(await controlCall(c.sock, 'ping', { n: 7 }), { status: 200, body: { pong: 7 } });
  for (const op of ['nope', 'constructor', '__proto__', 'toString']) assert.deepEqual(await controlCall(c.sock, op, {}), { status: 404, body: { error: 'unknown op' } }, op);
  const raw = await new Promise((resolve) => { const s = net.connect(c.sock); let b = ''; s.on('data', (d) => { b += d; }); s.on('close', () => resolve(b)); s.write('{not json\n'); });
  assert.equal(JSON.parse(raw).status, 400);
  await assert.rejects(serveControl({ sock: c.sock, handlers: {} }), /already serving/);
  const dead = path.join(W, 'stale', 's.sock'); fs.mkdirSync(path.dirname(dead), { recursive: true }); const old = net.createServer().listen(dead); await new Promise((r) => old.once('listening', r));
  old.close(); old.unref(); // the file is left behind with nobody listening (closing a unix server unlinks it, so put one back)
  fs.writeFileSync(dead, '');
  const again = await serveControl({ sock: dead, handlers: { ping: async () => ({ pong: 1 }) } }); open.push(again); assert.deepEqual((await controlCall(dead, 'ping')).body, { pong: 1 });
});
