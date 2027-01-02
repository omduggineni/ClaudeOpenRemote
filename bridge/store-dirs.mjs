// Store packages that come from folders (`store/` in the repo, and CR_STORE_DIR): a folder per package, named by its id, holding plugin.json + files and
// optionally a `.signature` file ({ signer, sig }). These are put there by whoever deploys the coordinator, so they are the one source the COORDINATOR
// itself installs plugins from (a package a device publishes is never offered to the coordinator's own process). Re-read at most every 2 s; a folder
// that is not a valid package is logged once and skipped.
import fs from 'node:fs';
import path from 'node:path';
import * as B from './plugin-bundle.mjs';

const BRIDGE_DIR = path.dirname(new URL(import.meta.url).pathname);
export const storeDirs = () => [path.join(BRIDGE_DIR, '..', 'store'), ...(process.env.CR_STORE_DIR ? [process.env.CR_STORE_DIR] : [])];

export function createDirSource({ dirs = storeDirs(), log = console.log, ttlMs = 2000 } = {}) {
  let cache = { at: 0, map: new Map() }; const complained = new Set();
  const complain = (m) => { if (!complained.has(m)) { complained.add(m); log(`store: ${m}`); } };
  // -> Map sha256 -> { d: decoded, wire, env: { signer, sig } | null (only a signature that verifies), at, by }
  function scan() {
    if (Date.now() - cache.at < ttlMs) return cache.map;
    const map = new Map();
    for (const dir of dirs) {
      let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of list) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const pdir = path.join(dir, e.name);
        try {
          const wire = B.packDir(pdir), d = B.decodeBundle(wire);
          if (d.manifest.id !== e.name) throw new Error(`folder name "${e.name}" differs from its id "${d.manifest.id}"`);
          let env = null; try { env = JSON.parse(fs.readFileSync(path.join(pdir, '.signature'), 'utf8')); } catch {}
          const state = B.signatureState(d.hash, env);
          if (state === 'invalid') throw new Error('its .signature does not verify');
          map.set(d.hash, { d, wire, env: state === 'valid' ? env : null, at: Math.floor(fs.statSync(path.join(pdir, 'plugin.json')).mtimeMs), by: 'directory' });
        } catch (x) { complain(`skipping ${pdir}: ${x.message}`); }
      }
    }
    cache = { at: Date.now(), map }; return map;
  }
  return { scan, dirs };
}
