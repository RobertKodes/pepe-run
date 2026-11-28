// SQLite persistence for the indexer: schema migrations, transactions and the pinned deployment.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export class IndexerDbError extends Error {
  constructor(code, message = code) { super(message); this.code = code; this.name = 'IndexerDbError'; }
}
const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
export const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter(f => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
export const SCHEMA_VERSION = MIGRATIONS.length;

export function openIndexerDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > SCHEMA_VERSION) { db.close(); throw new IndexerDbError('SCHEMA_TOO_NEW', `database schema ${current} > ${SCHEMA_VERSION}`); }
  for (let v = current; v < SCHEMA_VERSION; v++) {
    const sql = readFileSync(MIGRATIONS_DIR + MIGRATIONS[v], 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try { db.exec(sql); db.exec(`PRAGMA user_version=${v + 1}`); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); db.close(); throw e; }
  }
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}
