#!/usr/bin/env node
// The device plugin API (bridge/plugins/index.mjs): which plugins are active for a run, how their CLI configuration is merged, plugin ops and
// info fields, and loading a plugin from an absolute path (CR_PLUGINS).   node test/plugins.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fixtures, server, WORK } from './lib.mjs';

const fx = fixtures();
const EXT = path.join(WORK, 'ext-plugin.mjs'); // an "outside" plugin: no client UI, so active for every run
fs.writeFileSync(EXT, `export default ({ runs }) => ({
  name: 'hello', clientUI: false,
  info: () => ({ hello: true }),
  runConfig: () => ({ settings: { permissions: { allow: ['HelloTool'] } }, systemPrompt: '\\nEXT-PROMPT' }),
  ops: { hello: async (p) => ({ status: 200, body: { hi: p.who || 'there', runs: runs.size >= 0 } }) },
});\n`);
const srv = server('server.mjs', 'plugins', 7993, fx, { CR_PLUGINS: `secrets,${EXT}` });
const H = { authorization: 'Bearer test', 'content-type': 'application/json' };
const api = async (method, p, body) => { const r = await fetch(srv.base + p, { method, headers: H, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
async function chat(params) { // runs a quick fake-claude chat to the end; returns the run's meta.json (its CLI args)
  const r = await fetch(srv.base + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ prompt: 'hi', cwd: fx.files, ...params }) });
  const text = await r.text(), id = JSON.parse(text.split('\n').find((l) => l.startsWith('data: ')).slice(6)).requestId;
  const meta = JSON.parse(fs.readFileSync(path.join(srv.dirs.runs, id, 'meta.json'), 'utf8'));
  const arg = (f) => { const i = meta.args.indexOf(f); return i < 0 ? null : meta.args[i + 1]; };
  return { id, meta, settings: JSON.parse(arg('--settings') || 'null'), mcp: JSON.parse(arg('--mcp-config') || 'null'), prompt: arg('--append-system-prompt') };
}
const ctl = (msg) => new Promise((resolve, reject) => {
  const s = net.connect(path.join(srv.dirs.runs, 'ctl.sock')); let b = ''; const t = setTimeout(() => { s.destroy(); resolve('pending'); }, 1500);
  s.on('data', (d) => { b += d; if (b.includes('\n')) { clearTimeout(t); s.destroy(); resolve(JSON.parse(b.split('\n')[0])); } }); s.on('error', reject); s.write(JSON.stringify(msg) + '\n');
});

test.before(() => srv.start());
test.after(() => srv.stop());

test('client with the secrets extension: secrets active, merged with the always-on plugin', async () => {
  const r = await chat({ caps: ['question'], extensions: ['secrets'] });
  assert.ok(r.mcp?.mcpServers?.crsecrets, 'crsecrets MCP server configured');
  assert.deepEqual(r.settings.permissions.allow, ['mcp__crsecrets__request_secret', 'mcp__crsecrets__list_secrets', 'HelloTool']);
  assert.ok(r.settings.hooks.PreToolUse && r.settings.autoMode, 'secrets hooks + autoMode kept');
  assert.match(r.prompt, /request_secret/); assert.match(r.prompt, /EXT-PROMPT$/);
  assert.deepEqual(r.meta.extensions, ['secrets']);
});

test('client without it: secrets inactive, the always-on plugin still applies', async () => {
  const r = await chat({ caps: ['question'] });
  assert.equal(r.mcp, null); assert.deepEqual(r.settings, { permissions: { allow: ['HelloTool'] } });
  assert.doesNotMatch(r.prompt, /request_secret/); assert.match(r.prompt, /EXT-PROMPT$/);
});

test('legacy client capability still activates secrets', async () => {
  const r = await chat({ caps: ['question', 'secret'] });
  assert.ok(r.mcp?.mcpServers?.crsecrets);
});

test('secret requests only go to runs where the plugin is active', async () => {
  const slow = async (params) => { // a run that stays live (fake claude waits), so the control socket can ask for it
    const ac = new AbortController(); const r = await fetch(srv.base + '/api/chat', { method: 'POST', headers: H, body: JSON.stringify({ prompt: 'slow', cwd: fx.files, ...params }), signal: ac.signal });
    const rd = r.body.getReader(); let t = ''; while (!t.includes('requestId')) t += new TextDecoder().decode((await rd.read()).value);
    const id = JSON.parse(t.split('\n').find((l) => l.startsWith('data: ')).slice(6)).requestId; ac.abort(); return id;
  };
  const off = await slow({ caps: [] }), on = await slow({ extensions: ['secrets'] });
  assert.match((await ctl({ op: 'request', run: off, name: 'API_KEY' })).error, /cannot show the secret dialog/);
  assert.equal(await ctl({ op: 'request', run: on, name: 'API_KEY', rid: 'r1' }), 'pending'); // waiting for the user's answer
  for (const id of [off, on]) await api('POST', '/api/cancel', { requestId: id });
});

test('plugin info fields and ops', async () => {
  const info = (await api('GET', '/api/info')).body;
  assert.equal(info.secrets, true); assert.equal(info.hello, true);
  const { default: rpc } = { default: await import('../web/rpc.mjs') };
  assert.equal(rpc.route('GET', '/api/hello', new URLSearchParams()), null); // no HTTP route for it: plugin ops are reached over the WebSocket
  const ws = rpc.connect({ url: srv.base.replace(/^http/, 'ws') + '/ws', token: 'test', insecure: true });
  assert.deepEqual((await ws.remote.call('hello', { who: 'om' })).body, { hi: 'om', runs: true });
  assert.equal((await ws.remote.call('constructor', {})).status, 404);
  ws.close();
});
