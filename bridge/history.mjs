// The coordinator's cache of each device's session history (OIDC mode, see accounts.mjs). The device stays the source of truth; this exists
// so that listing sessions and simply READING a chat does not need the device, most of the time, and keeps working while it is offline.
//
//   list      The coordinator subscribes to the device's `watch` stream (a snapshot of every session's status, then deltas) and so always
//             knows every session's id, `version`, `updatedAt` and running / waiting state. Titles and working directories are fetched with
//             `sessionMeta` (the title can change: an AI title or a rename is appended later, so a quiet session is re-read when its version moves). The `sessions` reply is built from that, in the device's own shape.
//   contents  `session` pages are stored under (session, limit, before) together with the session's `version`. A page is served from the
//             cache while the version the device last reported equals the page's. Any change (a new message, a tool result arriving for an
//             earlier item, a subagent step, a new secret) changes the version, and the next read goes to the device and refills. Pages are
//             never merged across versions: the device's items are not append-only.
//   offline   A device that is not connected gets the last cached list / info / page (running flags dropped); no cache -> the usual 503.
//   all       `sessionsAll`: the lists of ALL the account's devices in one (offline devices included), tagged with their device.
//   search    A full-text index (SQLite FTS5) of every session's messages on every device of the account, filled in the background from the
//             devices' own masked `session` pages (so secret values never reach it), one quiet session at a time, re-indexed when a session's
//             version changes. `search` works while a device is offline (it searches what was indexed).
//   Live state (running / waiting, the events of a running chat) always comes from the device: `chat` and `events` are never cached.
//
// Storage: one SQLite database per account (`<dir>/<account>.db`, node:sqlite, WAL, mode 0600), so an account's data is one file that can be
// backed up or deleted as a unit. Tables: device (info, snapshot time), session (the persisted list), page (cached pages, with a byte budget
// evicted least-recently-used), msgs + msgfts (the search index: text of user / assistant messages and tool calls, NOT subject to the page
// budget) and indexed (which version of each session is in the index). Live flags are never stored.
//
// The device must support `watch` / `status` / `sessionMeta`; one that does not (404) is passed through untouched. Isolation: callers pass
// the account's scope `R`, and a device the scope does not know is never answered from here.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mergeRows } from './sessions-merge.mjs';

const OPS = new Set(['sessions', 'session', 'info', 'status']);
const UUID = /^(?:[0-9a-f-]{36}|[a-z][a-z0-9-]*:[\w.-]{1,128})$/i; // session ids: Claude Code UUIDs, or `<harness>:<id>` (see harnesses.mjs)
const OWNER = /^[A-Za-z0-9]{1,64}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOUCH_MS = 60_000;          // a page's "last used" is refreshed at most this often (reads should not cause writes)
const ITEM_CHARS = 20_000;        // one indexed message is cut at this
const SESSION_CHARS = 2_000_000;  // and one session's index text at this (newest messages first)
const PER_DEVICE = 300;           // rows per device in the unified list

const SCHEMA = `
  PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000;
  CREATE TABLE IF NOT EXISTS device (dk TEXT PRIMARY KEY, info TEXT, snapshot_at INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS session (dk TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, updated_at REAL NOT NULL,
    has_meta INTEGER NOT NULL DEFAULT 0, title TEXT, cwd TEXT, meta_v TEXT, PRIMARY KEY (dk, id)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS page (dk TEXT NOT NULL, key TEXT NOT NULL, version TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL,
    used INTEGER NOT NULL, PRIMARY KEY (dk, key)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS page_used ON page (used);
  CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY, dk TEXT NOT NULL, sid TEXT NOT NULL, idx INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS msgs_session ON msgs (dk, sid);
  CREATE VIRTUAL TABLE IF NOT EXISTS msgfts USING fts5(text, content='msgs', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER IF NOT EXISTS msgs_ai AFTER INSERT ON msgs BEGIN INSERT INTO msgfts(rowid, text) VALUES (new.id, new.text); END;
  CREATE TRIGGER IF NOT EXISTS msgs_ad AFTER DELETE ON msgs BEGIN INSERT INTO msgfts(msgfts, rowid, text) VALUES ('delete', old.id, old.text); END;
  CREATE TABLE IF NOT EXISTS indexed (dk TEXT NOT NULL, sid TEXT NOT NULL, version TEXT NOT NULL, items INTEGER NOT NULL, PRIMARY KEY (dk, sid)) WITHOUT ROWID;
  PRAGMA user_version = 2;`;

// What the user typed -> an FTS5 MATCH expression that cannot be a syntax error: every word is quoted ("quoted phrases" stay phrases), all
// must match, and the last word is a prefix. null when there is nothing to search for.
export function ftsQuery(q) {
  const toks = [];
  for (const m of String(q ?? '').slice(0, 200).matchAll(/"([^"]*)"|([^\s"]+)/g)) {
    const phrase = m[1] !== undefined, text = (m[1] ?? m[2]).replace(/["\u0000-\u001f]/g, ' ').trim();
    if (text && /[\p{L}\p{N}]/u.test(text)) toks.push({ text, phrase });
    if (toks.length >= 8) break;
  }
  if (!toks.length) return null;
  return toks.map((t, i) => `"${t.text}"${i === toks.length - 1 && !t.phrase ? '*' : ''}`).join(' ');
}

export function createHistory({ dir, maxBytes = 1 << 30, log = console.log, now = () => Date.now(), snapshotWaitMs = 4000, retryMs = 60000, quietMs = 15000, indexEveryMs = 3000 } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = { hits: 0, misses: 0, listFromCache: 0, indexed: 0 };
  // The first version of this cache kept one directory of JSON files per device. It is only a cache: drop it.
  for (const e of safeReaddir(dir, true)) if (e.isDirectory()) { try { fs.rmSync(path.join(dir, e.name), { recursive: true, force: true }); log(`history: removed the old file cache ${e.name}`); } catch {} }

  // ---- one database per account, opened on first use
  const dbs = new Map();
  function open(owner) {
    let h = dbs.get(owner); if (h) return h;
    const file = path.join(dir, owner + '.db');
    fs.closeSync(fs.openSync(file, 'a', 0o600));                       // created private; SQLite gives -wal / -shm the same mode
    const db = new DatabaseSync(file); db.exec(SCHEMA);
    h = { db, total: db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM page').get().n, q: {
      device: db.prepare('SELECT info, snapshot_at FROM device WHERE dk = ?'),
      putDevice: db.prepare('INSERT OR REPLACE INTO device (dk, info, snapshot_at) VALUES (?, ?, ?)'),
      sessions: db.prepare('SELECT id, version, updated_at, has_meta, title, cwd, meta_v FROM session WHERE dk = ?'),
      putSession: db.prepare('INSERT OR REPLACE INTO session (dk, id, version, updated_at, has_meta, title, cwd, meta_v) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
      delSession: db.prepare('DELETE FROM session WHERE dk = ? AND id = ?'),
      getPage: db.prepare('SELECT version, body, used FROM page WHERE dk = ? AND key = ?'),
      touchPage: db.prepare('UPDATE page SET used = ? WHERE dk = ? AND key = ?'),
      oldPage: db.prepare('SELECT bytes FROM page WHERE dk = ? AND key = ?'),
      putPage: db.prepare('INSERT OR REPLACE INTO page (dk, key, version, body, bytes, used) VALUES (?, ?, ?, ?, ?, ?)'),
      evict: db.prepare('SELECT dk, key, bytes FROM page ORDER BY used ASC LIMIT 25'),
      delPage: db.prepare('DELETE FROM page WHERE dk = ? AND key = ?'),
      indexedAll: db.prepare('SELECT sid, version FROM indexed WHERE dk = ?'),
      putIndexed: db.prepare('INSERT OR REPLACE INTO indexed (dk, sid, version, items) VALUES (?, ?, ?, ?)'),
      delIndexed: db.prepare('DELETE FROM indexed WHERE dk = ? AND sid = ?'),
      delMsgs: db.prepare('DELETE FROM msgs WHERE dk = ? AND sid = ?'),
      putMsg: db.prepare('INSERT INTO msgs (dk, sid, idx, role, text) VALUES (?, ?, ?, ?, ?)'),
      search: db.prepare("SELECT m.dk AS dk, m.sid AS sid, m.idx AS idx, m.role AS role, snippet(msgfts, 0, '‹', '›', '…', 14) AS snip FROM msgfts JOIN msgs m ON m.id = msgfts.rowid WHERE msgfts MATCH ? ORDER BY bm25(msgfts) LIMIT ?"),
    } };
    dbs.set(owner, h); return h;
  }
  const tx = (h, fn) => { h.db.exec('BEGIN'); try { fn(); h.db.exec('COMMIT'); } catch (e) { try { h.db.exec('ROLLBACK'); } catch {} throw e; } };

  const devs = new Map();
  function dev(dk) {
    let D = devs.get(dk); if (D) return D;
    const owner = dk.slice(0, dk.indexOf('~'));
    D = { dk, owner, R: null, devId: null, rows: new Map(), meta: new Map(), dirty: new Set(), removed: new Set(), info: null, snapshotAt: 0, watching: null, starting: null, noWatchUntil: 0,
      inflight: new Map(), metaFetch: null, timer: null, indexed: new Map(), changedAt: new Map(), indexFail: new Map(), metaRetried: new Set() };
    const h = open(owner);
    const d = h.q.device.get(dk); if (d) { try { D.info = d.info ? JSON.parse(d.info) : null; } catch {} D.snapshotAt = d.snapshot_at; }
    for (const r of h.q.sessions.all(dk)) {
      D.rows.set(r.id, { id: r.id, version: r.version, updatedAt: r.updated_at, running: false, waiting: false });
      if (r.has_meta) D.meta.set(r.id, { title: r.title, cwd: r.cwd, v: r.meta_v });
    }
    for (const r of h.q.indexedAll.all(dk)) D.indexed.set(r.sid, r.version);
    devs.set(dk, D); return D;
  }
  function persist(D) { // batched: one transaction for everything that changed in the last moment
    if (D.timer) return;
    D.timer = setTimeout(() => {
      D.timer = null;
      try {
        const h = open(D.owner);
        tx(h, () => {
          h.q.putDevice.run(D.dk, D.info ? JSON.stringify(D.info) : null, D.snapshotAt);
          for (const id of D.removed) { h.q.delSession.run(D.dk, id); h.q.delMsgs.run(D.dk, id); h.q.delIndexed.run(D.dk, id); D.indexed.delete(id); }
          for (const id of D.dirty) {
            const r = D.rows.get(id); if (!r) continue; const m = D.meta.get(id);
            h.q.putSession.run(D.dk, id, r.version, r.updatedAt, m ? 1 : 0, m?.title ?? null, m?.cwd ?? null, m?.v ?? null);
          }
        });
        D.dirty.clear(); D.removed.clear();
      } catch (e) { log(`history: cannot write the cache of ${D.dk}: ${e.message}`); }
    }, 500); D.timer.unref?.();
  }

  // ---- following a device: its `watch` stream keeps rows current
  function onEvent(D, e) {
    const seen = (r) => { const o = D.rows.get(r.id); if (o && o.version !== r.version) D.changedAt.set(r.id, now()); }; // (a session first seen is as quiet as its file's own age says)
    if (e?.kind === 'snapshot') {
      const next = new Map((e.sessions || []).map((r) => [r.id, r]));
      for (const r of next.values()) seen(r);
      for (const id of D.rows.keys()) if (!next.has(id)) { D.removed.add(id); D.meta.delete(id); }
      for (const id of next.keys()) D.dirty.add(id);
      D.rows = next; D.snapshotAt = e.at || now();
    } else if (e?.kind === 'delta') {
      for (const r of e.changed || []) { seen(r); D.rows.set(r.id, r); D.dirty.add(r.id); D.removed.delete(r.id); }
      for (const id of e.removed || []) { D.rows.delete(id); D.meta.delete(id); D.dirty.delete(id); D.removed.add(id); }
      D.snapshotAt = e.at || now();
    } else return;
    persist(D); kick();
  }
  async function follow(D, R, id) { // resolves when a snapshot is in (or the device cannot be followed)
    D.R = R; D.devId = id;
    if (D.watching) return;
    if (D.starting) return D.starting;
    if (now() < D.noWatchUntil) return;
    D.starting = (async () => {
      let first; const gotFirst = new Promise((r) => (first = r));
      const sink = { open() {}, write(e) { onEvent(D, e); first(); }, end() { D.watching = null; first(); } };
      let sub; try { sub = await R.resolve(id).stream('watch', {}, sink); } catch { return; }
      if (!sub?.close) { if (sub?.status === 404) D.noWatchUntil = now() + retryMs; return; } // 404: an older device without `watch`; 503: offline
      D.watching = sub;
      R.resolve(id).call('info', {}).then((r) => { if (r?.status === 200) { D.info = r.body; persist(D); } }, () => {}); // so an offline device still has its folder list
      await Promise.race([gotFirst, sleep(snapshotWaitMs)]);
    })().finally(() => { D.starting = null; });
    return D.starting;
  }

  const online = (D) => !!D.watching;
  const live = (D, r) => (online(D) ? r : { ...r, running: false, waiting: false });

  // titles + cwd for sessions not seen yet or changed (one batched call)
  async function fillMeta(D, R, id, ids) {
    // Titles are NOT immutable: an AI title / rename is appended later. So a session that is not running is re-read whenever its version
    // changed since its meta was taken, and one cached WITHOUT a title (an older device build could not read it) is asked once more per process.
    const need = ids.filter((x) => { const m = D.meta.get(x), row = D.rows.get(x); return !m || (m.v !== row?.version && !row?.running) || (m.title === null && !D.metaRetried.has(x)); });
    if (!need.length || !online(D)) return;
    if (D.metaFetch) { await D.metaFetch; return fillMeta(D, R, id, ids); }
    D.metaFetch = (async () => {
      const r = await R.resolve(id).call('sessionMeta', { ids: need.slice(0, 200) }).catch(() => null);
      const asked = need.slice(0, 200), got = new Set();
      if (r?.status === 200 && Array.isArray(r.body)) {
        for (const x of asked) D.metaRetried.add(x);
        for (const m of r.body) { got.add(m.id); D.meta.set(m.id, { title: m.title, cwd: m.cwd, v: D.rows.get(m.id)?.version }); D.dirty.add(m.id); }
        for (const x of asked) if (!got.has(x)) { D.meta.set(x, { title: null, cwd: null, v: D.rows.get(x)?.version }); D.dirty.add(x); } // gone or unreadable: do not ask again at this version
      }
      persist(D);
    })().finally(() => { D.metaFetch = null; });
    await D.metaFetch;
  }
  async function sessionsOp(D, R, id, max = 100) {
    if (!D.snapshotAt) return null;
    const sorted = [...D.rows.values()].sort((a, b) => b.updatedAt - a.updatedAt), out = [];
    for (let i = 0; i < sorted.length && out.length < max && i < max * 6; i += 200) {
      const win = sorted.slice(i, i + 200);
      await fillMeta(D, R, id, win.map((r) => r.id));
      for (const r of win) {
        const m = D.meta.get(r.id); if (!m?.title) continue;
        const lr = live(D, r);
        out.push(lr.running ? { id: r.id, title: m.title, cwd: m.cwd, updatedAt: lr.updatedAt, running: true, waiting: lr.waiting } : { id: r.id, title: m.title, cwd: m.cwd, updatedAt: lr.updatedAt });
        if (out.length >= max) break;
      }
    }
    out.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || b.updatedAt - a.updatedAt);
    stats.listFromCache++;
    return { status: 200, body: out };
  }

  // ---- pages (a byte budget per account, least recently used evicted first)
  function readPage(D, key) {
    const h = open(D.owner), r = h.q.getPage.get(D.dk, key); if (!r) return null;
    try { if (now() - r.used > TOUCH_MS) h.q.touchPage.run(now(), D.dk, key); return { version: r.version, body: JSON.parse(r.body) }; } catch { return null; }
  }
  function writePage(D, key, version, body) {
    try {
      const h = open(D.owner), data = JSON.stringify(body), old = h.q.oldPage.get(D.dk, key);
      tx(h, () => {
        h.q.putPage.run(D.dk, key, version, data, data.length, now());
        h.total += data.length - (old?.bytes || 0);
        while (h.total > maxBytes) { const rows = h.q.evict.all(); if (!rows.length) break; for (const r of rows) { h.q.delPage.run(r.dk, r.key); h.total -= r.bytes; if (h.total <= maxBytes * 0.9) break; } }
      });
    } catch (e) { log(`history: cannot cache a page: ${e.message}`); }
  }
  async function sessionOp(D, R, id, p, opts) {
    if (p.limit == null || typeof p.id !== 'string' || !UUID.test(p.id)) return null; // the legacy whole-transcript shape and bad ids go straight to the device
    const key = `${p.id.toLowerCase()}|${Number(p.limit) || 60}|${p.before ?? ''}`, known = D.rows.get(p.id.toLowerCase())?.version;
    const hit = readPage(D, key);
    if (hit && (!online(D) || (known && hit.version === known))) { stats.hits++; return { status: 200, body: hit.body }; }
    if (!online(D) && !hit) return null;                                    // nothing cached and the device is away: the usual 503
    const flight = D.inflight.get(key); if (flight) return flight;          // the same miss in flight: share it
    stats.misses++;
    const run = (async () => {
      const r = await R.resolve(id).call('session', { ...p, withVersion: true }, opts);
      if (r.status === 503 && hit) return { status: 200, body: hit.body };  // went away meanwhile: the last page we have
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') return r;
      const { version, ...body } = r.body;                                  // `version` is for us, not for the client
      if (typeof version === 'string') writePage(D, key, version, body);
      return { status: 200, body };
    })().finally(() => D.inflight.delete(key));
    D.inflight.set(key, run); return run;
  }
  async function infoOp(D, R, id, opts) {
    if (online(D)) {
      const r = await R.resolve(id).call('info', {}, opts);
      if (r.status === 200) { D.info = r.body; persist(D); } else if (r.status === 503 && D.info) return { status: 200, body: D.info };
      return r;
    }
    return D.info ? { status: 200, body: D.info } : null;
  }

  // ---- the search index: filled from the devices' own (masked) session pages, one quiet session at a time
  const indexable = (D, r) => online(D) && D.R && !r.running && D.indexed.get(r.id) !== r.version && now() - (D.changedAt.get(r.id) || 0) >= quietMs && now() - r.updatedAt >= quietMs
    && !((D.indexFail.get(r.id)?.until || 0) > now());
  function nextJob() {
    let best = null;
    for (const D of devs.values()) for (const r of D.rows.values()) if (indexable(D, r) && (!best || r.updatedAt > best.r.updatedAt)) best = { D, r };
    return best;
  }
  async function indexOne({ D, r }) {
    const parts = []; let version = null, before;
    for (let guard = 0; guard < 60; guard++) {                              // newest page first, then back to the start
      const res = await D.R.resolve(D.devId).call('session', { id: r.id, limit: '500', before, withVersion: true });
      if (res.status !== 200 || !res.body || !Array.isArray(res.body.items)) throw new Error(`session read ${res.status}`);
      if (version && res.body.version !== version) throw new Error('the session changed while it was being read');
      version = res.body.version; parts.unshift({ start: res.body.start, items: res.body.items });
      if (!(res.body.start > 0)) break; before = String(res.body.start);
    }
    const rows = []; let chars = 0;
    for (const part of [...parts].reverse()) for (let i = part.items.length - 1; i >= 0; i--) {   // newest first, so a cut keeps the recent end
      const it = part.items[i]; let role = it.role, text = it.text;
      if (role === 'tool_use') { role = 'tool'; text = `${it.name || ''} ${it.input || ''}`; } else if (role !== 'user' && role !== 'assistant') continue;
      text = String(text || '').trim().slice(0, ITEM_CHARS); if (!text) continue;
      if ((chars += text.length) > SESSION_CHARS) break;
      rows.push([part.start + i, role, text]);
    }
    const h = open(D.owner);
    tx(h, () => {
      h.q.delMsgs.run(D.dk, r.id);
      for (const [idx, role, text] of rows.reverse()) h.q.putMsg.run(D.dk, r.id, idx, role, text);
      h.q.putIndexed.run(D.dk, r.id, version, rows.length);
    });
    D.indexed.set(r.id, version); stats.indexed++;
  }
  let working = false;
  function kick() { if (working) return; working = true; setImmediate(async () => { try { for (let job; (job = nextJob()); ) { try { await indexOne(job); } catch (e) { job.D.indexFail.set(job.r.id, { until: now() + 60_000 }); log(`history: could not index ${job.r.id}: ${e.message}`); } } } finally { working = false; } }); }
  const tick = setInterval(kick, indexEveryMs); tick.unref?.();
  const progress = (R) => { let done = 0, total = 0; for (const d of R.list()) { const D = devs.get(R.key(d.id)); if (!D) continue; for (const r of D.rows.values()) { total++; if (D.indexed.get(r.id) === r.version) done++; } } return { done, total }; };

  // every device of the account, following all of them at once (their first snapshots arrive in parallel)
  async function prepare(R) {
    const list = R.list(), ds = [];
    await Promise.all(list.map(async (d) => { const dk = R.key(d.id); if (!OWNER.test(dk.slice(0, Math.max(dk.indexOf('~'), 0)))) return; const D = dev(dk); await follow(D, R, d.id); ds.push({ d, D }); }));
    return list.map((d) => ds.find((x) => x.d.id === d.id)).filter(Boolean);
  }
  async function all(R, params = {}) {
    const rows = [];
    for (const { d, D } of await prepare(R)) {
      let r = D.snapshotAt ? await sessionsOp(D, R, d.id, PER_DEVICE) : null;
      if (!r && d.connected) r = await R.resolve(d.id).call('sessions', {}).catch(() => null);   // a device without `watch`: ask it directly
      if (r?.status === 200 && Array.isArray(r.body)) for (const s of r.body) rows.push({ device: d.id, deviceName: d.name, ...(d.connected ? {} : { offline: true }), ...s });
    }
    return { status: 200, body: { ...mergeRows(rows, params), indexing: progress(R) } };
  }
  async function search(R, params = {}) {
    const match = ftsQuery(params.q), limit = Math.min(Math.max(Number(params.limit) || 40, 1), 100);
    const out = { query: String(params.q ?? ''), results: [], indexing: null };
    const list = await prepare(R); out.indexing = progress(R);
    const byDk = new Map(list.map(({ d, D }) => [D.dk, { d, D }]));        // only this account's devices, whatever else is in the database
    if (!match || !byDk.size) return { status: 200, body: out };
    const owner = list[0].D.owner, h = open(owner), hits = new Map();
    for (const r of h.q.search.all(match, 600)) {
      const t = byDk.get(r.dk); if (!t || (params.only && t.d.id !== params.only)) continue;
      const m = t.D.meta.get(r.sid), row = t.D.rows.get(r.sid); if (!row) continue;
      if (params.cwd && !(m?.cwd === params.cwd || String(m?.cwd || '').startsWith(params.cwd + '/'))) continue;
      const key = r.dk + '|' + r.sid; let e = hits.get(key);
      if (!e) { if (hits.size >= limit) continue; e = { device: t.d.id, deviceName: t.d.name, ...(t.d.connected ? {} : { offline: true }), id: r.sid, title: m?.title || '', cwd: m?.cwd || null, updatedAt: row.updatedAt, hits: [] }; hits.set(key, e); }
      if (e.hits.length < 3) e.hits.push({ idx: r.idx, role: r.role, snippet: r.snip });
    }
    out.results = [...hits.values()];                                       // (already in relevance order of each session's best hit)
    return { status: 200, body: out };
  }

  return {
    stats, ftsQuery,
    size() { let pages = 0, bytes = 0, messages = 0; for (const { db } of dbs.values()) { const r = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM page').get(); pages += r.n; bytes += r.b; messages += db.prepare('SELECT COUNT(*) AS n FROM msgs').get().n; } return { pages, bytes, messages }; },
    all, search,
    // -> a { status, body } reply, or null when the caller should pass the request through to the device as before
    async handle(R, id, op, params, opts) {
      if (!OPS.has(op) || typeof R.knows !== 'function') return null;
      const devId = id || R.defaultId;
      if (!devId || !R.knows(devId)) return null;                           // unknown to this account: the normal path answers 404
      const dk = R.key(devId); if (!OWNER.test(dk.slice(0, Math.max(dk.indexOf('~'), 0)))) return null;
      const D = dev(dk);
      await follow(D, R, devId);
      try {
        if (op === 'info') return await infoOp(D, R, devId, opts);
        if (!D.snapshotAt) return null;                                      // a device without `watch`, never seen: pass through
        if (op === 'sessions') return await sessionsOp(D, R, devId);
        if (op === 'status') return { status: 200, body: { at: D.snapshotAt, online: online(D), sessions: [...D.rows.values()].map((r) => live(D, r)) } };
        return await sessionOp(D, R, devId, params || {}, opts);
      } catch (e) { log(`history: ${op} failed (${e.message}); passing through`); return null; }
    },
  };
}
function safeReaddir(d, types = false) { try { return fs.readdirSync(d, types ? { withFileTypes: true } : undefined); } catch { return []; } }
