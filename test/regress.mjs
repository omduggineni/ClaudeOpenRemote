#!/usr/bin/env node
// Differential regression test for the bridge's HTTP behaviour.
// Starts a REFERENCE server (default: bridge/server.orig.mjs, the pre-split single-file server) and the CURRENT bridge/server.mjs,
// both against the same fake `claude` (test/fake-claude.mjs) and the same fixtures, runs one scripted client session against each
// and compares every response (status, content type, body, SSE events, file bytes/headers) after normalising ids and timestamps.
//   node test/regress.mjs                          every variant below against the reference
//   node test/regress.mjs --variants=cur,curws     only these (the reference always runs)
//   node test/regress.mjs --cross                  runs started by the old / new server are adopted by the other
// Variants (same scripted client session each time; every response is compared with the reference's):
//   ref     the pre-split single-file server, HTTP/SSE            cur     the split server, HTTP/SSE
//   curws   the split server, client talks WebSocket over TLS (wss)
//   fedhttp coordinator + device as two processes (device dials wss://), client uses the HTTP front end
//   fedws   the same two processes, client talks wss
// TLS uses a throwaway self-signed certificate (test/.tls, created with openssl) that this script trusts via NODE_EXTRA_CA_CERTS.
// Nothing here touches the real ~/.claude, ~/.claude-remote or the live bridge: HOME, CR_HOME and RUNS_DIR are redirected.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { route, connect } from '../web/rpc.mjs';
import { TEST_DIR, BRIDGE, WORK, CERT, KEY, REF, CUR, sleep, SID, SID2, fixtures, server, federated, H } from './lib.mjs';
process.env.CR_PLUGINS ??= 'attachments,secrets'; // the reference server predates the other plugins (e.g. push adds an `info` field): compare the same feature set
const VARIANT_ARG = (process.argv.find((a) => a.startsWith('--variants=')) || '').slice(11);

// ------------------------------------------------------------------ client helpers
function client(base, record, transport = 'http') {
  // ---- the WebSocket way: the same rpc.mjs the PWA runs (one multiplexed socket; routes map to ops exactly as the PWA's api() does)
  let conn = null; const ws = () => (conn ||= connect({ url: base.replace(/^http/, 'ws') + '/ws', token: 'test', insecure: base.startsWith('http:') }));
  const wsApi = async (method, p, body) => {
    const u = new URL(p, 'http://x'), r = route(method, u.pathname, u.searchParams);
    if (!r) return { status: 404, ctype: 'application/json', body: { error: 'not found' } };
    if (r.kind === 'stream') { // only refusals are expected here; a stream that did open is closed again
      const sub = await ws().remote.stream(r.op, r.post ? body : r.params, { open() {}, write() {}, end() {} });
      if (sub.close) { sub.close(); return { status: 200, ctype: 'text/event-stream' }; }
      return { status: sub.status, ctype: 'application/json', body: sub.body };
    }
    const res = await ws().remote.call(r.op, r.post ? body : r.params);
    return { status: res.status, ctype: 'application/json', body: res.body };
  };
  const wsSse = async (method, p, body, until, ms) => {
    const u = new URL(p, 'http://x'), r = route(method, u.pathname, u.searchParams);
    if (!r || r.kind !== 'stream') return wsApi(method, p, body);
    const events = [], ids = []; let reason = 'ended', sub = null, finish, check = false; const done = new Promise((res) => (finish = res));
    const stop = (why) => { if (reason === 'ended') { reason = why; sub?.close(); finish(); } };
    const sink = { open() {}, end() { finish(); },
      write(e) { events.push(e); ids.push(String(e.seq)); if (!check) { check = true; setImmediate(() => { check = false; if (until(events)) stop('client-disconnect'); }); } } }; // (like HTTP: judged per burst)
    const timer = setTimeout(() => stop('timeout'), ms);
    sub = await ws().remote.stream(r.op, r.post ? body : r.params, sink);
    if (!sub.close) { clearTimeout(timer); return { status: sub.status, ctype: 'application/json', body: sub.body }; }
    await done; clearTimeout(timer); return { status: 200, ctype: 'text/event-stream', ids, events, reason };
  };
  // a stream cut by the client is compared up to the event that satisfied `until` (what follows depends on packet timing)
  const trim = (res, until) => { if (res.reason === 'client-disconnect') { let k = 1; while (k < res.events.length && !until(res.events.slice(0, k))) k++; res.events = res.events.slice(0, k); res.ids = res.ids.slice(0, k); } return res; };
  const hangBtw = (signal) => transport === 'ws' ? ws().remote.call('btw', { question: 'hang' }, { signal }).catch(() => 'aborted')
    : fetch(base + '/api/btw', { method: 'POST', headers: H, body: JSON.stringify({ question: 'hang' }), signal }).catch(() => 'aborted');
  const api = async (method, p, body, headers = H) => {
    if (transport === 'ws' && headers === H && p.startsWith('/api/')) return wsApi(method, p, body); // (static files are always plain HTTP)
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await r.text(); let j; try { j = JSON.parse(text); } catch {}
    return { status: r.status, ctype: r.headers.get('content-type'), body: j ?? text };
  };
  // Read an SSE response until it ends or `until(events)` is true (then the client disconnects, like a locked phone).
  const sse = async (method, p, body, until = () => false, ms = 10000) => trim(await (transport === 'ws' ? wsSse(method, p, body, until, ms) : sseHttp(method, p, body, until, ms)), until);
  const sseHttp = async (method, p, body, until, ms) => {
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), ms);
    const r = await fetch(base + p, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body), signal: ac.signal });
    const ctype = r.headers.get('content-type') || '';
    if (!ctype.startsWith('text/event-stream')) { clearTimeout(timer); return { status: r.status, ctype, body: await r.json().catch(() => null) }; }
    const events = [], ids = [], dec = new TextDecoder(); let buf = '', reason = 'ended';
    try {
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const idl = block.split('\n').find((l) => l.startsWith('id: ')), d = block.split('\n').find((l) => l.startsWith('data: '));
          if (d) { events.push(JSON.parse(d.slice(6))); ids.push(idl ? idl.slice(4) : null); }
        }
        if (until(events)) { reason = 'client-disconnect'; ac.abort(); break; }
      }
    } catch (e) { if (reason === 'ended') reason = ac.signal.aborted ? 'timeout' : String(e); }
    clearTimeout(timer);
    return { status: r.status, ctype, ids, events, reason };
  };
  const has = (kind) => (ev) => ev.some((e) => e.kind === kind);
  const bytes = async (p, init = {}) => {
    const r = await fetch(base + p, init); const b = Buffer.from(await r.arrayBuffer());
    const h = {}; for (const k of ['content-type', 'content-length', 'content-range', 'content-disposition', 'accept-ranges', 'content-security-policy', 'x-content-type-options', 'cache-control']) if (r.headers.get(k) != null) h[k] = r.headers.get(k);
    return { status: r.status, headers: h, size: b.length, sha: crypto.createHash('sha1').update(b).digest('hex'), text: b.length < 200 ? b.toString('utf8') : undefined };
  };
  return { api, sse, has, bytes, hangBtw, ws, rec: (label, value) => record.push([label, value]), close: () => conn?.close() };
}

// ------------------------------------------------------------------ the scripted session
async function scenario(srv, fx, restart, transport = 'http') {
  const log = [], c = client(srv.base, log, transport), { api, sse, has, rec } = c;
  const noauth = {}, bad = { authorization: 'Bearer nope' };

  // auth + static + routing
  rec('auth/none', await api('GET', '/api/info', undefined, noauth)); rec('auth/wrong', await api('GET', '/api/info', undefined, bad));
  rec('auth/wrong-length', await api('GET', '/api/info', undefined, { authorization: 'Bearer x' })); rec('auth/post-none', await api('POST', '/api/chat', {}, noauth));
  rec('info', await api('GET', '/api/info'));
  for (const p of ['/', '/index.html', '/app.js', '/style.css', '/sw.js', '/manifest.webmanifest', '/icon-192.png', '/missing.js', '/..%2fbridge%2fserver.mjs', '/%2e%2e/bridge/token.txt', '/bridge', '/api'])
    rec('static ' + p, await c.bytes(p));
  rec('static POST /', await api('POST', '/', {})); rec('static HEAD /', (await fetch(srv.base + '/', { method: 'HEAD' })).status);
  rec('route unknown GET', await api('GET', '/api/nope')); rec('route POST info', await api('POST', '/api/info', {})); rec('route GET cancel', await api('GET', '/api/cancel'));
  rec('route events bad id', await api('GET', '/api/runs/not-a-uuid/events')); rec('route events missing run', await api('GET', '/api/runs/' + '9'.repeat(8) + '-9999-4999-8999-' + '9'.repeat(12) + '/events'));

  // sessions / transcripts
  rec('sessions', await api('GET', '/api/sessions'));
  rec('session legacy', await api('GET', '/api/sessions/' + SID));
  for (const q of ['limit=20', 'limit=20&before=100', 'limit=0', 'limit=abc', 'limit=', 'limit=9999', 'limit=10&before=3', 'limit=10&before=-5', 'limit=10&before=zz', 'limit=500&before=0'])
    rec('session ?' + q, await api('GET', '/api/sessions/' + SID + '?' + q));
  rec('session 2', await api('GET', '/api/sessions/' + SID2 + '?limit=5')); rec('session missing', await api('GET', '/api/sessions/' + '1'.repeat(8) + '-1111-4111-8111-' + '1'.repeat(12)));
  rec('session bad id', await api('GET', '/api/sessions/..%2f..%2fetc')); rec('session extra seg', await api('GET', '/api/sessions/' + SID + '/x'));
  rec('commands base', await api('GET', '/api/commands')); rec('commands cwd', await api('GET', '/api/commands?cwd=' + encodeURIComponent(fx.home)));

  // chat: plain run, idempotent re-POST, validation
  const id1 = '11111111-1111-4111-8111-111111111111';
  rec('chat plain', await sse('POST', '/api/chat', { id: id1, prompt: 'hi', cwd: fx.files, caps: ['question', 'secret'], model: 'haiku', effort: 'high', permissionMode: 'plan' }));
  rec('chat idempotent replay', await sse('POST', '/api/chat', { id: id1.toUpperCase(), prompt: 'hi again' }));
  rec('events replay after=3', await sse('GET', `/api/runs/${id1}/events?after=3`)); rec('events replay after=junk', await sse('GET', `/api/runs/${id1}/events?after=zz`));
  rec('commands after run', await api('GET', '/api/commands?cwd=' + encodeURIComponent(fx.files))); rec('commands other cwd', await api('GET', '/api/commands?cwd=/nowhere'));
  rec('chat prompt number', await api('POST', '/api/chat', { prompt: 5 })); rec('chat empty', await api('POST', '/api/chat', {})); rec('chat empty images', await api('POST', '/api/chat', { images: [] }));
  rec('chat images only', await sse('POST', '/api/chat', { images: [{ mediaType: 'image/png', data: 'AAAA' }, { mediaType: 'text/html', data: 'AAAA' }] }));
  rec('chat bad cwd/session', await sse('POST', '/api/chat', { prompt: 'x', cwd: '/definitely/not/here', sessionId: 'not-a-uuid', model: 'bad model!', effort: 'nope' }));

  // permission cards
  let chat, ev;
  const permRun = async (label, allow, extra = {}) => {
    const first = await sse('POST', '/api/chat', { prompt: 'perm', cwd: fx.files, caps: [], permissionMode: 'default' }, has('permission'));
    const e = first.events.find((x) => x.kind === 'permission'), chatId = first.events[0].requestId;
    rec(label + ' card', first);
    rec(label + ' wrong chat', await api('POST', '/api/permission', { chatId: '00000000-0000-4000-8000-000000000000', requestId: e.requestId, allow }));
    rec(label + ' wrong request', await api('POST', '/api/permission', { chatId, requestId: 'nope', allow }));
    rec(label + ' answer', await api('POST', '/api/permission', { chatId, requestId: e.requestId, allow, ...extra }));
    rec(label + ' answer again', await api('POST', '/api/permission', { chatId, requestId: e.requestId, allow }));
    rec(label + ' after', await sse('GET', `/api/runs/${chatId}/events?after=0`));
  };
  await permRun('perm allow', true, { remember: true }); await permRun('perm deny', false);
  // reattach while a permission is pending (screen lock): pending cards are re-delivered
  const pend = await sse('POST', '/api/chat', { prompt: 'perm', cwd: fx.files }, has('permission'));
  chat = pend.events[0].requestId; ev = pend.events.find((x) => x.kind === 'permission');
  rec('pending reattach', await sse('GET', `/api/runs/${chat}/events?after=${ev.seq + 5}`, undefined, has('permission')));
  rec('pending reattach 2', await sse('GET', `/api/runs/${chat}/events?after=0`, undefined, has('permission')));
  rec('pending finish', await api('POST', '/api/permission', { chatId: chat, requestId: ev.requestId, allow: true }));
  await sleep(300);

  // questions
  const q1 = await sse('POST', '/api/chat', { prompt: 'ask', cwd: fx.files, caps: ['question'] }, has('question'));
  chat = q1.events[0].requestId; ev = q1.events.find((x) => x.kind === 'question'); rec('question card', q1);
  rec('answer wrong', await api('POST', '/api/answer', { chatId: chat, requestId: 'x', answers: {} }));
  rec('answer ok', await api('POST', '/api/answer', { chatId: chat, requestId: ev.requestId, answers: { Colour: ['red', 'blue'], n: 3 } }));
  rec('question after', await sse('GET', `/api/runs/${chat}/events?after=0`));
  const q2 = await sse('POST', '/api/chat', { prompt: 'ask', cwd: fx.files, caps: [] }); rec('question unsupported client', q2);
  const q3 = await sse('POST', '/api/chat', { prompt: 'ask', cwd: fx.files, caps: ['question'] }, has('question'));
  rec('answer dismiss', await api('POST', '/api/answer', { chatId: q3.events[0].requestId, requestId: q3.events.find((x) => x.kind === 'question').requestId, dismiss: true }));

  // a long-running run on a real session: listing, 409, disconnect + reattach, cancel
  const slow = await sse('POST', '/api/chat', { prompt: 'slow', sessionId: SID, cwd: fx.files }, (e) => e.some((x) => x.kind === 'delta'));
  const slowId = slow.events[0].requestId; rec('slow start', slow);
  rec('slow runs', await api('GET', '/api/runs')); rec('slow sessions', (await api('GET', '/api/sessions')).body.slice(0, 3));
  rec('slow 409', await api('POST', '/api/chat', { prompt: 'again', sessionId: SID }));
  rec('slow reattach', await sse('GET', `/api/runs/${slowId}/events?after=1`, undefined, has('delta')));
  rec('slow cancel', await api('POST', '/api/cancel', { requestId: slowId }));
  rec('slow after cancel', await sse('GET', `/api/runs/${slowId}/events?after=0`));
  rec('cancel unknown', await api('POST', '/api/cancel', { requestId: 'nope' })); rec('cancel empty', await api('POST', '/api/cancel', {}));
  await sleep(300); rec('runs after cancel', await api('GET', '/api/runs'));

  // secrets (vault empty: the secret *flow* needs the real CLI; the endpoints' contract is checked here)
  rec('secrets list', await api('GET', '/api/secrets?sessionId=' + SID)); rec('secrets list none', await api('GET', '/api/secrets'));
  rec('secret answer unknown', await api('POST', '/api/secret', { chatId: 'x', requestId: 'y', value: 'zzzz' })); rec('secret empty body', await api('POST', '/api/secret', {}));
  rec('secrets delete', await api('POST', '/api/secrets/delete', { sessionId: SID, name: 'NOPE' })); rec('secrets delete empty', await api('POST', '/api/secrets/delete', {}));

  // attachments + signed file links
  const F = (n) => path.join(fx.files, n);
  const att = await api('POST', '/api/attachments', { cwd: fx.files, paths: [F('note.txt'), 'pic.png', 'blob.xyz', 'empty.txt', '~/in-home.md', 'missing.txt', F('dir'), '', 42, null, 'a\0b', F('note.txt')] });
  rec('attachments', att);
  rec('attachments no cwd', await api('POST', '/api/attachments', { paths: [F('note.txt'), 'in-home.md'] })); rec('attachments no paths', await api('POST', '/api/attachments', {})); rec('attachments not array', await api('POST', '/api/attachments', { paths: 'x' }));
  const urlOf = (n) => att.body.find((i) => i.name === n).url;
  const U = urlOf('note.txt');
  rec('file get', await c.bytes(U)); rec('file head', await c.bytes(U, { method: 'HEAD' })); rec('file download', await c.bytes(U + '&download=1'));
  for (const r of ['bytes=0-4', 'bytes=-5', 'bytes=10-', 'bytes=5-1000', 'bytes=999-', 'bytes=3-2', 'bytes=-0', 'bytes=', 'items=0-1', 'bytes=0-1,5-6'])
    rec('file range ' + r, await c.bytes(U, { headers: { range: r } }));
  rec('file range head', await c.bytes(U, { method: 'HEAD', headers: { range: 'bytes=2-3' } }));
  rec('file png', await c.bytes(urlOf('pic.png'))); rec('file unknown type', await c.bytes(urlOf('blob.xyz'))); rec('file empty', await c.bytes(urlOf('empty.txt')));
  rec('file empty range', await c.bytes(urlOf('empty.txt'), { headers: { range: 'bytes=0-3' } })); rec('file home md', await c.bytes(urlOf('in-home.md')));
  rec('file blob range', await c.bytes(urlOf('blob.xyz'), { headers: { range: 'bytes=100-4999' } }));
  rec('file tampered sig', await c.bytes(U.replace(/sig=(.)/, (m, ch) => 'sig=' + (ch === 'f' ? 'e' : 'f')))); rec('file short sig', await c.bytes(U.replace(/sig=[0-9a-f]+/, 'sig=ab')));
  rec('file other path', await c.bytes(U.replace(/p=[^&]+/, 'p=' + encodeURIComponent(F('empty.txt'))))); rec('file expired', await c.bytes(U.replace(/exp=\d+/, 'exp=1')));
  rec('file no params', await c.bytes('/api/file')); rec('file POST', await api('POST', U.split('?')[0] + '?' + U.split('?')[1], {}));
  rec('file gone', await (async () => { const g = F('gone.txt'); fs.writeFileSync(g, 'x'); const a = await api('POST', '/api/attachments', { paths: [g] }); fs.rmSync(g); return c.bytes(a.body[0].url); })());

  // /btw: answer, validation, and cancellation when the client goes away
  rec('btw ok', await api('POST', '/api/btw', { question: 'what is 2+2', sessionId: SID, cwd: fx.files, model: 'haiku' }));
  rec('btw missing', await api('POST', '/api/btw', {})); rec('btw non-string', await api('POST', '/api/btw', { question: 7 }));
  const ac = new AbortController(); fs.rmSync(srv.pidFile, { force: true });
  const hung = c.hangBtw(ac.signal);
  await sleep(1000); const pid = Number(fs.readFileSync(srv.pidFile, 'utf8')); const aliveBefore = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
  ac.abort(); await hung; await sleep(1000);
  const aliveAfter = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
  rec('btw abort kills child', { aliveBefore, aliveAfter });

  // secrets flow, driven through the control socket exactly as the MCP server / hooks do (memory-only secret: nothing is saved, no Keychain)
  const ctl = (msg) => new Promise((resolve, reject) => {
    const s = net.connect(path.join(srv.dirs.runs, 'ctl.sock')); let b = ''; const t = setTimeout(() => { s.destroy(); reject(new Error('ctl timeout ' + msg.op)); }, 8000);
    s.on('data', (d) => { b += d; if (b.includes('\n')) { clearTimeout(t); s.destroy(); resolve(JSON.parse(b.split('\n')[0])); } }); s.on('error', reject); s.write(JSON.stringify(msg) + '\n');
  });
  const V = 'sk-test-VALUE-12345';
  fs.rmSync(srv.trigger, { force: true });
  const sec = await sse('POST', '/api/chat', { prompt: 'secret', cwd: fx.files, caps: ['secret'] }, has('tool_use')); rec('secret run start', sec);
  const run = sec.events[0].requestId, sess = sec.events.find((e) => e.kind === 'session').sessionId;
  rec('ctl request bad name', await ctl({ op: 'request', run, name: 'PATH', description: 'x' })); rec('ctl request bad run', await ctl({ op: 'request', run: 'nope', name: 'TEST_KEY' }));
  const asked = ctl({ op: 'request', run, name: 'TEST_KEY', description: 'for the test', rid: 'rid-1' });
  const dialog = await sse('GET', `/api/runs/${run}/events?after=0`, undefined, has('secret')); rec('secret dialog event', dialog.events.filter((e) => e.kind === 'secret'));
  rec('secret answer empty', await api('POST', '/api/secret', { chatId: run, requestId: 'rid-1', value: '' }));
  rec('secret answer wrong id', await api('POST', '/api/secret', { chatId: run, requestId: 'rid-x', value: V }));
  rec('secret answer ok', await api('POST', '/api/secret', { chatId: run, requestId: 'rid-1', value: V, persist: false }));
  rec('ctl request reply', await asked); rec('secret answer twice', await api('POST', '/api/secret', { chatId: run, requestId: 'rid-1', value: V }));
  rec('ctl request exists', await ctl({ op: 'request', run, name: 'TEST_KEY' }));
  const asked2 = ctl({ op: 'request', run, name: 'OTHER', description: 'decline me', rid: 'rid-2' });
  await sse('GET', `/api/runs/${run}/events?after=0`, undefined, (e) => e.some((x) => x.kind === 'secret' && x.requestId === 'rid-2'));
  rec('secret decline', await api('POST', '/api/secret', { chatId: run, requestId: 'rid-2', cancel: true })); rec('ctl declined reply', await asked2);
  rec('secrets list api', await api('GET', '/api/secrets?sessionId=' + sess)); rec('ctl list', await ctl({ op: 'list', run }));
  rec('ctl post scrub', await ctl({ op: 'post', run, response: { text: 'token ' + V + ' end', nested: [V, { b64: Buffer.from(V).toString('base64') }] } }));
  rec('ctl pre blocked env', await ctl({ op: 'pre', run, toolName: 'Bash', toolInput: { command: 'env' }, toolUseId: 'tuS' }));
  rec('ctl pre blocked slice', await ctl({ op: 'pre', run, toolName: 'Bash', toolInput: { command: 'echo ${TEST_KEY:0:3}' }, toolUseId: 'tuS' }));
  rec('ctl pre unverified', await ctl({ op: 'pre', run, toolName: 'Bash', toolInput: { command: 'echo other' }, toolUseId: 'tuS' }));
  const wrapped = await ctl({ op: 'pre', run, toolName: 'Bash', toolInput: { command: 'echo hi' }, toolUseId: 'tuS' });
  rec('ctl pre wrapped', { keys: Object.keys(wrapped), prefixed: String(wrapped.command).startsWith('__crs='), keepsCommand: String(wrapped.command).includes('echo hi'), leaksValue: JSON.stringify(wrapped).includes(V) });
  rec('ctl pre replayed', await ctl({ op: 'pre', run, toolName: 'Bash', toolInput: { command: 'echo hi' }, toolUseId: 'tuS' }));
  rec('ctl pre non-bash', await ctl({ op: 'pre', run, toolName: 'Read', toolInput: { file_path: '/x' }, toolUseId: 'r1' }));
  rec('ctl prep bad nonce', await ctl({ op: 'prep', nonce: 'nope' })); rec('ctl unknown op', await ctl({ op: 'zzz', run }));
  fs.writeFileSync(srv.trigger, '1');
  const leak = await sse('GET', `/api/runs/${run}/events?after=0`); fs.rmSync(srv.trigger, { force: true });
  rec('secret leak events (redacted)', leak); rec('secret value reached a client', JSON.stringify(leak).includes(V));
  rec('secret in session view', JSON.stringify((await api('GET', '/api/sessions/' + sess)).body).includes(V));
  rec('secrets delete', await api('POST', '/api/secrets/delete', { sessionId: sess, name: 'TEST_KEY' })); rec('secrets after delete', await api('GET', '/api/secrets?sessionId=' + sess));
  rec('vault file written', fs.existsSync(path.join(srv.dirs.crhome, '.claude-remote', 'vault.enc')));
  rec('ctl on finished run', await ctl({ op: 'list', run }));

  // restart: a live run must survive a bridge restart and be re-adopted
  const live = await sse('POST', '/api/chat', { prompt: 'slow', cwd: fx.files }, has('delta')); const liveId = live.events[0].requestId;
  await restart(); await sleep(500);
  { const r = await api('GET', '/api/runs'); r.body.sort((a, b) => a.seq - b.seq || a.startedAt - b.startedAt); rec('adopted runs', r); } // (adoption order follows the random run ids on disk)
  rec('adopted events', await sse('GET', `/api/runs/${liveId}/events?after=0`, undefined, has('delta')));
  rec('adopted idempotent chat', await sse('POST', '/api/chat', { id: liveId, prompt: 'slow' }, has('delta')));
  rec('adopted cancel', await api('POST', '/api/cancel', { requestId: liveId }));
  rec('adopted finished', await sse('GET', `/api/runs/${liveId}/events?after=0`));
  // files signed before the restart still verify (the link key is stable across restarts)
  rec('file after restart', await c.bytes(U));
  c.close();
  return log;
}

// ------------------------------------------------------------------ normalise + compare
function normalise(log) {
  const ids = new Map(); const id = (u) => { u = u.toLowerCase(); if (!ids.has(u)) ids.set(u, '<id' + ids.size + '>'); return ids.get(u); };
  const s = JSON.stringify(log)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (m) => (m.toLowerCase().startsWith('5a5a5a5a') ? m : id(m)))
    .replace(/"(startedAt|updatedAt|at)":[\d.e+]+/g, '"$1":"<t>"').replace(/exp=\d+/g, 'exp=<t>').replace(/sig=[0-9a-f]{64}/g, 'sig=<sig>')
    .replace(/(\/runs-)(ref|cur)/g, '$1<tag>');
  try { return JSON.parse(s); } catch (e) { const n = Number(/position (\d+)/.exec(e.message)?.[1]); console.error('normalise failed near:', s.slice(Math.max(0, n - 150), n + 80)); throw e; }
}

async function runOne(v, tag, port, fx) {
  const srv = v.fed ? federated(tag, port, fx) : server(v.script, tag, port, fx, v.tls ? { CR_TLS_CERT: CERT, CR_TLS_KEY: KEY } : {});
  await srv.start();
  try { return normalise(await scenario(srv, fx, v.fed ? () => srv.restartDevice() : async () => { await srv.stop(); await srv.start(); }, v.transport)); }
  finally { await srv.stop(); }
}
async function peerChecks(script, tag, port, fx) { // without SERVE_LOOPBACK a loopback peer is refused
  const srv = server(script, tag + '-noloop', port, fx, { SERVE_LOOPBACK: '0' });
  try { await srv.start().catch(() => {}); } catch {}
  const out = []; for (const p of ['/', '/api/info']) { try { out.push([p, (await fetch(srv.base + p, { headers: H })).status]); } catch (e) { out.push([p, String(e.cause?.code || e)]); } }
  await srv.stop(); return out;
}

// A run started by one version must be adoptable by the other (this is the deploy path: the live bridge restarts onto new code
// while runs, including the one hosting this chat, keep going; and the way back if we roll back).
async function crossAdopt(fromScript, toScript, port, fx) {
  const tag = 'x-' + fromScript.replace(/\W/g, '') + '-' + toScript.replace(/\W/g, ''), out = [];
  let srv = server(fromScript, tag, port, fx); await srv.start();
  const c = client(srv.base, []), ok = (name, cond, extra) => { out.push([name, !!cond]); if (!cond) console.log(`  FAIL ${fromScript} -> ${toScript}: ${name}`, extra ? JSON.stringify(extra).slice(0, 300) : ''); };
  const slow = await c.sse('POST', '/api/chat', { prompt: 'slow', cwd: fx.files }, c.has('delta')); const slowId = slow.events[0].requestId;
  const perm = await c.sse('POST', '/api/chat', { prompt: 'perm', cwd: fx.files, permissionMode: 'default' }, c.has('permission')); const permId = perm.events[0].requestId, card = perm.events.find((e) => e.kind === 'permission');
  await srv.stop(); srv = server(toScript, tag, port, fx); await srv.start(); const d = client(srv.base, []);
  const runs = (await d.api('GET', '/api/runs')).body; ok('both runs adopted', Array.isArray(runs) && [slowId, permId].every((id) => runs.some((r) => r.chatId === id)), runs);
  const re = await d.sse('GET', `/api/runs/${slowId}/events?after=0`, undefined, d.has('delta')); ok('slow run replays', re.events.some((e) => e.kind === 'started') && re.events.some((e) => e.kind === 'delta') && re.events.some((e) => e.kind === 'session'), re.events?.map((e) => e.kind));
  const pc = await d.sse('GET', `/api/runs/${permId}/events?after=0`, undefined, d.has('permission')); ok('pending permission card re-delivered', pc.events.some((e) => e.kind === 'permission' && e.requestId === card.requestId), pc.events?.map((e) => e.kind));
  ok('permission answerable', (await d.api('POST', '/api/permission', { chatId: permId, requestId: card.requestId, allow: true })).body?.ok === true);
  const fin = await d.sse('GET', `/api/runs/${permId}/events?after=0`); ok('permission run completes', fin.events.some((e) => e.kind === 'done') && fin.reason === 'ended', fin.events?.map((e) => e.kind));
  ok('cancel adopted run', (await d.api('POST', '/api/cancel', { requestId: slowId })).body?.ok === true);
  const end = await d.sse('GET', `/api/runs/${slowId}/events?after=0`); ok('cancelled run ends cleanly', end.reason === 'ended' && !end.events.some((e) => e.kind === 'error'), end.events?.map((e) => e.kind));
  await srv.stop(); return out;
}
if (process.argv.includes('--cross')) {
  const fx = fixtures(); let bad = 0;
  for (const [a, b, port] of [[REF, CUR, 7981], [CUR, REF, 7982]]) { const r = await crossAdopt(a, b, port, fx); bad += r.filter((x) => !x[1]).length; console.log(`${a} -> ${b}: ${r.filter((x) => x[1]).length}/${r.length} ok`); }
  process.exit(bad ? 1 : 0);
}

const VARIANTS = {
  ref: { script: REF, transport: 'http', port: 7991 }, cur: { script: CUR, transport: 'http', port: 7992 },
  curws: { script: CUR, transport: 'ws', tls: true, port: 7993 },
  fedhttp: { fed: true, transport: 'http', port: 7994 }, fedws: { fed: true, transport: 'ws', port: 7995 },
};
const chosen = ['ref', ...(VARIANT_ARG ? VARIANT_ARG.split(',').filter((x) => x !== 'ref') : Object.keys(VARIANTS).filter((x) => x !== 'ref'))];
for (const n of chosen) if (!VARIANTS[n]) throw new Error('unknown variant ' + n + ' (have ' + Object.keys(VARIANTS).join(', ') + ')');
const fx = fixtures();
const results = {};
for (const tag of chosen) {
  const v = VARIANTS[tag]; if (v.script && !fs.existsSync(path.join(BRIDGE, v.script))) throw new Error('missing ' + v.script);
  console.log(`running scenario: ${tag} ...`);
  const t0 = Date.now(); results[tag] = { log: await runOne(v, tag, v.port, fx), peer: v.fed || v.tls ? null : await peerChecks(v.script, tag, v.port + 10, fx) };
  console.log(`  ${results[tag].log.length} checks in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
fs.writeFileSync(path.join(WORK, 'results.json'), JSON.stringify(results, null, 1));
let bad = 0; const A = results.ref.log;
for (const tag of chosen.slice(1)) {
  const B = results[tag].log; let d = 0;
  if (results[tag].peer && JSON.stringify(results.ref.peer) !== JSON.stringify(results[tag].peer)) { d++; console.log(`DIFF [${tag}] peer checks`, results.ref.peer, results[tag].peer); }
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const a = JSON.stringify(A[i]), b = JSON.stringify(B[i]);
    if (a !== b) { d++; console.log(`DIFF [${tag}] #${i} ${A[i]?.[0]} / ${B[i]?.[0]}\n  ref: ${a?.slice(0, 500)}\n  ${tag}: ${b?.slice(0, 500)}`); }
  }
  console.log(d ? `${tag}: ${d} DIFFERENCES out of ${A.length} checks` : `${tag}: IDENTICAL to the reference (${A.length} checks)`); bad += d;
}
process.exit(bad ? 1 : 0);
