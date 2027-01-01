// ACP shim: lets the device core drive any Agent Client Protocol agent (OpenCode, Antigravity, ...) exactly like Claude Code.
// runner.mjs starts it in place of `claude`; it starts the agent's ACP server and translates in both directions:
//   stdin  (from the bridge, Claude Code stream-json):  the user message  ->  initialize, session/new | resume | load, mode/model, session/prompt
//                                                        control_response  ->  the answer to a pending session/request_permission
//                                                        end of input      ->  close the agent once the turn is over
//   stdout (to the bridge, Claude Code stream-json):    session/update    ->  system init (slash commands), stream_event deltas,
//                                                                            assistant tool_use / user tool_result
//                                                        request_permission -> control_request can_use_tool
//                                                        prompt's response ->  result
//   SIGINT -> session/cancel (exit 130).
// Everything about the harness comes from the config file written by device.mjs (see harnesses.mjs), so this file stays generic.
// Like runner.mjs, a running copy cannot be hot-reloaded: edits only affect new runs.
//
// usage: node acp-shim.mjs <config.json>
//   { cmd, args, env, cwd, prefix, resume, model, setMode, configMode, meta, mcpServers, autoAllow }
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { norm, detailed, resultText, obj } from './acp-map.mjs';

const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const agent = spawn(cfg.cmd, cfg.args || [], { cwd: cfg.cwd, env: { ...process.env, ...(cfg.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const send = (o) => { if (!agent.stdin.destroyed) agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n'); };

let raw = null, sid = null, exiting = false, started = false, turnDone = false, inputEnded = false, cancelled = false, loading = false;
let commands = [], cost = undefined, lastMsgId = null, wroteText = false;
const S = () => (sid ? { session_id: sid } : {});

// ---- JSON-RPC client
let nextId = 1; const waiting = new Map();
const rpc = (method, params) => new Promise((res, rej) => { const id = nextId++; waiting.set(id, { res, rej }); send({ id, method, params }); });
const reply = (id, result) => send({ id, result });

// ---- agent stdout
let buf = '';
agent.stdout.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue;
    let m; try { m = JSON.parse(l); } catch { continue; }
    try { onMessage(m); } catch (e) { process.stderr.write(`acp-shim: ${e.stack || e}\n`); }
  }
});
agent.stderr.on('data', (d) => process.stderr.write(d));
agent.stdin.on('error', () => {});
agent.on('error', (e) => { process.stderr.write(`acp-shim: cannot start ${cfg.cmd}: ${e.message}\n`); quit(127); });
agent.on('close', (code) => { if (!exiting) { if (!turnDone && !cancelled) process.stderr.write(`${cfg.name || cfg.cmd} exited (${code})\n`); quit(cancelled ? 130 : turnDone ? 0 : code || 1); } });

function onMessage(m) {
  if (m.method && m.id != null) return onRequest(m); // (ids may be 0 or strings)
  if (m.method === 'session/update') return onUpdate(m.params?.update || {});
  if (m.id != null && waiting.has(m.id)) {
    const w = waiting.get(m.id); waiting.delete(m.id);
    if (m.error) w.rej(Object.assign(new Error(m.error.message || 'error'), { code: m.error.code, data: m.error.data })); else w.res(m.result || {});
  }
}

// ---- tool calls: merged from tool_call / tool_call_update; shown once there is something to show, finished once completed/failed
const tools = new Map();
function showTool(t) {
  if (t.shown) return; t.shown = true; const { name, input } = norm(t);
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: t.id, name, input }] }, ...S() });
}
function toolUpdate(u, force = false) {
  if (!u.toolCallId) return null;
  let t = tools.get(u.toolCallId); if (!t) tools.set(u.toolCallId, (t = { id: u.toolCallId }));
  for (const k of ['title', 'kind', 'locations', 'name', 'status', 'args', 'content', 'rawOutput']) if (u[k] !== undefined) t[k] = u[k];
  if (u.rawInput !== undefined && (Object.keys(obj(u.rawInput)).length || t.rawInput === undefined)) t.rawInput = u.rawInput;
  if (!t.shown && (force || detailed(t))) showTool(t);
  if (t.shown && !t.done && (t.status === 'completed' || t.status === 'failed')) {
    t.done = true;
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: t.id, content: resultText(t).slice(0, 20000), is_error: t.status === 'failed' }] }, ...S() });
  }
  if (tools.size > 5000) tools.delete(tools.keys().next().value);
  return t;
}

function onUpdate(u) {
  if (loading) return; // session/load replays the history: the bridge reads history elsewhere
  switch (u.sessionUpdate) {
    case 'agent_message_chunk': {
      if (u.content?.type !== 'text' || !u.content.text) return;
      let text = u.content.text;
      if (u.messageId && lastMsgId && u.messageId !== lastMsgId && wroteText) text = '\n\n' + text; // a new message right after another one
      lastMsgId = u.messageId || lastMsgId; wroteText = true;
      return out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, ...S() });
    }
    case 'agent_thought_chunk':
      return out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: u.content?.text || '' } }, ...S() });
    case 'tool_call': case 'tool_call_update': wroteText = false; return void toolUpdate(u);
    case 'available_commands_update':
      commands = (u.availableCommands || []).map((c) => c.name).filter((n) => typeof n === 'string');
      if (sid) out({ type: 'system', subtype: 'init', session_id: sid, slash_commands: commands });
      return;
    case 'usage_update': if (typeof u.cost?.amount === 'number') cost = u.cost.amount; return;
  }
}

// ---- requests from the agent
const perms = new Map(); let permSeq = 0; // request_id (ours) -> { id (agent's), options }
function onRequest(m) {
  if (m.method !== 'session/request_permission') return send({ id: m.id, error: { code: -32601, message: `${m.method} is not supported by this client` } });
  const p = m.params || {}, tc = p.toolCall || {}, options = p.options || [];
  const t = toolUpdate(tc, true);
  if (cfg.autoAllow) return reply(m.id, pick(options, 'allow'));
  if (cancelled) return reply(m.id, { outcome: { outcome: 'cancelled' } });
  const rid = `acp-${++permSeq}-${String(m.id).slice(0, 40)}`;
  perms.set(rid, { id: m.id, options });
  const { name, input } = t ? norm(t) : { name: tc.title || 'Tool', input: {} };
  out({ type: 'control_request', request_id: rid, request: { subtype: 'can_use_tool', tool_name: name, input, tool_use_id: tc.toolCallId,
    description: tc.title || null, ...(options.some((o) => o.kind === 'allow_always') ? { permission_suggestions: [{ type: 'acpOption', kind: 'allow_always' }] } : {}) }, ...S() });
}
// 'allow' | 'always' | 'reject' -> an ACP outcome using the agent's own option ids
function pick(options, want) {
  const by = (k) => options.find((o) => o.kind === k);
  const o = want === 'always' ? by('allow_always') || by('allow_once') : want === 'allow' ? by('allow_once') || by('allow_always') : by('reject_once') || by('reject_always');
  return o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } };
}

// ---- stdin from the bridge
let ibuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  ibuf += d; let i;
  while ((i = ibuf.indexOf('\n')) >= 0) {
    const l = ibuf.slice(0, i); ibuf = ibuf.slice(i + 1); if (!l.trim()) continue;
    let m; try { m = JSON.parse(l); } catch { continue; }
    if (m.type === 'user' && !started) { started = true; run(m.message?.content).catch(fail); }
    else if (m.type === 'control_response') {
      const r = m.response || {}, p = perms.get(r.request_id); if (!p) continue;
      perms.delete(r.request_id);
      const a = r.response || {};
      reply(p.id, pick(p.options, a.behavior === 'allow' ? (a.updatedPermissions ? 'always' : 'allow') : 'reject'));
    }
  }
});
process.stdin.on('end', () => { inputEnded = true; if (turnDone || !started) quit(cancelled ? 130 : 0); });
process.on('SIGINT', () => {
  if (cancelled) return; cancelled = true;
  for (const [rid, p] of perms) { reply(p.id, { outcome: { outcome: 'cancelled' } }); perms.delete(rid); }
  if (raw) send({ method: 'session/cancel', params: { sessionId: raw } });
  setTimeout(() => quit(130), started && raw ? 5000 : 0).unref();
});
process.on('SIGTERM', () => quit(143));

function toBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return (Array.isArray(content) ? content : []).map((b) => b.type === 'image' && b.source?.type === 'base64' ? { type: 'image', mimeType: b.source.media_type, data: b.source.data }
    : b.type === 'text' ? { type: 'text', text: b.text } : null).filter(Boolean);
}

async function run(content) {
  const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'pinwheel', version: '1' } });
  const caps = init.agentCapabilities || {};
  const base = { cwd: cfg.cwd, mcpServers: cfg.mcpServers || [], ...(cfg.meta ? { _meta: cfg.meta } : {}) };
  let r;
  if (cfg.resume) {
    raw = cfg.resume;
    if (caps.sessionCapabilities?.resume) r = await rpc('session/resume', { sessionId: raw, ...base });
    else { loading = true; try { r = await rpc('session/load', { sessionId: raw, ...base }); } finally { loading = false; } }
  } else { r = await rpc('session/new', base); raw = r.sessionId; }
  if (typeof raw !== 'string' || !raw) throw new Error('the agent returned no session id');
  sid = `${cfg.prefix}:${raw}`;
  out({ type: 'system', subtype: 'init', session_id: sid, slash_commands: commands, cwd: cfg.cwd });
  if (cancelled) return quit(130);
  // model and mode: through config options where the agent has them, else the older set_model / set_mode calls
  const opts = Array.isArray(r.configOptions) ? r.configOptions : [];
  const opt = (cat) => opts.find((o) => o.category === cat && Array.isArray(o.options));
  const soft = (p) => p.catch((e) => process.stderr.write(`acp-shim: ${e.message}\n`));
  if (cfg.model) {
    const o = opt('model');
    if (o?.options.some((v) => v.value === cfg.model)) { if (o.currentValue !== cfg.model) await soft(rpc('session/set_config_option', { sessionId: raw, configId: o.id, value: cfg.model })); }
    else if (r.models?.availableModels?.some((x) => x.modelId === cfg.model) && r.models.currentModelId !== cfg.model) await soft(rpc('session/set_model', { sessionId: raw, modelId: cfg.model }));
  }
  if (cfg.configMode) { const o = opt('mode'); if (o && o.currentValue !== cfg.configMode && o.options.some((v) => v.value === cfg.configMode)) await soft(rpc('session/set_config_option', { sessionId: raw, configId: o.id, value: cfg.configMode })); }
  if (cfg.setMode && r.modes?.availableModes?.some((x) => x.id === cfg.setMode) && r.modes.currentModeId !== cfg.setMode) await soft(rpc('session/set_mode', { sessionId: raw, modeId: cfg.setMode }));
  const res = await rpc('session/prompt', { sessionId: raw, prompt: toBlocks(content) });
  if (cancelled || res.stopReason === 'cancelled') return quit(130);
  for (const t of tools.values()) if (t.shown && !t.done) { t.status ||= 'completed'; toolUpdate({ toolCallId: t.id, status: t.status === 'failed' ? 'failed' : 'completed' }); }
  const bad = { refusal: 'The model refused to continue.', max_tokens: 'Stopped: output token limit reached.', max_turn_requests: 'Stopped: turn limit reached.' }[res.stopReason];
  out({ type: 'result', subtype: bad ? 'error' : 'success', is_error: !!bad, result: bad || null, ...(cost !== undefined ? { total_cost_usd: cost } : {}), ...S() });
  turnDone = true;
  if (inputEnded) quit(0);
}
function fail(e) {
  if (cancelled) return quit(130);
  const msg = `${cfg.name || 'agent'}: ${e.message || e}${e.data ? ' ' + JSON.stringify(e.data).slice(0, 300) : ''}`;
  out({ type: 'result', subtype: 'error', is_error: true, result: msg, ...S() });
  turnDone = true; quit(0);
}
function quit(code) {
  if (exiting) return; exiting = true;
  try { agent.stdin.end(); } catch {}
  const t = setTimeout(() => { try { agent.kill('SIGTERM'); } catch {} }, 1500); t.unref();
  const bye = () => process.stdout.write('', () => process.exit(code));
  if (agent.exitCode !== null || agent.signalCode !== null) bye(); else { agent.once('close', bye); setTimeout(bye, 4000).unref(); }
}
