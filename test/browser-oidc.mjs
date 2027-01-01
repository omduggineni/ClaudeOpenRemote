// OIDC mode for driving the real PWA in a browser: a fake tsidp, a coordinator (http://127.0.0.1:7997) and two devices, one per account
// (alice's Mac: the standard fixture sessions; her work PC: one session "only on bob", the same account). The fake tsidp's `who` picks the account a browser signs in as:
//   curl <idp url>/__who/alice   |   /__who/bob
// Children are real processes; stop them by PID (printed), not by pattern.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BRIDGE, WORK, TEST_DIR, fixtures, sleep } from './lib.mjs';
import { createFakeTsidp, IDENTITIES, CLIENT } from './fake-tsidp.mjs';
const fx = fixtures(), PORT = 7997, BASE = `http://127.0.0.1:${PORT}`;
const bobHome = path.join(WORK, 'home-bob'), proj = path.join(bobHome, '.claude', 'projects', '-bobproj'); fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, '5b5b5b5b-0000-4000-8000-0000000000bb.jsonl'), [{ type: 'user', cwd: '/bobproj', message: { content: 'only on bob' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'bob says hi' }] } }].map((o) => JSON.stringify(o)).join('\n') + '\n');
const { url, idp } = await createFakeTsidp({ redirects: [`${BASE}/auth/callback`, `${BASE}/auth/device/callback`] });
const run = (script, extra, name) => { const log = fs.openSync(path.join(WORK, `bo-${name}.log`), 'a'); const c = spawn(process.execPath, [path.join(BRIDGE, script)], { cwd: BRIDGE, env: { ...process.env, ...extra }, stdio: ['ignore', log, log] }); console.log(name, 'pid', c.pid); return c; };
run('coordinator-main.mjs', { BIND_HOST: '127.0.0.1', PORT: String(PORT), SERVE_LOOPBACK: '1', CR_OIDC_ISSUER: url, CR_OIDC_CLIENT_ID: CLIENT.id, CR_OIDC_CLIENT_SECRET: CLIENT.secret, CR_PUBLIC_URL: BASE, CR_DATA_DIR: path.join(WORK, 'bo-data') }, 'coord');
await sleep(800);
for (const [tag, who, home] of [['alice', IDENTITIES.alice, fx.home], ['bob', IDENTITIES.alice2, bobHome]]) { // (both computers belong to alice's account)
  idp.who = who; const runs = path.join(WORK, 'runs-bo-' + tag), cr = path.join(WORK, 'cr-bo-' + tag); fs.mkdirSync(runs, { recursive: true }); fs.mkdirSync(cr, { recursive: true });
  run('device-main.mjs', { HOME: home, CR_HOME: cr, RUNS_DIR: runs, CR_HARNESSES: process.env.CR_HARNESSES ?? 'claude', CLAUDE_BIN: path.join(TEST_DIR, 'fake-claude.mjs'), CR_COORDINATOR: `ws://127.0.0.1:${PORT}/device`, CR_INSECURE_WS: '1', CR_DEVICE_NAME: tag === 'alice' ? 'Alice Mac' : 'Work PC', FAKE_TRIGGER: path.join(WORK, 'trigger-bo-' + tag) }, 'dev-' + tag);
  await sleep(1500);
}
idp.who = IDENTITIES.alice;
console.log(`READY ${BASE}/   idp ${url}  (switch account: curl ${url}/__who/bob)`); setInterval(() => {}, 1e6);
