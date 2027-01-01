#!/usr/bin/env node
// Stand-in for an ACP agent (`opencode acp`, `agy acp`), just enough of the Agent Client Protocol to drive the bridge in tests.
// Sessions are kept as JSON files in $HOME/.fake-acp so list / load / resume work across processes.
//   prompts: "perm [command]" asks permission for a shell call (default `echo hi`) | "hang" waits for session/cancel | "slow" answers after 1.5 s |
//            "info" replies with what it was configured with (MCP servers, _meta, env, mode, model) | anything else: "echo: <text>"
//   `models` (not acp): prints two model ids, like `opencode models`
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

if (process.argv[2] === 'models') { console.log('fake/alpha\nfake/beta'); process.exit(0); }
const DIR = path.join(process.env.HOME, '.fake-acp'); fs.mkdirSync(DIR, { recursive: true });
const file = (id) => path.join(DIR, id + '.json');
const loadS = (id) => { try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch { return null; } };
const saveS = (s) => { s.updatedAt = new Date().toISOString(); fs.writeFileSync(file(s.id), JSON.stringify(s)); };
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let reqId = 100; const waits = new Map(); const sessions = new Map(); let cancelHook = null;
const ask = (method, params) => new Promise((res) => { const id = reqId++; waits.set(id, res); send({ id, method, params }); });
const OPTS = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fake/alpha', options: [{ value: 'fake/alpha', name: 'Alpha' }, { value: 'fake/beta', name: 'Beta' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] }];

function replay(s) {
  for (const h of s.history) {
    if (h.t === 'user') update(s.id, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: h.text } });
    else if (h.t === 'agent') update(s.id, { sessionUpdate: 'agent_message_chunk', messageId: h.mid, content: { type: 'text', text: h.text } });
    else if (h.t === 'tool') update(s.id, { sessionUpdate: 'tool_call', toolCallId: h.id, title: h.cmd, kind: 'execute', status: h.status, rawInput: { command: h.cmd }, content: [{ type: 'content', content: { type: 'text', text: h.out } }] });
  }
}
async function prompt(s, blocks, live) {
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), nImg = blocks.filter((b) => b.type === 'image').length;
  s.history.push({ t: 'user', text: text + (nImg ? ` [${nImg} image]` : '') });
  const mid = 'm' + s.history.length, say = (t) => { update(s.id, { sessionUpdate: 'agent_message_chunk', messageId: mid, content: { type: 'text', text: t } }); const last = s.history[s.history.length - 1]; if (last.t === 'agent' && last.mid === mid) last.text += t; else s.history.push({ t: 'agent', mid, text: t }); };
  update(s.id, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'c' }, { name: 'fakecmd', description: 'f' }] });
  update(s.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
  let stop = 'end_turn';
  if (/\bperm\b/.test(text)) {
    const cmd = (text.match(/\bperm (\S+)/) || [])[1] || 'echo hi';
    const tid = 'tc-' + crypto.randomUUID().slice(0, 8);
    update(s.id, { sessionUpdate: 'tool_call', toolCallId: tid, title: 'shell', kind: 'execute', status: 'pending', rawInput: { cwd: s.cwd } });
    const r = await ask('session/request_permission', { sessionId: s.id, toolCall: { toolCallId: tid, title: cmd, kind: 'execute', status: 'pending', rawInput: { command: cmd, cwd: s.cwd } },
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'always', kind: 'allow_always', name: 'Always' }, { optionId: 'no', kind: 'reject_once', name: 'Reject' }] });
    const o = r.outcome?.optionId || r.outcome?.outcome;
    const okd = o === 'once' || o === 'always';
    update(s.id, { sessionUpdate: 'tool_call_update', toolCallId: tid, status: okd ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: okd ? 'hi\n' : 'rejected' } }] });
    s.history.push({ t: 'tool', id: tid, cmd: 'echo hi', status: okd ? 'completed' : 'failed', out: okd ? 'hi\n' : 'rejected' });
    if (r.outcome?.outcome === 'cancelled') stop = 'cancelled'; else say(`outcome:${o}`);
  } else if (/\bhang\b/.test(text)) {
    say('waiting'); await new Promise((r) => (cancelHook = r)); stop = 'cancelled';
  } else if (/\bslow\b/.test(text)) {
    say('slow-start'); await sleep(1500); say(' slow-end');
  } else if (/\binfo\b/.test(text)) {
    say(JSON.stringify({ mcp: live.mcp.map((m) => ({ name: m.name, args: m.args, env: m.env })), meta: live.meta ?? null, env: process.env.OPENCODE_CONFIG_CONTENT ?? null, mode: s.mode, model: s.model, resumed: !!live.resumed }));
  } else { say('echo: '); say(text); }
  saveS(s);
  return { stopReason: stop };
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.id != null && !m.method) { const w = waits.get(m.id); waits.delete(m.id); w?.(m.result || {}); continue; }
    handle(m).then((result) => m.id != null && send({ id: m.id, result }), (e) => m.id != null && send({ id: m.id, error: { code: -32000, message: e.message } }));
  }
});
process.stdin.on('end', () => process.exit(0));

async function handle(m) {
  const p = m.params || {};
  switch (m.method) {
    case 'initialize': return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } }, agentInfo: { name: 'Fake', version: '0' } };
    case 'session/new': {
      const s = { id: 'fk_' + crypto.randomUUID().slice(0, 12), cwd: p.cwd, title: null, history: [], mode: 'build', model: 'fake/alpha' };
      sessions.set(s.id, { s, live: { mcp: p.mcpServers || [], meta: p._meta } }); saveS(s);
      return { sessionId: s.id, configOptions: OPTS };
    }
    case 'session/resume': case 'session/load': {
      const s = loadS(p.sessionId); if (!s) throw new Error('no such session');
      sessions.set(s.id, { s, live: { mcp: p.mcpServers || [], meta: p._meta, resumed: true } });
      if (m.method === 'session/load') replay(s);
      return { configOptions: OPTS.map((o) => ({ ...o, currentValue: o.category === 'mode' ? s.mode : s.model })) };
    }
    case 'session/list': {
      const all = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))).filter((s) => s.history.length);
      return { sessions: all.map((s) => ({ sessionId: s.id, cwd: s.cwd, title: s.title || s.history[0]?.text?.slice(0, 40), updatedAt: s.updatedAt })) };
    }
    case 'session/set_config_option': { const x = sessions.get(p.sessionId); if (p.configId === 'mode') x.s.mode = p.value; else x.s.model = p.value; return { configOptions: OPTS }; }
    case 'session/prompt': { const x = sessions.get(p.sessionId); if (!x) throw new Error('unknown session'); return prompt(x.s, p.prompt || [], x.live); }
    case 'session/cancel': cancelHook?.(); return {};
    default: throw new Error('unsupported ' + m.method);
  }
}
