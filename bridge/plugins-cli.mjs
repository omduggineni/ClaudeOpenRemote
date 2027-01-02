#!/usr/bin/env node
// Install, enable and disable plugins from the coordinator's store: run ON the machine whose plugins you are managing (the device, or the
// coordinator with --coordinator). Only this CLI (and the local page `ui` opens) can change what runs: the coordinator can offer packages, never
// install one.
//
//   node plugins-cli.mjs status                      what is installed / running here, built-ins, trusted keys   (alias: list)
//   node plugins-cli.mjs available                   the store's packages (needs `remote on`)
//   node plugins-cli.mjs show <id|sha256> [file]     a package's hash, signer and files; with a file name, its source
//   node plugins-cli.mjs install <id|sha256>         review it and install it exactly as reviewed (does not start it)
//        --sha256 <hash>      approve without a prompt: the hash you checked (the only way without a terminal)
//        --allow-unsigned     also acknowledge a package that is not signed by a key you trust
//        --enable             start it right away
//   node plugins-cli.mjs update <id>                 the same for a newer version (shows what changed)
//   node plugins-cli.mjs enable|disable <id>         start / stop an installed plugin (or switch a built-in on / off at the next start)
//   node plugins-cli.mjs remove <id> [--purge]       stop it and delete its files (--purge: and its data)
//   node plugins-cli.mjs remote on|off               allow downloads from the store at all (default: off)
//   node plugins-cli.mjs trust <fingerprint> [note]  packages signed by this key install without the "unsigned" acknowledgement
//   node plugins-cli.mjs untrust <fingerprint>
//   node plugins-cli.mjs config <id> [json]          show / set a plugin's settings (a running plugin is restarted with them)
//   node plugins-cli.mjs keygen                      make this machine's publisher key (~/.claude-remote/publisher.key)
//   node plugins-cli.mjs pack <dir>                  a folder's package hash (give it to someone as the --sha256 to expect)
//   node plugins-cli.mjs publish <dir> [--unsigned]  send a folder to the store as a package, signed with the publisher key
//   node plugins-cli.mjs unpublish <sha256>          remove a published package from the store
//   node plugins-cli.mjs ui [--no-open] [--port N]   the same in a page on this machine (http://127.0.0.1 only, one-time sign-in; --no-open
//                                                    prints the one-time link instead of opening a browser). Publishing stays in the CLI.
//
// Where: the device by default (socket ~/.claude-remote/plugins.sock, state ~/.claude-remote/plugins; CR_HOME moves them). --coordinator manages
// the coordinator instead (CR_DATA_DIR, default ~/.claude-remote/coordinator: socket <dir>/plugins.sock, state <dir>/plugins); --socket / --dir set
// them explicitly. When the process is stopped, the local commands (status, enable, disable, remove, remote, trust, untrust, config) still work on
// the files and apply at its next start.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import * as B from './plugin-bundle.mjs';
import * as PS from './plugin-state.mjs';
import { controlCall } from './plugin-control.mjs';
import { createPluginManager, controlHandlers } from './plugin-manager.mjs';

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };
const opt = (name) => { const i = argv.indexOf(name); if (i < 0) return null; const v = argv[i + 1]; if (v === undefined) die(`${name} needs a value`); argv.splice(i, 2); return v; };
const die = (m, code = 1) => { console.error(m); process.exit(code); };

const coordinator = flag('--coordinator');
// The coordinator's data dir: what it was told (--data-dir, CR_DATA_DIR), else the place that actually holds its control socket or plugin state. The
// two entry points default differently (server.mjs: <home>/.claude-remote/coordinator; coordinator-main.mjs: bridge/data), so a bare default could
// point at files the running coordinator never reads.
const HOME_COORD = path.join(process.env.CR_HOME || os.homedir(), '.claude-remote', 'coordinator'), BRIDGE_DATA = path.join(path.dirname(new URL(import.meta.url).pathname), 'data');
const guessData = () => [HOME_COORD, BRIDGE_DATA].find((d) => fs.existsSync(path.join(d, 'plugins.sock'))) || [HOME_COORD, BRIDGE_DATA].find((d) => fs.existsSync(path.join(d, 'plugins'))) || HOME_COORD;
const dataDir = opt('--data-dir') || process.env.CR_DATA_DIR || (coordinator ? guessData() : HOME_COORD);
const SOCK = opt('--socket') || (coordinator ? path.join(dataDir, 'plugins.sock') : PS.deviceSock());
const DIR = opt('--dir') || (coordinator ? path.join(dataDir, 'plugins') : PS.deviceDir());
const ROLE = coordinator ? 'coordinator' : 'device';
const BUILTIN_IDS = coordinator ? ['push-key', 'vault', 'store'] : PS.BUILTINS;
const KEY_FILE = path.join(PS.homeDir(), 'publisher.key');
const sha = (h) => h.slice(0, 12), fp = (f) => f.slice(0, 16);

// ---- talking to the process, or (when it is stopped) doing a local operation on the files
const LOCAL = new Set(['status', 'enable', 'disable', 'remove', 'remote', 'trust', 'untrust', 'config']);
let direct = null;
async function call(op, params = {}) {
  try {
    const r = await controlCall(SOCK, op, params);
    if (r.status !== 200) throw Object.assign(new Error(r.body?.error || `failed (${r.status})`), { status: r.status });
    return r.body;
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ECONNREFUSED') throw e;
    if (!LOCAL.has(op)) throw Object.assign(new Error(`The ${ROLE} process is not running (nothing at ${SOCK}), and "${op}" needs it (it talks to the store through its connection). Start it and try again.`), { status: 503 });
    direct ||= createPluginManager({ dir: DIR, role: ROLE, source: null, loader: null, builtins: { all: BUILTIN_IDS, loaded: () => [] }, log: () => {} });
    if (!call.noted) { call.noted = true; console.error(`(the ${ROLE} process is not running: nothing at ${SOCK}. This only changes the files in ${DIR}, and applies when it starts)`); }
    return controlHandlers(direct)[op](params);
  }
}

// ---- asking a person
async function ask(q) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise((r) => rl.question(`${q} [y/N] `, r)); rl.close();
  return /^y(es)?$/i.test(a.trim());
}

// ---- showing
const sigLine = (i) => (i.signature === 'valid' ? `signed by key ${i.signer}${i.trusted ? '  (a key you trust)' : '  (a key you have NOT trusted)'}` : i.signature === 'invalid' ? 'SIGNATURE DOES NOT VERIFY' : 'not signed');
function printPackage(i) {
  console.log(`${i.id} ${i.version}${i.description ? `: ${i.description}` : ''}`);
  console.log(`  sha256  ${i.sha256}`);
  console.log(`  ${sigLine(i)}`);
  console.log(`  files   ${i.files.map((f) => `${f.path} (${f.size} B)`).join(', ')}`);
  if (i.installed) console.log(`  installed here: ${i.installed.version}${i.installed.sha256 === i.sha256 ? ' (this exact package)' : ''}`);
  if (i.diff) console.log(`  changes from the installed version: ${[['added', i.diff.added], ['removed', i.diff.removed], ['changed', i.diff.changed]].filter(([, l]) => l.length).map(([k, l]) => `${k} ${l.join(', ')}`).join('; ') || 'none'}`);
  if (!i.hasPart) console.log(`  (this package has no ${ROLE} part: it cannot be installed here)`);
}
function printStatus(s) {
  console.log(`${s.role === 'device' ? 'This computer' : 'The coordinator'}: remote plugins ${s.allowRemote ? 'ON (the store may be downloaded from)' : 'off (nothing is downloaded)'}`);
  console.log('Built in' + (s.envOverride ? '  (CR_PLUGINS is set in the device\'s environment: it decides which of these run)' : ''));
  for (const b of s.builtins) console.log(`  ${b.id.padEnd(16)} ${b.enabled ? 'on' : 'off'}${b.enabled !== b.loaded && s.started ? `  (${b.enabled ? 'starts' : 'stops'} at the next restart)` : ''}`);
  console.log('Installed from the store' + (s.plugins.length ? '' : ': none'));
  for (const p of s.plugins) console.log(`  ${p.id.padEnd(16)} ${p.version.padEnd(8)} ${p.enabled ? (p.loaded ? 'running' : p.error ? 'ON but FAILED' : 'on') : 'off'}  sha256 ${sha(p.sha256)}…  ${p.signature === 'valid' ? `signed ${fp(p.signer)}…${p.trusted ? ' (trusted)' : ' (not trusted)'}` : 'unsigned'}${p.error ? `\n    error: ${p.error}` : ''}`);
  if (s.trusted.length) { console.log('Trusted signing keys'); for (const t of s.trusted) console.log(`  ${t.fingerprint}${t.note ? `  ${t.note}` : ''}`); }
}

// ---- commands (every flag is taken out first, so it may stand anywhere)
const uiPort = opt('--port'), pin = opt('--sha256'), allowUnsigned = flag('--allow-unsigned'), enableNow = flag('--enable'), purge = flag('--purge'), unsigned = flag('--unsigned'), force = flag('--force'), noOpen = flag('--no-open');
const [cmd, ...rest] = argv;
const need = (v, usage) => v || die(`usage: plugins-cli.mjs ${usage}`);

// `install` and `update`: show what is being approved, get the approval, install exactly that hash.
async function installFlow(target, { update = false } = {}) {
  const byHash = /^[0-9a-f]{64}$/.test(target);
  const info = await call('inspect', byHash ? { sha256: target } : { id: target });
  printPackage(info);
  if (!info.hasPart) die(`Not installable here.`);
  if (update && !info.installed) die(`"${info.id}" is not installed: use install.`);
  if (update && info.installed.sha256 === info.sha256) die(`Already on the latest (${info.version}).`);
  if (info.signature === 'invalid') die('Refusing: the signature does not verify.');
  if (pin !== null) { if (pin.toLowerCase() !== info.sha256) die(`Not installing: the store offers ${info.sha256}, not the ${pin} you approved.`); }
  else {
    console.log('\nThis code will run INSIDE the process, with all the access it has (files, network, your secrets). Read it first: `show ' + info.id + ' <file>`.');
    const yes = await ask(`${update ? 'Update to' : 'Install'} exactly this package?`);
    if (yes === null) die('No terminal to ask on: pass --sha256 <the hash you checked> to approve this exact package.');
    if (!yes) die('Not installed.');
  }
  let ack = allowUnsigned;
  if (info.needsAck && !ack) {
    const yes = await ask(info.signature === 'valid' ? `It is signed by a key you have not trusted (${info.signer}). Install it anyway?` : 'It is NOT signed. Install it anyway?');
    if (yes === null) die('The package is not signed by a key you trust: pass --allow-unsigned to install it anyway, or `trust` its key first.');
    if (!yes) die('Not installed.');
    ack = true;
  }
  const r = await call('install', { sha256: info.sha256, ack: { untrusted: ack }, enable: enableNow });
  console.log(`${r.updated ? `Updated ${r.id} ${r.previous.version} -> ${r.version}` : `Installed ${r.id} ${r.version}`}${r.enabled ? (r.loaded ? ' and running.' : ' (on, but it did not start).') : '. It is not running: `enable ' + r.id + '` starts it.'}`);
  if (r.error) console.log(`  error: ${r.error}`);
}

try {
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { const src = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1), head = []; for (const l of src) { if (!l.startsWith('//')) break; head.push(l.slice(3)); } console.log(head.join('\n')); }
  else if (cmd === 'status' || cmd === 'list' || cmd === 'ls') printStatus(await call('status'));
  else if (cmd === 'available') {
    const r = await call('available');
    if (!r.packages.length) console.log('The store has no packages with a ' + ROLE + ' part.');
    for (const p of r.packages) console.log(`${p.id.padEnd(16)} ${p.version.padEnd(8)} ${p.installed ? 'installed' : p.installedVersion ? `(installed: ${p.installedVersion})` : ''}  ${p.signature === 'valid' ? `signed ${fp(p.signer)}…` : 'unsigned'}  sha256 ${sha(p.sha256)}…  ${p.description}`);
  }
  else if (cmd === 'show') {
    const [target, file] = rest; need(target, 'show <id|sha256> [file]');
    const byHash = /^[0-9a-f]{64}$/.test(target), id = byHash ? { sha256: target } : { id: target };
    if (file) process.stdout.write((await call('read', { ...id, file })).text); else printPackage(await call('inspect', id));
  }
  else if (cmd === 'install') await installFlow(need(rest[0], 'install <id|sha256> [--sha256 H] [--allow-unsigned] [--enable]'));
  else if (cmd === 'update') await installFlow(need(rest[0], 'update <id>'), { update: true });
  else if (cmd === 'enable' || cmd === 'disable') {
    const id = need(rest[0], `${cmd} <id>`), r = await call(cmd, { id });
    if (r.builtin) console.log(`${id} is ${cmd}d; it takes effect at the next restart.${coordinator ? '' : ' (CR_PLUGINS, if set in the environment, overrides this.)'}`);
    else console.log(`${id} ${r.loaded ? 'is running' : r.enabled ? `is on but did not start${r.error ? `: ${r.error}` : ''}` : 'is off'}.`);
  }
  else if (cmd === 'remove') { const id = need(rest[0], 'remove <id> [--purge]'), r = await call('remove', { id, purge }); console.log(`Removed ${id}${r.dataKept ? ' (its data folder is kept; --purge deletes it)' : ' and its data'}.`); }
  else if (cmd === 'remote') {
    const v = rest[0]; if (v !== 'on' && v !== 'off') die('usage: plugins-cli.mjs remote on|off');
    if (v === 'on') console.log('Remote plugins let this machine download packages from the coordinator\'s store and run them after you approve each one. Each install still needs your approval of its exact hash.');
    await call('remote', { on: v === 'on' }); console.log(`Remote plugins are ${v}.`);
  }
  else if (cmd === 'trust') { const f = need(rest[0], 'trust <fingerprint> [note]'); await call('trust', { fingerprint: f.toLowerCase(), note: rest.slice(1).join(' ') }); console.log(`Trusted: ${f}`); }
  else if (cmd === 'untrust') { await call('untrust', { fingerprint: need(rest[0], 'untrust <fingerprint>').toLowerCase() }); console.log('No longer trusted.'); }
  else if (cmd === 'config') {
    const id = need(rest[0], 'config <id> [json]'); let config; if (rest[1] !== undefined) { try { config = JSON.parse(rest.slice(1).join(' ')); } catch { die('config must be JSON, e.g. \'{"key":"value"}\''); } }
    console.log(JSON.stringify((await call('config', { id, config })).config, null, 2));
  }
  else if (cmd === 'keygen') {
    if (fs.existsSync(KEY_FILE) && !force) die(`${KEY_FILE} exists (--force replaces it: packages signed with the old key stay valid but new ones will carry the new fingerprint).`);
    const k = B.generateKeys(); fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 }); fs.writeFileSync(KEY_FILE, k.privatePem, { mode: 0o600 });
    console.log(`Publisher key written to ${KEY_FILE}.\nFingerprint (give this to every machine that should trust your packages: plugins-cli.mjs trust <fingerprint>):\n  ${B.fingerprintOf(k.signer)}`);
  }
  else if (cmd === 'pack') { const d = B.decodeBundle(B.packDir(path.resolve(need(rest[0], 'pack <dir>')))); console.log(`${d.manifest.id} ${d.manifest.version}\nsha256 ${d.hash}`); }
  else if ((cmd === 'publish' || cmd === 'unpublish') && coordinator) die('The coordinator installs from its store folders: put the package in store/ (or CR_STORE_DIR) on this machine, and remove a package by deleting its folder.');
  else if (cmd === 'publish') {
    const dir = path.resolve(need(rest[0], 'publish <dir> [--unsigned]')), wire = B.packDir(dir), d = B.decodeBundle(wire);
    let env = {};
    if (!unsigned) {
      if (!fs.existsSync(KEY_FILE)) die(`No publisher key (${KEY_FILE}). Make one with \`keygen\`, or publish with --unsigned.`);
      env = B.signHash(d.hash, fs.readFileSync(KEY_FILE, 'utf8'));
    }
    const r = await call('publish', { ...wire, ...env });
    console.log(`${r.existed ? 'Already in the store' : 'Published'}: ${r.id} ${r.version}\nsha256 ${r.sha256}\n${env.signer ? `signed by ${B.fingerprintOf(env.signer)}` : 'unsigned'}`);
  }
  else if (cmd === 'unpublish') { await call('unpublish', { sha256: need(rest[0], 'unpublish <sha256>') }); console.log('Removed from the store (machines that installed it keep their copy).'); }
  else if (cmd === 'ui') {
    const { serveUi } = await import('./plugins-ui.mjs');
    if (uiPort !== null && !(/^\d+$/.test(uiPort) && Number(uiPort) < 65536)) die('--port must be a port number');
    const ui = await serveUi({ call, role: ROLE, open: !noOpen, port: uiPort === null ? 0 : Number(uiPort) });
    await ui.closed;
  }
  else die(`Unknown command "${cmd}". Run with no arguments for the list.`);
} catch (e) {
  die(e.status ? `${e.message}` : `Failed: ${e.message}`);
}
