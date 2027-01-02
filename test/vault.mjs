#!/usr/bin/env node
// Coordinator plugins + the secrets vault kept by the coordinator half (key on the device, ciphertext at the coordinator).   node test/vault.mjs
//  - the plugin host: op naming, identity comes from the connection, users cannot call linkOps
//  - Vault against a stub coordinator: offline start, merge, never a partial overwrite, unreadable copy, legacy import
//  - end to end: coordinator + device processes (and standalone): only ciphertext at the coordinator, survives restarts of either half
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { fixtures, federated, server, sleep, WORK, H } from './lib.mjs';

const fx = fixtures();
const CRHOME = path.join(WORK, 'unit-crhome'); fs.mkdirSync(CRHOME, { recursive: true });
process.env.CR_HOME = CRHOME; // before secrets.mjs is imported: its paths are fixed at import
const { Vault } = await import('../bridge/secrets.mjs');
const { createPluginHost } = await import('../bridge/coordinator-plugins/index.mjs');
const KEYFILE = path.join(CRHOME, '.claude-remote', 'vault.key'), LEGACY = path.join(CRHOME, '.claude-remote', 'vault.enc');
const quiet = () => {}; const realErr = console.error; console.error = quiet; console.warn = quiet; // (the vault logs its retries)
test.after(() => { console.error = realErr; });

// A coordinator stub: one blob, switchable availability, a record of what was put.
const stub = () => {
  const s = { blob: null, up: true, puts: [], call: async (op, p) => {
    if (!s.up) return { status: 503, body: { error: 'down' } };
    if (op === 'vault.get') return { status: 200, body: { blob: s.blob, rev: 1 } };
    if (op === 'vault.put') { s.puts.push(p.blob); s.blob = p.blob; return { status: 200, body: { ok: true } }; }
    return { status: 404, body: {} };
  } };
  return s;
};
const until = async (f, ms = 5000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(20); } };
const names = (v, sid) => v.entries(sid).map((e) => e.name).sort();

test('plugin host: ops are named after their plugin, identity comes from the connection, users cannot reach linkOps', async () => {
  const dir = path.join(WORK, 'host'); fs.mkdirSync(dir, { recursive: true });
  const host = await createPluginHost({ dataDir: dir, names: 'vault', log: quiet }); host.start();
  const a = host.linkHandler({ account: 'acct-a', device: 'd1' }), b = host.linkHandler({ account: 'acct-b', device: 'd1' }), a2 = host.linkHandler({ account: 'acct-a', device: 'd2' });
  assert.equal((await a.call('vault.put', { blob: 'AAA' })).status, 200);
  assert.equal((await a.call('vault.get', {})).body.blob, 'AAA');
  for (const h of [b, a2]) assert.equal((await h.call('vault.get', {})).body.blob, null, 'another account / device sees nothing');
  assert.equal((await b.call('vault.get', { account: 'acct-a', device: 'd1' })).body.blob, null, 'params cannot name another identity');
  assert.equal((await a.call('push-key.anything', {})).status, 404); assert.equal((await a.call('nope', {})).status, 404);
  assert.equal((await a.call('vault.put', { blob: 5 })).status, 400);
  assert.equal(host.hasOp('vault.get'), false, 'linkOps are not user ops');
  await a.call('vault.put', { blob: 'BBB' });
  const { DatabaseSync } = await import('node:sqlite'), raw = new DatabaseSync(path.join(dir, 'vault.db'), { readOnly: true });
  assert.deepEqual(raw.prepare('SELECT rev, blob FROM vault_version WHERE account = ? ORDER BY rev').all('acct-a').filter((r) => r.blob).map((r) => ({ ...r })), [{ rev: 1, blob: 'AAA' }, { rev: 2, blob: 'BBB' }].map((r) => ({ ...r })), 'earlier versions kept');
  assert.equal(fs.statSync(path.join(dir, 'vault.db')).mode & 0o777, 0o600);
  await a.call('vault.put', { blob: null }); assert.equal((await a.call('vault.get', {})).body.blob, null);
  for (let i = 0; i < 8; i++) await a.call('vault.put', { blob: 'V' + i });
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM vault_version WHERE account = ?').get('acct-a').n, 5, 'only the last versions are kept'); assert.equal((await a.call('vault.get', {})).body.blob, 'V7'); raw.close();
  // naming rules + user ops
  const x0 = path.join(WORK, 'demo-plugin-bad.mjs'), x = path.join(WORK, 'demo-plugin.mjs'); // (modules are cached by path: one file per version)
  fs.writeFileSync(x0, `export default () => ({ name: 'demo', ops: { 'hello': async () => ({ status: 200, body: {} }) } });`);
  await assert.rejects(createPluginHost({ dataDir: dir, names: x0, log: quiet }), /must be named "demo\.<op>"/);
  fs.writeFileSync(x, `export default () => ({ name: 'demo', ops: { 'demo.hi': async (p, w) => ({ status: 200, body: { acct: w.account, p } }) }, linkOps: { 'demo.up': async (p, w) => ({ status: 200, body: w }) } });`);
  const h2 = await createPluginHost({ dataDir: dir, names: x, log: quiet });
  assert.equal(h2.hasOp('demo.hi'), true); assert.deepEqual((await h2.userCall('demo.hi', { a: 1 }, { account: 'me' })).body, { acct: 'me', p: { a: 1 } });
  assert.deepEqual((await h2.linkHandler({ account: 'q', device: 'z' }).call('demo.up', {})).body, { account: 'q', device: 'z' });
  await assert.rejects(createPluginHost({ dataDir: dir, names: `${x},${x}`, log: quiet }), /loaded twice/);
});

test('plugin host: push-key hands the key to a connecting device; a replaced link\'s late close is ignored', async () => {
  const dir = path.join(WORK, 'host2'); fs.mkdirSync(dir, { recursive: true });
  const gone = path.join(WORK, 'gone-plugin.mjs');
  fs.writeFileSync(gone, `export default () => ({ name: 'gone', onDeviceGone: (w) => globalThis.__gone?.push(w.device) });`);
  globalThis.__gone = [];
  const host = await createPluginHost({ dataDir: dir, names: `push-key,${gone}`, log: quiet }); host.start();
  const calls = []; const peer = { remote: { call: async (op, params) => { calls.push([op, params]); return { status: 200, body: { ok: true } }; } } };
  host.deviceLinked({ account: 'a', device: 'd' }, peer); await sleep(50);
  assert.equal(calls[0][0], 'link.plugins', 'the device is told which plugins to run first'); const pk = calls.find((c) => c[0] === 'link.pushKey'); assert.ok(pk && pk[1].publicKey && pk[1].privateKey);
  assert.equal(fs.statSync(path.join(dir, 'push-vapid.json')).mode & 0o777, 0o600);
  const peer2 = { remote: { call: async () => ({ status: 200, body: {} }) } };
  host.deviceLinked({ account: 'a', device: 'd' }, peer2); host.deviceGone({ account: 'a', device: 'd' }, peer);
  assert.deepEqual(globalThis.__gone, [], 'the old link closing is not the device going');
  host.deviceGone({ account: 'a', device: 'd' }, peer2); assert.deepEqual(globalThis.__gone, ['d']);
  assert.equal((await host.plugins[0].onDeviceLink ? 1 : 0), 1);
});

test('Vault: offline start keeps entries, never overwrites before reading, merges, uploads afterwards', async () => {
  const c = stub();
  const seed = new Vault({ coordinator: c, retryMs: 20 }); await seed.load(); seed.set('s1', 'OLD_ONE', { value: 'old-value-1' }); await until(() => c.puts.length === 1);
  assert.ok(!c.blob.includes('old-value-1'), 'ciphertext only'); assert.equal(fs.statSync(KEYFILE).mode & 0o777, 0o600);
  c.up = false; const puts0 = c.puts.length; let loadedCalls = 0;
  const v = new Vault({ coordinator: c, retryMs: 20, onLoaded: () => loadedCalls++ });
  v.load(); v.set('s1', 'NEW_ONE', { value: 'new-value-2' }); v.set('s1', 'MEM_ONLY', { value: 'm', persist: false });
  await sleep(150); assert.equal(c.puts.length, puts0, 'nothing uploaded before the coordinator was read');
  assert.deepEqual(names(v, 's1'), ['MEM_ONLY', 'NEW_ONE']);
  c.up = true; await until(() => v.loaded); await until(() => c.puts.length === puts0 + 1);
  assert.deepEqual(names(v, 's1'), ['MEM_ONLY', 'NEW_ONE', 'OLD_ONE']); assert.equal(loadedCalls, 1);
  const check = new Vault({ coordinator: c }); await check.load();
  assert.deepEqual(names(check, 's1'), ['NEW_ONE', 'OLD_ONE'], 'the uploaded copy has the persistent entries, not the memory-only one');
  // a failing put is retried
  c.up = false; const n = c.puts.length; v.set('s2', 'LATER', { value: 'later-value' }); await sleep(100); assert.equal(c.puts.length, n); c.up = true;
  await until(() => c.puts.length > n);
  const again = new Vault({ coordinator: c }); await again.load(); assert.ok(again.hasName('s2', 'LATER'));
});

test('Vault: a delete made before the first load is not undone by the merge; an empty vault deletes the stored copy', async () => {
  const c = stub(); const a = new Vault({ coordinator: c, retryMs: 20 }); await a.load(); a.set('s', 'X', { value: 'xx-value' }); a.set('s', 'Y', { value: 'yy-value' }); await until(() => c.puts.length >= 1); await sleep(50);
  const b = new Vault({ coordinator: c, retryMs: 20 }); c.up = false; b.load(); await sleep(30);
  b.set('s', 'X', { value: 'again' }); assert.equal(b.delete('s', 'X'), true); c.up = true; await until(() => b.loaded); await sleep(50);
  assert.deepEqual(names(b, 's'), ['Y']);
  b.delete('s', 'Y'); await until(() => c.blob === null);
});

test('Vault: a copy that cannot be read with this key starts empty and is replaced', async () => {
  const c = stub(); const other = Buffer.alloc(32, 7), iv = Buffer.alloc(12, 1), ci = crypto.createCipheriv('aes-256-gcm', other, iv); ci.setAAD(Buffer.from('claude-remote-vault/2'));
  const enc = Buffer.concat([ci.update('{"s":{"A":{"value":"v","desc":"","at":1}}}'), ci.final()]);
  c.blob = JSON.stringify({ v: 2, iv: iv.toString('base64'), tag: ci.getAuthTag().toString('base64'), data: enc.toString('base64') });
  const v = new Vault({ coordinator: c, retryMs: 20 }); await v.load(); assert.equal(v.loaded, true); assert.equal(v.has('s'), false);
  v.set('s', 'B', { value: 'bbbb' }); await until(() => c.puts.length === 1);
});

test('Vault: an older vault.enc is imported once and renamed; junk is left alone; no coordinator = memory only', async () => {
  fs.rmSync(LEGACY, { force: true });
  const key = Buffer.from(fs.readFileSync(KEYFILE, 'utf8').trim(), 'hex'), iv = Buffer.alloc(12, 3), ci = crypto.createCipheriv('aes-256-gcm', key, iv); // v1: no AAD
  const enc = Buffer.concat([ci.update('{"sess":{"OLD_TOKEN":{"value":"tok-123","desc":"d","at":5}}}'), ci.final()]);
  fs.writeFileSync(LEGACY, JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: ci.getAuthTag().toString('base64'), data: enc.toString('base64') }));
  const c = stub(); const v = new Vault({ coordinator: c, retryMs: 20 }); await v.load();
  assert.equal(v.entries('sess')[0].value, 'tok-123'); await until(() => c.puts.length === 1 && fs.existsSync(LEGACY + '.imported'));
  assert.equal(fs.existsSync(LEGACY), false); assert.ok(!c.blob.includes('tok-123'));
  const w = new Vault({ coordinator: c }); await w.load(); assert.equal(w.entries('sess')[0].value, 'tok-123');
  fs.writeFileSync(LEGACY, 'junk'); const x = new Vault({ coordinator: stub() }); await x.load(); assert.equal(fs.readFileSync(LEGACY, 'utf8'), 'junk'); fs.rmSync(LEGACY);
  const none = new Vault({}); await none.load(); none.set('q', 'Z', { value: 'zzzz' }); assert.ok(none.hasName('q', 'Z'));
});

// ---------------------------------------------------------------- end to end
const api = (srv) => async (method, p, body) => { const r = await fetch(srv.base + p, { method, headers: H, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const ctlTo = (srv, msg) => new Promise((resolve, reject) => {
  const s = net.connect(path.join(srv.dirs.runs, 'ctl.sock')); let b = ''; const t = setTimeout(() => { s.destroy(); reject(new Error('ctl timeout')); }, 8000);
  s.on('data', (d) => { b += d; if (b.includes('\n')) { clearTimeout(t); s.destroy(); resolve(JSON.parse(b.split('\n')[0])); } }); s.on('error', reject); s.write(JSON.stringify(msg) + '\n');
});
// The run's session id, once the CLI has reported it (the run's event log says so). A secret asked for before that is filed under the run id.
async function sessionOf(srv, run) {
  const ac = new AbortController(), r = await fetch(`${srv.base}/api/runs/${run}/events?after=0`, { headers: H, signal: ac.signal }), rd = r.body.getReader(); let t = '';
  while (!/"kind":"session"/.test(t)) { const { value, done } = await rd.read(); if (done) break; t += new TextDecoder().decode(value); }
  ac.abort(); return JSON.parse(t.split('\n').find((l) => l.includes('"kind":"session"')).slice(6)).sessionId;
}
async function liveRun(srv) { // a run that stays live (fake claude waits); its id is the vault key while it has no session id
  const ac = new AbortController(); const r = await fetch(srv.base + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ prompt: 'slow', cwd: fx.files, extensions: ['secrets'] }), signal: ac.signal });
  const rd = r.body.getReader(); let t = ''; while (!t.includes('requestId')) t += new TextDecoder().decode((await rd.read()).value);
  const id = JSON.parse(t.split('\n').find((l) => l.startsWith('data: ')).slice(6)).requestId; ac.abort();
  await sessionOf(srv, id);   // (wait for the session id itself: a fixed pause is not enough on a busy machine)
  return id;
}
async function saveSecret(srv, run, name, value) {
  const asked = ctlTo(srv, { op: 'request', run, name, rid: 'r-' + name }); await sleep(300); // (the dialog is pending while this connection stays open)
  const a = await api(srv)('POST', '/api/secret', { chatId: run, requestId: 'r-' + name, value, persist: true }); assert.equal(a.body.ok, true);
  assert.equal((await asked).status, 'saved');
  return sessionOf(srv, run);   // the vault is keyed by the session id (the run id only until the CLI reports one)
}
const has = async (srv, id, name) => { const l = (await api(srv)('GET', `/api/secrets?sessionId=${id}`)).body; return Array.isArray(l) && l.some((e) => e.name === name); };
// the database as the coordinator's SQLite sees it: every stored blob, as text (WAL included: the values may not be checkpointed yet)
const dbBlobs = (f) => { const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(f, { readOnly: true }); try { return d.prepare('SELECT COUNT(*) AS n FROM vault_version WHERE blob IS NOT NULL').get().n; } catch { return 0; } finally { d.close(); } };
const dbText = (f) => [f, f + '-wal'].map((x) => (fs.existsSync(x) ? fs.readFileSync(x, 'latin1') : '')).join('');

test('end to end (coordinator + device): ciphertext at the coordinator, key at the device, both survive restarts', async () => {
  const srv = federated('vault', 7994, fx), VAULT_DB = path.join(WORK, 'data-vault', 'vault.db'), DKEY = path.join(srv.dirs.crhome, '.claude-remote', 'vault.key');
  const DEV = { CR_PLUGINS: 'secrets' };
  await srv.startCoordinator(); srv.startDevice(DEV); await srv.ready();
  try {
    const run = await liveRun(srv);
    const sess = await saveSecret(srv, run, 'DEMO_TOKEN', 'super-secret-value-123');
    await until(() => fs.existsSync(VAULT_DB) && dbBlobs(VAULT_DB) > 0, 8000);
    assert.equal(fs.statSync(VAULT_DB).mode & 0o777, 0o600);
    assert.ok(!dbText(VAULT_DB).includes('super-secret-value-123'), 'no plaintext at the coordinator');
    assert.equal(fs.readFileSync(DKEY, 'utf8').trim().length, 64, 'the key is on the device');
    assert.ok(!fs.existsSync(path.join(srv.dirs.crhome, '.claude-remote', 'vault.enc')), 'no local vault file');
    const rpc = await import('../web/rpc.mjs'); const ws = rpc.connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test' });
    for (const op of ['vault.get', 'vault.put']) assert.equal((await ws.remote.call(op, { blob: 'x' })).status, 404, 'a user cannot call a device-only op'); ws.close();
    // the device restarts: same key, secrets come back from the coordinator
    await srv.stopDevice(); srv.startDevice(DEV); await srv.ready();
    await until(() => has(srv, sess, 'DEMO_TOKEN'), 15000);
    // the coordinator restarts while the device stays up: the vault is still served
    await srv.stopCoordinator(); await srv.startCoordinator(); await srv.ready(30000);
    const run3 = await liveRun(srv), sess3 = await saveSecret(srv, run3, 'SECOND', 'second-value-456');
    await sleep(500); await srv.stopDevice(); srv.startDevice(DEV); await srv.ready();
    await until(() => has(srv, sess3, 'SECOND'), 15000);
    await until(() => has(srv, sess, 'DEMO_TOKEN'), 15000);
  } finally { await srv.stop(); }
});

test('end to end (standalone): the coordinator half in the same process stores the vault', async () => {
  const srv = server('server.mjs', 'vault-sa', 7995, fx, { CR_PLUGINS: 'secrets', CR_DATA_DIR: path.join(WORK, 'data-vault-sa') });
  await srv.start();
  try {
    const run = await liveRun(srv), sess = await saveSecret(srv, run, 'SA_TOKEN', 'standalone-secret-789');
    const db = path.join(WORK, 'data-vault-sa', 'vault.db'); await until(() => fs.existsSync(db) && dbBlobs(db) > 0, 8000);
    assert.ok(!dbText(db).includes('standalone-secret-789'));
    assert.ok(fs.existsSync(path.join(srv.dirs.crhome, '.claude-remote', 'vault.key')));
    await srv.stop(); await srv.start();
    await until(() => has(srv, sess, 'SA_TOKEN'), 10000);
  } finally { await srv.stop(); }
});
