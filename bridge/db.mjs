// The coordinator's SQLite access, shared by everything that keeps data there (history.mjs, coordinator plugins): node:sqlite's own API
// (DatabaseSync: prepare / exec / run / get / all), opened the one way: file created private (0600; SQLite gives -wal / -shm the same mode),
// WAL, and the caller's schema applied.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(file, schema = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000;${schema ? '\n' + schema : ''}`);
  return db;
}
// Runs fn() in one transaction (rolled back if it throws).
export function tx(db, fn) { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; } }
