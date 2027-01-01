// Shared pieces of the transport tests (regress.mjs, transport.mjs): fixtures, server / coordinator+device process helpers, test TLS.
// Importing this re-runs the calling script with NODE_EXTRA_CA_CERTS pointing at the throwaway test certificate (created with openssl).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';

export const TEST_DIR = path.dirname(new URL(import.meta.url).pathname), BRIDGE = path.join(TEST_DIR, '..', 'bridge');
export const WORK = path.join(TEST_DIR, '.work');
export const REF = process.env.REF_SERVER || 'server.orig.mjs', CUR = 'server.mjs';
export const TLS_DIR = path.join(TEST_DIR, '.tls'), CERT = path.join(TLS_DIR, 'cert.pem'), KEY = path.join(TLS_DIR, 'key.pem');
export const DEV_TOKEN = 'device-token-0123456789';
if (!process.env.NODE_EXTRA_CA_CERTS) { // re-run ourselves trusting the test certificate (so fetch / WebSocket accept https / wss to it)
  if (!fs.existsSync(CERT)) { fs.mkdirSync(TLS_DIR, { recursive: true }); execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY, '-out', CERT, '-days', '30', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' }); }
  process.exit(spawnSync(process.execPath, [process.argv[1], ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, NODE_EXTRA_CA_CERTS: CERT } }).status ?? 1);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const SID = '5a5a5a5a-0000-4000-8000-000000000001', SID2 = '5a5a5a5a-0000-4000-8000-000000000002';
// ------------------------------------------------------------------ fixtures
export function fixtures() {
  fs.rmSync(WORK, { recursive: true, force: true });
  const home = path.join(WORK, 'home'), proj = path.join(home, '.claude', 'projects', '-proj');
  fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(path.join(WORK, 'files', 'dir'), { recursive: true });
  const L = (o) => JSON.stringify(o);
  const lines = [L({ type: 'user', cwd: '/proj', message: { content: 'hello there' } }),
    L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hi!' }, { type: 'tool_use', id: 't1', name: 'Agent', input: { description: 'sub' } }] } }),
    L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } }),
    L({ type: 'user', message: { content: '<command-name>/foo</command-name><command-args>x y</command-args>' } }),
    L({ type: 'user', isCompactSummary: true, message: { content: 'summary' } }),
    L({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>\u001b[1mout\u001b[0m</local-command-stdout>' })];
  for (let i = 0; i < 70; i++) { lines.push(L({ type: 'user', message: { content: 'q' + i } })); lines.push(L({ type: 'assistant', message: { content: [{ type: 'text', text: 'a' + i }, { type: 'tool_use', id: 'x' + i, name: 'Bash', input: { command: 'echo ' + i } }] } })); }
  fs.writeFileSync(path.join(proj, SID + '.jsonl'), lines.join('\n') + '\n');
  fs.mkdirSync(path.join(proj, SID, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(proj, SID, 'subagents', 'a.meta.json'), L({ toolUseId: 't1' }));
  fs.writeFileSync(path.join(proj, SID, 'subagents', 'a.jsonl'), L({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 's1', name: 'Read', input: { file_path: '/x' } }] } }) + '\n');
  fs.writeFileSync(path.join(proj, SID2 + '.jsonl'), L({ type: 'user', cwd: '/other', message: { content: 'second session with a rather long title '.repeat(6) } }) + '\n');
  const f = path.join(WORK, 'files');
  fs.writeFileSync(path.join(f, 'note.txt'), '0123456789abcdefghij'); fs.writeFileSync(path.join(f, 'empty.txt'), '');
  fs.writeFileSync(path.join(f, 'pic.png'), Buffer.from('89504e470d0a1a0a', 'hex')); fs.writeFileSync(path.join(f, 'blob.xyz'), crypto.randomBytes(5000));
  fs.writeFileSync(path.join(home, 'in-home.md'), '# home file');
  return { home, files: f };
}

// ------------------------------------------------------------------ server lifecycle
export function server(script, tag, port, fx, extraEnv = {}) {
  const dirs = { runs: path.join(WORK, 'runs-' + tag), crhome: path.join(WORK, 'cr-' + tag) };
  fs.mkdirSync(dirs.runs, { recursive: true }); fs.mkdirSync(dirs.crhome, { recursive: true });
  const env = { ...process.env, HOME: fx.home, CR_HOME: dirs.crhome, RUNS_DIR: dirs.runs, PORT: String(port), BIND_HOST: '127.0.0.1', BRIDGE_TOKEN: 'test',
    CR_HARNESSES: process.env.CR_HARNESSES ?? 'claude', CLAUDE_BIN: path.join(TEST_DIR, 'fake-claude.mjs'), FAKE_PID_FILE: path.join(WORK, 'btw-' + tag + '.pid'), FAKE_TRIGGER: path.join(WORK, 'trigger-' + tag), SERVE_LOOPBACK: '1', ...extraEnv };
  if (env.SERVE_LOOPBACK === '0') delete env.SERVE_LOOPBACK;
  const log = fs.openSync(path.join(WORK, tag + '.log'), 'a');
  let child;
  const s = {
    base: `${env.CR_TLS_CERT ? 'https' : 'http'}://127.0.0.1:${port}`, pidFile: env.FAKE_PID_FILE, trigger: env.FAKE_TRIGGER, dirs,
    async start() {
      child = spawn(process.execPath, [path.join(BRIDGE, script)], { cwd: BRIDGE, env, stdio: ['ignore', log, log] });
      for (let i = 0; i < 100; i++) { try { await fetch(s.base + '/', { method: 'POST' }); return; } catch { await sleep(100); } }
      throw new Error(tag + ' did not start (see ' + path.join(WORK, tag + '.log') + ')');
    },
    async stop() { child?.kill('SIGTERM'); await sleep(300); },
  };
  return s;
}

// coordinator-main.mjs (https, user token `test`) + device-main.mjs (dials wss://, device token) as two real processes.
export function federated(tag, port, fx) {
  const dirs = { runs: path.join(WORK, 'runs-' + tag), crhome: path.join(WORK, 'cr-' + tag) };
  fs.mkdirSync(dirs.runs, { recursive: true }); fs.mkdirSync(dirs.crhome, { recursive: true });
  const base = { ...process.env, BIND_HOST: '127.0.0.1', PORT: String(port) };
  const cenv = { ...base, BRIDGE_TOKEN: 'test', CR_DEVICE_TOKEN: DEV_TOKEN, SERVE_LOOPBACK: '1', CR_TLS_CERT: CERT, CR_TLS_KEY: KEY, CR_DATA_DIR: path.join(WORK, 'data-' + tag) };
  const denv = { ...base, HOME: fx.home, CR_HOME: dirs.crhome, RUNS_DIR: dirs.runs, CR_HARNESSES: process.env.CR_HARNESSES ?? 'claude', CLAUDE_BIN: path.join(TEST_DIR, 'fake-claude.mjs'), CR_COORDINATOR: `wss://127.0.0.1:${port}/device`,
    CR_DEVICE_TOKEN: DEV_TOKEN, CR_CA_FILE: CERT, FAKE_PID_FILE: path.join(WORK, 'btw-' + tag + '.pid'), FAKE_TRIGGER: path.join(WORK, 'trigger-' + tag) };
  const spawnP = (script, env, name) => { const log = fs.openSync(path.join(WORK, `${tag}-${name}.log`), 'a'); const child = spawn(process.execPath, [path.join(BRIDGE, script)], { cwd: BRIDGE, env, stdio: ['ignore', log, log] }); child.name = name; return child; };
  const s = { base: `https://127.0.0.1:${port}`, pidFile: denv.FAKE_PID_FILE, trigger: denv.FAKE_TRIGGER, dirs, coord: null, dev: null, federated: true, DEV_TOKEN,
    async ready(ms = 20000) { const t0 = Date.now(); for (;;) { try { const r = await fetch(s.base + '/api/info', { headers: H }); if (r.status === 200) return; } catch {} if (Date.now() - t0 > ms) throw new Error(tag + ': device never connected'); await sleep(100); } },
    async startCoordinator() { s.coord = spawnP('coordinator-main.mjs', cenv, 'coord'); for (let i = 0; i < 100; i++) { try { await fetch(s.base + '/', { method: 'POST' }); return; } catch { await sleep(100); } } throw new Error('coordinator did not start'); },
    startDevice(extra = {}) { s.dev = spawnP('device-main.mjs', { ...denv, ...extra }, 'dev'); return s.dev; },
    async stopDevice() { s.dev?.kill('SIGTERM'); await sleep(300); },
    async stopCoordinator() { s.coord?.kill('SIGTERM'); await sleep(300); },
    async start() { await s.startCoordinator(); s.startDevice(); await s.ready(); },
    async stop() { await s.stopDevice(); await s.stopCoordinator(); },
    async restartDevice() { await s.stopDevice(); s.startDevice(); await s.ready(); },
  };
  return s;
}

export const H = { authorization: 'Bearer test', 'content-type': 'application/json' };
