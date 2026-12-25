// The coordinator's own credentials in OIDC mode: opaque random tokens, issued after a tsidp login and handed to the PWA (kind `user`) or
// to a device (kind `device`). Only their SHA-256 is stored (in a mode-0600 file), so the file alone cannot be used to log in. A credential
// belongs to one `owner` (the tsidp `sub`, i.e. the Tailscale account) and expires; nothing here ever consults the static tokens.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

export function createCredentials({ file = null, now = () => Date.now() } = {}) {
  let recs = {}; // sha256(token) -> { kind, owner, label, exp, nid?, node?, made }
  if (file) { try { recs = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { recs = {}; } }
  let timer = null;
  const persist = () => {
    if (!file || timer) return;
    timer = setTimeout(() => {
      timer = null;
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(recs), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); } catch (e) { console.error(`credentials: cannot write ${file}: ${e.message}`); }
    }, 100); timer.unref?.();
  };
  const prune = () => { let n = 0; for (const [h, r] of Object.entries(recs)) if (r.exp <= now()) { delete recs[h]; n++; } if (n) persist(); };
  prune();

  return {
    // -> the new token (shown once). A device that logs in again replaces its previous credential (same owner + same node).
    issue({ kind, owner, label = '', ttlMs, nid = null, node = '' }) {
      prune();
      if (kind === 'device' && nid) for (const [h, r] of Object.entries(recs)) if (r.kind === 'device' && r.owner === owner && r.nid === nid) delete recs[h];
      const token = 'cr' + (kind === 'device' ? 'd' : 'u') + '_' + crypto.randomBytes(32).toString('base64url');
      recs[sha(token)] = { kind, owner, label, exp: now() + ttlMs, nid, node, made: now() }; persist();
      return { token, exp: now() + ttlMs };
    },
    // -> the credential record (without the hash) or null
    lookup(token, kind) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
      const r = recs[sha(token)];
      if (!r || r.exp <= now() || (kind && r.kind !== kind)) return null;
      return r;
    },
    revoke(token) { if (delete recs[sha(token)]) persist(); },
    get size() { return Object.keys(recs).length; },
  };
}
