#!/usr/bin/env node
// Plugin packages (bridge/plugin-bundle.mjs): the format's limits, the hash that covers every file, signatures, and checking a written folder.
//   node test/plugin-bundle.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as B from '../bridge/plugin-bundle.mjs';

const TEST_DIR = path.dirname(new URL(import.meta.url).pathname);
const WORK = path.join(TEST_DIR, '.work', 'bundle'); fs.rmSync(WORK, { recursive: true, force: true }); fs.mkdirSync(WORK, { recursive: true });
const manifest = (o = {}) => JSON.stringify({ id: 'hello', version: '1.0.0', api: 1, description: 'says hi', device: 'device.mjs', ...o });
const files = (extra = {}) => ({ 'plugin.json': manifest(), 'device.mjs': 'export default () => ({ name: "hello" });\n', ...extra });
const wire = (f = files()) => ({ files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) });
const rejects = (w, re) => assert.throws(() => B.decodeBundle(w), (e) => e.code === 'BAD_PACKAGE' && re.test(e.message), String(re));

test('a good package decodes; the hash covers names and contents and not the order', () => {
  const d = B.decodeBundle(wire());
  assert.equal(d.manifest.id, 'hello'); assert.equal(d.manifest.parts.device, 'device.mjs'); assert.match(d.hash, /^[0-9a-f]{64}$/);
  const reversed = { files: Object.fromEntries(Object.entries(wire().files).reverse()) };
  assert.equal(B.decodeBundle(reversed).hash, d.hash, 'order of the keys does not matter');
  assert.notEqual(B.decodeBundle(wire(files({ 'device.mjs': 'export default () => ({ name: "hello" });// \n' }))).hash, d.hash, 'one byte of code changes it');
  assert.notEqual(B.decodeBundle(wire(files({ 'plugin.json': manifest({ version: '1.0.1' }) }))).hash, d.hash, 'so does the version');
  assert.notEqual(B.decodeBundle(wire(files({ 'extra.txt': 'x' }))).hash, d.hash, 'so does an extra file');
  // the same bytes under another name are another package
  const a = B.hashOf({ 'a.txt': Buffer.from('x'), 'b.txt': Buffer.from('y') }), b = B.hashOf({ 'a.txt': Buffer.from('y'), 'b.txt': Buffer.from('x') });
  assert.notEqual(a, b);
});

test('file names: no traversal, no absolute paths, no dotfiles, no odd extensions, no case twins', () => {
  for (const n of ['../x.mjs', '/etc/x.mjs', 'a/../x.mjs', '.hidden.mjs', 'a/.b.mjs', 'x.js', 'x.node', 'x.sh', 'a b.mjs', 'a\\b.mjs', 'x.mjs/', '']) rejects(wire(files({ [n]: 'x' })), /not allowed|files/);
  rejects(wire(files({ 'A.mjs': 'x', 'a.mjs': 'y' })), /only by case/);
  rejects(wire(files({ 'lib': 'x', 'lib/a.mjs': 'y' })), /not allowed|both a file and a folder/); // ('lib' has no allowed extension at all)
  rejects(wire(files({ 'a.txt': 'x', 'a.txt/b.txt': 'y' })), /both a file and a folder/);
  B.decodeBundle(wire(files({ 'lib/util.mjs': 'export const x = 1;', 'docs/README.md': '# hi' }))); // nested folders are fine
});

test('limits and encoding', () => {
  const many = files(Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`f${i}.txt`, 'x']))); rejects(wire(many), /more than 64 files/);
  rejects(wire(files({ 'big.txt': 'x'.repeat(512 * 1024 + 1) })), /larger than/);
  rejects(wire(files(Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`b${i}.txt`, 'x'.repeat(400 * 1024)])))), /in all/);
  const w = wire(); w.files['device.mjs'] = w.files['device.mjs'] + '\n'; rejects(w, /canonical base64/);
  rejects({ files: { 'plugin.json': 5 } }, /base64 string/); rejects({}, /files/); rejects(null, /files/); rejects({ files: [] }, /files|no files/); rejects({ files: {} }, /no files/);
});

test('the manifest: api, id, version, parts, names the bridge uses itself', () => {
  for (const [o, re] of [[{ api: 2 }, /"api"/], [{ id: 'Hello' }, /"id"/], [{ id: '1x' }, /"id"/], [{ id: 'a'.repeat(33) }, /"id"/], [{ id: 'secrets' }, /uses itself/], [{ id: 'vault' }, /uses itself/],
    [{ version: '1.0' }, /"version"/], [{ version: 'v1.0.0' }, /"version"/], [{ device: 'missing.mjs' }, /"device"/], [{ device: 'plugin.json' }, /"device"/], [{ device: null }, /needs "device"/]]) {
    rejects(wire(files({ 'plugin.json': manifest(o) })), re);
  }
  rejects(wire({ 'device.mjs': 'x' }), /plugin.json is missing/); rejects(wire(files({ 'plugin.json': 'nope' })), /valid JSON/); rejects(wire(files({ 'plugin.json': '[]' })), /object/);
  const both = B.decodeBundle(wire(files({ 'plugin.json': manifest({ coordinator: 'c.mjs' }), 'c.mjs': 'export const apply = () => {};' })));
  assert.deepEqual(both.manifest.parts, { device: 'device.mjs', coordinator: 'c.mjs' });
  assert.equal(B.decodeBundle(wire(files({ 'plugin.json': manifest({ description: 'd'.repeat(500) }) }))).manifest.description.length, 300);
});

test('summary and diff: what a person reviews', () => {
  const a = B.summarize(B.decodeBundle(wire())), b = B.summarize(B.decodeBundle(wire(files({ 'device.mjs': '// v2\n', 'new.txt': 'n' }))));
  assert.deepEqual(a.files.map((f) => f.path), ['device.mjs', 'plugin.json']); assert.ok(a.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && f.size > 0));
  assert.deepEqual(B.diffSummary(a.files, b.files), { added: ['new.txt'], removed: [], changed: ['device.mjs'] });
  assert.deepEqual(B.diffSummary(b.files, a.files), { added: [], removed: ['new.txt'], changed: ['device.mjs'] });
});

test('signatures: valid, tampered hash, wrong key, garbage', () => {
  const k = B.generateKeys(), other = B.generateKeys(), hash = B.decodeBundle(wire()).hash;
  const s = B.signHash(hash, k.privatePem);
  assert.equal(s.signer, k.signer); assert.equal(B.signatureState(hash, s), 'valid'); assert.equal(B.fingerprintOf(s.signer), B.fingerprintOf(k.signer)); assert.notEqual(B.fingerprintOf(k.signer), B.fingerprintOf(other.signer));
  assert.equal(B.signatureState('0'.repeat(64), s), 'invalid', 'a signature for another hash');
  assert.equal(B.signatureState(hash, { signer: other.signer, sig: s.sig }), 'invalid', 'a signature under another key');
  assert.equal(B.signatureState(hash, { signer: 'AAAA', sig: 'AAAA' }), 'invalid'); assert.equal(B.signatureState(hash, { signer: 5, sig: 5 }), 'invalid');
  assert.equal(B.signatureState(hash, {}), 'none'); assert.equal(B.signatureState(hash, null), 'none');
});

test('packDir reads a folder (skipping dotfiles and node_modules), extractTo writes it, verifyDir catches any change', () => {
  const src = path.join(WORK, 'src'); fs.mkdirSync(path.join(src, 'lib'), { recursive: true }); fs.mkdirSync(path.join(src, 'node_modules', 'x'), { recursive: true });
  for (const [n, c] of Object.entries(files({ 'lib/u.mjs': 'export const u = 1;' }))) fs.writeFileSync(path.join(src, n), c);
  fs.writeFileSync(path.join(src, '.DS_Store'), 'junk'); fs.writeFileSync(path.join(src, 'node_modules', 'x', 'i.mjs'), 'no');
  const w = B.packDir(src), d = B.decodeBundle(w);
  assert.deepEqual(Object.keys(d.files).sort(), ['device.mjs', 'lib/u.mjs', 'plugin.json']);
  const out = path.join(WORK, 'out'); B.extractTo(out, d.files);
  assert.equal(B.verifyDir(out, d.hash).hash, d.hash);
  fs.appendFileSync(path.join(out, 'device.mjs'), '// sneaky\n'); assert.throws(() => B.verifyDir(out, d.hash), /do not match/);
  B.extractTo(out, d.files); assert.equal(B.verifyDir(out, d.hash).hash, d.hash, 'written again, it verifies again');
  fs.writeFileSync(path.join(out, 'extra.txt'), 'x'); assert.throws(() => B.verifyDir(out, d.hash), /do not match/); fs.rmSync(path.join(out, 'extra.txt'));
  fs.rmSync(path.join(out, 'lib', 'u.mjs')); assert.throws(() => B.verifyDir(out, d.hash), /do not match/);
  // a symlink is neither packed nor accepted when checking
  B.extractTo(out, d.files); fs.symlinkSync('/etc/hosts', path.join(out, 'link.txt')); assert.throws(() => B.verifyDir(out, d.hash), /not a plain file/);
  fs.symlinkSync('/etc/hosts', path.join(src, 'link.txt')); assert.throws(() => B.packDir(src), /not a plain file/);
  assert.throws(() => B.extractTo(path.join(WORK, 'esc'), { '../x.txt': Buffer.from('x') }), /escapes/);
});

test('versions compare as numbers, with a pre-release below its release', () => {
  const v = ['1.10.0', '1.2.0', '1.2.0-rc1', '1.2.10', '1.2.9', '0.9.9', '2.0.0-a', '2.0.0-b'].sort(B.cmpVersion);
  assert.deepEqual(v, ['0.9.9', '1.2.0-rc1', '1.2.0', '1.2.9', '1.2.10', '1.10.0', '2.0.0-a', '2.0.0-b']);
});
