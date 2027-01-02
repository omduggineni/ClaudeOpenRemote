// What a device (or the coordinator) remembers about installed plugins, in one small file the OWNER controls: <dir>/state.json, mode 0600, in a
// folder only this user can enter. The CLI (plugins-cli.mjs) and the running process are the only writers; nothing that arrives over the
// network can change it.
//
//   allowRemote       false until the owner turns it on: without it nothing is downloaded from the coordinator's store, ever
//   trusted           signer fingerprints whose signed packages install without the "not signed" acknowledgement
//   disabledBuiltins  built-in plugins (secrets, push) switched off; read once at start-up by plugins/index.mjs (CR_PLUGINS overrides it)
//   installed         id -> { version, sha256, enabled, signer, signature, at, config }: each one PINNED to the exact hash the owner approved
//
// Default places: the device keeps them under ~/.claude-remote/plugins (CR_HOME/.claude-remote/plugins), next to its other private state, which
// the agent's permission rules already keep out of reach; the socket of a running process is ~/.claude-remote/plugins.sock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ID_RE } from './plugin-bundle.mjs';

export const homeDir = () => path.join(process.env.CR_HOME || os.homedir(), '.claude-remote');
export const deviceDir = () => path.join(homeDir(), 'plugins');
export const deviceSock = () => path.join(homeDir(), 'plugins.sock');
export const BUILTINS = ['attachments', 'secrets', 'push'];   // the device's built-in plugins (bridge/plugins/*.mjs), all on by default

const HEX64 = /^[0-9a-f]{64}$/;
export const emptyState = () => ({ v: 1, allowRemote: false, trusted: {}, disabledBuiltins: [], installed: {} });

function normalize(s) {
  const out = emptyState();
  if (!s || typeof s !== 'object') return out;
  out.allowRemote = s.allowRemote === true;
  for (const [fp, t] of Object.entries(s.trusted && typeof s.trusted === 'object' ? s.trusted : {})) if (HEX64.test(fp)) out.trusted[fp] = { note: String(t?.note || '').slice(0, 100), at: Number(t?.at) || 0 };
  out.disabledBuiltins = (Array.isArray(s.disabledBuiltins) ? s.disabledBuiltins : []).filter((n) => typeof n === 'string' && ID_RE.test(n));
  for (const [id, e] of Object.entries(s.installed && typeof s.installed === 'object' ? s.installed : {})) {
    if (!ID_RE.test(id) || !e || typeof e !== 'object' || !HEX64.test(e.sha256) || typeof e.version !== 'string') continue; // (an entry that cannot be trusted is dropped, never loaded)
    out.installed[id] = { version: e.version, description: String(e.description || '').slice(0, 300), sha256: e.sha256, enabled: e.enabled === true, signer: HEX64.test(e.signer) ? e.signer : null,
      signature: e.signature === 'valid' ? 'valid' : 'none', at: Number(e.at) || 0, config: e.config && typeof e.config === 'object' && !Array.isArray(e.config) ? e.config : {} };
  }
  return out;
}

// -> the state; a missing file is the empty (safe) state. A file that cannot be read as JSON is moved aside and the empty state is used:
// failing closed (nothing installed loads, remote stays off) rather than guessing.
export function readState(dir, log = console.error) {
  const file = path.join(dir, 'state.json');
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return emptyState(); throw e; }
  try { return normalize(JSON.parse(raw)); } catch {
    const moved = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, moved); } catch {}
    log(`plugins: ${file} is not valid JSON; moved to ${moved}. Starting with nothing installed and remote plugins off.`);
    return emptyState();
  }
}
export function writeState(dir, state) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'state.json'), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, file);
}
