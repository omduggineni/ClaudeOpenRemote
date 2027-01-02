#!/usr/bin/env node
// Manage the plugins of a coordinator. Plugins are installed ON THE COORDINATOR and nowhere else: it runs the coordinator part of each, sends the device part to
// every computer and the web part to the PWA. The coordinator is trusted (whoever can reach it can already make an agent run code), so there is nothing to
// approve: an install is on at once, and every computer and every open PWA picks it up by itself.
//
//   node plugins-cli.mjs status                      every plugin (built-in and installed): its parts, whether it is on, whether it is running
//   node plugins-cli.mjs available                   the packages in the store folders (store/ next to bridge/, and CR_STORE_DIR)
//   node plugins-cli.mjs install <id>                install the newest package of that id from the store folders (or an update to it)
//   node plugins-cli.mjs install --dir <path>        install a package from any folder (plugin.json + files)
//        --off                                       install it but leave it switched off
//   node plugins-cli.mjs enable|disable <id>         switch a plugin on / off, live (the same switch as the PWA's Settings page), built-ins too
//   node plugins-cli.mjs remove <id> [--purge]       stop it and delete its files (--purge: and its data)
//   node plugins-cli.mjs config <id> [json]          show / set a package's settings (a running plugin is restarted with them)
//   node plugins-cli.mjs pack <dir>                  check a folder is a valid package and print its id, version and hash
//
// Which coordinator: --data-dir, else CR_DATA_DIR, else whichever of the standalone server's default (~/.claude-remote/coordinator) and bridge/data holds the
// running coordinator's control socket (<dir>/plugins.sock: 0600, so only the user the coordinator runs as). With the coordinator stopped, status / enable /
// disable / remove / config still work on its files and apply at its next start; install needs it running.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as B from './plugin-bundle.mjs';
import { controlCall } from './plugin-control.mjs';
import { createPluginManager, controlHandlers } from './plugin-manager.mjs';
import { BUILTIN_CATALOG } from './plugin-catalog.mjs';

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };
const opt = (name) => { const i = argv.indexOf(name); if (i < 0) return null; const v = argv[i + 1]; if (v === undefined) die(`${name} needs a value`); argv.splice(i, 2); return v; };
const die = (m, code = 1) => { console.error(m); process.exit(code); };

const HOME_COORD = path.join(process.env.CR_HOME || os.homedir(), '.claude-remote', 'coordinator'), BRIDGE_DATA = path.join(path.dirname(new URL(import.meta.url).pathname), 'data');
const guessData = () => [HOME_COORD, BRIDGE_DATA].find((d) => fs.existsSync(path.join(d, 'plugins.sock'))) || [HOME_COORD, BRIDGE_DATA].find((d) => fs.existsSync(path.join(d, 'plugins'))) || HOME_COORD;
const dataDir = opt('--data-dir') || process.env.CR_DATA_DIR || guessData();
const SOCK = opt('--socket') || path.join(dataDir, 'plugins.sock');
const DIR = opt('--dir-state') || path.join(dataDir, 'plugins');
const sha = (h) => h.slice(0, 12);

const LOCAL = new Set(['status', 'enable', 'disable', 'set', 'remove', 'config']);
let direct = null;
async function call(op, params = {}) {
  try {
    const r = await controlCall(SOCK, op, params);
    if (r.status !== 200) throw Object.assign(new Error(r.body?.error || `failed (${r.status})`), { status: r.status });
    return r.body;
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ECONNREFUSED') throw e;
    if (!LOCAL.has(op)) throw Object.assign(new Error(`The coordinator is not running (nothing at ${SOCK}), and "${op}" needs it. Start it and try again.`), { status: 503 });
    direct ||= createPluginManager({ dir: DIR, loader: null, builtins: { list: BUILTIN_CATALOG, apply() {}, loaded: () => false }, log: () => {} });
    if (!call.noted) { call.noted = true; console.error(`(the coordinator is not running: nothing at ${SOCK}. This only changes the files in ${DIR}, and applies when it starts)`); }
    return controlHandlers(direct)[op](params);
  }
}

const partsOf = (r) => ['coordinator', 'device', 'web'].filter((k) => r.parts[k]).join('+');
function printStatus(s) {
  for (const p of s.plugins) {
    const run = !p.enabled ? 'off' : p.loaded === false ? (p.error ? 'ON but FAILED' : 'on (not running yet)') : 'on';
    console.log(`${p.id.padEnd(16)} ${(p.version || 'built-in').padEnd(9)} ${run.padEnd(10)} ${partsOf(p).padEnd(24)}${p.sha256 ? `sha256 ${sha(p.sha256)}…` : ''}${p.error ? `\n    error: ${p.error}` : ''}`);
  }
}

const purge = flag('--purge'), off = flag('--off'), dirArg = opt('--dir');
const [cmd, ...rest] = argv;
const need = (v, usage) => v || die(`usage: plugins-cli.mjs ${usage}`);
try {
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { const src = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1), head = []; for (const l of src) { if (!l.startsWith('//')) break; head.push(l.slice(3)); } console.log(head.join('\n')); }
  else if (cmd === 'status' || cmd === 'list' || cmd === 'ls') printStatus(await call('status'));
  else if (cmd === 'available') {
    const r = await call('available');
    if (!r.packages.length) console.log('No packages in the store folders.');
    for (const p of r.packages) console.log(`${p.id.padEnd(16)} ${p.version.padEnd(8)} ${p.installed ? 'installed' : p.installedVersion ? `(installed: ${p.installedVersion})` : ''}  ${partsOf({ parts: p.parts })}  ${p.description}`);
  }
  else if (cmd === 'install' || cmd === 'update') {
    if (dirArg === null && !rest[0]) die('usage: plugins-cli.mjs install <id> | --dir <path>  [--off]');
    const r = await call('install', { ...(dirArg !== null ? { dir: path.resolve(dirArg) } : { id: rest[0] }), enable: !off });
    console.log(`${r.updated ? `Updated ${r.id} ${r.previous.version} -> ${r.version}` : `Installed ${r.id} ${r.version}`} (${partsOf(r)}).${r.enabled ? (r.loaded === false ? ' On, but its coordinator part did not start.' : ' It is on.') : ' It is off: `enable ' + r.id + '` switches it on.'}`);
    if (r.error) console.log(`  error: ${r.error}`);
  }
  else if (cmd === 'enable' || cmd === 'disable') {
    const id = need(rest[0], `${cmd} <id>`), r = await call(cmd, { id });
    console.log(`${id} is ${r.enabled ? 'on' : 'off'}${r.enabled && r.loaded === false ? `, but its coordinator part did not start${r.error ? `: ${r.error}` : ''}` : ''}.`);
  }
  else if (cmd === 'remove') { const id = need(rest[0], 'remove <id> [--purge]'), r = await call('remove', { id, purge }); console.log(`Removed ${id}${r.dataKept ? ' (its data folder is kept; --purge deletes it)' : ' and its data'}.`); }
  else if (cmd === 'config') {
    const id = need(rest[0], 'config <id> [json]'); let config; if (rest[1] !== undefined) { try { config = JSON.parse(rest.slice(1).join(' ')); } catch { die('config must be JSON, e.g. \'{"key":"value"}\''); } }
    console.log(JSON.stringify((await call('config', { id, config })).config, null, 2));
  }
  else if (cmd === 'pack') { const d = B.decodeBundle(B.packDir(path.resolve(need(rest[0], 'pack <dir>')))); console.log(`${d.manifest.id} ${d.manifest.version} (${Object.keys(d.manifest.parts).join('+')})\nsha256 ${d.hash}`); }
  else die(`Unknown command "${cmd}". Run with no arguments for the list.`);
} catch (e) {
  die(e.status ? `${e.message}` : `Failed: ${e.message}`);
}
