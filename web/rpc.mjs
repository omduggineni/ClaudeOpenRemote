// Pinwheel RPC over one WebSocket. Isomorphic: the PWA (browser), the coordinator and the device (Node) all run this file.
//
// It is the device interface (bridge/device.mjs) put on the wire, so the same vocabulary is used browser<->coordinator and
// coordinator<->device and a coordinator in the middle just forwards. Either end of a socket can be requester and/or responder.
//
// Frames are JSON text, except file bytes (binary: 4-byte big-endian request id + payload). `id` is chosen by the requester.
//   {t:'req',  id, op, params}             -> {t:'res', id, status, body}            one request, one reply
//   {t:'sub',  id, op, params}             -> {t:'open', id}, {t:'ev', id, e}..., {t:'end', id}     an event stream
//                                              (or {t:'res', id, status, body} instead of 'open': refused, e.g. 409 / 404)
//   {t:'file', id, params}                 -> {t:'res', id, status, headers, body?|stream:true}, binary chunks..., {t:'end', id}
//   {t:'cancel', id}                       requester gives up: aborts a call, unsubscribes, stops a file (a disconnect NEVER stops a run)
//   {t:'ack', id, n}                       file flow control: requester consumed n bytes (the sender keeps <= WINDOW unacknowledged)
//   {t:'ping'} / {t:'pong'}                app-level keepalive (browsers cannot send WebSocket ping frames)
// `status`/`body` carry what the HTTP API used to (200/400/401/404/409/503...), so callers keep their branches.
//
// Security: the credential rides in the WebSocket subprotocol list (`cr.v1`, `cr.auth.<base64url token>`), i.e. in a header of the
// upgrade request: never in the URL (logs), and checked before the connection is accepted. Plain ws:// is refused unless asked for.

const WINDOW = 1 << 20; // unacknowledged file bytes in flight per transfer
export const PROTOCOL = 'cr.v1';

// ------------------------------------------------------------------ URLs and credentials
export function assertSecure(url, insecure = false) { // wss is the default; ws:// needs an explicit opt-in (flag / env at the call site)
  const u = new URL(url);
  if (u.protocol === 'wss:') return url;
  if (u.protocol === 'ws:' && insecure) return url;
  throw new Error(u.protocol === 'ws:' ? `refusing plain ws:// (${u.host}); use wss:// or opt in explicitly (CR_INSECURE_WS=1)` : `not a WebSocket URL: ${url}`);
}
const b64url = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const authProtocols = (token) => [PROTOCOL, 'cr.auth.' + b64url(token)];
export function tokenFromProtocols(header = '') { // server side: the offered subprotocols -> the token, or null
  for (const p of String(header).split(',').map((x) => x.trim())) {
    if (p.startsWith('cr.auth.')) { try { return Buffer.from(p.slice(8), 'base64url').toString('utf8'); } catch { return null; } }
  }
  return null;
}

// ------------------------------------------------------------------ HTTP-style path -> device op (shared by the HTTP adapter and the PWA)
// Returns { kind: 'call' | 'stream', op, params, post } or null. `post: true` means the request body is the params.
export function route(method, pathname, q) {
  const get = method === 'GET', post = method === 'POST', G = (k) => q.get(k);
  const call = (op, params = {}, isPost = false) => ({ kind: 'call', op, params, post: isPost });
  if (get && pathname === '/api/info') return call('info');
  if (get && pathname === '/api/devices') return call('devices');
  if (get && pathname === '/api/sessions') return call('sessions');
  if (get && pathname === '/api/allsessions') return call('sessionsAll', { only: G('only'), cwd: G('cwd'), q: G('q'), max: G('max') }); // every device of the account in one list
  if (get && pathname === '/api/search') return call('search', { q: G('q'), only: G('only'), cwd: G('cwd'), limit: G('limit') });             // full text over all of them
  if (get && pathname === '/api/status') return call('status'); // every session's version and live state (the coordinator's history cache is built on it)
  let m = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (get && m) return call('session', { id: m[1], limit: G('limit'), before: G('before') });
  if (post && pathname === '/api/chat') return { kind: 'stream', op: 'chat', params: {}, post: true };
  if (get && pathname === '/api/runs') return call('runs');
  m = pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/events$/i);
  if (get && m) return { kind: 'stream', op: 'events', params: { id: m[1], after: G('after') }, post: false };
  if (post) {
    const ops = { '/api/attachments': 'attachments', '/api/permission': 'permission', '/api/secret': 'secret', '/api/secrets/delete': 'secretsDelete',
      '/api/answer': 'answer', '/api/btw': 'btw', '/api/cancel': 'cancel' };
    if (ops[pathname]) return call(ops[pathname], {}, true);
  }
  if (get && pathname === '/api/secrets') return call('secrets', { sessionId: G('sessionId') });
  if (get && pathname === '/api/commands') return call('commands', { cwd: G('cwd'), harness: G('harness'), ...(G('detail') ? { detail: true } : {}) });
  return null;
}

// ------------------------------------------------------------------ a peer on an open socket
// `handler` (optional) answers the other side's requests: { call(op, params, {signal}), stream(op, params, sink), file(params) }.
// Returns { remote, close, onclose } where `remote` has the same three methods, for talking to the other side.
export function createPeer(ws, { handler = null, onpong = null } = {}) {
  ws.binaryType = 'arraybuffer';
  const out = new Map(), inc = new Map(); let nextId = 1, closed = false;
  const send = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const fail = (id, e) => send({ t: 'res', id, status: 500, body: { error: String(e) } });
  const peer = { remote: null, onclose: null, close: (code, reason) => { try { ws.close(code, reason); } catch {} } };

  // ---- responder
  function onReq(m) {
    const ac = new AbortController(); inc.set(m.id, { cancel: () => ac.abort() });
    Promise.resolve().then(() => handler.call(m.op, m.params ?? {}, { signal: ac.signal }))
      .then((r) => send({ t: 'res', id: m.id, status: r.status, body: r.body }), (e) => fail(m.id, e)).finally(() => inc.delete(m.id));
  }
  function onSub(m) {
    const id = m.id; let opened = false, ended = false, cancelled = false, sub = null;
    inc.set(id, { cancel() { cancelled = true; inc.delete(id); sub?.close?.(); } });
    const sink = {
      open() { if (!opened && !cancelled) { opened = true; send({ t: 'open', id }); } },
      write(e) { if (!cancelled) send({ t: 'ev', id, e }); },
      end() { if (!ended && !cancelled) { ended = true; inc.delete(id); send({ t: 'end', id }); } },
    };
    Promise.resolve().then(() => handler.stream(m.op, m.params ?? {}, sink)).then((r) => {
      if (r && typeof r.close === 'function') { sub = r; if (cancelled) r.close(); }
      else if (!cancelled) { inc.delete(id); send({ t: 'res', id, status: r.status, body: r.body }); }
    }, (e) => { inc.delete(id); fail(id, e); });
  }
  async function onFile(m) {
    const id = m.id; let r;
    inc.set(id, { cancel() { inc.delete(id); r?.stream?.destroy(); } });
    try { r = await handler.file(m.params ?? {}); } catch (e) { inc.delete(id); return fail(id, e); }
    if (!inc.has(id)) return r.stream?.destroy(); // cancelled while the device was looking the file up
    if (!r.stream) { inc.delete(id); return send({ t: 'res', id, status: r.status, headers: r.headers, body: r.body }); }
    send({ t: 'res', id, status: r.status, headers: r.headers, stream: true });
    let inflight = 0, paused = false; const entry = inc.get(id);
    r.stream.on('data', (chunk) => {
      const b = new Uint8Array(4 + chunk.length); new DataView(b.buffer).setUint32(0, id); b.set(chunk, 4); ws.send(b);
      inflight += chunk.length; if (inflight >= WINDOW && !paused) { paused = true; r.stream.pause(); }
    });
    r.stream.on('end', () => { inc.delete(id); send({ t: 'end', id }); });
    r.stream.on('error', () => { inc.delete(id); send({ t: 'end', id, error: true }); });
    entry.ack = (n) => { inflight -= n; if (paused && inflight < WINDOW / 2) { paused = false; r.stream.resume(); } };
  }

  // ---- requester
  const gone = () => new Error('disconnected');
  peer.remote = {
    call(op, params, { signal } = {}) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(gone());
        const id = nextId++, e = { kind: 'call', resolve, reject };
        if (signal) {
          const on = () => { if (out.delete(id)) { send({ t: 'cancel', id }); resolve({ status: 499, body: { error: 'cancelled' } }); } };
          if (signal.aborted) return on(); signal.addEventListener('abort', on, { once: true }); e.cleanup = () => signal.removeEventListener('abort', on);
        }
        out.set(id, e); send({ t: 'req', id, op, params });
      });
    },
    stream(op, params, sink) { // resolves { close } once the stream is open, or { status, body } if refused
      return new Promise((resolve, reject) => {
        if (closed) return reject(gone());
        const id = nextId++; out.set(id, { kind: 'sub', sink, resolve, reject, opened: false }); send({ t: 'sub', id, op, params });
      });
    },
    async file(params) { // { status, headers, body } or { status, headers, stream: Readable }   (Node only)
      const { Readable } = await import('node:stream');
      return new Promise((resolve, reject) => {
        if (closed) return reject(gone());
        const id = nextId++; out.set(id, { kind: 'file', Readable, resolve, reject }); send({ t: 'file', id, params });
      });
    },
  };

  function onRes(m) {
    const e = out.get(m.id); if (!e) return;
    if (e.kind === 'call') { out.delete(m.id); e.cleanup?.(); return e.resolve({ status: m.status, body: m.body }); }
    if (e.kind === 'sub') { out.delete(m.id); return e.resolve({ status: m.status, body: m.body }); }
    if (e.kind === 'file') {
      if (!m.stream) { out.delete(m.id); return e.resolve({ status: m.status, headers: m.headers, body: m.body }); }
      const id = m.id; e.pending = 0;
      e.rs = new e.Readable({
        read() { if (e.pending) { send({ t: 'ack', id, n: e.pending }); e.pending = 0; } },
        destroy(err, cb) { if (out.delete(id)) send({ t: 'cancel', id }); cb(err); },
      });
      e.resolve({ status: m.status, headers: m.headers, stream: e.rs });
    }
  }
  function onBinary(buf) {
    if (buf.byteLength < 4) return;
    const id = new DataView(buf).getUint32(0), e = out.get(id); if (!e?.rs) return;
    const chunk = Buffer.from(buf, 4); e.pending += chunk.length; e.rs.push(chunk);
  }

  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return onBinary(ev.data);
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const isId = Number.isSafeInteger(m.id);
    switch (m.t) {
      case 'req': if (handler && isId && typeof m.op === 'string') onReq(m); else if (isId) send({ t: 'res', id: m.id, status: 404, body: { error: 'not found' } }); break;
      case 'sub': if (handler && isId && typeof m.op === 'string') onSub(m); else if (isId) send({ t: 'res', id: m.id, status: 404, body: { error: 'not found' } }); break;
      case 'file': if (handler?.file && isId) onFile(m); else if (isId) send({ t: 'res', id: m.id, status: 404, body: { error: 'not found' } }); break;
      case 'cancel': if (isId) inc.get(m.id)?.cancel(); break;
      case 'ack': if (isId && Number.isFinite(m.n)) inc.get(m.id)?.ack?.(m.n); break;
      case 'res': if (isId) onRes(m); break;
      case 'open': { const e = out.get(m.id); if (e?.kind === 'sub' && !e.opened) { e.opened = true; e.sink.open(); e.resolve({ close: () => { if (out.delete(m.id)) send({ t: 'cancel', id: m.id }); } }); } break; }
      case 'ev': { const e = out.get(m.id); if (e?.kind === 'sub' && e.opened) e.sink.write(m.e); break; }
      case 'end': { const e = out.get(m.id); if (!e) break; out.delete(m.id);
        if (e.kind === 'sub' && e.opened) e.sink.end(); else if (e.kind === 'file' && e.rs) { if (m.error) e.rs.destroy(new Error('file read failed')); else e.rs.push(null); } break; }
      case 'ping': send({ t: 'pong' }); break;
      case 'pong': onpong?.(); break;
    }
  };
  ws.onclose = (ev) => {
    if (closed) return; closed = true;
    for (const e of inc.values()) e.cancel?.();                 // a disconnect unsubscribes and aborts calls; it never stops a run
    inc.clear();
    for (const [, e] of out) {
      if (e.kind === 'call') { e.cleanup?.(); e.reject(gone()); }
      else if (e.kind === 'sub') { if (e.opened) e.sink.end(); else e.reject(gone()); }  // an open stream just ends: the client re-attaches
      else if (e.kind === 'file') { if (e.rs) e.rs.destroy(gone()); else e.reject(gone()); }
    }
    out.clear(); peer.onclose?.(ev);
  };
  ws.onerror = () => {};
  return peer;
}

// ------------------------------------------------------------------ a client connection that stays up
// Used by the PWA (requester) and the device (responder: pass `handler`). Reconnects with backoff; requests made while the socket is
// down wait for it (up to `waitMs`). A rejected credential (close code 4401) stops reconnecting and calls onAuthFail. Close code 4000
// means another connection with the same credential took this one's place: reconnecting would only take it back, and two live
// processes with one token would then replace each other forever, so that is final too (onReplaced).
export function connect({ url, token, handler = null, insecure = false, WebSocketImpl = globalThis.WebSocket, wsOptions, reconnect = true,
  pingMs = 25000, waitMs = 10000, onStatus = () => {}, onAuthFail = () => {}, onReplaced = () => {} }) {
  assertSecure(url, insecure);
  let ws = null, peer = null, status = 'connecting', stopped = false, authFailed = false, replaced = false, backoff = 500, lastPong = Date.now(), timers = new Set();
  const waiters = [];
  const setStatus = (s) => { if (s !== status) { status = s; onStatus(s); } };
  const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); t.unref?.(); return t; };

  function open() {
    if (stopped) return;
    setStatus('connecting');
    try { ws = wsOptions ? new WebSocketImpl(url, authProtocols(token), wsOptions) : new WebSocketImpl(url, authProtocols(token)); } catch (e) { return retry(); }
    const mine = ws; let opened = false;
    mine.binaryType = 'arraybuffer';
    // The socket is only usable once the server's {t:'hello'} arrives: a wrong credential is accepted at the HTTP level and then
    // closed with 4401, and the client must see that as "unauthorized", not as a connection that opened and then dropped.
    const helloTimer = later(() => { if (!opened) { try { mine.close(); } catch {} } }, 8000);
    mine.onopen = () => {
      mine.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m?.t !== 'hello') return;
        clearTimeout(helloTimer); timers.delete(helloTimer);
        opened = true; backoff = 500; lastPong = Date.now();
        peer = createPeer(mine, { handler, onpong: () => (lastPong = Date.now()) });
        peer.onclose = (ev2) => { if (peer && ws === mine) { peer = null; afterClose(ev2); } };
        setStatus('open'); for (const w of waiters.splice(0)) w.resolve();
      };
    };
    mine.onclose = (ev) => { if (!opened) { clearTimeout(helloTimer); afterClose(ev); } }; // never usable: createPeer's handler is not installed
    mine.onerror = () => {};
  }
  function afterClose(ev) {
    ws = null; peer = null;
    if (ev?.code === 4401) { authFailed = true; setStatus('unauthorized'); for (const w of waiters.splice(0)) w.reject(new Error('Unauthorized')); onAuthFail(); return; }
    if (ev?.code === 4000) { replaced = true; setStatus('replaced'); for (const w of waiters.splice(0)) w.reject(new Error('replaced by a newer connection')); onReplaced(); return; }
    setStatus('closed'); retry();
  }
  function retry() { if (stopped || authFailed || replaced || !reconnect) { for (const w of waiters.splice(0)) w.reject(new Error('disconnected')); return; } later(open, backoff); backoff = Math.min(backoff * 2, 10000); }

  const ping = setInterval(() => { // keepalive + dead-connection detection (phones sleep, networks change)
    if (!peer) return;
    if (Date.now() - lastPong > pingMs * 2.5) return dead();
    try { ws.send('{"t":"ping"}'); } catch {}
  }, pingMs); ping.unref?.();
  function dead() { const w = ws; try { w.terminate ? w.terminate() : w.close(); } catch {} later(() => { if (ws === w && peer) { const p = peer; peer = null; ws = null; try { p.close(); } catch {} afterClose({ code: 1006 }); } }, 2000); }

  const ready = () => {
    if (peer) return Promise.resolve();
    if (authFailed) return Promise.reject(new Error('Unauthorized'));
    if (replaced) return Promise.reject(new Error('replaced by a newer connection'));
    return new Promise((resolve, reject) => { const w = { resolve, reject }; waiters.push(w); later(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); reject(new Error('disconnected')); } }, waitMs); });
  };
  const remote = {
    call: async (...a) => { await ready(); return peer.remote.call(...a); },
    stream: async (...a) => { await ready(); return peer.remote.stream(...a); },
    file: async (...a) => { await ready(); return peer.remote.file(...a); },
  };
  open();
  return {
    remote, ready, get status() { return status; },
    // coming back to the app: if the socket is silently dead, find out now instead of at the next request
    check(ms = 3000) { if (!peer) return; const t0 = Date.now(), w = ws; try { w.send('{"t":"ping"}'); } catch {} later(() => { if (ws === w && peer && lastPong < t0) dead(); }, ms); },
    reconnectNow() { if (!peer && !stopped && !authFailed && !replaced) { for (const t of timers) clearTimeout(t); timers.clear(); backoff = 500; open(); } },
    close() { stopped = true; clearInterval(ping); for (const t of timers) clearTimeout(t); try { ws?.close(1000); } catch {} for (const w of waiters.splice(0)) w.reject(new Error('closed')); },
  };
}
