#!/usr/bin/env node
// Every hook of the device plugin API (bridge/plugins/index.mjs), end to end through a real bridge + the fake `claude`: what runs, in which
// order, for which runs, and what it changes.  node test/plugin-hooks.mjs
// (This pins the behaviour the kernel-based core has to keep: the same test passes on the pre-kernel core.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixtures, server, WORK, SID } from './lib.mjs';

const fx = fixtures(), LOG = path.join(WORK, 'hook-calls.jsonl'); fs.rmSync(LOG, { force: true });
const P1 = path.join(WORK, 'hooks-one.mjs'), P2 = path.join(WORK, 'hooks-two.mjs'), P3 = path.join(WORK, 'hooks-gated.mjs');
const note = `import fs from 'node:fs'; const note = (...a) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(a) + '\\n');\n`;
fs.writeFileSync(P1, note + `export default () => ({
  name: 'one', clientUI: false,
  start: () => note('one', 'start'),
  onRun: (run) => note('one', 'onRun', run.harness),
  onLine: (run, line) => note('one', 'onLine', line.type),
  filterEvent: (run, o) => { o.tag = (o.tag || '') + '1'; },
  onEvent: (run, o) => note('one', 'onEvent', o.kind, o.tag, !!run.replaying),
  displayInput: (tool, input) => ({ ...input, seen: 'one' }),
  filterPage: (id, body) => ({ ...body, pages: [...(body.pages || []), 'one'] }),
  versionTag: () => '~one',
  info: () => ({ one: 1 }),
});\n`);
fs.writeFileSync(P2, note + `export default () => ({
  name: 'two', clientUI: false,
  filterEvent: (run, o) => { o.tag = (o.tag || '') + '2'; },
  onEvent: () => { throw new Error('observer failure must not break the run'); },
  displayInput: (tool, input) => ({ ...input, seenAfter: input.seen }),
  filterPage: (id, body) => ({ ...body, pages: [...(body.pages || []), 'two'] }),
  versionTag: () => '~two',
  info: () => ({ two: 2 }),
  promptKinds: ['customprompt'],
  commands: { hello: { run: async (p) => ({ status: 200, body: { hi: p.who || 'there' } }) }, nohandler: {} },
});\n`);
fs.writeFileSync(P3, note + `export default () => ({
  name: 'gated',
  reviewPermission: (run, tool, input) => { note('gated', 'review', tool); return 'gated says no'; },
  runConfig: ({ harness }) => ({ systemPrompt: '\\nGATED-' + harness }),
  info: () => ({ gated: true }),
});\n`);

const srv = server('server.mjs', 'hooks', 7994, fx, { CR_PLUGINS: `${P1},${P2},${P3}` });
const H = { authorization: 'Bearer test', 'content-type': 'application/json' };
const api = async (method, p, body) => { const r = await fetch(srv.base + p, { method, headers: H, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const logged = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
// Run a chat to its end, answering a permission prompt when one shows up. Returns the events and the run's meta.json.
async function chat(params, { allow = true } = {}) {
  const r = await fetch(srv.base + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ cwd: fx.files, ...params }) });
  const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '', answered = false; const events = [];
  for (;;) {
    const { done, value } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const d = block.split('\n').find((l) => l.startsWith('data: ')); if (!d) continue;
      const e = JSON.parse(d.slice(6)); events.push(e);
      if (e.kind === 'permission' && !answered) { answered = true; await api('POST', '/api/permission', { chatId: events[0].requestId, requestId: e.requestId, allow }); }
    }
  }
  const id = events[0].requestId, meta = JSON.parse(fs.readFileSync(path.join(srv.dirs.runs, id, 'meta.json'), 'utf8'));
  const arg = (f) => { const k = meta.args.indexOf(f); return k < 0 ? null : meta.args[k + 1]; };
  return { id, events, meta, prompt: arg('--append-system-prompt') };
}

test.before(() => srv.start());
test.after(() => srv.stop());

test('start / onRun / onLine / onEvent run, in plugin order; a throwing observer does not break the run', async () => {
  const r = await chat({ prompt: 'hi', caps: [] });
  assert.ok(r.events.some((e) => e.kind === 'done' || e.kind === 'result' || e.kind === 'text' || e.kind === 'delta'), 'the run streamed');
  const L = logged();
  assert.deepEqual(L.find((l) => l[1] === 'start'), ['one', 'start']);
  assert.ok(L.some((l) => l[1] === 'onRun' && l[2] === 'claude'));
  assert.ok(L.some((l) => l[1] === 'onLine' && l[2] === 'system'), 'stream-json lines are passed to onLine');
  assert.ok(L.filter((l) => l[1] === 'onEvent').length >= 3);
});

test('filterEvent runs for every event, in plugin order, before the event is sent; onEvent sees the filtered event', async () => {
  const r = await chat({ prompt: 'hi', caps: [] });
  assert.ok(r.events.length > 2); for (const e of r.events) assert.equal(e.tag, '12', `event ${e.kind} was filtered by one then two`);
  assert.ok(logged().some((l) => l[1] === 'onEvent' && l[3] === '12'));
});

test('permission prompt: displayInput chains; a plugin not active for the run cannot veto; an active one can', async () => {
  const a = await chat({ prompt: 'perm', caps: [] });
  const card = a.events.find((e) => e.kind === 'permission'); assert.ok(card, 'permission card shown');
  assert.match(card.detail, /"seen": "one"/); assert.match(card.detail, /"seenAfter": "one"/); // one, then two saw one's result
  assert.ok(!logged().some((l) => l[0] === 'gated'), 'gated is inactive without its extension: never asked');
  const b = await chat({ prompt: 'perm', caps: [], extensions: ['gated'] });
  assert.ok(!b.events.some((e) => e.kind === 'permission'), 'vetoed before the user sees it');
  assert.ok(logged().some((l) => l[0] === 'gated' && l[1] === 'review' && l[2] === 'Bash'));
  assert.ok(b.events.some((e) => e.kind === 'text' && /denied/.test(JSON.stringify(e)) || /was denied/.test(JSON.stringify(e))), 'the agent was told no');
});

test('runConfig only for active plugins', async () => {
  assert.doesNotMatch((await chat({ prompt: 'hi', caps: [] })).prompt, /GATED/);
  assert.match((await chat({ prompt: 'hi', caps: [], extensions: ['gated'] })).prompt, /GATED-claude/);
});

test('info fields of every plugin are merged; filterPage chains and versionTag is appended in order', async () => {
  const info = (await api('GET', '/api/info')).body;
  assert.equal(info.one, 1); assert.equal(info.two, 2); assert.equal(info.gated, true);
  const { connect } = await import('../web/rpc.mjs');
  const ws = connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test', insecure: true });
  const s = (await ws.remote.call('session', { id: SID, limit: '5', before: null, withVersion: true })).body;
  assert.deepEqual(s.pages, ['one', 'two']); assert.match(s.version, /~one~two$/);
  ws.close();
});

test('a plugin can declare prompt kinds; the core ones stay', async () => {
  // (observable through replay: a permission answered before re-attaching is not shown again)
  const a = await chat({ prompt: 'perm', caps: [] });
  const ev = await fetch(srv.base + `/api/events?id=${a.id}&after=0`, { headers: H }).then((r) => r.text());
  assert.ok(!/"kind":"permission"/.test(ev), 'answered permission is skipped on replay');
});

test('plugin commands are listed by `commands` and run by `command`; a command without run() is listed only', async () => {
  const { connect } = await import('../web/rpc.mjs');
  const ws = connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test', insecure: true });
  const list = (await ws.remote.call('commands', { cwd: fx.files })).body;
  assert.ok(list.includes('hello') && list.includes('nohandler') && list.includes('compact'), 'plugin commands join the agent\'s');
  assert.deepEqual((await ws.remote.call('command', { name: 'hello', params: { who: 'om' } })).body, { hi: 'om' });
  assert.ok(Array.isArray(list), 'without `detail` the reply is the plain list, as it always was');
  const d = (await ws.remote.call('commands', { cwd: fx.files, detail: true })).body;
  assert.ok(d.names.includes('hello') && d.names.includes('compact')); assert.deepEqual(d.plugin, ['hello'], 'only commands with run() are runnable through `command`');
  assert.equal((await ws.remote.call('command', { name: 'nohandler' })).status, 404);
  assert.equal((await ws.remote.call('command', { name: 'constructor' })).status, 404);
  ws.close();
});
