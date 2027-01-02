#!/usr/bin/env node
// ACP harnesses (harnesses.mjs, acp-shim.mjs, acp-store.mjs) against a fake ACP agent (test/fake-acp.mjs) standing in for OpenCode:
// new chats, prefixed session ids, permission round-trips, resume with mode / model, cancel, the merged session list and chat pages,
// adoption of a live run by a restarted bridge, and the secrets plugin on a harness without hooks.   node test/acp.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fixtures, server, TEST_DIR, SID, sleep } from './lib.mjs';

const fx = fixtures();
const FAKE = path.join(TEST_DIR, 'fake-acp.mjs'); fs.chmodSync(FAKE, 0o755);
const srv = server('server.mjs', 'acp', 7994, fx, { CR_HARNESSES: 'claude,opencode', OPENCODE_BIN: FAKE, CR_PLUGINS: 'secrets' });
const H = { authorization: 'Bearer test', 'content-type': 'application/json' };
const api = async (method, p, body) => { const r = await fetch(srv.base + p, { method, headers: H, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

// Read an SSE stream; `onEvent(e, events)` may answer prompts; stops when the stream ends or `until(events)`.
async function sse(p, body, { onEvent = () => {}, until = () => false, ms = 20000 } = {}) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  const r = await fetch(srv.base + p, { method: body ? 'POST' : 'GET', headers: H, body: body && JSON.stringify(body), signal: ac.signal });
  if (!(r.headers.get('content-type') || '').startsWith('text/event-stream')) { clearTimeout(t); return { status: r.status, body: await r.json() }; }
  const events = [], dec = new TextDecoder(); let buf = '';
  try {
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true }); let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const d = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: ')); buf = buf.slice(i + 2);
        if (d) { const e = JSON.parse(d.slice(6)); events.push(e); await onEvent(e, events); }
      }
      if (until(events)) { ac.abort(); break; }
    }
  } catch (e) { if (!ac.signal.aborted) throw e; }
  clearTimeout(t); return { status: 200, events };
}
const text = (events) => events.filter((e) => e.kind === 'delta').map((e) => e.text).join('');
const sidOf = (events) => events.find((e) => e.kind === 'session')?.sessionId;
const chat = (params, opts) => sse('/api/chat', { cwd: fx.files, caps: ['question'], harness: 'opencode', ...params }, opts);
const ctl = (msg, wait = 1500) => new Promise((resolve, reject) => {
  const s = net.connect(path.join(srv.dirs.runs, 'ctl.sock')); let b = ''; const t = setTimeout(() => { s.destroy(); resolve('pending'); }, wait);
  s.on('data', (d) => { b += d; if (b.includes('\n')) { clearTimeout(t); s.destroy(); resolve(JSON.parse(b.split('\n')[0])); } }); s.on('error', reject); s.write(JSON.stringify(msg) + '\n');
});

test.before(() => srv.start());
test.after(() => srv.stop());

let first; // the session of the first chat
test('info lists the harnesses with their models', async () => {
  let info; for (let i = 0; i < 50; i++) { info = (await api('GET', '/api/info')).body; if (info.harnesses?.find((h) => h.id === 'opencode')?.models.length) break; await sleep(100); }
  assert.deepEqual(info.harnesses.map((h) => h.id), ['claude', 'opencode']);
  assert.deepEqual(info.harnesses[1].models.map((m) => m.id), ['fake/alpha', 'fake/beta']);
  assert.equal(info.harnesses[1].features.btw, false);
});

test('new chat: prefixed session id, streamed text, done', async () => {
  const r = await chat({ prompt: 'hello there' });
  first = sidOf(r.events);
  assert.match(first, /^opencode:fk_/);
  assert.equal(text(r.events), 'echo: hello there');
  assert.equal(r.events.at(-1).kind, 'done'); assert.equal(r.events.at(-1).isError, false);
  assert.ok(!r.events.some((e) => e.kind === 'error'));
});

test('permission round-trip: allow always, deny, bypass answers by itself', async () => {
  const answer = (allow, remember) => async (e) => { if (e.kind === 'permission') await api('POST', '/api/permission', { chatId: e.chatId || cur, requestId: e.requestId, allow, remember }); };
  let cur;
  const run = async (params, onEvent) => { const r = await chat({ prompt: 'perm', ...params }, { onEvent: async (e, ev) => { if (e.kind === 'started') cur = e.requestId; await onEvent?.(e, ev); } }); return r.events; };
  let ev = await run({}, answer(true, true));
  const p = ev.find((e) => e.kind === 'permission');
  assert.equal(p.tool, 'Bash'); assert.equal(p.input, 'echo hi'); assert.equal(p.canRemember, true);
  assert.ok(ev.some((e) => e.kind === 'tool_use' && e.name === 'Bash' && e.input === 'echo hi'));
  assert.ok(ev.some((e) => e.kind === 'tool_result' && e.text === 'hi\n' && !e.isError));
  assert.match(text(ev), /outcome:always/);
  ev = await run({}, answer(false));
  assert.match(text(ev), /outcome:no/); assert.ok(ev.some((e) => e.kind === 'tool_result' && e.isError));
  ev = await run({ permissionMode: 'bypassPermissions' });
  assert.ok(!ev.some((e) => e.kind === 'permission')); assert.match(text(ev), /outcome:once/);
});

test('resume keeps the session; mode, model and config reach the agent', async () => {
  const r = await chat({ prompt: 'info', sessionId: first, permissionMode: 'plan', model: 'fake/beta' });
  assert.equal(sidOf(r.events) ?? first, first);
  const j = JSON.parse(text(r.events));
  assert.equal(j.resumed, true); assert.equal(j.mode, 'plan'); assert.equal(j.model, 'fake/beta');
  const cfg = JSON.parse(j.env); // OpenCode gets its permission rules and the system prompt file through OPENCODE_CONFIG_CONTENT
  assert.deepEqual(cfg.permission, { edit: 'ask', bash: 'ask', webfetch: 'ask' });
  assert.match(fs.readFileSync(cfg.instructions[0], 'utf8'), /Pinwheel/);
  assert.deepEqual(j.mcp, []); // no plugin active without the extension
  const d = JSON.parse(JSON.parse(text((await chat({ prompt: 'info', permissionMode: 'default' })).events)).env);
  assert.deepEqual(d.permission, { edit: 'ask', bash: 'ask', webfetch: 'ask' }, '"Ask for everything" must make OpenCode ask');
  const x = JSON.parse(JSON.parse(text((await chat({ prompt: 'info', permissionMode: 'acceptEdits', extensions: ['secrets'] })).events)).env);
  assert.equal(x.permission['crsecrets_*'], 'ask', 'plugin MCP tools ask outside auto modes');
  const y = JSON.parse(JSON.parse(text((await chat({ prompt: 'info', permissionMode: 'auto', extensions: ['secrets'] })).events)).env);
  assert.equal(y.permission['crsecrets_*'], 'allow');
  const a = JSON.parse(JSON.parse(text((await chat({ prompt: 'info' })).events)).env);
  assert.equal(a.permission.bash, 'ask'); assert.equal(a.permission.edit, 'allow');
  // a session id names its harness: asking for another one is refused
  assert.equal((await chat({ prompt: 'x', sessionId: first, harness: 'claude' })).status, 400);
});

test('cancel ends the run without an error', async () => {
  let id;
  const r = await chat({ prompt: 'hang on' }, { onEvent: async (e) => { if (e.kind === 'started') id = e.requestId; if (e.kind === 'delta') await api('POST', '/api/cancel', { requestId: id }); } });
  assert.ok(!r.events.some((e) => e.kind === 'error'), JSON.stringify(r.events.filter((e) => e.kind === 'error')));
  assert.ok(!r.events.some((e) => e.kind === 'done'));
});

test('session list merges harnesses; chat pages come from the agent', async () => {
  let rows; for (let i = 0; i < 40; i++) { rows = (await api('GET', '/api/sessions')).body; if (rows.some((x) => x.id === first)) break; await sleep(250); }
  const row = rows.find((x) => x.id === first);
  assert.equal(row.harness, 'opencode'); assert.equal(row.title, 'hello there');
  assert.ok(rows.some((x) => x.id === SID && !x.harness), 'Claude Code sessions still listed, unmarked');
  const page = (await api('GET', `/api/sessions/${first}?limit=60`)).body;
  assert.deepEqual(page.items.slice(0, 2), [{ role: 'user', text: 'hello there' }, { role: 'assistant', text: 'echo: hello there' }]);
  assert.equal(page.cwd, fx.files);
  const meta = (await api('GET', '/api/status')).body.sessions.find((x) => x.id === first);
  assert.match(meta.version, /^acp\.\d+/);
  assert.equal((await api('GET', '/api/sessions/opencode:nope?limit=5')).status, 404);
  assert.equal((await api('GET', '/api/sessions/bogus:x?limit=5')).status, 404);
});

test('commands come from the harness; /btw is refused politely', async () => {
  const cmds = (await api('GET', `/api/commands?cwd=${encodeURIComponent(fx.files)}&harness=opencode`)).body;
  assert.ok(cmds.includes('fakecmd')); assert.ok(!cmds.includes('btw'));
  assert.ok(!(await api('GET', `/api/commands?cwd=${encodeURIComponent(fx.files)}`)).body.includes('fakecmd'), 'Claude Code commands are not mixed in');
  const b = (await api('POST', '/api/btw', { question: 'q', sessionId: first })).body;
  assert.equal(b.isError, true); assert.match(b.answer, /only available in Claude Code/);
});

test('a restarted bridge adopts a live ACP run', async () => {
  let id;
  await chat({ prompt: 'slow please' }, { onEvent: (e) => { if (e.kind === 'started') id = e.requestId; }, until: (ev) => ev.some((e) => e.kind === 'delta') });
  await srv.stop(); await srv.start();
  const r = await sse(`/api/runs/${id}/events?after=0`);
  assert.equal(text(r.events), 'slow-start slow-end'); assert.equal(r.events.at(-1).kind, 'done');
});

test('secrets on a harness without hooks: MCP server with run_with_secrets, values only in its output (scrubbed)', async () => {
  const r = await chat({ prompt: 'info', extensions: ['secrets'] });
  const j = JSON.parse(text(r.events));
  assert.equal(j.mcp[0].name, 'crsecrets'); assert.equal(j.mcp[0].args.at(-1), 'exec');
  // a live run with the extension, a secret saved through the dialog, then run_with_secrets through the control socket
  let id, rid, sessionKnown = false;
  const live = chat({ prompt: 'hang on', extensions: ['secrets'] }, { onEvent: async (e) => {
    if (e.kind === 'started') id = e.requestId;
    if (e.kind === 'session') sessionKnown = true;
    if (e.kind === 'secret') await api('POST', '/api/secret', { chatId: id, requestId: e.requestId, value: 's3cr3t-value-42', persist: false });
  } });
  while (!id || !sessionKnown) await sleep(50);   // (the secret is filed under the session id once the harness has reported it: wait for that, not for a fixed time)
  assert.match((await ctl({ op: 'exec', run: id, command: 'echo hi' }, 5000)).error, /No secrets are saved/, 'no secrets: not a general-purpose shell');
  const req = await ctl({ op: 'request', run: id, rid: 'r1', name: 'TOKEN', description: 'test' }, 5000);
  assert.equal(req.status, 'saved');
  const out = await ctl({ op: 'exec', run: id, command: 'echo "v=$TOKEN"; echo done', timeout: 10 }, 15000);
  assert.equal(out.code, 0); assert.doesNotMatch(out.output, /s3cr3t/); assert.match(out.output, /v=\[SECRET:TOKEN\]\ndone/);
  assert.match((await ctl({ op: 'exec', run: id, command: 'printenv' }, 5000)).error, /Blocked by Pinwheel/);
  rid = id; await api('POST', '/api/cancel', { requestId: rid }); const ev = (await live).events;
  // the policy also reviews the harness's own permission prompts in a session holding secrets: an environment dump is refused unseen
  const sid = sidOf(ev);
  const pr = await chat({ prompt: 'perm printenv', sessionId: sid, extensions: ['secrets'] });
  assert.ok(!pr.events.some((e) => e.kind === 'permission')); assert.match(text(pr.events), /outcome:no/);
  let asked = false, run2;
  await chat({ prompt: 'perm ls', sessionId: sid, extensions: ['secrets'] }, { onEvent: async (e) => { if (e.kind === 'started') run2 = e.requestId; if (e.kind === 'permission') { asked = true; await api('POST', '/api/permission', { chatId: run2, requestId: e.requestId, allow: false }); } } });
  assert.ok(asked, 'a harmless command is still asked about');
});
