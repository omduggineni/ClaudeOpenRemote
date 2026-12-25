// Coordinator core of the Claude Remote bridge: the HTTP side. Serves the PWA, checks the caller (Tailscale peer + bearer token),
// maps /api/* requests onto device operations and frames the results (JSON, SSE, file bytes).
// It never touches the `claude` CLI, transcripts, runs or secrets itself: all of that goes through the device interface
// (see device.mjs for its shape), so the device can be this process's own device core or, later, one on another computer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : {})); });
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const SSE_HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' };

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

export function createCoordinator({ device, token, webDir, loopbackOk = false }) {
  const peerAllowed = makePeerCheck(loopbackOk);

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? '/index.html' : pathname;
    const file = path.normalize(path.join(webDir, rel));
    if (!file.startsWith(webDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }

  // Write a device reply { status, body } as JSON.
  const reply = (res, r) => json(res, r.status, r.body);

  // Event streams: the device writes to an SSE sink; if it answers with an error instead, that is sent as JSON.
  async function stream(res, op, params) {
    const sink = sseSink(res);
    let sub = null, gone = false;
    res.on('close', () => { gone = true; sink.stop(); sub?.close(); }); // disconnect NEVER stops the run
    const r = await device.stream(op, params, sink);
    if (r.close) { sub = r; if (gone) r.close(); } else reply(res, r);
  }

  // Signed attachment links need no bearer token (so <img>/<video> work); the device verifies the signature.
  function serveFile(req, res, url) {
    const q = url.searchParams;
    const r = device.file({ method: req.method, p: q.get('p') || '', exp: q.get('exp') || '', sig: q.get('sig') || '', download: q.get('download') === '1', range: req.headers.range });
    if (r.body !== undefined) return reply(res, r);
    res.writeHead(r.status, r.headers);
    if (!r.stream) return res.end();
    r.stream.on('error', () => res.destroy()); res.on('close', () => r.stream.destroy()); r.stream.pipe(res);
  }

  return async function handler(req, res) {
    if (!peerAllowed(req.socket.remoteAddress)) { res.writeHead(403); return res.end(); }
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) return req.method === 'GET' ? serveStatic(req, res, url.pathname) : json(res, 405, {});
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/file') return serveFile(req, res, url); // signed link, no bearer
    const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!safeEq(auth, token)) return json(res, 401, { error: 'unauthorized' });
    try {
      const q = url.searchParams, get = req.method === 'GET', post = req.method === 'POST';
      if (get && url.pathname === '/api/info') return reply(res, await device.call('info'));
      if (get && url.pathname === '/api/sessions') return reply(res, await device.call('sessions'));
      const m = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (get && m) return reply(res, await device.call('session', { id: m[1], limit: q.get('limit'), before: q.get('before') }));
      if (post && url.pathname === '/api/chat') return await stream(res, 'chat', await readBody(req)); // (await: errors become a 500 below)
      if (get && url.pathname === '/api/runs') return reply(res, await device.call('runs'));
      const rm = url.pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/events$/i);
      if (get && rm) return await stream(res, 'events', { id: rm[1], after: q.get('after') });
      if (post && url.pathname === '/api/attachments') return reply(res, await device.call('attachments', await readBody(req)));
      if (post && url.pathname === '/api/permission') return reply(res, await device.call('permission', await readBody(req)));
      if (post && url.pathname === '/api/secret') return reply(res, await device.call('secret', await readBody(req))); // body holds the value: never log it
      if (get && url.pathname === '/api/secrets') return reply(res, await device.call('secrets', { sessionId: q.get('sessionId') }));
      if (post && url.pathname === '/api/secrets/delete') return reply(res, await device.call('secretsDelete', await readBody(req)));
      if (post && url.pathname === '/api/answer') return reply(res, await device.call('answer', await readBody(req)));
      if (post && url.pathname === '/api/btw') {
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); }); // client went away: stop the side question
        return reply(res, await device.call('btw', await readBody(req), { signal: ac.signal }));
      }
      if (get && url.pathname === '/api/commands') return reply(res, await device.call('commands', { cwd: q.get('cwd') }));
      if (post && url.pathname === '/api/cancel') return reply(res, await device.call('cancel', await readBody(req)));
      json(res, 404, { error: 'not found' });
    } catch (e) { json(res, 500, { error: String(e) }); }
  };
}
