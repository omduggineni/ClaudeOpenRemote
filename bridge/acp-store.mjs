// History of ACP harnesses (OpenCode, Antigravity, ...): the session list and chat pages, read through the agent itself, so no harness's
// storage format is parsed here. session/list gives { sessionId, cwd, title, updatedAt }; session/load replays a conversation as
// session/update notifications, which are folded into the same display items the Claude Code transcript reader produces.
// One short-lived agent process per query (serialised per harness). The list is cached and refreshed in the background (stale-while-
// revalidate), because the session list / status / watch ops are hot paths; pages are cached per session and updatedAt.
import { spawn } from 'node:child_process';
import { norm, resultText, obj } from './acp-map.mjs';
import { enabled, makeSid } from './harnesses.mjs';

const LIST_TTL = 15000, BACKGROUND_TTL = 60000, QUERY_TIMEOUT = 45000; // (a finished run invalidates its harness's list anyway)

// Run `fn(rpc)` against a fresh ACP process of harness h. onUpdate gets session/update notifications.
function withAgent(h, fn, onUpdate) {
  return new Promise((resolve, reject) => {
    const child = spawn(h.bin, h.args, { cwd: process.env.HOME || '/', env: { ...process.env, ...h.env({ permissionMode: 'default' }) }, stdio: ['pipe', 'pipe', 'ignore'] });
    let id = 0, buf = '', done = false; const waits = new Map();
    const finish = (f, v) => { if (done) return; done = true; clearTimeout(timer); try { child.stdin.end(); } catch {} setTimeout(() => child.kill('SIGTERM'), 500).unref(); f(v); };
    const timer = setTimeout(() => finish(reject, new Error(`${h.name}: timed out`)), QUERY_TIMEOUT);
    const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
    const rpc = (method, params) => new Promise((res, rej) => { const n = ++id; waits.set(n, { res, rej }); send({ id: n, method, params }); });
    child.on('error', (e) => finish(reject, e));
    child.on('close', () => finish(reject, new Error(`${h.name}: exited`)));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = JSON.parse(l); } catch { continue; }
        if (m.method && m.id != null) send({ id: m.id, error: { code: -32601, message: 'read-only client' } }); // (never grant anything here)
        else if (m.method === 'session/update') onUpdate?.(m.params?.update || {});
        else if (m.id != null && waits.has(m.id)) { const w = waits.get(m.id); waits.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result || {}); }
      }
    });
    rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'pinwheel', version: '1' } })
      .then(() => fn(rpc)).then((v) => finish(resolve, v), (e) => finish(reject, e));
  });
}
const queues = new Map(); // harness id -> promise chain (one agent process at a time per harness)
const queued = (h, job) => { const p = (queues.get(h.id) || Promise.resolve()).then(job, job); queues.set(h.id, p.catch(() => {})); return p; };

// ---- session list
const lists = new Map(); // harness id -> { at, rows, refreshing }
async function fetchList(h) {
  return queued(h, () => withAgent(h, async (rpc) => {
    const rows = []; let cursor;
    for (let page = 0; page < 20; page++) {
      const r = await rpc('session/list', cursor ? { cursor } : {});
      for (const s of r.sessions || []) if (typeof s.sessionId === 'string')
        rows.push({ id: makeSid(h.id, s.sessionId), raw: s.sessionId, title: String(s.title || s.sessionId.slice(0, 12)).replace(/\s+/g, ' ').slice(0, 120), cwd: s.cwd || null, updatedAt: Date.parse(s.updatedAt) || 0, harness: h.id });
      if (!r.nextCursor) break; cursor = r.nextCursor;
    }
    return rows;
  }));
}
function refresh(h) {
  const e = lists.get(h.id) || { at: 0, rows: [] }; lists.set(h.id, e);
  if (!e.refreshing) e.refreshing = fetchList(h).then((rows) => { e.rows = rows; e.at = Date.now(); }, (err) => { e.at = Date.now(); e.error = err.message; }).finally(() => { e.refreshing = null; });
  return e.refreshing;
}
// Rows of every ACP harness. wait: block for a first (or stale) list, else return what is cached and refresh in the background.
export async function rows({ wait = true, maxAge = LIST_TTL } = {}) {
  const hs = enabled().filter((h) => h.kind === 'acp');
  await Promise.all(hs.map((h) => { const e = lists.get(h.id); if (!e || Date.now() - e.at > maxAge) { const p = refresh(h); return wait && (!e || !e.at) ? p : null; } return null; }));
  return hs.flatMap((h) => lists.get(h.id)?.rows || []);
}
export const cachedRows = () => { rows({ wait: false, maxAge: BACKGROUND_TTL }); return [...lists.values()].flatMap((e) => e.rows); };
export const rowOf = (sid) => { for (const e of lists.values()) { const r = e.rows.find((x) => x.id === sid); if (r) return r; } return null; };
export const invalidate = (hid) => { const e = lists.get(hid); if (e) e.at = 0; };

// ---- one conversation as display items: { role: 'user'|'assistant', text } and { role: 'tool_use', id, name, input(object), result, isError }
const pages = new Map(); // sid -> { key, items }
export async function items(h, raw, { cwd, updatedAt } = {}) {
  const sid = makeSid(h.id, raw), key = String(updatedAt || ''), hit = pages.get(sid);
  if (hit && key && hit.key === key) return hit.items;
  const out = [], tools = new Map(); let last = null;
  const text = (role, t, msgId) => {
    if (!t) return;
    if (last && last.role === role && (!msgId || !last.msgId || last.msgId === msgId)) last.text += t;
    else if (last && last.role === role && role === 'assistant') { last.text += '\n\n' + t; last.msgId = msgId; }
    else { last = { role, text: t, msgId }; out.push(last); }
  };
  const onUpdate = (u) => {
    if (u.sessionUpdate === 'user_message_chunk' && u.content?.type === 'text') text('user', u.content.text, u.messageId);
    else if (u.sessionUpdate === 'user_message_chunk' && u.content?.type === 'image') { last = { role: 'user', text: '', images: 1 }; out.push(last); }
    else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text('assistant', u.content.text, u.messageId);
    else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      let t = tools.get(u.toolCallId);
      if (!t) { t = { id: u.toolCallId }; tools.set(u.toolCallId, t); out.push(t); last = null; }
      for (const k of ['title', 'kind', 'locations', 'name', 'status', 'args', 'content', 'rawOutput']) if (u[k] !== undefined) t[k] = u[k];
      if (u.rawInput !== undefined && (Object.keys(obj(u.rawInput)).length || t.rawInput === undefined)) t.rawInput = u.rawInput;
    }
  };
  await queued(h, () => withAgent(h, (rpc) => rpc('session/load', { sessionId: raw, cwd: cwd || process.env.HOME, mcpServers: [] }), onUpdate));
  const val = out.map((x) => {
    if (!tools.has(x.id) || x.role) return x.images ? { role: 'user', text: x.text, images: x.images } : { role: x.role, text: x.text };
    const { name, input } = norm(x);
    return { role: 'tool_use', id: x.id, name, input, ...(x.status === 'completed' || x.status === 'failed' ? { result: resultText(x).slice(0, 4000), isError: x.status === 'failed' } : {}) };
  }).filter((x) => x.role !== 'user' || x.text || x.images);
  pages.set(sid, { key, items: val }); if (pages.size > 16) pages.delete(pages.keys().next().value);
  return val;
}
