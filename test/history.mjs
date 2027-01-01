#!/usr/bin/env node
// The coordinator's session-history cache (bridge/history.mjs), and the device ops it relies on (status / sessionMeta / watch / versioned session).
//   node test/history.mjs
// Part 1 uses a fake device that counts every call, to prove WHEN the device is contacted. Part 2 runs real processes (OIDC coordinator + a real
// device with a fixture home): read a chat, then pause or kill the device and read it again from the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createHistory } from '../bridge/history.mjs';
import { createFakeTsidp, IDENTITIES, CLIENT } from './fake-tsidp.mjs';
import { BRIDGE, WORK, TEST_DIR, sleep, SID, SID2, fixtures } from './lib.mjs';

const fx = fixtures();
const TMP = path.join(WORK, 'history-unit'); fs.rmSync(TMP, { recursive: true, force: true }); fs.mkdirSync(TMP, { recursive: true });
const uuid = (n) => `5c5c5c5c-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ------------------------------------------------------------------ part 1: a fake device
function fakeDevice({ watchSupported = true } = {}) {
  const d = { rows: new Map(), items: new Map(), cwd: '/p', calls: { watch: 0, sessionMeta: 0, session: 0, info: 0, other: 0 }, sinks: new Set(), online: true, ver: 1 };
  const row = (id) => d.rows.get(id);
  d.add = (id, title, items, updatedAt = Date.now()) => { d.rows.set(id, { id, title, version: `v${d.ver++}`, updatedAt, running: false, waiting: false }); d.items.set(id, items); };
  d.emit = (e) => { for (const s of d.sinks) s.write(e); };
  d.change = (id, items, extra = {}) => { d.items.set(id, items); Object.assign(row(id), { version: `v${d.ver++}`, updatedAt: Date.now(), ...extra }); d.emit({ kind: 'delta', at: Date.now(), changed: [row(id)], removed: [] }); };
  d.remove = (id) => { d.rows.delete(id); d.emit({ kind: 'delta', at: Date.now(), changed: [], removed: [id] }); };
  d.disconnect = () => { d.online = false; for (const s of d.sinks) s.end(); d.sinks.clear(); };
  d.reconnect = () => { d.online = true; };
  const offline = { status: 503, body: { error: 'device offline: dev' } };
  const iface = {
    async call(op, p) {
      if (!d.online) return offline;
      if (op === 'sessionMeta') { d.calls.sessionMeta++; return { status: 200, body: (p.ids || []).filter((i) => d.rows.has(i)).map((i) => ({ id: i, title: d.rows.get(i).title, cwd: d.cwd })) }; }
      if (op === 'session') {
        d.calls.session++; const items = d.items.get(p.id); if (!items) return { status: 404, body: { error: 'not found' } };
        const total = items.length, limit = Math.min(Number(p.limit) || 60, 500), end = Math.min(Number(p.before ?? total), total), start = Math.max(0, end - limit);
        return { status: 200, body: { cwd: d.cwd, title: d.rows.get(p.id).title, total, start, items: items.slice(start, end), ...(p.withVersion ? { version: row(p.id).version } : {}) } };
      }
      if (op === 'info') { d.calls.info++; return { status: 200, body: { name: 'fake', folders: ['/p'], version: 3 } }; }
      d.calls.other++; return { status: 200, body: [] };
    },
    async stream(op, p, sink) {
      if (!d.online) return offline;
      if (op !== 'watch' || !watchSupported) return { status: 404, body: { error: 'not found' } };
      d.calls.watch++; sink.open(); sink.write({ kind: 'snapshot', at: Date.now(), sessions: [...d.rows.values()] }); d.sinks.add(sink);
      return { close() { d.sinks.delete(sink); } };
    },
  };
  d.scope = (owner = 'alice', known = ['dev']) => ({ knows: (id) => known.includes(id), key: (id) => `${owner}~${id}`, defaultId: known[0], resolve: () => iface });
  return d;
}
const items = (n, tag = 'm') => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `${tag}${i}` }));
const H = (extra = {}) => createHistory({ dir: path.join(TMP, crypto.randomUUID()), log: () => {}, snapshotWaitMs: 500, ...extra });
const get = (h, R, op, params = {}) => h.handle(R, undefined, op, params);

test('session list: built from the device status + titles fetched once; later lists need no device call', async () => {
  const d = fakeDevice(), h = H(), R = d.scope();
  d.add(uuid(1), 'old chat', items(4), 1000); d.add(uuid(2), 'newer chat', items(4), 2000); d.add(uuid(3), 'running chat', items(4), 500);
  d.rows.get(uuid(3)).running = true; d.rows.get(uuid(3)).waiting = true; d.rows.get(uuid(3)).updatedAt = 3000;
  const r = await get(h, R, 'sessions');
  assert.deepEqual(r.body.map((x) => x.id), [uuid(3), uuid(2), uuid(1)]);                       // running first, then newest
  assert.deepEqual(r.body[0], { id: uuid(3), title: 'running chat', cwd: '/p', updatedAt: 3000, running: true, waiting: true });
  assert.deepEqual(Object.keys(r.body[1]), ['id', 'title', 'cwd', 'updatedAt']);                  // idle rows carry no live flags, as the device's own list
  assert.equal(d.calls.watch, 1); assert.equal(d.calls.sessionMeta, 1);
  for (let i = 0; i < 5; i++) await get(h, R, 'sessions');
  assert.equal(d.calls.sessionMeta, 1); assert.equal(d.calls.watch, 1);                         // nothing more asked of the device
  d.add(uuid(4), 'brand new', items(2), 5000); d.emit({ kind: 'delta', at: 1, changed: [d.rows.get(uuid(4))], removed: [] });
  const withNew = (await get(h, R, 'sessions')).body; assert.deepEqual(withNew.map((x) => x.id), [uuid(3), uuid(4), uuid(2), uuid(1)]); assert.equal(d.calls.sessionMeta, 2); // (running first) and only the new id was fetched
  d.remove(uuid(1)); assert.ok(!(await get(h, R, 'sessions')).body.some((x) => x.id === uuid(1)));         // deleted on the device: gone
  d.rows.get(uuid(2)).running = true; d.emit({ kind: 'delta', at: 2, changed: [d.rows.get(uuid(2))], removed: [] });
  assert.equal((await get(h, R, 'sessions')).body.find((x) => x.id === uuid(2)).running, true);   // live state follows the watch stream
});

test('chat pages: served from the cache while the version is unchanged; any change refetches; nothing is merged across versions', async () => {
  const d = fakeDevice(), h = H(), R = d.scope(), id = uuid(10);
  d.add(id, 'chat', items(100, 'a'));
  await get(h, R, 'sessions');
  const page = { id, limit: '60', before: null };
  const first = await get(h, R, 'session', page);
  assert.equal(first.body.items.length, 60); assert.ok(!('version' in first.body));                  // the cache key never reaches the client
  assert.equal(d.calls.session, 1);
  for (let i = 0; i < 4; i++) assert.deepEqual((await get(h, R, 'session', page)).body, first.body);
  assert.equal(d.calls.session, 1);
  const older = await get(h, R, 'session', { id, limit: '60', before: String(first.body.start) });  // an older page: its own entry
  assert.equal(d.calls.session, 2); await get(h, R, 'session', { id, limit: '60', before: String(first.body.start) }); assert.equal(d.calls.session, 2);
  // a later tool_result fills in an EARLIER item (not append-only): the version changes, so every page is refetched
  const changed = items(100, 'a'); changed[10] = { role: 'tool_use', id: 't', name: 'Bash', input: 'ls', result: 'now with a result' };
  d.change(id, changed);
  const again = await get(h, R, 'session', { id, limit: '60', before: String(first.body.start) });
  assert.equal(again.body.items.find((x) => x.id === 't')?.result, 'now with a result'); assert.equal(d.calls.session, 3);
  const grown = [...changed, ...items(5, 'z')]; d.change(id, grown);
  assert.equal((await get(h, R, 'session', page)).body.total, 105);                                  // a new message: the newest page is fresh
  assert.equal((await get(h, R, 'session', { ...page, limit: '10' })).body.items.length, 10);        // another size is another entry
  assert.equal(await get(h, R, 'session', { id, limit: null }), null);                                // the legacy whole-transcript shape: straight to the device
  assert.equal(await get(h, R, 'session', { id: 'not-a-uuid', limit: '5' }), null);
  assert.equal((await get(h, R, 'session', { id: uuid(99), limit: '5' })).status, 404);               // an unknown session is the device's 404, not cached
  assert.equal(older.body.start, first.body.start - 60 < 0 ? 0 : first.body.start - 60);
});

test('concurrent reads of the same missing page share one device call', async () => {
  const d = fakeDevice(), h = H(), R = d.scope(), id = uuid(11); d.add(id, 'chat', items(30));
  await get(h, R, 'sessions');
  const rs = await Promise.all(Array.from({ length: 8 }, () => get(h, R, 'session', { id, limit: '60' })));
  assert.equal(d.calls.session, 1); assert.ok(rs.every((x) => x.body.items.length === 30));
});

test('offline device: the last list, info and pages are served; nothing cached is a normal miss', async () => {
  const d = fakeDevice(), h = H(), R = d.scope(), a = uuid(20), b = uuid(21);
  d.add(a, 'read chat', items(10), 2000); d.add(b, 'unread chat', items(10), 1000); d.rows.get(a).running = true;
  const live = await get(h, R, 'sessions'); assert.equal(live.body[0].running, true);
  const info = await get(h, R, 'info'); assert.equal(info.body.name, 'fake');
  const page = await get(h, R, 'session', { id: a, limit: '60' });
  d.disconnect(); const calls = JSON.stringify(d.calls);
  const off = await get(h, R, 'sessions'); assert.deepEqual(off.body.map((x) => x.id), [a, b]); assert.ok(off.body.every((x) => !x.running && !x.waiting));   // flags dropped: it is not running anywhere we can see
  assert.deepEqual((await get(h, R, 'session', { id: a, limit: '60' })).body, page.body);
  assert.deepEqual((await get(h, R, 'info')).body, info.body);
  assert.equal(await get(h, R, 'session', { id: b, limit: '60' }), null);                               // never read: pass through (the usual 503)
  assert.equal((await get(h, R, 'status')).body.online, false);
  assert.equal(JSON.stringify(d.calls), calls);                                                         // not one call to the device
  d.reconnect(); const back = await get(h, R, 'sessions'); assert.equal(back.body[0].running, true);   // it came back: followed again, live flags again
});

test('the cache survives a coordinator restart (state and pages are on disk)', async () => {
  const dir = path.join(TMP, 'restart'), d = fakeDevice(), R = d.scope(), a = uuid(30);
  d.add(a, 'persisted chat', items(12), 2000);
  const h1 = createHistory({ dir, log: () => {}, snapshotWaitMs: 300 }); await get(h1, R, 'sessions'); const page = await get(h1, R, 'session', { id: a, limit: '60' }); await get(h1, R, 'info');
  await sleep(800);                                                                                   // (state is written shortly after a change)
  d.disconnect();
  const h2 = createHistory({ dir, log: () => {}, snapshotWaitMs: 300 });
  assert.deepEqual((await get(h2, R, 'sessions')).body.map((x) => x.title), ['persisted chat']);
  assert.deepEqual((await get(h2, R, 'session', { id: a, limit: '60' })).body, page.body);
  assert.equal((await get(h2, R, 'info')).body.name, 'fake');
  for (const f of walk(dir)) assert.equal(fs.statSync(f).mode & 0o077, 0, `${f} is private`);
});
function walk(d) { return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])); }

test('accounts are isolated: another account, or an id this account does not know, never reaches a cache', async () => {
  const dir = path.join(TMP, 'iso'), h = createHistory({ dir, log: () => {}, snapshotWaitMs: 300 });
  const da = fakeDevice(), db = fakeDevice(), alice = da.scope('alice', ['laptop']), bob = db.scope('bob', ['laptop']), a = uuid(40), b = uuid(41);
  da.add(a, 'alice secret plans', items(6, 'alice-'), 2000); db.add(b, 'bob chat', items(6, 'bob-'), 1000);
  await get(h, alice, 'sessions'); await get(h, alice, 'session', { id: a, limit: '60' });
  await get(h, bob, 'sessions');
  assert.deepEqual((await get(h, bob, 'sessions')).body.map((x) => x.title), ['bob chat']);              // same device id "laptop", different cache
  for (const op of ['sessions', 'session', 'info', 'status']) assert.equal(await h.handle(alice, 'desktop', op, { id: a, limit: '60' }), null, `${op}: a device alice does not have, while online`); // (the real scope answers 404 next)
  da.disconnect(); db.disconnect();
  assert.ok(!JSON.stringify((await get(h, bob, 'sessions')).body).includes('alice'));
  assert.equal(await get(h, bob, 'session', { id: a, limit: '60' }), null);                               // alice's session id on bob's device: no cache entry, nothing served
  assert.equal(await h.handle(alice, 'desktop', 'sessions', {}), null);                                  // a device alice does not have: the normal path (404)
  assert.equal(await h.handle(alice, 'desktop', 'session', { id: a, limit: '60' }), null);
  assert.equal((await h.handle(alice, 'laptop', 'session', { id: a, limit: '60' })).status, 200);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort(), ['alice.db', 'bob.db']);   // one database file per account
});

test('storage: one private database file per account; the first version\'s file cache is removed', async () => {
  const dir = path.join(TMP, 'legacy'); fs.mkdirSync(path.join(dir, 'oldowner~dev', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'oldowner~dev', 'state.json'), '{}'); fs.writeFileSync(path.join(dir, 'oldowner~dev', 'pages', 'x.json'), '{}');
  const d = fakeDevice(), R = d.scope('owner1'), h = createHistory({ dir, log: () => {}, snapshotWaitMs: 300 }); d.add(uuid(90), 'chat', items(3));
  assert.ok(!fs.existsSync(path.join(dir, 'oldowner~dev')));                                              // dropped: it was only a cache
  await get(h, R, 'sessions'); await get(h, R, 'session', { id: uuid(90), limit: '60' }); await sleep(700);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.endsWith('-wal') && !f.endsWith('-shm')), ['owner1.db']);
  for (const f of walk(dir)) assert.equal(fs.statSync(f).mode & 0o077, 0, `${f} is private`);
  assert.equal(h.size().pages, 1);
});

test('a device without watch support is passed through, and the cache stays within its byte budget', async () => {
  const old = fakeDevice({ watchSupported: false }), h = H(), R = old.scope(), id = uuid(50); old.add(id, 'chat', items(3));
  for (const op of ['sessions', 'status', 'session']) assert.equal(await get(h, R, op, { id, limit: '10' }), null, op);
  const d = fakeDevice(), small = H({ maxBytes: 6000 }), R2 = d.scope(); await get(small, R2, 'sessions');
  for (let i = 0; i < 12; i++) { const s = uuid(60 + i); d.add(s, 't' + i, items(40, 'long text '.repeat(10))); d.emit({ kind: 'delta', at: 1, changed: [d.rows.get(s)], removed: [] }); await get(small, R2, 'session', { id: s, limit: '60' }); }
  const sz = small.size(); assert.ok(sz.pages > 0 && sz.pages < 12, `evicted old pages (${sz.pages} left)`); assert.ok(sz.bytes <= 6000, `within the budget (${sz.bytes} bytes)`);
});

// ------------------------------------------------------------------ part 1b: one list of every device, and full-text search
// An account with several fake devices: { id: fakeDevice }. `connected` follows each device's online flag.
const multi = (owner, devices) => ({
  list: () => Object.entries(devices).map(([id, d]) => ({ id, name: 'Name of ' + id, connected: d.online })),
  knows: (id) => id in devices, key: (id) => `${owner}~${id}`, defaultId: Object.keys(devices)[0],
  resolve: (id) => devices[id].scope(owner, [id]).resolve(id),
});
const textItems = (...texts) => texts.map((t, i) => (i % 2 ? { role: 'assistant', text: t } : { role: 'user', text: t }));
const indexedAll = async (h, R, ms = 6000) => { const t0 = Date.now(); for (;;) { const r = await h.all(R, {}); const p = r.body.indexing; if (p.total && p.done === p.total) return p; if (Date.now() - t0 > ms) throw new Error('index did not finish ' + JSON.stringify(p)); await sleep(60); } };
const HS = (extra = {}) => H({ quietMs: 0, indexEveryMs: 40, ...extra });

test('the query a user types can never be an FTS syntax error', async () => {
  const d = fakeDevice(), h = HS(), R = multi('alice', { dev: d }); d.add(uuid(100), 'chat', textItems('hello world', 'docker-compose build')); await h.all(R, {});
  for (const q of ['', '   ', '"', '""', 'foo-bar', 'a:b', '(x', 'x)', 'NEAR(a b)', 'a OR b', 'AND', 'x*', '*', '"exact phrase" tail', '日本語', "it's", 'a"b', '^x', 'col:val', '{x}', '-', '+', '\\', 'a'.repeat(5000), '\u0000 x'])
    assert.equal((await h.search(R, { q })).status, 200, `query ${JSON.stringify(q).slice(0, 40)}`);
  assert.equal(h.ftsQuery('docker-compose build'), '"docker-compose" "build"*');
  assert.equal(h.ftsQuery('"exact phrase" tail'), '"exact phrase" "tail"*');
  assert.equal(h.ftsQuery('   '), null); assert.equal(h.ftsQuery('---'), null);
});

test('sessionsAll: every device of the account in one list, tagged, filterable, offline devices included', async () => {
  const mac = fakeDevice(), srv = fakeDevice(), other = fakeDevice(), h = HS(), R = multi('alice', { mac, srv }), Rb = multi('bob', { laptop: other });
  mac.cwd = '/work/a'; srv.cwd = '/srv/b';
  mac.add(uuid(110), 'mac chat one', textItems('x'), 3000); mac.add(uuid(111), 'mac chat two', textItems('x'), 1000);
  srv.add(uuid(112), 'server chat', textItems('x'), 2000); other.add(uuid(113), 'bobs private chat', textItems('x'), 9000);
  mac.rows.get(uuid(111)).running = true; mac.rows.get(uuid(111)).waiting = true;
  const r = (await h.all(R, {})).body;
  assert.deepEqual(r.sessions.map((x) => x.id), [uuid(111), uuid(110), uuid(112)]);                    // running first, then newest, from BOTH devices
  assert.deepEqual(r.sessions.map((x) => x.device), ['mac', 'mac', 'srv']); assert.equal(r.sessions[2].deviceName, 'Name of srv'); assert.equal(r.total, 3);
  assert.ok(!JSON.stringify(r).includes('bob'));
  const f = async (o) => (await h.all(R, o)).body.sessions.map((x) => x.id);
  assert.deepEqual(await f({ only: 'srv' }), [uuid(112)]); assert.deepEqual(await f({ cwd: '/work/a' }), [uuid(111), uuid(110)]);
  assert.deepEqual(await f({ cwd: '/work' }), [uuid(111), uuid(110)]); assert.deepEqual(await f({ cwd: '/wor' }), []);   // a folder includes its subfolders, but is not a prefix of a name
  assert.deepEqual(await f({ status: 'running' }), [uuid(111), uuid(110), uuid(112)]);                                    // (no status filter any more: ignored)
  assert.deepEqual(await f({ q: 'SERVER' }), [uuid(112)]); assert.deepEqual(await f({ only: 'nope' }), []);
  srv.disconnect();                                                                                    // the server goes away: its sessions stay in the list, marked
  const off = (await h.all(R, {})).body.sessions.find((x) => x.id === uuid(112)); assert.equal(off.offline, true); assert.ok(!off.running);
  assert.deepEqual((await h.all(Rb, {})).body.sessions.map((x) => x.id), [uuid(113)]);                  // bob has his own
});

test('search: full text over every device, found while a device is offline, re-indexed on change, forgotten on delete, never across accounts', async () => {
  const mac = fakeDevice(), srv = fakeDevice(), other = fakeDevice(), h = HS(), R = multi('alice', { mac, srv }), Rb = multi('bob', { laptop: other });
  mac.add(uuid(120), 'plan the migration', textItems('plan the migration', 'We should use SQLite with write-ahead logging.', 'and tailscale serve?', 'Yes: tailscale serve works.'), 3000);
  mac.items.get(uuid(120)).push({ role: 'tool_use', id: 't1', name: 'Bash', input: 'docker compose build clauderemote', result: 'ignored output text zebra' });
  srv.add(uuid(121), 'server cleanup', textItems('clean the nix store', 'ran nix-collect-garbage on omscloset'), 2000);
  other.add(uuid(122), 'bobs notes', textItems('my secret recipe for pancakes', 'ok'), 1000);
  const p = await indexedAll(h, R); assert.equal(p.total, 2); await indexedAll(h, Rb);
  const s1 = (await h.search(R, { q: 'sqlite' })).body;
  assert.equal(s1.results.length, 1); assert.equal(s1.results[0].id, uuid(120)); assert.equal(s1.results[0].device, 'mac'); assert.equal(s1.results[0].title, 'plan the migration');
  assert.equal(s1.results[0].hits[0].role, 'assistant'); assert.equal(s1.results[0].hits[0].idx, 1); assert.match(s1.results[0].hits[0].snippet, /‹SQLite›/);   // the hit says WHERE (message index) and shows it
  assert.equal(s1.indexing.done, 2);
  assert.equal((await h.search(R, { q: 'docker compose' })).body.results[0].hits[0].role, 'tool');       // tool calls are searchable ...
  assert.equal((await h.search(R, { q: 'zebra' })).body.results.length, 0);                              // ... their (bulky) output is not
  assert.equal((await h.search(R, { q: 'garbage nix' })).body.results[0].device, 'srv');               // all words must match, from the OTHER device
  assert.equal((await h.search(R, { q: 'tailsc' })).body.results[0].id, uuid(120));                       // the last word is a prefix
  assert.deepEqual((await h.search(R, { q: 'tailscale', only: 'srv' })).body.results, []);
  assert.deepEqual((await h.search(R, { q: 'pancakes' })).body.results, []);                              // bob's text is not alice's to find
  assert.equal((await h.search(Rb, { q: 'pancakes' })).body.results[0].device, 'laptop');
  assert.deepEqual((await h.search(Rb, { q: 'sqlite' })).body.results, []);
  srv.disconnect();
  const off = (await h.search(R, { q: 'garbage' })).body.results[0]; assert.equal(off.device, 'srv'); assert.equal(off.offline, true);    // offline devices stay searchable
  // the chat changes: old text goes, new text arrives (re-indexed because its version changed)
  mac.change(uuid(120), textItems('plan the migration', 'We should use PostgreSQL instead.'));
  for (let i = 0; i < 100 && !(await h.search(R, { q: 'postgresql' })).body.results.length; i++) await sleep(60);
  assert.equal((await h.search(R, { q: 'postgresql' })).body.results.length, 1); assert.equal((await h.search(R, { q: 'sqlite' })).body.results.length, 0);
  // a RUNNING chat is not indexed while it runs (its version changes every moment) and is once it stops
  mac.add(uuid(123), 'live chat', textItems('building the quasar widget', 'done'), 4000); mac.rows.get(uuid(123)).running = true; mac.emit({ kind: 'delta', at: 1, changed: [mac.rows.get(uuid(123))], removed: [] });
  await sleep(400); assert.equal((await h.search(R, { q: 'quasar' })).body.results.length, 0);
  mac.change(uuid(123), mac.items.get(uuid(123)), { running: false });
  for (let i = 0; i < 100 && !(await h.search(R, { q: 'quasar' })).body.results.length; i++) await sleep(60);
  assert.equal((await h.search(R, { q: 'quasar' })).body.results.length, 1);
  // deleted on the device: gone from the results
  const before = h.size().messages;
  mac.remove(uuid(123)); await sleep(900);
  assert.equal((await h.search(R, { q: 'quasar' })).body.results.length, 0);
  assert.ok(h.size().messages > 0 && h.size().messages < before, `the deleted session's text is removed from the index too (${before} -> ${h.size().messages})`);
});

// ------------------------------------------------------------------ part 2: real processes
const PORT = 7986, BASE = `http://127.0.0.1:${PORT}`, WSU = `ws://127.0.0.1:${PORT}`, DATA = path.join(WORK, 'history-data');
fs.rmSync(DATA, { recursive: true, force: true });
const { idp, close: closeIdp } = await createFakeTsidp({ redirects: [`${BASE}/auth/callback`, `${BASE}/auth/device/callback`] });
const children = new Set();
const spawnNode = (script, env, name) => { const log = fs.openSync(path.join(WORK, `hist-${name}.log`), 'a'); const c = spawn(process.execPath, [path.join(BRIDGE, script)], { cwd: BRIDGE, env: { ...process.env, ...env }, stdio: ['ignore', log, log] }); children.add(c); c.on('exit', () => children.delete(c)); return c; };
test.after(() => { for (const c of children) { try { c.kill('SIGCONT'); } catch {} c.kill('SIGTERM'); } closeIdp(); });
let coord, dev;
const startCoord = async () => { coord = spawnNode('coordinator-main.mjs', { BIND_HOST: '127.0.0.1', PORT: String(PORT), SERVE_LOOPBACK: '1', CR_OIDC_ISSUER: idp.url, CR_OIDC_CLIENT_ID: CLIENT.id, CR_OIDC_CLIENT_SECRET: CLIENT.secret, CR_PUBLIC_URL: BASE, CR_DATA_DIR: DATA }, 'coord'); for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/auth/config'); return; } catch { await sleep(100); } } throw new Error('coordinator did not start'); };
const stopCoord = async () => { coord.kill('SIGTERM'); await sleep(500); };
const startDevice = (who, home, tag) => { idp.who = who; const runs = path.join(WORK, 'runs-h-' + tag), cr = path.join(WORK, 'cr-h-' + tag); fs.mkdirSync(runs, { recursive: true }); fs.mkdirSync(cr, { recursive: true });
  return spawnNode('device-main.mjs', { HOME: home, CR_HOME: cr, RUNS_DIR: runs, CR_HARNESSES: process.env.CR_HARNESSES ?? 'claude', CLAUDE_BIN: path.join(TEST_DIR, 'fake-claude.mjs'), CR_COORDINATOR: `${WSU}/device`, CR_INSECURE_WS: '1', CR_DEVICE_NAME: tag, CR_DEVICE_TOKEN: '' }, 'dev-' + tag); };
async function login(who) { idp.who = who; const r1 = await fetch(BASE + '/auth/login', { redirect: 'manual' }), cookie = r1.headers.get('set-cookie').split(';')[0]; const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' }); const r3 = await fetch(r2.headers.get('location'), { headers: { cookie }, redirect: 'manual' }); return /data-t="([^"]+)"/.exec(await r3.text())[1]; }
const api = async (tok, p, ms = 8000) => { const t0 = Date.now(), r = await fetch(BASE + p, { headers: { authorization: 'Bearer ' + tok }, signal: AbortSignal.timeout(ms) }); return { status: r.status, body: await r.json().catch(() => null), ms: Date.now() - t0 }; };
async function until(fn, ms = 12000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out'); await sleep(100); } }
const online = (tok, id) => until(async () => (await api(tok, '/api/devices')).body.devices.some((x) => x.id === id && x.connected));
const proj = path.join(fx.home, '.claude', 'projects', '-proj');
let A;

test('real device: the status / sessionMeta / watch ops exist, and `version` only appears when asked for', async () => {
  await startCoord(); dev = startDevice(IDENTITIES.alice, fx.home, 'alice'); A = await login(IDENTITIES.alice); await online(A, 'alpha-mac');
  const sess = await api(A, '/api/sessions'); assert.ok(sess.body.some((s) => s.id === SID && s.title === 'hello there'));
  const page = await api(A, `/api/sessions/${SID}?limit=20`); assert.equal(page.status, 200); assert.ok(!('version' in page.body)); assert.equal(page.body.items.length, 20);
  const st = await api(A, '/api/status'); assert.equal(st.status, 200); assert.equal(st.body.online, true); assert.ok(st.body.sessions.find((s) => s.id === SID)?.version);
});

test('real device: reading from the server needs no device (paused), and survives the device being killed', async () => {
  const url = `/api/sessions/${SID}?limit=20`, warm = await api(A, url);
  dev.kill('SIGSTOP');                                                                                  // frozen: any call to it would hang
  const t0 = Date.now(); const list = await api(A, '/api/sessions', 3000), page = await api(A, url, 3000), page2 = await api(A, url, 3000);
  assert.deepEqual(page.body, warm.body); assert.deepEqual(page2.body, warm.body); assert.ok(list.body.some((s) => s.id === SID));
  assert.ok(Date.now() - t0 < 2500, `served without the device (${Date.now() - t0} ms)`);
  dev.kill('SIGCONT'); dev.kill('SIGTERM'); await sleep(700);
  const gone = (await api(A, '/api/devices')).body.devices.find((x) => x.id === 'alpha-mac'); assert.equal(gone.connected, false);
  assert.deepEqual((await api(A, url)).body, warm.body);                                                 // device offline: same content
  assert.ok((await api(A, '/api/sessions')).body.some((s) => s.id === SID));
  assert.equal((await api(A, '/api/info')).status, 200);
  assert.equal((await api(A, `/api/sessions/${SID2}?limit=20`)).status, 503);                            // never read while the device was here: the usual "offline"
});

test('real coordinator restart with the device still offline: list and read pages come from disk', async () => {
  const warm = (await api(A, `/api/sessions/${SID}?limit=20`)).body;
  await stopCoord(); await startCoord();
  assert.ok((await api(A, '/api/sessions')).body.some((s) => s.id === SID));
  assert.deepEqual((await api(A, `/api/sessions/${SID}?limit=20`)).body, warm);
  assert.ok(!JSON.stringify(walk(DATA)).includes('credentials.json.tmp'));
});

test('real device back: a changed chat is refetched (never served stale), new sessions appear, a deleted one goes', async () => {
  dev = startDevice(IDENTITIES.alice, fx.home, 'alice'); await online(A, 'alpha-mac');
  const url = `/api/sessions/${SID}?limit=500`, before = (await api(A, url)).body;
  const calls = []; // append a message to the transcript on the device
  fs.appendFileSync(path.join(proj, SID + '.jsonl'), JSON.stringify({ type: 'user', message: { content: 'a brand new question' } }) + '\n');
  fs.writeFileSync(path.join(proj, uuid(70) + '.jsonl'), JSON.stringify({ type: 'user', cwd: '/x', message: { content: 'a second brand new session' } }) + '\n');
  const after = await until(async () => { const r = (await api(A, url)).body; return r.total > before.total && r; }, 15000);   // the watch tick (<= 3 s) reports the new version
  assert.equal(after.items[after.items.length - 1].text, 'a brand new question');
  assert.ok((await until(async () => (await api(A, '/api/sessions')).body.find((s) => s.id === uuid(70)), 15000)).title.includes('second brand new'));
  fs.rmSync(path.join(proj, uuid(70) + '.jsonl'));
  await until(async () => !(await api(A, '/api/sessions')).body.some((s) => s.id === uuid(70)), 15000);
  void calls;
});

test('real accounts: bob never gets alice\'s cached history, online or not', async () => {
  idp.who = IDENTITIES.bobsame; const B = await login(IDENTITIES.bobsame);
  const bobHome = path.join(WORK, 'home-hbob'); fs.mkdirSync(path.join(bobHome, '.claude', 'projects', '-b'), { recursive: true });
  fs.writeFileSync(path.join(bobHome, '.claude', 'projects', '-b', uuid(80) + '.jsonl'), JSON.stringify({ type: 'user', cwd: '/bob', message: { content: 'only on bobs side' } }) + '\n');
  const bd = startDevice(IDENTITIES.bobsame, bobHome, 'bob'); await online(B, 'alpha-mac');                  // bob's device has the SAME id as alice's: "alpha-mac"
  const bl = (await api(B, '/api/sessions')).body; assert.deepEqual(bl.map((s) => s.id), [uuid(80)]);
  assert.equal((await api(B, `/api/sessions/${SID}?limit=20`)).status, 404);                              // alice's session is not on bob's device
  bd.kill('SIGTERM'); await sleep(700);                                                                    // bob's device offline: his cache still holds only his own
  const off = await api(B, '/api/sessions'); assert.deepEqual(off.body.map((s) => s.id), [uuid(80)]); assert.ok(!JSON.stringify(off.body).includes('hello there'));
  assert.equal((await api(B, `/api/sessions/${SID}?limit=20`)).status === 200, false);
  assert.equal((await api(B, '/api/sessions?device=bobs-laptop')).status, 404);
  assert.ok((await api(A, '/api/sessions')).body.some((s) => s.id === SID));                              // and alice is unaffected
});

test('real devices: one list and full-text search across the account, working with a device offline, nothing of the other account', async () => {
  await online(A, 'alpha-mac');                                                                          // (alice's device from the previous test is still running)
  const all = await api(A, '/api/allsessions');                                                          // (the route must not be mistaken for a session id)
  assert.equal(all.status, 200); assert.ok(all.body.sessions.length >= 2); assert.ok(all.body.sessions.every((x) => x.device === 'alpha-mac' && x.title));
  assert.ok(all.body.sessions.some((x) => x.id === SID && x.title === 'hello there'));
  assert.ok((await api(A, '/api/allsessions?cwd=/proj')).body.sessions.some((x) => x.id === SID));
  assert.equal((await api(A, '/api/allsessions?only=nobody')).body.sessions.length, 0);
  const done = await until(async () => { const r = (await api(A, '/api/search?q=hello')).body; return r.indexing.total && r.indexing.done === r.indexing.total && r; }, 40000);
  assert.ok(done.results.some((x) => x.id === SID && x.device === 'alpha-mac' && x.hits.length && /‹[Hh]ello›/.test(x.hits[0].snippet)), 'search results: ' + JSON.stringify(done));
  assert.equal((await api(A, '/api/search?q=' + encodeURIComponent('"(:*-^ OR '))).status, 200);          // no query can break it
  assert.equal((await api(A, '/api/search?q=')).body.results.length, 0);
  dev.kill('SIGTERM'); await sleep(900);                                                                  // the device goes away
  const offSearch = (await api(A, '/api/search?q=hello')).body; assert.ok(offSearch.results.some((x) => x.id === SID && x.offline === true), 'offline search: ' + JSON.stringify(offSearch) + ' devices ' + JSON.stringify((await api(A, '/api/devices')).body));
  assert.ok((await api(A, '/api/allsessions')).body.sessions.some((x) => x.id === SID && x.offline === true));
  // bob: his own device (same node name as alice's) sees only his own
  const B = await login(IDENTITIES.bobsame);
  const bobHome2 = path.join(WORK, 'home-hbob2'); fs.mkdirSync(path.join(bobHome2, '.claude', 'projects', '-b'), { recursive: true });
  fs.writeFileSync(path.join(bobHome2, '.claude', 'projects', '-b', uuid(81) + '.jsonl'), JSON.stringify({ type: 'user', cwd: '/bob', message: { content: 'pancakes for bob only' } }) + '\n');
  const bd = startDevice(IDENTITIES.bobsame, bobHome2, 'bob2'); await online(B, 'alpha-mac');
  await until(async () => (await api(B, '/api/search?q=pancakes')).body.results.length, 40000);
  assert.deepEqual((await api(B, '/api/search?q=hello')).body.results, []);                               // alice's chat text is not his to find
  assert.ok(!JSON.stringify((await api(B, '/api/allsessions')).body).includes('hello there'));
  assert.equal((await api(A, '/api/search?q=pancakes')).body.results.length, 0);
  bd.kill('SIGTERM');
});
