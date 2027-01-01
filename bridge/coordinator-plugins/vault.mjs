// Coordinator plugin: stores each device's encrypted secret vault (the secrets plugin on the device, plugins/secrets.mjs).
// The coordinator only ever holds CIPHERTEXT: the key stays on the device (~/.claude-remote/vault.key), so neither half alone can read
// a secret. One vault per (account, device), identified by the connection, never by params: a device can only reach its own.
//   vault.get  -> { blob, rev }   blob: the opaque string the device stored, or null when there is none yet
//   vault.put  { blob }           store a new version (null: delete it). The last KEEP versions stay in the table, so a device that lost its
//                                 key, or overwrote its vault by mistake, can be helped by hand (nothing in the bridge reads old versions).
// Storage: the coordinator's SQLite (<dataDir>/vault.db, see ../db.mjs), table vault_version(account, device, rev, at, blob).
const MAX_BLOB = 8 * 1024 * 1024;
const KEEP = 5;
const ok = (body) => ({ status: 200, body });
const SCHEMA = `CREATE TABLE IF NOT EXISTS vault_version (
  account TEXT NOT NULL, device TEXT NOT NULL, rev INTEGER NOT NULL, at INTEGER NOT NULL, blob TEXT,
  PRIMARY KEY (account, device, rev)) WITHOUT ROWID;`;

export default function createVaultPlugin({ openDb, tx }) {
  let db = null, q = null;
  const open = () => {
    if (q) return q;
    db = openDb(SCHEMA);
    q = { latest: db.prepare('SELECT rev, blob FROM vault_version WHERE account = ? AND device = ? ORDER BY rev DESC LIMIT 1'),
      add: db.prepare('INSERT INTO vault_version (account, device, rev, at, blob) VALUES (?, ?, ?, ?, ?)'),
      trim: db.prepare('DELETE FROM vault_version WHERE account = ? AND device = ? AND rev <= ?') };
    return q;
  };
  return {
    name: 'vault',
    start() { open(); },
    linkOps: {
      'vault.get': async (p, { account, device }) => { const r = open().latest.get(account, device); return ok({ blob: r?.blob ?? null, rev: r?.rev || 0 }); },
      'vault.put': async (p, { account, device }) => {
        if (p.blob !== null && (typeof p.blob !== 'string' || !p.blob || p.blob.length > MAX_BLOB)) return { status: 400, body: { error: 'bad blob' } };
        const Q = open();
        return ok(tx(db, () => { const rev = (Q.latest.get(account, device)?.rev || 0) + 1; Q.add.run(account, device, rev, Date.now(), p.blob); Q.trim.run(account, device, rev - KEEP); return { ok: true, rev }; }));
      },
    },
  };
}
