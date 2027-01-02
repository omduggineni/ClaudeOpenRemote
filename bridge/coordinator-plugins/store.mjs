// Coordinator plugin: the plugin STORE. One place that holds plugin packages (bridge/plugin-bundle.mjs) for the coordinator and for every
// device of an account. It only OFFERS packages: it cannot install, enable or update anything anywhere. Each device decides that for itself,
// on the device (bridge/plugins-cli.mjs), pins the exact hash it approved and checks it again before every load.
//
// Where packages come from:
//   directories   `store/` in the bridge folder and CR_STORE_DIR (a folder per package: plugin.json + files; an optional `.signature` file
//                 `{ signer, sig }` signs it). Visible to every account; read-only. This is how a package is deployed with the coordinator.
//   published     a device of the account publishes a package over its link (`store.publish`; bridge/plugins-cli.mjs `publish`). Kept in the
//                 coordinator's SQLite (<dataDir>/store.db), per account, immutable per version (a version cannot be replaced by other bytes),
//                 at most QUOTA_PACKAGES packages / QUOTA_BYTES per account.
//
//   linkOps (a device calls these; identity = its connection):
//     store.list    { id? }              -> { packages: [{ id, version, sha256, description, parts, size, files, signer, signature, at, by, source }] }
//     store.fetch   { sha256 }           -> { sha256, files: { path: base64 }, signer?, sig? }
//     store.publish { files, signer?, sig? } -> { sha256, id, version, existed }   (a signature that does not verify is refused)
//     store.remove  { sha256 }           -> { removed: true }   (published packages only; devices that installed it keep their copy)
//   ops (the PWA calls these, read-only): store.list
import * as B from '../plugin-bundle.mjs';
import { createDirSource, storeDirs } from '../store-dirs.mjs';

const QUOTA_PACKAGES = 200, QUOTA_BYTES = 64 * 1024 * 1024;
const ok = (body) => ({ status: 200, body });
const fail = (status, error) => ({ status, body: { error } });
const SCHEMA = `CREATE TABLE IF NOT EXISTS package (
  account TEXT NOT NULL, sha256 TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL,
  size INTEGER NOT NULL, meta TEXT NOT NULL, files TEXT NOT NULL, signer TEXT, sig TEXT,
  PRIMARY KEY (account, sha256)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS package_id ON package (account, id, version);`;

export default function createStorePlugin({ openDb, tx, log = console.log }) {
  const dirs = storeDirs();
  let db = null, q = null;
  const open = () => {
    if (q) return q;
    db = openDb(SCHEMA);
    q = {
      all: db.prepare('SELECT sha256, id, version, at, by, meta, signer, sig FROM package WHERE account = ? ORDER BY id, at'),
      one: db.prepare('SELECT sha256, files, signer, sig FROM package WHERE account = ? AND sha256 = ?'),
      byVersion: db.prepare('SELECT sha256 FROM package WHERE account = ? AND id = ? AND version = ?'),
      usage: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM package WHERE account = ?'),
      add: db.prepare('INSERT INTO package (account, sha256, id, version, at, by, size, meta, files, signer, sig) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      del: db.prepare('DELETE FROM package WHERE account = ? AND sha256 = ?'),
    };
    return q;
  };

  // ---- the directory sources (bridge/store-dirs.mjs)
  const fromDirs = createDirSource({ dirs, log }).scan;

  const entry = (sha256, meta, env, at, by, source) => ({ ...meta, sha256, signer: env?.signer ? B.fingerprintOf(env.signer) : null, signature: env?.signer ? 'valid' : 'none', at, by, source });
  const listFor = (account, id) => {
    const out = [];
    for (const [sha, x] of fromDirs()) out.push(entry(sha, B.summarize(x.d), x.env, x.at, x.by, 'directory'));
    for (const r of open().all.all(account)) out.push(entry(r.sha256, JSON.parse(r.meta), r.signer ? { signer: r.signer, sig: r.sig } : null, r.at, r.by, 'published'));
    return out.filter((p) => !id || p.id === id).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : B.cmpVersion(b.version, a.version)));
  };

  const list = async (p, { account }) => {
    if (p?.id != null && typeof p.id !== 'string') return fail(400, 'bad id');
    return ok({ packages: listFor(account, p?.id) });
  };

  return {
    name: 'store',
    start() { open(); },
    ops: { 'store.list': list },
    linkOps: {
      'store.list': list,
      'store.fetch': async (p, { account }) => {
        if (typeof p?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) return fail(400, 'bad sha256');
        const x = fromDirs().get(p.sha256);
        if (x) return ok({ sha256: p.sha256, files: x.wire.files, ...(x.env || {}) });
        const r = open().one.get(account, p.sha256); if (!r) return fail(404, 'no such package');
        return ok({ sha256: p.sha256, files: JSON.parse(r.files), ...(r.signer ? { signer: r.signer, sig: r.sig } : {}) });
      },
      'store.publish': async (p, { account, device }) => {
        let d; try { d = B.decodeBundle(p); } catch (e) { return fail(400, e.message); }
        const state = B.signatureState(d.hash, p);
        if (state === 'invalid') return fail(400, 'the signature does not verify');
        const { id, version } = d.manifest, Q = open();
        for (const [sha, x] of fromDirs()) if (x.d.manifest.id === id && x.d.manifest.version === version && sha !== d.hash) return fail(409, `${id} ${version} is already in the store's folders with other contents`);
        const res = tx(db, () => {
          const same = Q.byVersion.get(account, id, version);
          if (same) return same.sha256 === d.hash ? { sha256: d.hash, id, version, existed: true } : { conflict: true };
          const u = Q.usage.get(account);
          if (u.n >= QUOTA_PACKAGES) return { quota: `this account already has ${QUOTA_PACKAGES} packages in the store` };
          if (u.bytes + d.size > QUOTA_BYTES) return { quota: `this account's packages would exceed ${QUOTA_BYTES / 1048576} MB` };
          Q.add.run(account, d.hash, id, version, Date.now(), String(device), d.size, JSON.stringify((({ sha256, ...m }) => m)(B.summarize(d))), JSON.stringify(p.files), state === 'valid' ? p.signer : null, state === 'valid' ? p.sig : null);
          return { sha256: d.hash, id, version, existed: false };
        });
        if (res.conflict) return fail(409, `${id} ${version} is already in the store with other contents: publish a new version`);
        if (res.quota) return fail(413, res.quota);
        return ok(res);
      },
      'store.remove': async (p, { account }) => {
        if (typeof p?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) return fail(400, 'bad sha256');
        if (fromDirs().has(p.sha256)) return fail(403, 'this package comes from a store folder; remove it there');
        const r = open().del.run(account, p.sha256); return r.changes ? ok({ removed: true }) : fail(404, 'no such package');
      },
    },
  };
}
