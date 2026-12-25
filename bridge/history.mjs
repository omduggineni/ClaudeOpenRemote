// The coordinator's cache of each device's session history (OIDC mode, see accounts.mjs). The device stays the source of truth; this exists
// so that listing sessions and simply READING a chat does not need the device, most of the time, and keeps working while it is offline.
//
//   list      The coordinator subscribes to the device's `watch` stream (a snapshot of every session's status, then deltas) and so always
//             knows every session's id, `version`, `updatedAt` and running / waiting state. Titles and working directories (immutable once
//             written) are fetched once per session with `sessionMeta`. The `sessions` reply is built from that, in the device's own shape.
//   contents  `session` pages are stored under (session, limit, before) together with the session's `version`. A page is served from the
//             cache while the version the device last reported equals the page's. Any change (a new message, a tool result arriving for an
//             earlier item, a subagent step, a new secret) changes the version, and the next read goes to the device and refills. Pages are
//             never merged across versions: the device's items are not append-only.
//   offline   A device that is not connected gets the last cached list / info / page (running flags dropped); no cache -> the usual 503.
//   Live state (running / waiting, the events of a running chat) always comes from the device: `chat` and `events` are never cached.
//
// The device must support `watch` / `status` / `sessionMeta`; one that does not (404) is passed through untouched. Isolation: callers pass
// the account's scope `R`, and a device the scope does not know is never answered from here.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const OPS = new Set(['sessions', 'session', 'info', 'status']);
const UUID = /^[0-9a-f-]{36}$/i;
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createHistory({ dir, maxBytes = 1 << 30, log = console.log, now = () => Date.now(), snapshotWaitMs = 4000, retryMs = 60000 } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = { hits: 0, misses: 0, listFromCache: 0 };
  // ---- page files on disk, with a byte budget (least recently used go first)
  const files = new Map(); let total = 0;                    // path -> { size, used }
  const track = (p, size, used = now()) => { const o = files.get(p); if (o) total -= o.size; files.set(p, { size, used }); total += size; };
  for (const dk of safeReaddir(dir)) for (const f of safeReaddir(path.join(dir, dk, 'pages'))) { const p = path.join(dir, dk, 'pages', f); try { const st = fs.statSync(p); track(p, st.size, st.mtimeMs); } catch {} }
  function evict() {
    if (total <= maxBytes) return;
    for (const [p] of [...files].sort((a, b) => a[1].used - b[1].used)) { if (total <= maxBytes * 0.9) break; try { fs.unlinkSync(p); } catch {} total -= files.get(p).size; files.delete(p); }
  }

  const devs = new Map();
  function dev(dk) {
    let D = devs.get(dk); if (D) return D;
    D = { dk, dir: path.join(dir, dk), rows: new Map(), meta: new Map(), info: null, snapshotAt: 0, watching: null, starting: null, noWatchUntil: 0, inflight: new Map(), metaFetch: null, timer: null };
    try {
      const st = JSON.parse(fs.readFileSync(path.join(D.dir, 'state.json'), 'utf8'));
      D.rows = new Map((st.rows || []).map((r) => [r.id, r])); D.meta = new Map(Object.entries(st.meta || {})); D.info = st.info || null; D.snapshotAt = st.snapshotAt || 0;
    } catch {}
    devs.set(dk, D); return D;
  }
  function persist(D) {
    if (D.timer) return;
    D.timer = setTimeout(() => {
      D.timer = null;
      try {
        fs.mkdirSync(path.join(D.dir, 'pages'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(D.dir, 'state.json.tmp'), JSON.stringify({ rows: [...D.rows.values()], meta: Object.fromEntries(D.meta), info: D.info, snapshotAt: D.snapshotAt }), { mode: 0o600 });
        fs.renameSync(path.join(D.dir, 'state.json.tmp'), path.join(D.dir, 'state.json'));
      } catch (e) { log(`history: cannot write ${D.dir}: ${e.message}`); }
    }, 500); D.timer.unref?.();
  }

  // ---- following a device: its `watch` stream keeps rows current
  function onEvent(D, e) {
    if (e?.kind === 'snapshot') { D.rows = new Map((e.sessions || []).map((r) => [r.id, r])); D.snapshotAt = e.at || now(); }
    else if (e?.kind === 'delta') { for (const r of e.changed || []) D.rows.set(r.id, r); for (const id of e.removed || []) { D.rows.delete(id); D.meta.delete(id); } D.snapshotAt = e.at || now(); }
    else return;
    persist(D);
  }
  async function follow(D, R, id) { // resolves when a snapshot is in (or the device cannot be followed)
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

  // titles + cwd for sessions not seen yet (one batched call), refetched for a session that had no title when its version changes
  async function fillMeta(D, R, id, ids) {
    const need = ids.filter((x) => { const m = D.meta.get(x); return !m || (m.title === null && m.v !== D.rows.get(x)?.version); });
    if (!need.length || !online(D)) return;
    if (D.metaFetch) { await D.metaFetch; return fillMeta(D, R, id, ids); }
    D.metaFetch = (async () => {
      const r = await R.resolve(id).call('sessionMeta', { ids: need.slice(0, 200) }).catch(() => null);
      const asked = need.slice(0, 200), got = new Set();
      if (r?.status === 200 && Array.isArray(r.body)) {
        for (const m of r.body) { got.add(m.id); D.meta.set(m.id, { title: m.title, cwd: m.cwd, v: D.rows.get(m.id)?.version }); }
        for (const x of asked) if (!got.has(x)) D.meta.set(x, { title: null, cwd: null, v: D.rows.get(x)?.version }); // gone or unreadable: do not ask again at this version
      }
      persist(D);
    })().finally(() => { D.metaFetch = null; });
    await D.metaFetch;
  }
  async function sessionsOp(D, R, id) {
    if (!D.snapshotAt) return null;
    const sorted = [...D.rows.values()].sort((a, b) => b.updatedAt - a.updatedAt), out = [];
    for (let i = 0; i < sorted.length && out.length < 100 && i < 600; i += 100) {
      const win = sorted.slice(i, i + 100);
      await fillMeta(D, R, id, win.map((r) => r.id));
      for (const r of win) {
        const m = D.meta.get(r.id); if (!m?.title) continue;
        const lr = live(D, r);
        out.push(lr.running ? { id: r.id, title: m.title, cwd: m.cwd, updatedAt: lr.updatedAt, running: true, waiting: lr.waiting } : { id: r.id, title: m.title, cwd: m.cwd, updatedAt: lr.updatedAt });
        if (out.length >= 100) break;
      }
    }
    out.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || b.updatedAt - a.updatedAt);
    stats.listFromCache++;
    return { status: 200, body: out };
  }

  // ---- pages
  const pageFile = (D, key) => path.join(D.dir, 'pages', sha(key) + '.json');
  function readPage(D, key) {
    const f = pageFile(D, key);
    try { const e = JSON.parse(fs.readFileSync(f, 'utf8')); if (e.key !== key) return null; const t = new Date(); fs.utimes(f, t, t, () => {}); const o = files.get(f); if (o) o.used = now(); return e; } catch { return null; }
  }
  function writePage(D, key, version, body) {
    try {
      fs.mkdirSync(path.join(D.dir, 'pages'), { recursive: true, mode: 0o700 });
      const f = pageFile(D, key), data = JSON.stringify({ key, version, body });
      fs.writeFileSync(f + '.tmp', data, { mode: 0o600 }); fs.renameSync(f + '.tmp', f); track(f, data.length); evict();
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

  return {
    stats,
    // -> a { status, body } reply, or null when the caller should pass the request through to the device as before
    async handle(R, id, op, params, opts) {
      if (!OPS.has(op) || typeof R.knows !== 'function') return null;
      const devId = id || R.defaultId;
      if (!devId || !R.knows(devId)) return null;                           // unknown to this account: the normal path answers 404
      const D = dev(R.key(devId));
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
function safeReaddir(d) { try { return fs.readdirSync(d); } catch { return []; } }
