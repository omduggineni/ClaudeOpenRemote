// Tiny client for the bridge's secret service (unix socket). One file, several roles:
//   mcp  <ctl> <runId>        stdio MCP server exposing request_secret / list_secrets to the agent
//   hook-pre|hook-post <ctl> <runId>   Claude Code PreToolUse / PostToolUse hooks (stdin = hook JSON)
//   prep <ctl> <nonce>        run inside a Bash command: prints shell code that injects the secrets (single-use nonce)
//   filter                    stream redactor; patterns as JSON on fd 3, text on stdin
// It never holds a secret itself: the bridge does. Keep it dependency-free.
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';

const [mode, ctlPath, arg] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request/response over the control socket (newline-delimited JSON). Retries while the bridge restarts.
function ctlOnce(msg, timeoutMs) {
  return new Promise((resolve, reject) => {
    const c = net.connect(ctlPath); let buf = '', done = false;
    const end = (f, v) => { if (!done) { done = true; clearTimeout(t); c.destroy(); f(v); } };
    const t = setTimeout(() => end(reject, new Error('timeout')), timeoutMs);
    c.on('connect', () => c.write(JSON.stringify(msg) + '\n'));
    c.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { try { end(resolve, JSON.parse(buf.slice(0, i))); } catch (e) { end(reject, e); } } });
    c.on('error', (e) => end(reject, e));
    c.on('close', () => end(reject, new Error('closed')));
  });
}
async function ctl(msg, { timeoutMs = 60000, retryMs = 20000 } = {}) {
  const until = Date.now() + retryMs; let last;
  for (;;) {
    try { return await ctlOnce(msg, timeoutMs); } catch (e) { last = e; }
    if (Date.now() > until) throw last;
    await sleep(500);
  }
}
const readStdin = async () => { let s = ''; for await (const c of process.stdin) s += c; return s; };
const flushExit = (text = '') => process.stdout.write(text, () => process.exit(0)); // pipes are async on macOS: exit only after the write lands

// ---------------------------------------------------------------- hooks
const hookOut = (event, o) => ({ hookSpecificOutput: { hookEventName: event, ...o } });
async function hook(pre) {
  const runDir = path.join(path.dirname(ctlPath), arg) + path.sep;
  const active = () => fs.existsSync(runDir + 'secrets-active'); // marker: this session has secrets (decides fail-open vs fail-closed)
  const j = JSON.parse(await readStdin());
  if (!pre && j.hook_event_name !== 'PostToolUse') return null; // failures can't be rewritten; Bash output is filtered in-shell instead
  let r;
  try {
    r = await ctl(pre ? { op: 'pre', run: arg, toolUseId: j.tool_use_id, toolName: j.tool_name, toolInput: j.tool_input }
      : { op: 'post', run: arg, toolName: j.tool_name, response: j.tool_response }, { timeoutMs: 30000, retryMs: active() ? 20000 : 0 }); // only wait out a bridge restart when secrets are in play
  } catch { // bridge unreachable (restarting?): stay out of the way unless this session holds secrets
    if (!active() || (pre && j.tool_name !== 'Bash')) return null;
    return pre ? hookOut('PreToolUse', { permissionDecision: 'deny', permissionDecisionReason: 'The secret service (Claude Remote bridge) is unreachable right now. Wait a few seconds and retry.' })
      : hookOut('PostToolUse', { updatedToolOutput: '[output withheld: the secret filter (Claude Remote bridge) was unreachable]' });
  }
  if (pre) {
    if (r.deny) return hookOut('PreToolUse', { permissionDecision: 'deny', permissionDecisionReason: r.deny });
    if (r.command) return hookOut('PreToolUse', { updatedInput: { ...j.tool_input, command: r.command } });
    return null;
  }
  return r.changed ? hookOut('PostToolUse', { updatedToolOutput: r.response }) : null;
}
if (mode === 'hook-pre' || mode === 'hook-post') {
  let o = null; try { o = await hook(mode === 'hook-pre'); } catch {}
  flushExit(o ? JSON.stringify(o) + '\n' : '');
  await new Promise(() => {});
}

// ---------------------------------------------------------------- shell injection (stdout is eval'd by the Bash tool's shell)
if (mode === 'prep') {
  let code = ''; try { code = (await ctl({ op: 'prep', nonce: arg }, { timeoutMs: 15000, retryMs: 3000 })).code || ''; } catch {}
  if (!code) process.exit(1);
  flushExit(code);
  await new Promise(() => {});
}

// ---------------------------------------------------------------- stream redactor (fd 3 = {"p":[[needle,replacement],...]})
if (mode === 'filter') {
  let pats = []; try { pats = JSON.parse(fs.readFileSync(3, 'utf8')).p; } catch {}
  const keep = Math.max(0, ...pats.map((p) => p[0].length)) - 1;
  const scrub = (s) => { for (const [n, r] of pats) if (s.includes(n)) s = s.split(n).join(r); return s; };
  let carry = ''; // hold back a tail so a value split across chunks is still caught
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { const s = scrub(carry + d), cut = Math.max(0, s.length - keep); process.stdout.write(s.slice(0, cut)); carry = s.slice(cut); });
  process.stdin.on('end', () => process.stdout.write(scrub(carry)));
} else if (mode === 'mcp') {
  // ---------------------------------------------------------------- MCP server (newline-delimited JSON-RPC over stdio)
  const TOOLS = [
    { name: 'request_secret', description: 'Ask the user (private dialog on their device) for a secret such as a password, API key or token. You never see the value: it is saved for this session and exposed to Bash commands as the environment variable NAME. Reference it only as "$NAME" inside the command that needs it.',
      inputSchema: { type: 'object', required: ['name', 'description'], properties: {
        name: { type: 'string', description: 'Environment variable name, UPPER_SNAKE_CASE, e.g. GITHUB_TOKEN' },
        description: { type: 'string', description: 'What the secret is for and where the user can find it (shown in the dialog)' },
        replace: { type: 'boolean', description: 'Ask again even if NAME already exists (e.g. the old value was rejected)' } } } },
    { name: 'list_secrets', description: 'List the names (never the values) of secrets already saved for this session.', inputSchema: { type: 'object', properties: {} } },
  ];
  const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });
  async function call(name, a = {}) {
    if (name === 'list_secrets') {
      const r = await ctl({ op: 'list', run: arg }, { timeoutMs: 15000 });
      return text(r.secrets?.length ? r.secrets.map((s) => `${s.name}${s.desc ? ' — ' + s.desc : ''}`).join('\n') : 'No secrets saved for this session yet.');
    }
    if (name !== 'request_secret') return text('unknown tool', true);
    const rid = crypto.randomUUID();
    for (let tries = 0; ; tries++) { // the user may take a while; a bridge restart drops the socket, so re-send the same request id
      try {
        const r = await ctlOnce({ op: 'request', run: arg, rid, name: a.name, description: String(a.description || ''), replace: !!a.replace }, 3 * 3600 * 1000);
        if (r.status === 'saved') return text(`Saved. $${a.name} is now available as an environment variable in every Bash command of this session. Use it only as "$${a.name}" inside the command that needs it; never print or log it (output is automatically scrubbed).`);
        if (r.status === 'exists') return text(`$${a.name} is already set for this session. Just use "$${a.name}" in Bash. Call request_secret with replace:true only if it was rejected.`);
        if (r.status === 'declined') return text(`The user declined to provide ${a.name}. Do not ask again unless they ask you to; proceed without it or ask them how they would like to continue.`, true);
        return text(r.error || 'request failed', true);
      } catch (e) { if (tries > 600) return text('The bridge is unreachable; try again later.', true); await sleep(1000); }
    }
  }
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'crsecrets', version: '1' } } });
      else if (m.method === 'tools/list') send({ id: m.id, result: { tools: TOOLS } });
      else if (m.method === 'tools/call') call(m.params?.name, m.params?.arguments).then((r) => send({ id: m.id, result: r }), (e) => send({ id: m.id, result: text(String(e.message || e), true) }));
      else if (m.id !== undefined && m.method) send({ id: m.id, error: { code: -32601, message: 'method not found' } });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
