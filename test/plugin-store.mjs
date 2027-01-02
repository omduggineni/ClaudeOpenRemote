#!/usr/bin/env node
// The coordinator's plugin store (bridge/coordinator-plugins/store.mjs): packages from folders and published by devices, per-account isolation,
// immutable versions, signatures, quotas, and that a user (the PWA) can only read.   node test/plugin-store.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as B from '../bridge/plugin-bundle.mjs';

const WORK = path.join(path.dirname(new URL(import.meta.url).pathname), '.work', 'store'); fs.rmSync(WORK, { recursive: true, force: true });
const DIRS = path.join(WORK, 'dirs'); fs.mkdirSync(DIRS, { recursive: true });
process.env.CR_STORE_DIR = DIRS;
const { createPluginHost } = await import('../bridge/coordinator-plugins/index.mjs');

const pkg = (id, version, extra = {}, m = {}) => ({ 'plugin.json': JSON.stringify({ id, version, api: 1, description: `${id} plugin`, device: 'device.mjs', ...m }), 'device.mjs': `export default () => ({ name: '${id}' }); // ${version}\n`, ...extra });
const wire = (f) => ({ files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) });
const hashOf = (f) => B.decodeBundle(wire(f)).hash;
const writeDir = (f, name, sig) => { const d = path.join(DIRS, name); fs.mkdirSync(d, { recursive: true }); for (const [n, c] of Object.entries(f)) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), c); } if (sig) fs.writeFileSync(path.join(d, '.signature'), JSON.stringify(sig)); };

const keys = B.generateKeys();
writeDir(pkg('dirplug', '1.0.0'), 'dirplug', B.signHash(hashOf(pkg('dirplug', '1.0.0')), keys.privatePem));
writeDir(pkg('plain', '0.1.0'), 'plain');
writeDir(pkg('wrongname', '1.0.0'), 'other-folder');                                    // folder name differs from its id: skipped
writeDir(pkg('forged', '1.0.0'), 'forged', { signer: keys.signer, sig: Buffer.alloc(64).toString('base64') }); // a signature that does not verify: skipped
writeDir({ 'plugin.json': '{"id":"broken"}' }, 'broken');                                 // not a package: skipped

const logs = [];
const host = await createPluginHost({ dataDir: path.join(WORK, 'data'), names: ['store'], log: (m) => logs.push(m) }); host.start();
const A1 = host.linkHandler({ account: 'acct1', device: 'mac' }), A2 = host.linkHandler({ account: 'acct2', device: 'box' });
const call = (h, op, p) => h.call(op, p);

test('folder packages are listed (signed or not); broken ones are skipped and logged once', async () => {
  const r = await call(A1, 'store.list', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.packages.map((p) => `${p.id}@${p.version}`), ['dirplug@1.0.0', 'plain@0.1.0']);
  const dp = r.body.packages[0]; assert.equal(dp.signature, 'valid'); assert.equal(dp.signer, B.fingerprintOf(keys.signer)); assert.equal(dp.source, 'directory'); assert.equal(dp.sha256, hashOf(pkg('dirplug', '1.0.0')));
  assert.deepEqual(dp.parts, { device: 'device.mjs' }); assert.deepEqual(dp.files.map((f) => f.path), ['device.mjs', 'plugin.json']);
  assert.equal(r.body.packages[1].signature, 'none'); assert.equal(r.body.packages[1].signer, null);
  await call(A1, 'store.list', {}); // (listing again must not repeat the complaints)
  for (const w of ['other-folder', 'forged', 'broken']) assert.equal(logs.filter((l) => l.includes(`/${w}:`)).length, 1, `${w} complained about once: ${logs.join(' | ')}`);
  assert.ok(logs.some((l) => /differs from its id/.test(l)) && logs.some((l) => /does not verify/.test(l)));
});

test('fetch returns the exact files (hash recomputes) and the signature; unknown or malformed hashes are refused', async () => {
  const sha = hashOf(pkg('dirplug', '1.0.0')), r = await call(A1, 'store.fetch', { sha256: sha });
  assert.equal(r.status, 200); assert.equal(B.decodeBundle(r.body).hash, sha); assert.equal(B.signatureState(sha, r.body), 'valid');
  assert.equal((await call(A1, 'store.fetch', { sha256: '0'.repeat(64) })).status, 404);
  for (const bad of [undefined, 5, 'abc', '../../etc/passwd', 'F'.repeat(64)]) assert.equal((await call(A1, 'store.fetch', { sha256: bad })).status, 400);
});

test('publish: stored per account, idempotent, versions are immutable, signatures are checked', async () => {
  const f = pkg('mine', '1.0.0'), sha = hashOf(f);
  let r = await call(A1, 'store.publish', wire(f)); assert.deepEqual([r.status, r.body], [200, { sha256: sha, id: 'mine', version: '1.0.0', existed: false }]);
  r = await call(A1, 'store.publish', wire(f)); assert.equal(r.body.existed, true, 'the same bytes again: fine');
  r = await call(A1, 'store.publish', wire(pkg('mine', '1.0.0', { 'extra.txt': 'x' }))); assert.equal(r.status, 409, 'other bytes under the same version');
  assert.match(r.body.error, /publish a new version/);
  assert.equal((await call(A1, 'store.publish', wire(pkg('mine', '1.1.0')))).status, 200);
  const l = (await call(A1, 'store.list', { id: 'mine' })).body.packages; assert.deepEqual(l.map((p) => p.version), ['1.1.0', '1.0.0'], 'newest first'); assert.ok(l.every((p) => p.source === 'published' && p.by === 'mac'));
  // signed
  const g = pkg('signed', '1.0.0'), s = B.signHash(hashOf(g), keys.privatePem);
  r = await call(A1, 'store.publish', { ...wire(g), ...s }); assert.equal(r.status, 200);
  assert.equal((await call(A1, 'store.list', { id: 'signed' })).body.packages[0].signature, 'valid');
  const fetched = (await call(A1, 'store.fetch', { sha256: hashOf(g) })).body; assert.equal(B.signatureState(hashOf(g), fetched), 'valid');
  r = await call(A1, 'store.publish', { ...wire(pkg('signed', '2.0.0')), ...s }); assert.equal(r.status, 400, 'a signature made for other bytes'); assert.match(r.body.error, /signature/);
  // not a package at all
  for (const bad of [{}, { files: {} }, wire({ 'plugin.json': '{}' }), wire(pkg('secrets', '1.0.0')), wire(pkg('x', '1.0.0', { '../e.mjs': 'x' })), null]) assert.equal((await call(A1, 'store.publish', bad)).status, 400);
  // a folder package's id + version cannot be republished with other bytes
  assert.equal((await call(A1, 'store.publish', wire(pkg('dirplug', '1.0.0', { 'x.txt': 'y' })))).status, 409);
});

test('accounts never see each other\'s published packages (list, fetch, remove)', async () => {
  const sha = hashOf(pkg('mine', '1.0.0'));
  assert.ok((await call(A1, 'store.list', {})).body.packages.some((p) => p.sha256 === sha));
  assert.ok(!(await call(A2, 'store.list', {})).body.packages.some((p) => p.id === 'mine'), 'not listed');
  assert.equal((await call(A2, 'store.fetch', { sha256: sha })).status, 404, 'not fetchable');
  assert.equal((await call(A2, 'store.remove', { sha256: sha })).status, 404, 'not removable');
  assert.equal((await call(A2, 'store.list', {})).body.packages.filter((p) => p.source === 'directory').length, 2, 'folder packages are for everyone');
  assert.equal((await call(A2, 'store.publish', wire(pkg('mine', '1.0.0', { 'other.txt': 'b' })))).status, 200, 'the other account may use the same id and version');
});

test('remove: published packages go; folder packages cannot be removed through the link', async () => {
  const sha = hashOf(pkg('mine', '1.1.0'));
  assert.deepEqual((await call(A1, 'store.remove', { sha256: sha })).body, { removed: true });
  assert.equal((await call(A1, 'store.fetch', { sha256: sha })).status, 404);
  assert.equal((await call(A1, 'store.remove', { sha256: sha })).status, 404);
  assert.equal((await call(A1, 'store.remove', { sha256: hashOf(pkg('plain', '0.1.0')) })).status, 403);
  assert.equal((await call(A1, 'store.remove', { sha256: 'nope' })).status, 400);
});

test('a user (the PWA) can list but cannot publish, fetch or remove: those are link ops only', async () => {
  assert.equal(host.hasOp('store.list'), true);
  for (const op of ['store.publish', 'store.fetch', 'store.remove', 'store.install', 'store.enable']) assert.equal(host.hasOp(op), false, op);
  const r = await host.userCall('store.list', {}, { account: 'acct1' }); assert.equal(r.status, 200); assert.ok(r.body.packages.length > 0);
  // and a device can only reach link ops: nothing like an install exists on either table
  for (const op of ['store.install', 'store.enable', 'plugins.install', 'plugins.enable']) assert.equal((await call(A1, op, {})).status, 404, op);
});

test('quota: an account can hold only so many packages', async () => {
  const acct = host.linkHandler({ account: 'acct3', device: 'd' });
  for (let i = 0; i < 200; i++) assert.equal((await call(acct, 'store.publish', wire(pkg('bulk', `1.0.${i}`)))).status, 200);
  const r = await call(acct, 'store.publish', wire(pkg('bulk', '2.0.0'))); assert.equal(r.status, 413); assert.match(r.body.error, /200 packages/);
  assert.equal((await call(acct, 'store.publish', wire(pkg('bulk', '1.0.5')))).status, 200, 'an existing one is still idempotent at the limit');
});
