// Coordinator plugin: stores each device's encrypted secret vault (the secrets plugin on the device, plugins/secrets.mjs).
// The coordinator only ever holds CIPHERTEXT: the key stays on the device (~/.claude-remote/vault.key), so neither half alone can read
// a secret. One blob per (account, device), identified by the connection, never by params: a device can only reach its own.
//   vault.get  -> { blob, rev }   blob: the opaque string the device stored, or null when there is none yet
//   vault.put  { blob }           replace it (null: delete it). The previous version is kept once as `.prev` (a device that lost its key, or
//                                 overwrote its vault by mistake, can be helped by hand; nothing deletes it).
// Files: <dataDir>/vault/<sha256(account)[:16]>-<device>.json, mode 0600.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_BLOB = 8 * 1024 * 1024;
const ok = (body) => ({ status: 200, body });

export default function createVaultPlugin({ dataDir, log }) {
  const dir = path.join(dataDir, 'vault');
  const fileOf = ({ account, device }) => path.join(dir, `${crypto.createHash('sha256').update(String(account)).digest('hex').slice(0, 16)}-${String(device).replace(/[^a-z0-9._-]/g, '_')}.json`);
  const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') log(`vault: cannot read ${f}: ${e.message}`); return null; } };
  return {
    name: 'vault',
    start() { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); },
    linkOps: {
      'vault.get': async (p, who) => { const e = read(fileOf(who)); return ok({ blob: typeof e?.blob === 'string' ? e.blob : null, rev: e?.rev || 0 }); },
      'vault.put': async (p, who) => {
        if (p.blob !== null && (typeof p.blob !== 'string' || !p.blob || p.blob.length > MAX_BLOB)) return { status: 400, body: { error: 'bad blob' } };
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const f = fileOf(who), old = read(f), rev = (old?.rev || 0) + 1;
        if (old) { try { fs.copyFileSync(f, f + '.prev'); fs.chmodSync(f + '.prev', 0o600); } catch (e) { log(`vault: cannot keep the previous version: ${e.message}`); } }
        if (p.blob === null) fs.rmSync(f, { force: true });
        else { const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify({ rev, at: Date.now(), blob: p.blob }), { mode: 0o600 }); fs.renameSync(tmp, f); }
        return ok({ ok: true, rev });
      },
    },
  };
}
