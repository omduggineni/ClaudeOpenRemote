// Coordinator + two devices (alpha, beta; each with its own sessions) over TLS with the fake claude, for driving the real PWA:
//   node test/browser-multi.mjs      -> https://127.0.0.1:7995/ , user token `test`
// Children are real processes; stop them by PID (printed), not by pattern.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BRIDGE, WORK, CERT, KEY, TEST_DIR, fixtures, sleep } from './lib.mjs';
const fx = fixtures(), PORT = 7995, TOK = { alpha: 'alpha-token-0123456789', beta: 'beta-token-0123456789a' };
const L = (o) => JSON.stringify(o), betaHome = path.join(WORK, 'home-beta'), proj = path.join(betaHome, '.claude', 'projects', '-betaproj');
fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, '5b5b5b5b-0000-4000-8000-0000000000bb.jsonl'), [L({ type: 'user', cwd: '/betaproj', message: { content: 'only on beta' } }), L({ type: 'assistant', message: { content: [{ type: 'text', text: 'beta says hi' }] } })].join('\n') + '\n');
const devfile = path.join(WORK, 'devices-browser.json');
fs.writeFileSync(devfile, JSON.stringify({ alpha: { token: TOK.alpha, name: 'Alpha Mac' }, beta: { token: TOK.beta, name: 'Beta Linux' } }));
const run = (script, env, name) => { const log = fs.openSync(path.join(WORK, `bm-${name}.log`), 'a'); const c = spawn(process.execPath, [path.join(BRIDGE, script)], { cwd: BRIDGE, env: { ...process.env, ...env }, stdio: ['ignore', log, log] }); console.log(name, 'pid', c.pid); return c; };
run('coordinator-main.mjs', { BIND_HOST: '127.0.0.1', PORT: String(PORT), BRIDGE_TOKEN: 'test', SERVE_LOOPBACK: '1', CR_TLS_CERT: CERT, CR_TLS_KEY: KEY, CR_DEVICES_FILE: devfile, CR_DATA_DIR: path.join(WORK, 'bm-data') }, 'coord');
await sleep(800);
for (const [id, home] of [['alpha', fx.home], ['beta', betaHome]]) {
  const runs = path.join(WORK, 'runs-bm-' + id), cr = path.join(WORK, 'cr-bm-' + id); fs.mkdirSync(runs, { recursive: true }); fs.mkdirSync(cr, { recursive: true });
  run('device-main.mjs', { HOME: home, CR_HOME: cr, RUNS_DIR: runs, CR_HARNESSES: process.env.CR_HARNESSES ?? 'claude', CLAUDE_BIN: path.join(TEST_DIR, 'fake-claude.mjs'), CR_COORDINATOR: `wss://127.0.0.1:${PORT}/device`, CR_DEVICE_TOKEN: TOK[id], CR_CA_FILE: CERT, FAKE_TRIGGER: path.join(WORK, 'trigger-bm-' + id) }, 'dev-' + id);
}
console.log('READY https://127.0.0.1:' + PORT + '/ token=test'); setInterval(() => {}, 1e6);
