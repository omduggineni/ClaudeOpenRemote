#!/usr/bin/env node
// Stand-in for the `claude` CLI, just enough of its stream-json protocol to drive the bridge in tests.
//   chat (stream-json) prompts:  "slow" waits for SIGINT | "perm" asks Bash permission | "ask" asks a question | anything else: replies "Hello world"
//   one-off (`-p <q> --output-format json`, used by /btw): "hang" never answers (pid written to $FAKE_PID_FILE) | else answers "btw:<q>"
//   `auto-mode config`: prints a soft_deny list
import fs from 'node:fs';
import crypto from 'node:crypto';
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (args[0] === 'auto-mode') { console.log(JSON.stringify({ soft_deny: ['fake rule'] })); process.exit(0); }
if (!args.includes('--input-format')) { // btw mode
  const q = args[1] || '';
  if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
  if (q.includes('hang')) setInterval(() => {}, 1e6);
  else process.stdout.write(JSON.stringify({ result: 'btw:' + q.split('\n').pop(), is_error: false }) + '\n', () => process.exit(0)); // (flush before exiting: big replies)
} else {
  const ri = args.indexOf('--resume'), SID = ri >= 0 ? args[ri + 1] : crypto.randomUUID();
  const base = { session_id: SID };
  let buf = '', started = false;
  const waiting = new Map();
  process.on('SIGINT', () => process.exit(130));
  const finish = (text) => { out({ ...base, type: 'result', result: text, is_error: false, total_cost_usd: 0.01 }); };
  const delta = (t) => out({ ...base, type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
  const ask = (request_id, request, then) => { waiting.set(request_id, then); out({ ...base, type: 'control_request', request_id, request }); };
  async function turn(text) {
    out({ ...base, type: 'system', subtype: 'init', slash_commands: ['alpha', '__hidden', 'beta'] });
    if (text.includes('secret')) { // announce a Bash call, then (once $FAKE_TRIGGER exists) leak the test secret in every output channel
      const V = 'sk-test-VALUE-12345';
      delta('ready'); out({ ...base, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tuS', name: 'Bash', input: { command: 'echo hi' } }] } });
      const iv = setInterval(() => { if (!fs.existsSync(process.env.FAKE_TRIGGER)) return; clearInterval(iv);
        out({ ...base, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tuS', content: 'out ' + V }] } });
        delta('leak ' + V); out({ ...base, type: 'assistant', message: { content: [{ type: 'text', text: 'said ' + V }] } }); finish('done ' + V); }, 50);
      return;
    }
    if (text.includes('slow')) { delta('working'); return; }
    if (text.includes('perm')) {
      return ask('req-perm', { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls -la' }, description: 'list', permission_suggestions: [{ x: 1 }] }, (r) => {
        const allowed = r.behavior === 'allow';
        out({ ...base, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls -la' } }] } });
        out({ ...base, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: allowed ? 'file1\nfile2' : 'denied', is_error: !allowed }] } });
        delta(allowed ? 'listed' : 'was denied'); finish(allowed ? 'listed' : 'was denied');
      });
    }
    if (text.includes('ask')) {
      return ask('req-ask', { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Colour?', options: ['red', 'blue'] }] } }, (r) => {
        delta('answer: ' + JSON.stringify(r.updatedInput?.answers || r.message)); finish('asked');
      });
    }
    delta('Hello '); delta('world');
    out({ ...base, type: 'assistant', message: { content: [{ type: 'text', text: 'Hello world' }] } });
    finish('Hello world');
  }
  process.stdin.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line) continue;
      const m = JSON.parse(line);
      if (m.type === 'user' && !started) { started = true; const c = m.message.content; turn(typeof c === 'string' ? c : c.filter((b) => b.type === 'text').map((b) => b.text).join('')); }
      else if (m.type === 'control_response') { const f = waiting.get(m.response.request_id); waiting.delete(m.response.request_id); f?.(m.response.response); }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
