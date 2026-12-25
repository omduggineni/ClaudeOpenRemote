// Claude Remote bridge: exposes the local `claude` CLI to the iOS app over Tailscale.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { Vault, sweepTmp, makeScrubber, scrubDeep, redactString, validateName, validateValue, checkTool, buildPrep, wrapCommand, stripWrap, Nonces, SECRET_PROMPT, AUTO_MODE } from './secrets.mjs';

const PORT = Number(process.env.PORT || 7878);
const CLAUDE = process.env.CLAUDE_BIN || '/opt/homebrew/bin/claude';
const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const TOKEN_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), 'token.txt');
const FOLDERS_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), 'folders.json');

// ---- token
let TOKEN = process.env.BRIDGE_TOKEN;
if (!TOKEN) {
  if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
}

// ---- bind address: Tailscale IP only (never 0.0.0.0)
function tailscaleIP() {
  if (process.env.BIND_HOST) return process.env.BIND_HOST;
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try { return execFileSync(bin, ['ip', '-4'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n')[0]; } catch {}
  }
  return null;
}
const HOST = tailscaleIP();
if (!HOST) { console.error('Tailscale IP not found. Start Tailscale or set BIND_HOST=127.0.0.1 for local testing.'); process.exit(1); }

// ---- helpers
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : {})); });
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
        else if (b.type === 'tool_use') out.push(tag({ role: 'tool_use', id: b.id, name: b.name, input: summarizeInput(b.input) }));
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
function summarizeInput(i = {}) {
  return stripWrap(i.command) || i.file_path || i.pattern || i.url || i.description || i.prompt || JSON.stringify(i).slice(0, 200);
}

function listSessions() {
  const rows = [];
  if (!fs.existsSync(PROJECTS)) return rows;
  for (const d of fs.readdirSync(PROJECTS)) {
    const dir = path.join(PROJECTS, d);
    let files; try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f); let st, buf;
      try { st = fs.statSync(full); if (st.size < 50) continue;
        const fd = fs.openSync(full, 'r'); buf = Buffer.alloc(Math.min(st.size, 65536)); fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      } catch { continue; }
      let cwd = null, title = null;
      for (const line of buf.toString('utf8').split('\n')) {
        try { const e = JSON.parse(line); cwd ||= e.cwd;
          if (!title && e.type === 'user' && !e.isMeta && !e.isSidechain && !e.isCompactSummary) { const k = classifyUser(textOf(e.message?.content)); if (k && k.kind !== 'out') title = k.text; }
        } catch {}
        if (cwd && title) break;
      }
      if (!title) continue;
      rows.push({ id: f.replace('.jsonl', ''), title: title.replace(/\s+/g, ' ').slice(0, 120), cwd, updatedAt: st.mtimeMs });
    }
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100);
}
function findTranscript(id) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  for (const d of fs.readdirSync(PROJECTS)) { const f = path.join(PROJECTS, d, id + '.jsonl'); if (fs.existsSync(f)) return f; }
  return null;
}

// ---- chat runs: live server-side, independent of any client connection.
// Events are buffered so a client that disconnects (screen lock, app switch) can re-attach and replay.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODES = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'];
const RETAIN_MS = 10 * 60 * 1000;
const runs = new Map(); // chatId -> run

const SSE_HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' };
const writeSSE = (res, o) => res.write(`id: ${o.seq}\ndata: ${JSON.stringify(o)}\n\n`);

function emit(run, o) {
  const pats = scrubFor(vaultKey(run)); // defence in depth: secret values never reach clients, even if something upstream leaked one
  if (pats.length) for (const k of ['text', 'input', 'detail']) if (typeof o[k] === 'string') o[k] = redactString(o[k], pats);
  o.seq = ++run.seq; run.events.push(o);
  if (run.events.length > 20000) run.events.shift();
  for (const r of run.subs) writeSSE(r, o);
}

function subscribe(run, res, after = 0) {
  res.writeHead(200, SSE_HEADERS);
  for (const e of run.events) {
    if (e.seq <= after) continue;
    if ((e.kind === 'permission' || e.kind === 'question' || e.kind === 'secret') && !run.pending.has(e.requestId)) continue; // already answered
    writeSSE(res, e);
  }
  // pending approvals are always (re)delivered; clients dedupe by requestId
  for (const p of run.pending.values()) if (p.event.seq <= after) writeSSE(res, p.event);
  if (run.done) return res.end();
  run.subs.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  res.on('close', () => { run.subs.delete(res); clearInterval(ping); }); // disconnect NEVER stops the run
}

const commandsCache = new Map(); // cwd -> slash_commands from the CLI's init event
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
const BRIDGE_PROMPT = `You are being used through "Claude Remote", a phone/web chat client for this Mac. The user is away from the machine and cannot open local files.
To show or hand over a file (video, image, audio, PDF, archive, document, log, any other file) put an attachment marker on its own line in your reply:
[[attachment:/absolute/path/to/file|Optional caption]]
Rules: the path must be absolute (or start with ~/) and the file must already exist when you write the marker; the caption is optional (omit the "|"). The client renders it as a card: images are previewed, videos/audio/PDFs can be played or viewed in-app, and every attachment can be downloaded. Do not paste file contents or a bare path when the user wants the file itself. Do not put markers inside code blocks. Use one marker per file. If you generate a file for the user (screenshot, recording, export, render), attach it.`;

const RUNS_DIR = process.env.RUNS_DIR || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'runs');
const RUNNER = path.join(path.dirname(new URL(import.meta.url).pathname), 'runner.mjs');

// ---- secrets: vault + control socket used by the MCP server / hooks / shell prefix (cr-secret.mjs). See secrets.mjs.
const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
const SHIM = path.join(BRIDGE_DIR, 'cr-secret.mjs');
const CTL_SOCK = path.join(RUNS_DIR, 'ctl.sock');
const vault = new Vault(), scrubFor = makeScrubber(vault), nonces = new Nonces();
const vaultKey = (run) => run.vaultKey || run.sessionId || run.id;
const markActive = (run) => { try { fs.writeFileSync(path.join(run.dir, 'secrets-active'), '1'); } catch {} };
const secretSettings = (id) => {
  const hook = (m) => ({ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(SHIM)} ${m} ${JSON.stringify(CTL_SOCK)} ${id}`, timeout: 120 });
  return {
    hooks: { PreToolUse: [{ hooks: [hook('hook-pre')] }], PostToolUse: [{ hooks: [hook('hook-post')] }] },
    permissions: { allow: ['mcp__crsecrets__request_secret', 'mcp__crsecrets__list_secrets'], deny: ['Read(~/.claude-remote/**)', 'Edit(~/.claude-remote/**)', 'Read(~/Library/Keychains/**)'] },
    autoMode: autoMode(),
  };
};
// `soft_deny` REPLACES the classifier's defaults when set (environment appends), so send defaults + ours, read from the CLI itself
// (which also reflects the user's own autoMode customisations). If that fails, send only the additive `environment` note.
let autoRules = { environment: AUTO_MODE.environment };
function refreshAutoMode() {
  execFile(CLAUDE, ['auto-mode', 'config'], { timeout: 20000 }, (err, out) => {
    try { const soft = JSON.parse(out).soft_deny; if (Array.isArray(soft) && soft.length) autoRules = { environment: AUTO_MODE.environment, soft_deny: [...soft, ...AUTO_MODE.soft_deny] }; } catch {}
  });
}
const autoMode = () => autoRules;
refreshAutoMode(); setInterval(refreshAutoMode, 10 * 60 * 1000).unref();
sweepTmp(); setInterval(sweepTmp, 10 * 60 * 1000).unref();
const secretMcp = (id) => ({ mcpServers: { crsecrets: { command: process.execPath, args: [SHIM, 'mcp', CTL_SOCK, id] } } });

// A run = a detached runner process (owns the `claude` child + a log of all its I/O) + this in-memory view of it.
// The view is rebuilt by replaying the log, which is what lets the bridge restart without losing live sessions.
function makeRun({ id, cwd, caps, startedAt, sock, dir, sessionId }) {
  const run = { id, sessionId: sessionId || null, cwd, dir, sock, caps: new Set(caps || []), events: [], seq: 0, subs: new Set(), pending: new Map(),
    done: false, startedAt, replaying: true, err: '', conn: null, queue: [], tools: new Map(), vaultKey: sessionId || null };
  run.write = (o) => { const l = JSON.stringify(o) + '\n'; if (run.conn && !run.conn.destroyed) run.conn.write(l); else run.queue.push(l); };
  runs.set(id, run);
  emit(run, { kind: 'started', requestId: id });
  return run;
}
const toChild = (run, obj) => { if (!run.replaying) run.write({ w: JSON.stringify(obj) }); }; // replayed lines were already sent the first time

function handleEntry(run, o) {
  if (o.d === 'live') run.replaying = false;
  else if (o.d === 'out') handleLine(run, o.l);
  else if (o.d === 'err') run.err += o.t;
  else if (o.d === 'in') { // only matters when replaying: a control_response means that request is no longer pending
    if (run.replaying) { try { const m = JSON.parse(o.l); if (m.type === 'control_response') run.pending.delete(m.response?.request_id); } catch {} }
  } else if (o.d === 'exit') finishRun(run, o.code);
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

function startRun({ prompt, images, cwd, sessionId, model, permissionMode, effort, caps, id: wantId }) {
  const cwdDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-prompt-tool', 'stdio', '--permission-mode', MODES.includes(permissionMode) ? permissionMode : 'acceptEdits'];
  if (model && /^[\w.\-\[\]]+$/.test(model)) args.push('--model', model);
  if (EFFORTS.includes(effort)) args.push('--effort', effort);
  if (sessionId && /^[0-9a-f-]{36}$/i.test(sessionId)) args.push('--resume', sessionId);
  const capList = Array.isArray(caps) ? caps : [];
  const id = /^[0-9a-f-]{36}$/i.test(wantId || '') ? wantId.toLowerCase() : crypto.randomUUID();
  // clients that can show the secret dialog get the request_secret tool + hooks that inject/scrub secrets (iOS app: none of this)
  if (capList.includes('secret')) args.push('--settings', JSON.stringify(secretSettings(id)), '--mcp-config', JSON.stringify(secretMcp(id)));
  args.push('--append-system-prompt', BRIDGE_PROMPT + (capList.includes('secret') ? SECRET_PROMPT : ''));

  const dir = path.join(RUNS_DIR, id), sock = path.join(RUNS_DIR, id.slice(0, 8) + '.sock'); // short: unix socket paths max ~100 chars
  const startedAt = Date.now();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, cmd: CLAUDE, args, cwd: cwdDir, sock, caps: capList, startedAt, sessionId: sessionId || null }));
  const out = fs.openSync(path.join(dir, 'runner.log'), 'a');
  spawn(process.execPath, [RUNNER, dir], { detached: true, stdio: ['ignore', out, out] }).unref();

  const run = makeRun({ id, cwd: cwdDir, caps: capList, startedAt, sock, dir, sessionId });
  run.fresh = true;
  if (vault.has(vaultKey(run))) markActive(run);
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
    const run = makeRun({ ...m, dir }); if (vault.has(vaultKey(run))) markActive(run);
    connectRun(run);
    console.log(`Adopted run ${m.id} (${m.cwd})`);
  }
}

// One line of the CLI's stream-json output -> events for clients.
function handleLine(run, line) {
  let e; try { e = JSON.parse(line); } catch { return; }
  if (e.session_id && e.session_id !== run.sessionId) {
    run.sessionId = e.session_id; emit(run, { kind: 'session', sessionId: run.sessionId });
    if (run.vaultKey && run.vaultKey !== e.session_id) vault.copy(run.vaultKey, e.session_id); // resumed under a new id: keep its secrets
    run.vaultKey = e.session_id; if (vault.has(run.vaultKey)) markActive(run);
  }
  if (e.type === 'assistant') for (const b of e.message?.content || []) if (b.type === 'tool_use') { // lets the secret service verify hook calls against real tool calls
    run.tools.set(b.id, { name: b.name, command: b.input?.command }); if (run.tools.size > 3000) run.tools.delete(run.tools.keys().next().value);
  }
  // Subagent (Agent tool) activity carries parent_tool_use_id: forward its steps tagged with `parent` so clients nest them
  // under the parent Agent card (same conversation), and ignore its streamed text/other chatter.
  const parent = e.parent_tool_use_id || undefined;
  // Track the agent's latest tool call / thinking trace (live only: the log carries no timestamps) for session ordering.
  if (!run.replaying && ((e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'thinking_delta')
    || (e.type === 'assistant' && (e.message?.content || []).some((b) => b.type === 'tool_use' || b.type === 'thinking')))) run.activityAt = Date.now();
  if (parent && e.type === 'stream_event') return;
  if (e.type === 'system' && e.subtype === 'init' && Array.isArray(e.slash_commands)) commandsCache.set(run.cwd, e.slash_commands);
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
    const shown = r.input?.command ? { ...r.input, command: stripWrap(r.input.command) } : r.input; // hide the injected secret prefix from the approval card
    const ev = { kind: 'permission', requestId: e.request_id, tool: r.tool_name, input: summarizeInput(r.input),
      detail: JSON.stringify(shown, null, 2).slice(0, 3000), description: r.description || null, canRemember: !!r.permission_suggestions?.length };
    emit(run, ev);
    run.pending.set(e.request_id, { input: r.input, suggestions: r.permission_suggestions, event: ev });
  } else if (e.type === 'control_cancel_request') {
    run.pending.delete(e.request_id); emit(run, { kind: 'permission_cancelled', requestId: e.request_id });
  } else if (e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta') emit(run, { kind: 'delta', text: e.event.delta.text });
  else if (e.type === 'assistant') for (const b of e.message?.content || []) {
    if (b.type === 'text' && e.message?.model === '<synthetic>' && b.text && !parent) emit(run, { kind: 'delta', text: stripAnsi(b.text) });
    else if (b.type === 'tool_use') emit(run, { kind: 'tool_use', id: b.id, name: b.name, input: summarizeInput(b.input), parent });
  } else if (e.type === 'user' && Array.isArray(e.message?.content)) for (const b of e.message.content) {
    if (b.type === 'tool_result') emit(run, { kind: 'tool_result', id: b.tool_use_id, text: textOf(b.content).slice(0, 4000), isError: !!b.is_error, parent });
  } else if (e.type === 'result') { emit(run, { kind: 'done', isError: !!e.is_error, text: e.result, cost: e.total_cost_usd }); if (!run.replaying) run.write({ end: 1 }); }

}

function answerPermission({ chatId, requestId, allow, remember }) {
  const run = runs.get(chatId); const p = run?.pending.get(requestId);
  if (!p || p.type || run.done) return false; // (typed pending entries are questions / secret requests)
  run.pending.delete(requestId);
  const response = allow
    ? { behavior: 'allow', updatedInput: p.input, ...(remember && p.suggestions ? { updatedPermissions: p.suggestions } : {}) }
    : { behavior: 'deny', message: 'The user denied this action from the mobile app.' };
  run.write({ w: JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }) });
  return true;
}

function answerSecret({ chatId, requestId, value, persist, cancel }) {
  const run = runs.get(chatId); const p = run?.pending.get(requestId);
  if (!p || p.type !== 'secret' || run.done) return false;
  if (!cancel) { const bad = validateValue(value); if (bad) return false; } // leave it pending so the dialog can retry
  run.pending.delete(requestId);
  if (cancel) p.reply({ status: 'declined' });
  else { vault.set(vaultKey(run), p.name, { value, desc: p.desc, persist: persist !== false }); markActive(run); p.reply({ status: 'saved' }); }
  emit(run, { kind: 'permission_cancelled', requestId }); // dismiss the dialog on any other attached client
  return true;
}

// Control socket for cr-secret.mjs (MCP server, hooks, and the `prep` call inside injected Bash prefixes). Values only ever leave
// here via `prep`, which needs a single-use nonce that was minted for a Bash call the bridge saw in the model's own output.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ctlHandle(m, reply, conn) {
  if (m.op === 'prep') {
    const info = nonces.redeem(String(m.nonce || '')); if (!info) return reply({});
    return reply({ code: buildPrep(vault.entries(info.key), { node: process.execPath, shim: SHIM, background: info.background }) });
  }
  const run = runs.get(String(m.run)); if (!run || run.done) return reply({ status: 'error', error: 'run not active' });
  const key = vaultKey(run), ents = vault.entries(key);
  if (m.op === 'list') return reply({ secrets: ents.map((e) => ({ name: e.name, desc: e.desc })) });
  if (m.op === 'post') { // scrub any tool's result before the model sees it
    if (!ents.length) return reply({ changed: false });
    const { value, changed } = scrubDeep(m.response, scrubFor(key)); return reply({ changed, response: value });
  }
  if (m.op === 'pre') {
    if (!ents.length) return reply({});
    const reason = checkTool(String(m.toolName), m.toolInput, ents.map((e) => e.name));
    if (reason) { console.log(`secrets: blocked ${m.toolName} call in run ${run.id.slice(0, 8)}: ${reason}`); return reply({ deny: `Blocked by Claude Remote: ${reason} Secrets stay out of your view by design; use "$NAME" inside the command that needs it, and do not look for workarounds.` }); }
    const cmd = m.toolInput?.command; if (m.toolName !== 'Bash' || typeof cmd !== 'string') return reply({});
    let t; for (let i = 0; i < 200 && !(t = run.tools.get(m.toolUseId)); i++) await sleep(25); // the hook can fire before the stream line is parsed
    if (!t || t.name !== 'Bash' || t.command !== cmd || t.injected) return reply({ deny: 'Claude Remote could not verify this Bash call, so secrets were not injected. Retry the command.' });
    t.injected = true;
    const nonce = nonces.mint({ key, background: !!m.toolInput.run_in_background });
    return reply({ command: wrapCommand(cmd, { node: process.execPath, shim: SHIM, ctl: CTL_SOCK, nonce }) });
  }
  if (m.op === 'request') {
    if (!run.caps.has('secret')) return reply({ status: 'error', error: 'This client cannot show the secret dialog. Ask the user to put the value in their environment instead.' });
    const bad = validateName(m.name); if (bad) return reply({ status: 'error', error: bad });
    if (vault.hasName(key, m.name) && !m.replace) return reply({ status: 'exists' });
    const rid = String(m.rid || crypto.randomUUID()), old = run.pending.get(rid);
    if (old) { old.reply = reply; old.conn = conn; }
    else {
      const ev = { kind: 'secret', requestId: rid, name: m.name, description: String(m.description || '').slice(0, 500), replace: !!m.replace };
      emit(run, ev); run.pending.set(rid, { type: 'secret', name: m.name, desc: ev.description, event: ev, reply, conn });
    }
    conn.on('close', () => { const p = run.pending.get(rid); if (p && p.conn === conn) { run.pending.delete(rid); emit(run, { kind: 'permission_cancelled', requestId: rid }); } }); // agent gave up / was stopped
    return;
  }
  reply({ error: 'unknown op' });
}
function startCtl() {
  try { fs.unlinkSync(CTL_SOCK); } catch {}
  net.createServer((conn) => {
    let buf = ''; conn.on('error', () => {});
    const reply = (o) => { if (!conn.destroyed) conn.write(JSON.stringify(o) + '\n'); };
    conn.on('data', (d) => {
      buf += d; if (buf.length > 64e6) return conn.destroy();
      const i = buf.indexOf('\n'); if (i < 0) return;
      let m; try { m = JSON.parse(buf.slice(0, i)); } catch { return conn.destroy(); }
      buf = buf.slice(i + 1);
      ctlHandle(m, reply, conn).catch((e) => { console.error('ctl error', e.message); reply({ error: 'internal error' }); });
    });
  }).listen(CTL_SOCK, () => { try { fs.chmodSync(CTL_SOCK, 0o600); } catch {} });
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
function runBtw({ question, sessionId, cwd, model }, res) {
  const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  const args = ['-p', `(Side question, "btw". Answer briefly using the conversation so far as context. You have no tools; do not try to take actions.)\n\n${question}`,
    '--tools', '', '--no-session-persistence', '--output-format', 'json'];
  if (model && /^[\w.\-\[\]]+$/.test(model)) args.push('--model', model);
  if (sessionId && /^[0-9a-f-]{36}$/i.test(sessionId)) args.push('--resume', sessionId, '--fork-session');
  const child = spawn(CLAUDE, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
  const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
  res.on('close', () => { if (!res.writableEnded) child.kill('SIGKILL'); });
  child.on('close', (code) => {
    clearTimeout(timer);
    try { const j = JSON.parse(out); return json(res, 200, { answer: stripAnsi(String(j.result ?? '')), isError: !!j.is_error }); } catch {}
    json(res, 200, { answer: err.slice(-300) || `btw failed (exit ${code})`, isError: true });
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
const fileSig = (p, exp) => crypto.createHmac('sha256', TOKEN).update('file\0' + p + '\0' + exp).digest('hex');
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
function serveFile(req, res, url) {
  const p = url.searchParams.get('p') || '', exp = url.searchParams.get('exp') || '', sig = url.searchParams.get('sig') || '';
  if (!(Number(exp) > Date.now()) || !safeEq(sig, fileSig(p, exp))) return json(res, 401, { error: 'bad or expired link' });
  let st; try { st = fs.statSync(p); if (!st.isFile()) throw 0; } catch { return json(res, 404, { error: 'file not found' }); }
  const ext = path.extname(p).toLowerCase(), type = FILE_TYPES[ext];
  const dl = url.searchParams.get('download') === '1' || !type;
  const headers = { 'content-type': type || 'application/octet-stream', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff',
    'content-disposition': `${dl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(p))}`, 'cache-control': 'private, max-age=3600' };
  if (ext !== '.pdf') headers['content-security-policy'] = "sandbox; default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'"; // PDF viewers break under sandbox
  let start = 0, end = st.size - 1, code = 200;
  const m = (req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else { start = Math.max(0, st.size - Number(m[2])); }
    if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    code = 206; headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['content-length'] = st.size ? end - start + 1 : 0;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || !st.size) return res.end();
  const rs = fs.createReadStream(p, { start, end }); rs.on('error', () => res.destroy()); res.on('close', () => rs.destroy()); rs.pipe(res);
}

// ---- static PWA
const WEB_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'web');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: 'not found' });
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

// ---- Tailscale-only peer check (defence in depth on top of the bind address)
const LOOPBACK_OK = process.env.SERVE_LOOPBACK === '1'; // needed for `tailscale serve` (HTTPS) which proxies from 127.0.0.1
function peerAllowed(addr = '') {
  addr = addr.replace(/^::ffff:/, '');
  if (addr.toLowerCase().startsWith('fd7a:115c:a1e0')) return true;          // Tailscale IPv6 ULA
  const m = addr.match(/^(\d+)\.(\d+)\./);
  if (m && +m[1] === 100 && +m[2] >= 64 && +m[2] <= 127) return true;       // 100.64.0.0/10 (CGNAT, Tailscale)
  return LOOPBACK_OK && (addr === '127.0.0.1' || addr === '::1');
}

const handler = async (req, res) => {
  if (!peerAllowed(req.socket.remoteAddress)) { res.writeHead(403); return res.end(); }
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) return req.method === 'GET' ? serveStatic(req, res, url.pathname) : json(res, 405, {});
  if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/file') return serveFile(req, res, url); // signed link, no bearer
  const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!safeEq(auth, TOKEN)) return json(res, 401, { error: 'unauthorized' });
  try {
    if (req.method === 'GET' && url.pathname === '/api/info') return json(res, 200, { name: os.hostname().replace(/\.local$/, ''), folders: folders(), version: 3, attachments: true, secrets: true });
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      // mark sessions that currently have a live run (and whether it is blocked on an approval/question)
      const live = new Map(); for (const r of runs.values()) if (!r.done && r.sessionId) live.set(r.sessionId, r);
      return json(res, 200, listSessions().map((x) => { const r = live.get(x.id); return r ? { ...x, updatedAt: Math.max(x.updatedAt, r.activityAt || 0), running: true, waiting: r.pending.size > 0 } : x; })
        .sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || b.updatedAt - a.updatedAt));
    }
    const m = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (req.method === 'GET' && m) {
      const f = findTranscript(m[1]); if (!f) return json(res, 404, { error: 'not found' });
      const pats = scrubFor(m[1]); // (session secrets, if any, are masked in what is shown)
      if (!url.searchParams.has('limit')) return json(res, 200, scrubDeep(parseTranscript(f), pats).value); // legacy: whole transcript
      // paged: the `limit` items ending just before index `before` (default: the end). Indexes count from the start, so they stay valid as the chat grows.
      const { cwd, title, items } = transcriptItems(f), total = items.length;
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 60, 1), 500);
      const end = Math.min(Math.max(Number(url.searchParams.get('before') ?? total) || 0, 0), total), start = Math.max(0, end - limit);
      return json(res, 200, scrubDeep({ cwd, title, total, start, items: items.slice(start, end) }, pats).value);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readBody(req);
      const hasImages = Array.isArray(body.images) && body.images.length > 0;
      if (body.prompt != null && typeof body.prompt !== 'string') return json(res, 400, { error: 'prompt must be a string' });
      body.prompt ||= '';
      if (!body.prompt && !hasImages) return json(res, 400, { error: 'prompt required' });
      // Idempotent start: a client whose POST response was lost ("Load failed") retries with the same id and gets the existing run.
      const existing = typeof body.id === 'string' ? runs.get(body.id.toLowerCase()) : null;
      if (existing) return subscribe(existing, res, 0);
      // Never run two claude processes on one session in parallel: tell the client to attach instead.
      const live = typeof body.sessionId === 'string' && [...runs.values()].find((r) => !r.done && r.sessionId === body.sessionId);
      if (live) return json(res, 409, { error: 'session is still running', chatId: live.id, seq: live.seq });
      return subscribe(startRun(body), res, 0);
    }
    if (req.method === 'GET' && url.pathname === '/api/runs') return json(res, 200, [...runs.values()].filter((r) => !r.done).map((r) => ({ chatId: r.id, sessionId: r.sessionId, cwd: r.cwd, seq: r.seq, startedAt: r.startedAt })));
    const rm = url.pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/events$/i);
    if (req.method === 'GET' && rm) { const run = runs.get(rm[1]); return run ? subscribe(run, res, Number(url.searchParams.get('after')) || 0) : json(res, 404, { error: 'run not found' }); }
    if (req.method === 'POST' && url.pathname === '/api/attachments') { // resolve marker paths -> signed URLs + metadata
      const b = await readBody(req);
      const items = (Array.isArray(b.paths) ? b.paths : []).slice(0, 50).map((p) => { const real = resolveFile(p, b.cwd); return { path: p, ...(real ? describeFile(real) : { missing: true }) }; });
      return json(res, 200, items);
    }
    if (req.method === 'POST' && url.pathname === '/api/permission') return json(res, 200, { ok: answerPermission(await readBody(req)) });
    if (req.method === 'POST' && url.pathname === '/api/secret') return json(res, 200, { ok: answerSecret(await readBody(req)) }); // body holds the value: never log it
    if (req.method === 'GET' && url.pathname === '/api/secrets') return json(res, 200, vault.entries(url.searchParams.get('sessionId') || '').map(({ name, desc, at, persist }) => ({ name, desc, at, persist })));
    if (req.method === 'POST' && url.pathname === '/api/secrets/delete') { const b = await readBody(req); return json(res, 200, { ok: vault.delete(String(b.sessionId || ''), String(b.name || '')) }); }
    if (req.method === 'POST' && url.pathname === '/api/answer') return json(res, 200, { ok: answerQuestion(await readBody(req)) });
    if (req.method === 'POST' && url.pathname === '/api/btw') {
      const b = await readBody(req);
      if (!b.question || typeof b.question !== 'string') return json(res, 400, { error: 'question required' });
      return runBtw(b, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/commands') {
      const cwd = url.searchParams.get('cwd') || '';
      const names = new Set([...CLIENT_COMMANDS, ...(commandsCache.get(cwd) || [...commandsCache.values()][0] || [])]);
      return json(res, 200, [...names].filter((n) => !n.startsWith('__')).sort());
    }
    if (req.method === 'POST' && url.pathname === '/api/cancel') { const b = await readBody(req); runs.get(b.requestId)?.write({ kill: 'SIGINT' }); return json(res, 200, { ok: true }); }
    json(res, 404, { error: 'not found' });
  } catch (e) { json(res, 500, { error: String(e) }); }
};

startCtl();
adoptRuns();
const binds = [...new Set(LOOPBACK_OK ? [HOST, '127.0.0.1'] : [HOST])];
for (const h of binds) http.createServer(handler).listen(PORT, h, () => console.log(`Claude Remote bridge listening on http://${h}:${PORT}`));
console.log(`Token: ${TOKEN}`);
