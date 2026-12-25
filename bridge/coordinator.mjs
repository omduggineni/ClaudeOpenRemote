// Coordinator core of the Claude Remote bridge: the network side. Serves the PWA, checks the caller (Tailscale peer + credential) and
// maps requests onto device operations. It never touches the `claude` CLI, transcripts, runs or secrets itself: all of that goes
// through the device interface (see device.mjs), which is either this process's own device core (standalone) or a device on another
// computer that dialled in over a WebSocket (see devices.mjs, the registry of devices). With several devices connected, a request names
// the one it is for: `device` in the params of a WebSocket request, `?device=` or an `X-CR-Device` header over HTTP, `d=` in a signed
// file link. Naming none means the default device (CR_DEFAULT_DEVICE, else the longest-connected), so single-device clients and old
// links keep working. The coordinator keeps no run -> device mapping: the client always says which device a run lives on.
//
// Front ends, all onto the same device interface:
//   WebSocket  /ws      the PWA: one multiplexed socket (web/rpc.mjs protocol); the way the PWA talks
//   WebSocket  /device  a remote device dialling in (only with a device registry that takes connections)
//   HTTP       /api/*   JSON + SSE: legacy, kept for scripts and tools (the iOS app that used them is gone); each route maps to the same op via route()
//   HTTP       /api/file  signed attachment links (an <img>/<video> tag cannot load from a socket), + the static PWA files
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { route, createPeer } from '../web/rpc.mjs';
import os from 'node:os';
import { acceptWs } from './wsserver.mjs';
import { singleDevice } from './devices.mjs';

const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : {})); });
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const SSE_HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' };
const MAX_CLIENTS = 20;

// Tailscale-only peer check (defence in depth on top of the bind address). `loopbackOk` is needed for `tailscale serve` (HTTPS),
// which proxies from 127.0.0.1.
function makePeerCheck(loopbackOk) {
  return (addr = '') => {
    addr = addr.replace(/^::ffff:/, '');
    if (addr.toLowerCase().startsWith('fd7a:115c:a1e0')) return true;          // Tailscale IPv6 ULA
    const m = addr.match(/^(\d+)\.(\d+)\./);
    if (m && +m[1] === 100 && +m[2] >= 64 && +m[2] <= 127) return true;       // 100.64.0.0/10 (CGNAT, Tailscale)
    return loopbackOk && (addr === '127.0.0.1' || addr === '::1');
  };
}

// An SSE response as the event sink the device writes to: open() sends the headers, write() one event, end() closes.
function sseSink(res) {
  let ping = null;
  return {
    open() { res.writeHead(200, SSE_HEADERS); ping = setInterval(() => res.write(': ping\n\n'), 15000); },
    write(o) { res.write(`id: ${o.seq}\ndata: ${JSON.stringify(o)}\n\n`); },
    end() { clearInterval(ping); res.end(); },
    stop() { clearInterval(ping); },
  };
}

// `devices`: a registry (devices.mjs) of devices that dial in; or `device`: one in-process device (standalone).
export function createCoordinator({ device = null, devices = null, token, webDir, loopbackOk = false, allowedHosts = [] }) {
  const reg = devices || singleDevice(device, os.hostname().replace(/\.local$/, ''));
  const peerAllowed = makePeerCheck(loopbackOk);
  let wsClients = 0;

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? '/index.html' : pathname;
    const file = path.normalize(path.join(webDir, rel));
    if (!file.startsWith(webDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }

  // Which device a request is for. `devices` is answered here (it is about the coordinator's devices, not any one of them).
  const listDevices = () => ({ status: 200, body: { devices: reg.list(), default: reg.defaultId } });
  const named = (v) => (typeof v === 'string' && v ? v : undefined);
  // WebSocket requests carry `device` inside their params; it is removed before the request goes on to the device.
  const split = (params) => { if (!params || typeof params !== 'object' || !('device' in params)) return [undefined, params]; const { device: d, ...rest } = params; return [named(d), rest]; };
  // Links in an attachments reply get `&d=<device>` when the request named a device, so /api/file knows whose key signed them.
  const tagLinks = (r, id) => { if (id && r.status === 200 && Array.isArray(r.body)) for (const it of r.body) if (typeof it?.url === 'string') it.url += `&d=${encodeURIComponent(id)}`; return r; };
  const callOn = async (id, op, params, opts) => (op === 'devices' ? listDevices() : tagLinks(await reg.resolve(id).call(op, params, opts), op === 'attachments' ? id : undefined));
  const streamOn = (id, op, params, sink) => reg.resolve(id).stream(op, params, sink);

  // Write a device reply { status, body } as JSON.
  const reply = (res, r) => json(res, r.status, r.body);

  // Event streams: the device writes to an SSE sink; if it answers with an error instead, that is sent as JSON.
  async function stream(res, id, op, params) {
    const sink = sseSink(res);
    let sub = null, gone = false;
    res.on('close', () => { gone = true; sink.stop(); sub?.close(); }); // disconnect NEVER stops the run
    const r = await streamOn(id, op, params, sink);
    if (r.close) { sub = r; if (gone) r.close(); } else reply(res, r);
  }

  // Signed attachment links need no bearer token (so <img>/<video> work); the device verifies the signature.
  async function serveFile(req, res, url) {
    const q = url.searchParams;
    const r = await reg.resolve(named(q.get('d'))).file({ method: req.method, p: q.get('p') || '', exp: q.get('exp') || '', sig: q.get('sig') || '', download: q.get('download') === '1', range: req.headers.range });
    if (r.body !== undefined) return reply(res, r);
    res.writeHead(r.status, r.headers);
    if (!r.stream) return res.end();
    r.stream.on('error', () => res.destroy()); res.on('close', () => r.stream.destroy()); r.stream.pipe(res);
  }

  async function handler(req, res) {
    if (!peerAllowed(req.socket.remoteAddress)) { res.writeHead(403); return res.end(); }
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) return req.method === 'GET' ? serveStatic(req, res, url.pathname) : json(res, 405, {});
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/file') return await serveFile(req, res, url); // signed link, no bearer
      const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!safeEq(auth, token)) return json(res, 401, { error: 'unauthorized' });
      const r = route(req.method, url.pathname, url.searchParams);
      if (!r) return json(res, 404, { error: 'not found' });
      const params = r.post ? await readBody(req) : r.params; // (the body of /api/secret holds a secret value: never logged)
      const id = named(url.searchParams.get('device')) ?? named(req.headers['x-cr-device']);
      if (r.kind === 'stream') return await stream(res, id, r.op, params);
      if (r.op === 'btw') {
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); }); // client went away: stop the side question
        return reply(res, await callOn(id, r.op, params, { signal: ac.signal }));
      }
      return reply(res, await callOn(id, r.op, params));
    } catch (e) { json(res, 500, { error: String(e) }); }
  }

  // WebSocket upgrades. Same peer rule as HTTP; browsers must be same-origin (no cross-site hijacking); the credential is checked by
  // acceptWs before the connection is used.
  async function upgrade(req, socket, head) {
    const refuse = (code, msg) => { try { socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {} };
    if (!peerAllowed(req.socket.remoteAddress)) return refuse(403, 'Forbidden');
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/ws') {
      const origin = req.headers.origin;
      if (origin) { // a browser page must be same-origin with us (its Host), or be served under one of our own names (a proxy may rewrite Host)
        let u = null; try { u = new URL(origin); } catch {}
        if (!u || (u.host !== req.headers.host && !allowedHosts.includes(u.hostname.toLowerCase()))) return refuse(403, 'Forbidden');
      }
      if (wsClients >= MAX_CLIENTS) return refuse(503, 'Service Unavailable');
      const ws = await acceptWs(req, socket, head, { tokens: [token] }); if (!ws) return;
      wsClients++; ws.on('close', () => wsClients--);
      createPeer(ws, { handler: { // no `file`: links stay HTTP
        call: (op, params, opts) => { const [id, p] = split(params); return callOn(id, op, p, opts); },
        stream: (op, params, sink) => { const [id, p] = split(params); return streamOn(id, op, p, sink); } } });
      return;
    }
    if (url.pathname === '/device' && reg.authenticate) {
      const ws = await acceptWs(req, socket, head, { authenticate: reg.authenticate }); if (!ws) return;
      reg.attach(ws.who, createPeer(ws, {}), url.searchParams.get('name') || '');
      return;
    }
    refuse(404, 'Not Found');
  }

  return { handler, upgrade };
}
