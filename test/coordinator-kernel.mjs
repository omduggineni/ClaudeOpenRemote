#!/usr/bin/env node
// The coordinator plugin host (bridge/coordinator-plugins/index.mjs) on the kernel: separation of device ops and user ops, naming rules, link
// events, unloading, native plugins.   node test/coordinator-kernel.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WORK } from './lib.mjs';
import { createPluginHost } from '../bridge/coordinator-plugins/index.mjs';

fs.mkdirSync(WORK, { recursive: true });
const write = (name, src) => { const f = path.join(WORK, name); fs.writeFileSync(f, src); return f; };
const dataDir = path.join(WORK, 'ck-data'); fs.mkdirSync(dataDir, { recursive: true });
const logs = []; const log = (m) => logs.push(m);

const A = write('ck-a.mjs', `export default () => ({ name: 'aaa',
  linkOps: { 'aaa.dev': async (p, who) => ({ status: 200, body: { who } }) },
  ops: { 'aaa.user': async (p, who) => ({ status: 200, body: { who } }), 'aaa.boom': async () => { throw new Error('x'); } },
  start() { globalThis.__ck = (globalThis.__ck || []); globalThis.__ck.push('start'); },
  onDeviceLink: (d) => globalThis.__ck.push('link ' + d.device),
  onDeviceGone: (d) => globalThis.__ck.push('gone ' + d.device),
});\n`);
const N = write('ck-native.mjs', `export const name = 'nat';
export function apply(ctx, host) {
  ctx.add('ops', 'nat.hi', async (p, who) => ({ status: 200, body: { hi: who.account } }));
  ctx.on('device/link', (d) => globalThis.__ck.push('native link ' + d.device));
  ctx.provide('nat-service', host.dataDir);
}\n`);
const BAD = write('ck-bad.mjs', `export default () => ({ name: 'bad', ops: { 'other.op': async () => ({ status: 200, body: {} }) } });\n`);
const DUP = write('ck-dup.mjs', `export default () => ({ name: 'dup', ops: { 'aaa.user': async () => ({ status: 200, body: {} }) } });\n`);
const ASYNCFAIL = write('ck-asyncfail.mjs', `export default () => ({ name: 'asyncfail', start: async () => { throw new Error('async start failed'); }, onDeviceLink: async () => { throw new Error('async link failed'); } });\n`);

test('user ops and device ops are separate tables; identity comes from the connection', async () => {
  globalThis.__ck = [];
  const host = await createPluginHost({ dataDir, log, names: [A] });
  assert.equal(host.hasOp('aaa.user'), true); assert.equal(host.hasOp('aaa.dev'), false, 'a device op is not a user op');
  assert.deepEqual((await host.userCall('aaa.user', { account: 'spoofed' }, { account: 'real' })).body.who, { account: 'real' });
  const h = host.linkHandler({ account: 'acct', device: 'laptop' });
  assert.deepEqual((await h.call('aaa.dev', { account: 'spoofed', device: 'x' })).body.who, { account: 'acct', device: 'laptop' });
  assert.equal((await h.call('aaa.user', {})).status, 404, 'a device cannot call a user op');
  assert.equal((await h.call('constructor', {})).status, 404);
  assert.equal((await host.userCall('aaa.boom', {}, { account: 'a' })).status, 500, 'a plugin error is a 500, not a crash');
  assert.ok(logs.some((l) => /aaa\.boom failed/.test(l)));
});

test('start and link events reach plugins; a replaced link does not announce "gone" for the new one', async () => {
  globalThis.__ck = [];
  const host = await createPluginHost({ dataDir, log, names: [A, N] });
  host.start(); const p1 = { remote: {} }, p2 = { remote: {} };
  host.deviceLinked({ account: 'a', device: 'd1' }, p1); host.deviceLinked({ account: 'a', device: 'd1' }, p2);
  host.deviceGone({ account: 'a', device: 'd1' }, p1); // the old link closes after being replaced: not "gone"
  assert.deepEqual(globalThis.__ck, ['start', 'link d1', 'native link d1', 'link d1', 'native link d1']);
  host.deviceGone({ account: 'a', device: 'd1' }, p2); assert.equal(globalThis.__ck.at(-1), 'gone d1');
});

test('callDevice reaches the linked device over its peer, 503 when it is not connected', async () => {
  const host = await createPluginHost({ dataDir, log, names: [] }); let got = null;
  const calls = []; const seen = new Promise((r) => { host.kernel.on('device/link', (d) => r(d)); });
  const peer = { remote: { call: async (op, params) => { calls.push([op, params]); return { status: 200, body: { echoed: op } }; } } };
  host.deviceLinked({ account: 'a', device: 'd' }, peer);
  got = await seen; assert.deepEqual((await got.call('ping', { n: 1 })).body, { echoed: 'ping' }); assert.deepEqual(calls, [['link.plugins', { disabled: [], packages: [] }], ['ping', { n: 1 }]], 'a device that connects is told which plugins to run, first');
  host.deviceGone({ account: 'a', device: 'd' }, peer);
  assert.equal((await got.call('ping', {})).status, 503, 'after the link closed');
});

test('op names must be <plugin>.<op>, and unique across plugins', async () => {
  await assert.rejects(createPluginHost({ dataDir, log, names: [BAD] }), /must be named "bad\.<op>"/);
  await assert.rejects(createPluginHost({ dataDir, log, names: [A, DUP] }), /must be named "dup\.<op>"/, 'cannot borrow another plugin\'s namespace, so two plugins can never clash');
  await assert.rejects(createPluginHost({ dataDir, log, names: ['no such name!'] }), /neither a plugin name nor an absolute path/);
  await assert.rejects(createPluginHost({ dataDir, log, names: [A, A] }), /loaded twice/);
});

test('native plugin: apply(ctx, host) registers ops, listeners and services; unload removes them all', async () => {
  globalThis.__ck = [];
  const host = await createPluginHost({ dataDir, log, names: [N] });
  assert.deepEqual((await host.userCall('nat.hi', {}, { account: 'me' })).body, { hi: 'me' }); assert.equal(host.kernel.inject('nat-service'), dataDir);
  assert.equal(host.unload('nat'), true); assert.equal(host.unload('nat'), false);
  assert.equal(host.hasOp('nat.hi'), false); assert.equal(host.kernel.inject('nat-service'), undefined);
  host.deviceLinked({ account: 'a', device: 'd' }, { remote: {} }); assert.deepEqual(globalThis.__ck, [], 'its listener is gone');
});

test('unloading a plugin removes its ops; the others keep working', async () => {
  globalThis.__ck = [];
  const host = await createPluginHost({ dataDir, log, names: [A, N] });
  host.unload('aaa'); assert.equal(host.hasOp('aaa.user'), false); assert.equal(host.hasOp('nat.hi'), true);
  assert.equal((await host.linkHandler({ account: 'a', device: 'd' }).call('aaa.dev', {})).status, 404);
  assert.deepEqual(host.plugins.map((p) => p.name), ['nat']);
});

test('async hooks that reject are logged, not thrown', async () => {
  logs.length = 0;
  const host = await createPluginHost({ dataDir, log, names: [ASYNCFAIL] });
  host.start(); host.deviceLinked({ account: 'a', device: 'd' }, { remote: {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(logs.some((l) => /async start failed/.test(l)) && logs.some((l) => /async link failed/.test(l)), logs.join('|'));
});
