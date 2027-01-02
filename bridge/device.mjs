// Device core of the Pinwheel bridge: everything that has to live next to the agent CLIs (harnesses, see harnesses.mjs) on one computer.
// Runs of every harness look like Claude Code runs here (other harnesses are translated by acp-shim.mjs); history of Claude Code is read
// from its transcripts below, that of ACP harnesses through acp-store.mjs.
//   - chat runs (detached runner processes + their in-memory view), permission / question prompts
//   - transcript reading, session list, slash commands, /btw
//   - attachment resolution and file serving (HMAC-signed links)
//   - plugins (plugins/index.mjs): optional features hooked into the above, e.g. secrets (plugins/secrets.mjs)
// It knows nothing about HTTP requests, bearer tokens, the PWA or Tailscale: that is the coordinator (coordinator.mjs).
// The two meet at one interface, returned by createDevice():
//   call(op, params, { signal }) -> Promise<{ status, body }>            request/response ops (JSON in, JSON out)
//   stream(op, params, sink)     -> Promise<{ status, body } | { close }>  event streams (chat, events); `sink` = { open, write, end }
//   file(params)                 -> { status, headers?, body?, stream? }     signed-link file serving (Range aware)
//   start()                      -> begin background work (plugins, adopt live runs)
// Everything crossing it is plain JSON (plus one Readable for file bytes), so a transport other than a direct function call
// can be put between the two later. This module owns process-wide state (runs dir, plugins' sockets and vaults): one device per process.
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pluginFactories, mergeSettings } from './plugins/index.mjs';
import { loadLegacyPlugin } from './plugins/legacy.mjs';
import { createPluginManager, controlHandlers, linkSource } from './plugin-manager.mjs';
import { serveControl } from './plugin-control.mjs';
import * as PS from './plugin-state.mjs';
import { pathToFileURL } from 'node:url';
import { Context } from '../web/kernel.mjs';
import { harness as harnessById, enabled as enabledHarnesses, describe as describeHarnesses, refreshModels, parseSid } from './harnesses.mjs';
import * as acpStore from './acp-store.mjs';

const CLAUDE = process.env.CLAUDE_BIN || '/opt/homebrew/bin/claude';
const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const FOLDERS_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), 'folders.json');
let FILE_KEY = null; // HMAC key for attachment links (standalone: the bridge token, so links survive restarts exactly as before)

const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function folders() {
  try { return JSON.parse(fs.readFileSync(FOLDERS_FILE, 'utf8')); } catch {}
  return [process.cwd(), path.join(os.homedir(), 'Documents')].filter((p) => fs.existsSync(p));
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return (content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

const stripAnsi = (t) => t.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
// Classify a stored user-message string: typed text, a slash command the user ran, or a local command's output.
function classifyUser(t) {
  const c = t.match(/<command-name>\s*([^<\s]+)\s*<\/command-name>/);
  if (c) { const a = t.match(/<command-args>([\s\S]*?)<\/command-args>/); return { kind: 'cmd', text: ((c[1].startsWith('/') ? c[1] : '/' + c[1]) + ' ' + (a ? a[1].trim() : '')).trim() }; }
  const o = t.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
  if (o) return { kind: 'out', text: stripAnsi(o[1]).trim() };
  if (!t || t.startsWith('<')) return null;
  return { kind: 'user', text: t };
}

function parseFile(file, { sub = false, parent = null } = {}) {
  const out = []; let cwd = null, title = null;
  const tag = (m) => (parent ? { ...m, parent } : m);
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    cwd ||= e.cwd;
    if (e.isMeta || (!sub && e.isSidechain)) continue;
    if (!sub && e.type === 'system' && e.subtype === 'local_command' && typeof e.content === 'string') {
      const k = classifyUser(e.content); if (k?.kind === 'out' && k.text) out.push({ role: 'assistant', text: k.text }); continue;
    }
    const m = e.message; if (!m) continue;
    if (e.type === 'user') {
      if (Array.isArray(m.content)) {
        for (const b of m.content) if (b.type === 'tool_result') out.push(tag({ role: 'tool_result', id: b.tool_use_id, text: textOf(b.content).slice(0, 4000), isError: !!b.is_error }));
      }
      const t = textOf(m.content);
      const nImg = Array.isArray(m.content) ? m.content.filter((b) => b.type === 'image').length : 0;
      if (!sub && e.isCompactSummary) { out.push({ role: 'compact', text: 'Conversation compacted' }); continue; }
      const k = !sub && t ? classifyUser(t) : null;
      if (k?.kind === 'out') { if (k.text && k.text !== 'Compacted') out.push({ role: 'assistant', text: k.text }); }
      else if (!k && nImg && !sub && !t) out.push({ role: 'user', text: '', images: nImg });
      else if (k) {
        out.push({ role: 'user', text: k.text, ...(nImg ? { images: nImg } : {}) }); title ||= k.text;
        // the CLI logs the compact summary before the "/compact" line; keep the divider after the command
        if (k.kind === 'cmd' && out.length > 1 && out[out.length - 2].role === 'compact') [out[out.length - 2], out[out.length - 1]] = [out[out.length - 1], out[out.length - 2]];
      }
    } else if (e.type === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === 'text' && b.text && !sub) out.push({ role: 'assistant', text: b.text });
        else if (b.type === 'tool_use') out.push(tag({ role: 'tool_use', id: b.id, name: b.name, input: summarizeInput(b.input, b.name) }));
      }
    }
  }
  return { messages: out, cwd, title };
}

// Main conversation + subagent steps, each subagent step tagged with the parent Agent tool call's id.
function parseTranscript(file) {
  const main = parseFile(file);
  const dir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  const kids = [];
  try {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.meta.json'))) {
      let meta; try { meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      const jsonl = path.join(dir, f.replace('.meta.json', '.jsonl'));
      if (!meta.toolUseId || !fs.existsSync(jsonl)) continue;
      kids.push(...parseFile(jsonl, { sub: true, parent: meta.toolUseId }).messages);
    }
  } catch {}
  return { ...main, messages: [...main.messages, ...kids] };
}
// Display items for the web client: tool results merged into their tool_use, subagent steps nested under the Agent card.
// Cached per file (mtime+size) so paging through a long chat doesn't re-parse the transcript each time.
const itemCache = new Map();
function transcriptItems(file) {
  const st = fs.statSync(file), key = st.mtimeMs + ':' + st.size, hit = itemCache.get(file);
  if (hit && hit.key === key) return hit.val;
  const t = parseTranscript(file), items = [], byId = new Map();
  for (const m of t.messages) {
    if (m.role === 'tool_use') {
      const it = { role: 'tool_use', id: m.id, name: m.name, input: m.input };
      if (m.parent) { const p = byId.get(m.parent); if (!p) continue; (p.kids ||= []).push(it); byId.set(m.parent + '/' + m.id, it); }
      else { items.push(it); byId.set(m.id, it); }
    } else if (m.role === 'tool_result') {
      const it = byId.get(m.parent ? m.parent + '/' + m.id : m.id); if (it) { it.result = m.text; it.isError = m.isError; }
    } else items.push(m);
  }
  const val = { cwd: t.cwd, title: t.title, items };
  itemCache.set(file, { key, val }); if (itemCache.size > 8) itemCache.delete(itemCache.keys().next().value);
  return val;
}
// What a client is shown for a tool call's input (plugins may rewrite it, e.g. hide an injected command prefix).
function shownInput(tool, input) { return kernel.waterfall('tool/input', input, tool); }
function summarizeInput(i = {}, tool) {
  i = shownInput(tool, i);
  return i.command || i.file_path || i.pattern || i.url || i.description || i.prompt || JSON.stringify(i).slice(0, 200);
}

// What the session list shows for a transcript: its working directory and a title, found the way Claude Code finds them (cheap slices, never a
// full parse): head = cwd + first real prompt (scanned line by line, past a huge first message such as a pasted image, up to 16 MB);
// tail = the LAST agent-name / custom-title / ai-title entry in the final 256 KB (they are appended as the chat goes on, so the tail has the
// current one whatever the chat length). Title order = Claude Code's: agent name, custom title, AI title, first prompt, session id prefix.
// A session in which nothing was ever said (no user prompt, no title entry) has no meta (null) and is not listed.
const TAIL_BYTES = 256 * 1024, HEAD_MAX = 16 * 1024 * 1024;
function readHead(full, st) {
  let cwd = null, title = null, sawUser = false, fd;
  try { fd = fs.openSync(full, 'r'); } catch { return null; }
  try {
    const CHUNK = 256 * 1024, MAX = Math.min(st.size, HEAD_MAX), buf = Buffer.alloc(CHUNK);
    let pos = 0, carry = Buffer.alloc(0);
    const handle = (line) => {
      try { const e = JSON.parse(line); cwd ||= e.cwd;
        if (e.type === 'user' && !e.isMeta && !e.isSidechain && !e.isCompactSummary) { sawUser = true;
          if (!title) { const k = classifyUser(textOf(e.message?.content)); if (k && k.kind !== 'out') title = k.text; } }
      } catch {}
    };
    while (pos < MAX && !(cwd && title)) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, MAX - pos), pos); if (n <= 0) break;
      pos += n; let data = Buffer.concat([carry, buf.subarray(0, n)]), nl;
      while (!(cwd && title) && (nl = data.indexOf(10)) >= 0) { handle(data.subarray(0, nl).toString('utf8')); data = data.subarray(nl + 1); }
      carry = data;
    }
    if (!(cwd && title) && carry.length && pos >= st.size) handle(carry.toString('utf8'));
  } catch { return null; } finally { try { fs.closeSync(fd); } catch {} }
  return { cwd, title: title ? title.replace(/\s+/g, ' ').slice(0, 120) : null, sawUser };
}
function readTailTitles(full, st) {
  const out = {}; let fd;
  try { fd = fs.openSync(full, 'r'); const start = Math.max(0, st.size - TAIL_BYTES), buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n'); if (start > 0) lines.shift(); // the first line may be cut off
    for (const line of lines) {
      if (line.charCodeAt(0) !== 123 || !/^\{"type":"(?:agent-name|custom-title|ai-title)"/.test(line)) continue;
      try { const e = JSON.parse(line);
        if (e.type === 'agent-name' && e.agentName) out.agentName = e.agentName;
        else if (e.type === 'custom-title' && e.customTitle) out.customTitle = e.customTitle;
        else if (e.type === 'ai-title' && e.aiTitle) out.aiTitle = e.aiTitle; } catch {}
    }
  } catch {} finally { try { if (fd != null) fs.closeSync(fd); } catch {} }
  return out;
}
const metaCache = new Map(); // full path -> { key: mtime:size, val }
function sessionMetaOf(full, st) {
  const key = st.mtimeMs + ':' + st.size, hit = metaCache.get(full); if (hit && hit.key === key) return hit.val;
  const h = readHead(full, st); let val = null;
  if (h) {
    const t = readTailTitles(full, st), named = t.agentName || t.customTitle || t.aiTitle;
    if (named || h.sawUser) {
      const id = path.basename(full, '.jsonl');
      val = { cwd: h.cwd, title: String(named || h.title || id.slice(0, 8)).replace(/\s+/g, ' ').slice(0, 120) || id.slice(0, 8) };
    }
  }
  metaCache.set(full, { key, val }); if (metaCache.size > 5000) metaCache.delete(metaCache.keys().next().value);
  return val;
}
// Sort key for a session: when its last real message (user/assistant turn) was written, NOT the file's mtime. mtime also moves for
// metadata appends, title/summary entries, resumes without a message, sync tools, etc., which floated old chats to the top.
// Reads only the tail of the transcript; cached per file by mtime+size.
const msgAtCache = new Map();
function lastMessageAt(full, st) {
  const key = st.mtimeMs + ':' + st.size, hit = msgAtCache.get(full);
  if (hit && hit.key === key) return hit.val;
  let val = null;
  try {
    const fd = fs.openSync(full, 'r');
    try {
      for (let len = 65536; val == null && len <= 4 * 1024 * 1024; len *= 4) {
        const n = Math.min(st.size, len), buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, st.size - n);
        const lines = buf.toString('utf8').split('\n'); if (n < st.size) lines.shift(); // first line may be cut
        for (let i = lines.length - 1; i >= 0; i--) {
          try { const e = JSON.parse(lines[i]);
            if ((e.type === 'user' || e.type === 'assistant') && !e.isMeta && e.timestamp) { const t = Date.parse(e.timestamp); if (t) { val = t; break; } }
          } catch {}
        }
        if (n >= st.size) break;
      }
    } finally { fs.closeSync(fd); }
  } catch {}
  if (val == null) val = st.mtimeMs;
  val = Math.min(val, st.mtimeMs);
  msgAtCache.set(full, { key, val }); if (msgAtCache.size > 20000) msgAtCache.delete(msgAtCache.keys().next().value);
  return val;
}
function listSessions() {
  const rows = [];
  if (!fs.existsSync(PROJECTS)) return rows;
  for (const d of fs.readdirSync(PROJECTS)) {
    const dir = path.join(PROJECTS, d);
    let files; try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f); let st;
      try { st = fs.statSync(full); if (st.size < 50) continue; } catch { continue; }
      const h = sessionMetaOf(full, st); if (!h) continue;
      rows.push({ id: f.replace('.jsonl', ''), title: h.title, cwd: h.cwd, updatedAt: lastMessageAt(full, st) });
    }
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100);
}

// ---- versions and status of ALL sessions: stat only, never parses a transcript. A coordinator that caches this device's history keys on
// `version`: it changes whenever anything a client could see in the session changes (the transcript, its subagent files, or a plugin's versionTag).
function sessionVersion(file, id) {
  const st = fs.statSync(file); let v = `${st.size}.${Math.floor(st.mtimeMs)}`;
  try {
    let n = 0, size = 0, mt = 0;
    for (const f of fs.readdirSync(path.join(path.dirname(file), id, 'subagents'))) {
      if (!f.endsWith('.jsonl') && !f.endsWith('.meta.json')) continue;
      const x = fs.statSync(path.join(path.dirname(file), id, 'subagents', f)); n++; size += x.size; mt = Math.max(mt, x.mtimeMs);
    }
    if (n) v += `+${n}.${size}.${Math.floor(mt)}`;
  } catch {}
  v += kernel.collect('session/version', id).join(''); // (e.g. masked text depends on the session's secrets)
  return v;
}
const acpVersion = (x) => `acp.${x.updatedAt}` + kernel.collect('session/version', x.id).join('');
function statusSnapshot() {
  const live = new Map(); for (const r of runs.values()) if (!r.done && r.sessionId) live.set(r.sessionId, r);
  const rows = [];
  for (const d of fs.existsSync(PROJECTS) ? fs.readdirSync(PROJECTS) : []) {
    const dir = path.join(PROJECTS, d);
    let files; try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f), id = f.replace('.jsonl', '');
      let st; try { st = fs.statSync(full); if (st.size < 50) continue; } catch { continue; }
      const r = live.get(id);
      rows.push({ id, version: sessionVersion(full, id), updatedAt: r ? Math.max(lastMessageAt(full, st), r.activityAt || 0) : lastMessageAt(full, st), running: !!r, waiting: !!r && r.pending.size > 0 });
    }
  }
  for (const x of acpStore.cachedRows()) { // other harnesses: from the cached session list (refreshed in the background)
    const r = live.get(x.id);
    rows.push({ id: x.id, version: acpVersion(x), updatedAt: r ? Math.max(x.updatedAt, r.activityAt || 0) : x.updatedAt, running: !!r, waiting: !!r && r.pending.size > 0 });
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5000);
}
// `watch` stream: a snapshot of every session's status, then deltas (a stat scan every few seconds while somebody is subscribed).
const watchers = new Set(); let watchTimer = null, lastSnap = new Map();
function watchTick() {
  const snap = new Map(statusSnapshot().map((r) => [r.id, r])), changed = [], removed = [];
  for (const [id, r] of snap) { const o = lastSnap.get(id); if (!o || o.version !== r.version || o.running !== r.running || o.waiting !== r.waiting || o.updatedAt !== r.updatedAt) changed.push(r); }
  for (const id of lastSnap.keys()) if (!snap.has(id)) removed.push(id);
  lastSnap = snap;
  if (changed.length || removed.length) for (const w of watchers) w.write({ kind: 'delta', at: Date.now(), changed, removed });
}
function watch(sink) {
  sink.open();
  if (!watchers.size) { lastSnap = new Map(statusSnapshot().map((r) => [r.id, r])); watchTimer = setInterval(watchTick, 3000); watchTimer.unref?.(); }
  sink.write({ kind: 'snapshot', at: Date.now(), sessions: [...lastSnap.values()] });
  watchers.add(sink);
  return { close() { watchers.delete(sink); if (!watchers.size) { clearInterval(watchTimer); watchTimer = null; } } };
}
function findTranscript(id) {
  if (parseSid(id)?.h !== 'claude') return null;
  for (const d of fs.readdirSync(PROJECTS)) { const f = path.join(PROJECTS, d, id + '.jsonl'); if (fs.existsSync(f)) return f; }
  return null;
}
// ---- chat runs: live server-side, independent of any client connection.
// Events are buffered so a client that disconnects (screen lock, app switch) can re-attach and replay.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODES = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'];
const RETAIN_MS = 10 * 60 * 1000;
const runs = new Map(); // chatId -> run


function emit(run, o) {
  kernel.emit('run/filter', run, o); // (e.g. redaction) before the event is buffered or sent
  o.seq = ++run.seq; run.events.push(o);
  if (run.events.length > 20000) run.events.shift();
  for (const s of run.subs) s.write(o);
  kernel.notify('run/event', run, o); // (e.g. push notifications) sees the final, filtered event
}

// Attach an event sink ({ open, write, end }) to a run: replay what the client missed, then follow live. Returns { close } to detach.
// (Wire format, keep-alive pings and disconnect detection belong to the transport; a disconnect NEVER stops the run.)
function subscribe(run, sink, after = 0) {
  sink.open();
  for (const e of run.events) {
    if (e.seq <= after) continue;
    if (promptKinds.has(e.kind) && !run.pending.has(e.requestId)) continue; // already answered
    sink.write(e);
  }
  // pending approvals are always (re)delivered; clients dedupe by requestId
  for (const p of run.pending.values()) if (p.event.seq <= after) sink.write(p.event);
  if (run.done) { sink.end(); return { close() {} }; }
  run.subs.add(sink);
  return { close() { run.subs.delete(sink); } };
}


const commandsCache = new Map(); // harness + cwd -> slash_commands from the CLI's init event
const cmdKey = (h, cwd) => (h && h !== 'claude' ? h + '\0' : '') + (cwd || '');
const CLIENT_COMMANDS = ['btw', 'compact', 'clear', 'context', 'model', 'effort', 'init', 'rename', 'usage', 'mcp', 'doctor'];

// Attached images arrive as [{ mediaType, data(base64) }]; validated here and sent to the CLI as image content blocks.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
function userContent(prompt, images) {
  const blocks = (Array.isArray(images) ? images : []).slice(0, 10)
    .filter((i) => i && IMAGE_TYPES.includes(i.mediaType) && typeof i.data === 'string' && /^[A-Za-z0-9+/=]+$/.test(i.data) && i.data.length < 14e6)
    .map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } }));
  if (!blocks.length) return prompt;
  return prompt ? [...blocks, { type: 'text', text: prompt }] : blocks;
}

// Extra system-prompt context, only added to runs started through this bridge.
const BRIDGE_PROMPT = `You are being used through "Pinwheel", a phone/web chat client for this Mac. The user is away from the machine and cannot open local files.
To show or hand over a file (video, image, audio, PDF, archive, document, log, any other file) put an attachment marker on its own line in your reply:
[[attachment:/absolute/path/to/file|Optional caption]]
Rules: the path must be absolute (or start with ~/) and the file must already exist when you write the marker; the caption is optional (omit the "|"). The client renders it as a card: images are previewed, videos/audio/PDFs can be played or viewed in-app, and every attachment can be downloaded. Do not paste file contents or a bare path when the user wants the file itself. Do not put markers inside code blocks. Use one marker per file. If you generate a file for the user (screenshot, recording, export, render), attach it.`;

const RUNS_DIR = process.env.RUNS_DIR || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'runs');
const RUNNER = path.join(path.dirname(new URL(import.meta.url).pathname), 'runner.mjs');
const ACP_SHIM = path.join(path.dirname(new URL(import.meta.url).pathname), 'acp-shim.mjs');

// ---- plugins (see plugins/index.mjs). Created in createDevice(); `promptKinds` = event kinds a replay skips once answered.
const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
// The kernel (web/kernel.mjs) is what plugins hang their features on; see plugins/legacy.mjs for the events the core raises and the registries it reads.
let loaded = false, manager = null, started = false;
const kernel = new Context(), pluginOps = kernel.registry('ops'), activation = kernel.registry('activation');
const promptKinds = new Set(['permission', 'question']); kernel.provide('promptKinds', promptKinds);

// A run = a detached runner process (owns the `claude` child + a log of all its I/O) + this in-memory view of it.
// The view is rebuilt by replaying the log, which is what lets the bridge restart without losing live sessions.
// Which plugins are active for a run: a plugin with `clientUI: false` always; otherwise only when the client loaded the PWA extension of the
// same name (`extensions` in the chat params), or announced one of the plugin's `legacyCaps` (clients from before the plugin API).
function activePlugins(caps, extensions) {
  const c = Array.isArray(caps) ? caps : [], x = Array.isArray(extensions) ? extensions : [];
  return new Set(activation.entries().filter(([name, a]) => a.clientUI === false || x.includes(name) || a.legacyCaps.some((k) => c.includes(k))).map(([name]) => name));
}
function makeRun({ id, cwd, caps, extensions, startedAt, sock, dir, sessionId, harness }) {
  const run = { id, harness: harness || 'claude', sessionId: sessionId || null, cwd, dir, sock, caps: new Set(caps || []), plugins: activePlugins(caps, extensions), events: [], seq: 0, subs: new Set(), pending: new Map(),
    done: false, startedAt, replaying: true, err: '', conn: null, queue: [] };
  run.write = (o) => { const l = JSON.stringify(o) + '\n'; if (run.conn && !run.conn.destroyed) run.conn.write(l); else run.queue.push(l); };
  runs.set(id, run);
  emit(run, { kind: 'started', requestId: id });
  kernel.emit('run/created', run);
  return run;
}
const toChild = (run, obj) => { if (!run.replaying) run.write({ w: JSON.stringify(obj) }); }; // replayed lines were already sent the first time

function handleEntry(run, o) {
  if (o.d === 'live') run.replaying = false;
  else if (o.d === 'out') handleLine(run, o.l);
  else if (o.d === 'err') run.err += o.t;
  else if (o.d === 'in') { // only matters when replaying: a control_response means that request is no longer pending
    if (run.replaying) { try { const m = JSON.parse(o.l); if (m.type === 'control_response') run.pending.delete(m.response?.request_id); } catch {} }
  } else if (o.d === 'exit') { finishRun(run, o.code); if (run.harness !== 'claude') acpStore.invalidate(run.harness); } // (its session list changed)
}
function finishRun(run, code) {
  if (run.done) return;
  run.replaying = false;
  if (code && code !== 130) emit(run, { kind: 'error', text: run.err.slice(-500) || `exit ${code}` });
  run.done = true; run.pending.clear();
  for (const r of run.subs) r.end(); run.subs.clear();
  run.conn?.destroy();
  setTimeout(() => { runs.delete(run.id); fs.rm(run.dir, { recursive: true, force: true }, () => {}); }, RETAIN_MS).unref();
}

function connectRun(run, tries = 0) {
  const conn = net.connect(run.sock);
  let buf = '';
  conn.on('connect', () => { run.conn = conn; for (const l of run.queue.splice(0)) conn.write(l); });
  conn.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) { try { handleEntry(run, JSON.parse(l)); } catch (e) { console.error('bad entry', e); } } }
  });
  conn.on('error', () => {});
  conn.on('close', () => {
    if (run.done) return;
    if (!run.conn) { // never connected: runner still starting (new run) or already gone (adopted after it exited)
      if (run.fresh && tries < 100) return void setTimeout(() => connectRun(run, tries + 1), 50);
      try { for (const l of fs.readFileSync(path.join(run.dir, 'log.jsonl'), 'utf8').split('\n')) if (l) handleEntry(run, JSON.parse(l)); } catch {}
    }
    finishRun(run, 1); // runner went away without reporting an exit
  });
}

function startRun({ prompt, images, cwd, sessionId, model, permissionMode, effort, caps, extensions, id: wantId, harness: wantHarness }) {
  const cwdDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  // which harness: a resumed session's own, else the one asked for, else Claude Code
  const resume = sessionId ? parseSid(sessionId) : null;
  const h = harnessById(resume?.h || wantHarness || 'claude');
  if (!h || (resume && !h) || (wantHarness && resume && wantHarness !== resume.h)) return { error: `harness ${resume?.h || wantHarness} is not available on this computer` };
  const mode = MODES.includes(permissionMode) ? permissionMode : 'acceptEdits';
  const capList = Array.isArray(caps) ? caps : [];
  const extList = (Array.isArray(extensions) ? extensions : []).filter((x) => typeof x === 'string').slice(0, 50), active = activePlugins(capList, extList);
  const id = /^[0-9a-f-]{36}$/i.test(wantId || '') ? wantId.toLowerCase() : crypto.randomUUID();
  // active plugins may add configuration: MCP servers and system prompt text (every harness), Claude Code settings such as hooks (harnesses
  // with `features.hooks`). Merged into one of each.
  let settings = null, mcp = null, sysPrompt = BRIDGE_PROMPT;
  for (const c of kernel.collect('run/config', active, { id, caps: capList, sessionId: sessionId || null, harness: h.id, features: h.features })) {
    if (c.settings && h.features.hooks) settings = settings ? mergeSettings(settings, c.settings) : c.settings;
    if (c.mcpServers) mcp = { ...mcp, ...c.mcpServers };
    if (c.systemPrompt) sysPrompt += c.systemPrompt;
  }
  const dir = path.join(RUNS_DIR, id), sock = path.join(RUNS_DIR, id.slice(0, 8) + '.sock'); // short: unix socket paths max ~100 chars
  fs.mkdirSync(dir, { recursive: true });
  let cmd, args;
  if (h.kind === 'claude') {
    cmd = h.bin;
    args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--permission-prompt-tool', 'stdio', '--permission-mode', mode];
    if (model && /^[\w.\-\[\]]+$/.test(model)) args.push('--model', model);
    if (EFFORTS.includes(effort)) args.push('--effort', effort);
    if (resume) args.push('--resume', resume.raw);
    if (settings) args.push('--settings', JSON.stringify(settings));
    if (mcp) args.push('--mcp-config', JSON.stringify({ mcpServers: mcp }));
    args.push('--append-system-prompt', sysPrompt);
  } else { // ACP harness: the shim drives it (see acp-shim.mjs); everything it needs goes in one config file
    const promptFile = h.promptViaFile ? path.join(dir, 'system-prompt.md') : null;
    if (promptFile) fs.writeFileSync(promptFile, sysPrompt);
    const cfgFile = path.join(dir, 'acp.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ name: h.name, cmd: h.bin, args: h.args, cwd: cwdDir, prefix: h.id, resume: resume?.raw || null,
      env: h.env({ permissionMode: mode, promptFile, mcpNames: Object.keys(mcp || {}) }), meta: h.newMeta({ systemPrompt: sysPrompt }), ...h.mode(mode),
      model: model && /^[\w.\-\/#:\[\]]+$/.test(model) ? model : null, autoAllow: mode === 'bypassPermissions',
      mcpServers: Object.entries(mcp || {}).map(([name, c]) => ({ name, command: c.command, args: c.args || [], env: Object.entries(c.env || {}).map(([n, v]) => ({ name: n, value: String(v) })) })) }));
    cmd = process.execPath; args = [ACP_SHIM, cfgFile];
  }

  const startedAt = Date.now();
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, cmd, args, cwd: cwdDir, sock, caps: capList, extensions: extList, startedAt, sessionId: sessionId || null, ...(h.id !== 'claude' ? { harness: h.id } : {}) }));
  const out = fs.openSync(path.join(dir, 'runner.log'), 'a');
  spawn(process.execPath, [RUNNER, dir], { detached: true, stdio: ['ignore', out, out] }).unref();

  const run = makeRun({ id, cwd: cwdDir, caps: capList, extensions: extList, startedAt, sock, dir, sessionId, harness: h.id });
  run.fresh = true;
  run.write({ w: JSON.stringify({ type: 'user', message: { role: 'user', content: userContent(prompt, images) } }) });
  connectRun(run);
  return run;
}

// On startup, re-attach to runs that outlived the previous bridge process.
function adoptRuns() {
  let names = []; try { names = fs.readdirSync(RUNS_DIR); } catch { return; }
  for (const n of names) {
    const dir = path.join(RUNS_DIR, n); let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { continue; }
    if (!m.id || runs.has(m.id)) continue;
    const run = makeRun({ ...m, dir });
    connectRun(run);
    console.log(`Adopted run ${m.id} (${m.cwd})`);
  }
}
// One line of the CLI's stream-json output -> events for clients.
function handleLine(run, line) {
  let e; try { e = JSON.parse(line); } catch { return; }
  if (e.session_id && e.session_id !== run.sessionId) {
    run.sessionId = e.session_id; emit(run, { kind: 'session', sessionId: run.sessionId });
  }
  kernel.emit('run/line', run, e);
  // Subagent (Agent tool) activity carries parent_tool_use_id: forward its steps tagged with `parent` so clients nest them
  // under the parent Agent card (same conversation), and ignore its streamed text/other chatter.
  const parent = e.parent_tool_use_id || undefined;
  // Track the agent's latest tool call / thinking trace (live only: the log carries no timestamps) for session ordering.
  if (!run.replaying && ((e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'thinking_delta')
    || (e.type === 'assistant' && (e.message?.content || []).some((b) => b.type === 'tool_use' || b.type === 'thinking')))) run.activityAt = Date.now();
  if (parent && e.type === 'stream_event') return;
  if (e.type === 'system' && e.subtype === 'init' && Array.isArray(e.slash_commands)) commandsCache.set(cmdKey(run.harness, run.cwd), e.slash_commands);
  else if (e.type === 'system' && e.subtype === 'status' && e.status === 'compacting') emit(run, { kind: 'status', text: 'Compacting conversation…' });
  else if (e.type === 'system' && e.subtype === 'compact_boundary') { const c = e.compact_metadata || {}; emit(run, { kind: 'compact', pre: c.pre_tokens, post: c.post_tokens }); }
  else if (e.type === 'control_request' && e.request?.subtype === 'can_use_tool' && e.request.tool_name === 'AskUserQuestion') {
    const r = e.request;
    if (run.caps.has('question') && Array.isArray(r.input?.questions)) {
      const ev = { kind: 'question', requestId: e.request_id, questions: r.input.questions };
      emit(run, ev); run.pending.set(e.request_id, { type: 'question', input: r.input, event: ev });
    } else { // client can't render questions: tell the model to ask in plain text instead of hanging the run
      toChild(run, JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: e.request_id, response: { behavior: 'deny', message: 'This client cannot show interactive questions. Ask the question as plain text in your reply and wait for the answer.' } } }));
    }
  } else if (e.type === 'control_request' && e.request?.subtype === 'can_use_tool') {
    const r = e.request;
    const veto = kernel.bail('permission/review', run, r.tool_name, r.input); // (e.g. secrets policy)
    if (veto) { toChild(run, { type: 'control_response', response: { subtype: 'success', request_id: e.request_id, response: { behavior: 'deny', message: veto } } }); return; }
    const shown = shownInput(r.tool_name, r.input);
    const ev = { kind: 'permission', requestId: e.request_id, tool: r.tool_name, input: summarizeInput(r.input, r.tool_name),
      detail: JSON.stringify(shown, null, 2).slice(0, 3000), description: r.description || null, canRemember: !!r.permission_suggestions?.length };
    emit(run, ev);
    run.pending.set(e.request_id, { input: r.input, suggestions: r.permission_suggestions, event: ev });
  } else if (e.type === 'control_cancel_request') {
    run.pending.delete(e.request_id); emit(run, { kind: 'permission_cancelled', requestId: e.request_id });
  } else if (e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta') emit(run, { kind: 'delta', text: e.event.delta.text });
  else if (e.type === 'assistant') for (const b of e.message?.content || []) {
    if (b.type === 'text' && e.message?.model === '<synthetic>' && b.text && !parent) emit(run, { kind: 'delta', text: stripAnsi(b.text) });
    else if (b.type === 'tool_use') emit(run, { kind: 'tool_use', id: b.id, name: b.name, input: summarizeInput(b.input, b.name), parent });
  } else if (e.type === 'user' && Array.isArray(e.message?.content)) for (const b of e.message.content) {
    if (b.type === 'tool_result') emit(run, { kind: 'tool_result', id: b.tool_use_id, text: textOf(b.content).slice(0, 4000), isError: !!b.is_error, parent });
  } else if (e.type === 'result') { emit(run, { kind: 'done', isError: !!e.is_error, text: e.result, cost: e.total_cost_usd }); if (!run.replaying) run.write({ end: 1 }); }

}

function answerPermission({ chatId, requestId, allow, remember }) {
  const run = runs.get(chatId); const p = run?.pending.get(requestId);
  if (!p || p.type || run.done) return false; // (typed pending entries are questions / plugin prompts)
  run.pending.delete(requestId);
  const response = allow
    ? { behavior: 'allow', updatedInput: p.input, ...(remember && p.suggestions ? { updatedPermissions: p.suggestions } : {}) }
    : { behavior: 'deny', message: 'The user denied this action from the mobile app.' };
  run.write({ w: JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }) });
  return true;
}

function answerQuestion({ chatId, requestId, answers, dismiss }) {
  const run = runs.get(chatId); const p = run?.pending.get(requestId);
  if (!p || p.type !== 'question' || run.done) return false;
  run.pending.delete(requestId);
  let response;
  if (dismiss || !answers || typeof answers !== 'object') response = { behavior: 'deny', message: 'The user dismissed the question without answering.' };
  else {
    const clean = {}; for (const [k, v] of Object.entries(answers)) clean[k] = Array.isArray(v) ? v.map(String).join(', ') : String(v);
    response = { behavior: 'allow', updatedInput: { ...p.input, answers: clean } };
  }
  run.write({ w: JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }) });
  return true;
}
// /btw: a one-off side question answered from a fork of the session. Runs alongside any active run, no tools,
// and nothing is written to the session transcript (--fork-session + --no-session-persistence).
function runBtw({ question, sessionId, cwd, model }, signal) {
  return new Promise((resolve) => {
    const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    const args = ['-p', `(Side question, "btw". Answer briefly using the conversation so far as context. You have no tools; do not try to take actions.)\n\n${question}`,
      '--tools', '', '--no-session-persistence', '--output-format', 'json'];
    if (model && /^[\w.\-\[\]]+$/.test(model)) args.push('--model', model);
    if (sessionId && /^[0-9a-f-]{36}$/i.test(sessionId)) args.push('--resume', sessionId, '--fork-session');
    const child = spawn(CLAUDE, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    const kill = () => child.kill('SIGKILL');
    if (signal) { if (signal.aborted) kill(); else signal.addEventListener('abort', kill, { once: true }); } // client went away
    child.on('close', (code) => {
      clearTimeout(timer); signal?.removeEventListener('abort', kill);
      try { const j = JSON.parse(out); return resolve({ status: 200, body: { answer: stripAnsi(String(j.result ?? '')), isError: !!j.is_error } }); } catch {}
      resolve({ status: 200, body: { answer: err.slice(-300) || `btw failed (exit ${code})`, isError: true } });
    });
  });
}

// ---- attachments: files Claude references with [[attachment:/path|caption]]. Served via short-lived HMAC-signed URLs
// (so <img>/<video> tags work without the bearer token in the URL).
const FILE_TYPES = { // inline-safe types; anything else is always served as a download
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.aac': 'audio/aac',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.json': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8',
};
const FILE_TTL_MS = 24 * 3600 * 1000;
const fileSig = (p, exp) => crypto.createHmac('sha256', FILE_KEY).update('file\0' + p + '\0' + exp).digest('hex');
function resolveFile(p, cwd) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return null;
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  else if (!path.isAbsolute(p)) p = path.resolve(cwd && fs.existsSync(cwd) ? cwd : os.homedir(), p);
  try { const real = fs.realpathSync(p); return fs.statSync(real).isFile() ? real : null; } catch { return null; }
}
function describeFile(real) {
  const ext = path.extname(real).toLowerCase(), mime = FILE_TYPES[ext];
  const kind = !mime ? 'file' : mime.startsWith('image/') && ext !== '.heic' ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : ext === '.pdf' ? 'pdf' : ext === '.heic' ? 'file' : 'text';
  const exp = Date.now() + FILE_TTL_MS;
  return { name: path.basename(real), size: fs.statSync(real).size, kind, url: `/api/file?p=${encodeURIComponent(real)}&exp=${exp}&sig=${fileSig(real, exp)}` };
}
// Signed-link file serving. Returns a plain description of the response: { status, body } (JSON error) or { status, headers, stream? }.
function serveFile({ method, p, exp, sig, download, range }) {
  if (!(Number(exp) > Date.now()) || !safeEq(sig, fileSig(p, exp))) return { status: 401, body: { error: 'bad or expired link' } };
  let st; try { st = fs.statSync(p); if (!st.isFile()) throw 0; } catch { return { status: 404, body: { error: 'file not found' } }; }
  const ext = path.extname(p).toLowerCase(), type = FILE_TYPES[ext];
  const dl = download === true || !type;
  const headers = { 'content-type': type || 'application/octet-stream', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff',
    'content-disposition': `${dl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(p))}`, 'cache-control': 'private, max-age=3600' };
  if (ext !== '.pdf') headers['content-security-policy'] = "sandbox; default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'"; // PDF viewers break under sandbox
  let start = 0, end = st.size - 1, code = 200;
  const m = (range || '').match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else { start = Math.max(0, st.size - Number(m[2])); }
    if (start > end || start >= st.size) return { status: 416, headers: { 'content-range': `bytes */${st.size}` } };
    code = 206; headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['content-length'] = st.size ? end - start + 1 : 0;
  if (method === 'HEAD' || !st.size) return { status: code, headers };
  return { status: code, headers, stream: fs.createReadStream(p, { start, end }) };
}


// ---- the device interface
const ok = (body) => ({ status: 200, body });
// A chat page of an ACP harness's session (same shape as a Claude Code one; tool inputs summarised the same way).
async function acpPage(ps, p) {
  const h = harnessById(ps.h); if (!h) return err(404, 'not found');
  if (!acpStore.rowOf(p.id)) await acpStore.rows().catch(() => {});
  const row = acpStore.rowOf(p.id); if (!row) return err(404, 'not found');
  let all; try { all = await acpStore.items(h, ps.raw, row); } catch (e) { return err(502, `${h.name}: ${e.message}`); }
  const items = all.map((x) => (x.role === 'tool_use' ? { ...x, input: summarizeInput(x.input, x.name) } : x));
  const version = p.withVersion ? acpVersion(row) : undefined;
  const shown = (body) => kernel.waterfall('page/filter', body, p.id);
  if (p.limit == null) return ok(shown({ messages: items, cwd: row.cwd, title: row.title }));
  const total = items.length, limit = Math.min(Math.max(Number(p.limit) || 60, 1), 500);
  const end = Math.min(Math.max(Number(p.before ?? total) || 0, 0), total), start = Math.max(0, end - limit);
  return ok(shown({ cwd: row.cwd, title: row.title, total, start, items: items.slice(start, end), ...(version ? { version } : {}) }));
}
const err = (status, error, extra) => ({ status, body: { error, ...extra } });

// The device's own ops, registered like any plugin's (`ops` registry). Names are the wire protocol: they never change.
const CORE_OPS = {
  async info(p = {}, { signal } = {}) { // `harnesses` only when there is a choice (or it is not Claude Code), so a Claude-only device answers exactly as before
    const hs = enabledHarnesses(), multi = hs.length !== 1 || hs[0].id !== 'claude';
    return ok(Object.assign({ name: os.hostname().replace(/\.local$/, ''), folders: folders(), version: 3, attachments: true }, multi ? { harnesses: describeHarnesses() } : {}, ...kernel.collect('info')));
  },
  async sessions(p = {}, { signal } = {}) {
    // mark sessions that currently have a live run (and whether it is blocked on an approval/question)
    const live = new Map(); for (const r of runs.values()) if (!r.done && r.sessionId) live.set(r.sessionId, r);
    const acp = enabledHarnesses().some((h) => h.kind === 'acp') ? (await acpStore.rows().catch(() => [])).map(({ raw, ...x }) => x) : [];
    return ok([...listSessions(), ...acp].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, acp.length ? 150 : 100).map((x) => { const r = live.get(x.id); return r ? { ...x, updatedAt: Math.max(x.updatedAt, r.activityAt || 0), running: true, waiting: r.pending.size > 0 } : x; })
      .sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || b.updatedAt - a.updatedAt));
  },
  async status(p = {}, { signal } = {}) {
    return ok({ at: Date.now(), sessions: statusSnapshot() }); // every session: { id, version, updatedAt, running, waiting }
  },
  async sessionMeta(p = {}, { signal } = {}) { // params: { ids } -> { id, title, cwd } (title null: no user prompt yet) for the sessions a cache has not seen
    const out = [];
    for (const id of (Array.isArray(p.ids) ? p.ids : []).slice(0, 200)) {
      const ps = parseSid(id);
      if (ps && ps.h !== 'claude') { if (!acpStore.rowOf(id)) await acpStore.rows(); const r = acpStore.rowOf(id); if (r) out.push({ id, title: r.title, cwd: r.cwd }); continue; }
      const f = typeof id === 'string' && findTranscript(id); if (!f) continue;
      let h = null; try { h = sessionMetaOf(f, fs.statSync(f)); } catch {}
      out.push({ id, title: h?.title ?? null, cwd: h?.cwd ?? null });
    }
    return ok(out);
  },
  async session(p = {}, { signal } = {}) { // params: { id, limit: string|null, before: string|null, withVersion?: true (adds `version`: the cache key of what is returned) }
    const ps = parseSid(p.id);
    if (ps && ps.h !== 'claude') return acpPage(ps, p);
    const f = findTranscript(p.id); if (!f) return err(404, 'not found');
    const version = p.withVersion ? sessionVersion(f, p.id) : undefined; // taken BEFORE reading: the content is at least this new
    const shown = (body) => kernel.waterfall('page/filter', body, p.id); // (e.g. session secrets masked)
    if (p.limit == null) return ok(shown(parseTranscript(f))); // legacy: whole transcript
    // paged: the `limit` items ending just before index `before` (default: the end). Indexes count from the start, so they stay valid as the chat grows.
    const { cwd, title, items } = transcriptItems(f), total = items.length;
    const limit = Math.min(Math.max(Number(p.limit) || 60, 1), 500);
    const end = Math.min(Math.max(Number(p.before ?? total) || 0, 0), total), start = Math.max(0, end - limit);
    return ok(shown({ cwd, title, total, start, items: items.slice(start, end), ...(version ? { version } : {}) }));
  },
  async runs(p = {}, { signal } = {}) {
    return ok([...runs.values()].filter((r) => !r.done).map((r) => ({ chatId: r.id, sessionId: r.sessionId, cwd: r.cwd, seq: r.seq, startedAt: r.startedAt })));
  },
  async attachments(p = {}, { signal } = {}) { // resolve marker paths -> signed URLs + metadata
    const items = (Array.isArray(p.paths) ? p.paths : []).slice(0, 50).map((x) => { const real = resolveFile(x, p.cwd); return { path: x, ...(real ? describeFile(real) : { missing: true }) }; });
    return ok(items);
  },
  async permission(p = {}, { signal } = {}) {
    return ok({ ok: answerPermission(p) });
  },
  async answer(p = {}, { signal } = {}) {
    return ok({ ok: answerQuestion(p) });
  },
  async btw(p = {}, { signal } = {}) {
       if (!p.question || typeof p.question !== 'string') return err(400, 'question required');
    if (p.sessionId && parseSid(p.sessionId)?.h !== 'claude' && parseSid(p.sessionId)) return ok({ answer: '/btw is only available in Claude Code sessions.', isError: true });
    return runBtw(p, signal);
  },
  async commands(p = {}, { signal } = {}) {
    const cwd = p.cwd || '', h = (p.sessionId && parseSid(p.sessionId)?.h) || (harnessById(p.harness) ? p.harness : 'claude');
    const mine = [...commandsCache.entries()].filter(([k]) => h === 'claude' ? !k.includes('\0') : k.startsWith(h + '\0')).map(([, v]) => v);
    const names = new Set([...(h === 'claude' ? CLIENT_COMMANDS : ['compact', 'clear', 'model']), ...(commandsCache.get(cmdKey(h, cwd)) || mine[0] || [])]);
    for (const k of kernel.registry('commands').keys()) names.add(k); // (plugins add commands: ctx.add('commands', name, { run(params, { signal }) }))
    const list = [...names].filter((n) => !n.startsWith('__')).sort();
    // `detail`: which of them a plugin runs itself (op `command`); without it the reply is the plain list, as it always was
    return ok(p.detail ? { names: list, plugin: kernel.registry('commands').entries().filter(([, c]) => typeof c?.run === 'function').map(([k]) => k) } : list);
  },
  async command(p = {}, { signal } = {}) { // run a command a plugin registered in the `commands` registry (ordinary slash commands are prompts to the agent)
    const c = typeof p.name === 'string' ? kernel.registry('commands').get(p.name) : null;
    if (!c || typeof c.run !== 'function') return err(404, 'unknown command');
    return c.run(p.params ?? {}, { signal });
  },
  async cancel(p = {}, { signal } = {}) {
    runs.get(p.requestId)?.write({ kill: 'SIGINT' }); return ok({ ok: true });
  },
};

async function call(op, p = {}, { signal } = {}) {
  const fn = pluginOps.get(op); if (fn) return fn(p, { signal });
  return err(404, 'not found');
}

async function stream(op, p = {}, sink) {
  if (op === 'chat') {
    const body = p;
    const hasImages = Array.isArray(body.images) && body.images.length > 0;
    if (body.prompt != null && typeof body.prompt !== 'string') return err(400, 'prompt must be a string');
    body.prompt ||= '';
    if (!body.prompt && !hasImages) return err(400, 'prompt required');
    // Idempotent start: a client whose POST response was lost ("Load failed") retries with the same id and gets the existing run.
    const existing = typeof body.id === 'string' ? runs.get(body.id.toLowerCase()) : null;
    if (existing) return subscribe(existing, sink, 0);
    // Never run two claude processes on one session in parallel: tell the client to attach instead.
    const live = typeof body.sessionId === 'string' && [...runs.values()].find((r) => !r.done && r.sessionId === body.sessionId);
    if (live) return err(409, 'session is still running', { chatId: live.id, seq: live.seq });
    const run = startRun(body); if (run.error) return err(400, run.error);
    return subscribe(run, sink, 0);
  }
  if (op === 'watch') return watch(sink);
  if (op === 'events') { // params: { id, after }
    const run = runs.get(p.id);
    return run ? subscribe(run, sink, Number(p.after) || 0) : err(404, 'run not found');
  }
  return err(404, 'not found');
}

async function start() {
  await manager.startup(); // installed store plugins that are switched on, verified against their pinned hash, before anything else starts
  kernel.emit('start'); started = true;
  if (enabledHarnesses().length > 1 || enabledHarnesses()[0]?.id !== 'claude') { refreshModels(); setInterval(refreshModels, 30 * 60 * 1000).unref(); acpStore.rows({ wait: false }); }
  adoptRuns();
  // The admin socket: how the owner, on this machine (bridge/plugins-cli.mjs), installs / enables / disables plugins. Not an op: no one on the network reaches it.
  try { await serveControl({ sock: PS.deviceSock(), handlers: controlHandlers(manager), log: (m) => console.log(m) }); }
  catch (e) { console.error(`plugins: no admin socket (${e.message}); manage plugins with this process stopped`); }
}

// `coordinator`: how plugins reach the coordinator half ({ call(op, params) -> { status, body } }; coordinator-plugins/): a function call when the
// coordinator shares this process, the device link otherwise (device-main.mjs). Without one every call answers 503.
export function createDevice({ fileKey, coordinator = null } = {}) {
  if (!fileKey) throw new Error('createDevice: fileKey required');
  FILE_KEY = fileKey;
  if (!loaded) { // (one device per process: plugins are created once)
    loaded = true;
    for (const [name, fn] of Object.entries(CORE_OPS)) kernel.add('ops', name, fn); // (before the plugins: their ops cannot take a core name)
    const legacyCtx = { runs, emit, CLAUDE, RUNS_DIR, BRIDGE_DIR, harness: harnessById, coordinator: coordinator || { call: async () => ({ status: 503, body: { error: 'no coordinator' } }) } };
    const builtin = pluginFactories.map((f) => loadLegacyPlugin(kernel, f, legacyCtx));
    // Plugins from the coordinator's store that the owner installed and switched on (plugin-manager.mjs): started from the verified, pinned files.
    const loader = {
      async load({ id, manifest, dir, config, dataDir, late }) {
        const mod = await import(pathToFileURL(path.join(dir, manifest.parts.device)).href);
        const pctx = { ...legacyCtx, config, dataDir };
        if (typeof mod.apply === 'function' && typeof mod.default !== 'function') { // native: apply(ctx, api) registers what it needs on the kernel
          const h = kernel.plugin({ name: id, apply(ctx) { ctx.name = `plugin ${id}`; ctx.add('activation', id, { clientUI: false, legacyCaps: [] }); return mod.apply(ctx, { ...pctx, started: late }); } });
          await h.ready; return h;
        }
        if (typeof mod.default !== 'function') throw new Error('the device module exports neither a default factory nor apply(ctx, api)');
        return loadLegacyPlugin(kernel, (c) => { // (no PWA extension goes with a store plugin, so it is active for every run unless it says otherwise)
          const p = mod.default(c); if (!p || p.name !== id) throw new Error(`the plugin's name must be "${id}"`);
          if (p.clientUI === undefined) p.clientUI = false; return p;
        }, pctx, { late });
      },
    };
    manager = createPluginManager({ dir: PS.deviceDir(), role: 'device', source: linkSource((op, params) => legacyCtx.coordinator.call(op, params)), loader,
      builtins: { all: PS.BUILTINS, loaded: () => builtin.map((h) => h.ctx.legacy?.name).filter(Boolean) }, isStarted: () => started });
  }
  return { start, call, stream, file: serveFile, plugins: manager };
}
