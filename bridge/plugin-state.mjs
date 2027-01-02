// What is remembered about plugins, in small files in a private folder (mode 0600 / 0700).
//
// The COORDINATOR is where plugins are installed and switched on or off (plugin-manager.mjs): <data dir>/plugins/state.json
//   installed   id -> { version, description, sha256, enabled, at, config, parts }   a package the operator installed (plugin-bundle.mjs)
//   disabled    ids of built-in plugins that are switched off (a computer's attachments / secrets / push, the coordinator's push-key / vault)
// A DEVICE only keeps what the coordinator last told it, so it still runs the same plugins while the coordinator is away:
//   <home>/.claude-remote/plugins/synced.json   { disabled: [built-in ids], packages: [{ id, version, sha256, config }] }  (+ cache/<sha256>/ with the files)
// Nothing on a device decides what runs there: the coordinator is trusted, and what it says is applied.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ID_RE } from './plugin-bundle.mjs';

export const homeDir = () => path.join(process.env.CR_HOME || os.homedir(), '.claude-remote');
export const deviceDir = () => path.join(homeDir(), 'plugins');
export const BUILTINS = ['attachments', 'secrets', 'push'];   // the device's built-in plugins (bridge/plugins/*.mjs), all on by default

const HEX64 = /^[0-9a-f]{64}$/;
const obj = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});
const ids = (l) => (Array.isArray(l) ? l : []).filter((n) => typeof n === 'string' && ID_RE.test(n));

export const emptyState = () => ({ v: 2, installed: {}, disabled: [] });
function normalize(s) {
  const out = emptyState(); s = obj(s);
  out.disabled = [...new Set(ids(s.disabled))];
  for (const [id, e] of Object.entries(obj(s.installed))) {
    if (!ID_RE.test(id) || !e || typeof e !== 'object' || !HEX64.test(e.sha256) || typeof e.version !== 'string') continue; // (an entry that cannot be read is dropped, never loaded)
    out.installed[id] = { version: e.version, description: String(e.description || '').slice(0, 300), sha256: e.sha256, enabled: e.enabled !== false, at: Number(e.at) || 0, config: obj(e.config),
      parts: { coordinator: !!obj(e.parts).coordinator, device: !!obj(e.parts).device, web: !!obj(e.parts).web } };
  }
  return out;
}
export const emptySynced = () => ({ disabled: [], packages: [] });
export function normalizeSynced(s) {
  const out = emptySynced(); s = obj(s);
  out.disabled = [...new Set(ids(s.disabled))];
  for (const p of Array.isArray(s.packages) ? s.packages : []) if (p && ID_RE.test(p.id) && HEX64.test(p.sha256) && typeof p.version === 'string') out.packages.push({ id: p.id, version: p.version, sha256: p.sha256, config: obj(p.config) });
  return out;
}

// -> the parsed file; a missing file is the empty state. A file that cannot be read as JSON is moved aside and the empty state is used.
function readJson(dir, name, norm, empty, log) {
  const file = path.join(dir, name);
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return empty(); throw e; }
  try { return norm(JSON.parse(raw)); } catch {
    const moved = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, moved); } catch {}
    log(`plugins: ${file} is not valid JSON; moved to ${moved}. Starting with nothing installed.`);
    return empty();
  }
}
function writeJson(dir, name, v) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, file);
}
export const readState = (dir, log = console.error) => readJson(dir, 'state.json', normalize, emptyState, log);
export const writeState = (dir, state) => writeJson(dir, 'state.json', state);
export const readSynced = (dir, log = console.error) => readJson(dir, 'synced.json', normalizeSynced, emptySynced, log);
export const writeSynced = (dir, synced) => writeJson(dir, 'synced.json', normalizeSynced(synced));
