// Consistent SQLite backup, verification and restore for the persistent service data directory.
// Reuses node:sqlite's online backup API (the SQLite backup capability already shipped with the
// runtime every store module uses). Each database is copied page-by-page from one read snapshot
// while its WAL writer keeps running, converted to a single self-contained file, integrity checked and
// fingerprinted (file SHA-256, schema version, application id, per-table row counts and a logical
// digest). A restore never overwrites: it stages into a sibling directory, re-verifies every
// fingerprint, writes the restore record and fenced-source generation, and promotes with one rename.
import { backup, DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DATABASE_FILES, presentDatabases, RecoveryError, WRITER_FILE, fail, fsyncPath, readWriter, writeDurable } from './fence.mjs';

export { DATABASE_FILES, OPTIONAL_DATABASE_FILES, presentDatabases, createWriterGate, RecoveryError, assertWriter, claimWriter, releaseWriter, fenceWriter, readWriter } from './fence.mjs';
export { openFencedStore } from './sqlite.mjs';
export const MANIFEST = 'manifest.json';
export const RESTORE_RECORD = 'restored.json';
const FORMAT = 'peperun-sqlite-backup/1';
const NAME = /^[a-z][a-z0-9-]{0,31}$/;

const sha256File = path => 'sha256:' + createHash('sha256').update(readFileSync(path)).digest('hex');
const cell = v => v instanceof Uint8Array ? { blob: Buffer.from(v).toString('hex') } : typeof v === 'bigint' ? { int: String(v) } : v;

/** Fingerprints one closed SQLite file: integrity, schema identity, row counts and an order-independent logical digest. */
export function fingerprint(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check);
    if (integrity.length !== 1 || integrity[0] !== 'ok') fail('INTEGRITY_FAILED');
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    const rows = {}, digest = createHash('sha256');
    for (const t of tables) {
      const q = '"' + t.replaceAll('"', '""') + '"';
      const width = db.prepare(`PRAGMA table_info(${q})`).all().length;
      const order = Array.from({ length: width }, (_, i) => i + 1).join(',');
      let n = 0;
      digest.update('table:' + t + '\n');
      for (const row of db.prepare(`SELECT * FROM ${q} ORDER BY ${order}`).iterate()) {
        digest.update(JSON.stringify(Object.values(row).map(cell)) + '\n'); n++;
      }
      rows[t] = n;
    }
    const schema = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").all();
    return {
      userVersion: db.prepare('PRAGMA user_version').get().user_version,
      applicationId: db.prepare('PRAGMA application_id').get().application_id,
      schemaDigest: 'sha256:' + createHash('sha256').update(JSON.stringify(schema)).digest('hex'),
      rows, logicalDigest: 'sha256:' + digest.digest('hex'),
    };
  } finally { db.close(); }
}

/** Online, page-consistent copy of one live WAL database into `dest` (single file, DELETE journal mode). */
export async function snapshotDatabase(source, dest, { clock = Date.now } = {}) {
  if (!existsSync(source)) fail('MISSING_DATABASE');
  const live = new DatabaseSync(source, { readOnly: true });
  let capturedAt;
  try {
    live.exec('PRAGMA busy_timeout=5000');
    // A maximal rate copies every page in one step from one read transaction: a single point in this DB's commit order.
    await backup(live, dest, { rate: 0x7fffffff });
    capturedAt = clock();
  } finally { live.close(); }
  const copy = new DatabaseSync(dest);
  try { copy.exec('PRAGMA journal_mode=DELETE'); } finally { copy.close(); }
  fsyncPath(dest);
  return { capturedAt, ...fingerprint(dest), bytes: statSync(dest).size, sha256: sha256File(dest) };
}

/**
 * Backs up the listed databases of `dataDir` into a new directory under `backupRoot`.
 * Online mode records each database's own capture time; after `fenceWriter` the set is one quiesced point.
 * `backupRoot` must be outside the repository and the site tree; backups are never part of the source bundle.
 */
export async function createBackup({ dataDir, backupRoot, databases, id, clock = Date.now, hooks = {} } = {}) {
  dataDir = resolve(dataDir); backupRoot = resolve(backupRoot);
  const inventory = presentDatabases(dataDir);
  databases ??= inventory;
  if (!databases.length || databases.some(n => !NAME.test(n)) || new Set(databases).size !== databases.length) fail('INVALID_DATABASES');
  // Explicit partial backups are useful for independent signer journals. A main assembly backup
  // listing the historical six must not silently omit a configured portable evidence journal.
  if (DATABASE_FILES.every(n => databases.includes(n)) && inventory.some(n => !databases.includes(n))) fail('INCOMPLETE_ASSEMBLY_BACKUP');
  databases = [...databases];
  id ??= 'backup-' + new Date(clock()).toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex');
  if (!/^[A-Za-z0-9-]{1,96}$/.test(id)) fail('INVALID_BACKUP_ID');
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const final = join(backupRoot, id), staging = final + '.partial';
  if (existsSync(final) || existsSync(staging)) fail('BACKUP_EXISTS');
  mkdirSync(staging, { mode: 0o700 });
  try {
    const startedAt = clock();
    const writer = readWriter(dataDir);
    const files = {};
    for (const name of databases) {
      files[name] = await snapshotDatabase(join(dataDir, name + '.sqlite'), join(staging, name + '.sqlite'), { clock });
      await hooks.afterDatabase?.(name);
    }
    const after = readWriter(dataDir);
    if (after.generation !== writer.generation || after.state !== writer.state || after.holder !== writer.holder ||
        JSON.stringify(presentDatabases(dataDir)) !== JSON.stringify(inventory)) fail('BACKUP_SOURCE_CHANGED');
    const captures = Object.values(files).map(f => f.capturedAt);
    const manifest = { format: FORMAT, id, startedAt, completedAt: clock(), earliestCapture: Math.min(...captures),
      latestCapture: Math.max(...captures), mode: writer.state === 'fenced' ? 'fenced' : 'online',
      source: { dataDir: basename(dataDir), writer: { generation: writer.generation, state: writer.state } }, files };
    writeDurable(join(staging, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
    renameSync(staging, final);
    fsyncPath(backupRoot);
    return { path: final, manifest };
  } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
}

/** Rechecks every file of a backup against its manifest. Throws on a missing, extra, altered or corrupt file. */
export function verifyBackup(path) {
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(path, MANIFEST), 'utf8')); } catch { fail('MANIFEST_UNREADABLE'); }
  if (manifest?.format !== FORMAT || !manifest.files || typeof manifest.files !== 'object') fail('MANIFEST_INVALID');
  if (!Object.keys(manifest.files).length || Object.keys(manifest.files).some(n => !NAME.test(n))) fail('MANIFEST_INVALID');
  const present = readdirSync(path).filter(f => f !== MANIFEST).sort();
  const expected = Object.keys(manifest.files).map(n => n + '.sqlite').sort();
  if (JSON.stringify(present) !== JSON.stringify(expected)) fail('BACKUP_FILESET_MISMATCH');
  for (const [name, want] of Object.entries(manifest.files)) checkFile(join(path, name + '.sqlite'), want);
  return manifest;
}
function checkFile(file, want) {
  if (sha256File(file) !== want.sha256) fail('BACKUP_HASH_MISMATCH');
  const got = fingerprint(file);
  for (const key of ['userVersion', 'applicationId', 'schemaDigest', 'logicalDigest']) if (got[key] !== want[key]) fail('BACKUP_FINGERPRINT_MISMATCH');
  if (JSON.stringify(got.rows) !== JSON.stringify(want.rows)) fail('BACKUP_FINGERPRINT_MISMATCH');
}

/**
 * Restores a verified backup into a NEW durable directory `targetDir` (never over an existing one).
 * `fencedGeneration` is the generation recorded by `fenceWriter` on the old directory (or by the out-of-band
 * fence when that host is lost); the restored directory's next writer generation is strictly above it.
 */
export function restoreBackup({ backupPath, targetDir, sourceDir, fencedGeneration, clock = Date.now, hooks = {} } = {}) {
  targetDir = resolve(targetDir);
  if (sourceDir !== undefined) {
    const source = readWriter(resolve(sourceDir));
    if (source.state !== 'fenced') fail('SOURCE_NOT_FENCED');
    if (fencedGeneration !== undefined && fencedGeneration !== source.generation) fail('FENCE_GENERATION_MISMATCH');
    fencedGeneration ??= source.generation;
    if (resolve(sourceDir) === targetDir) fail('RESTORE_TARGET_IS_SOURCE');
  }
  if (!Number.isSafeInteger(fencedGeneration) || fencedGeneration < 1) fail('FENCE_REQUIRED');
  if (existsSync(targetDir)) fail('RESTORE_TARGET_EXISTS');
  const startedAt = clock();
  const manifest = verifyBackup(backupPath);
  if (fencedGeneration < manifest.source.writer.generation) fail('FENCE_GENERATION_MISMATCH');
  mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 });
  const staging = join(dirname(targetDir), '.' + basename(targetDir) + '.restoring-' + randomBytes(4).toString('hex'));
  mkdirSync(staging, { mode: 0o700 });
  try {
    for (const [name, want] of Object.entries(manifest.files)) {
      const file = join(staging, name + '.sqlite');
      copyFileSync(join(backupPath, name + '.sqlite'), file);
      fsyncPath(file);
      checkFile(file, want);
      hooks.afterFile?.(name);
    }
    const record = { backup: manifest.id, manifestSha256: sha256File(join(backupPath, MANIFEST)), restoredAt: clock(), startedAt,
      fencedGeneration, earliestCapture: manifest.earliestCapture, files: Object.keys(manifest.files) };
    writeDurable(join(staging, RESTORE_RECORD), JSON.stringify(record, null, 2) + '\n');
    // The restored directory is unclaimed but already past the fenced generation: claimWriter yields fencedGeneration+1.
    writeDurable(join(staging, WRITER_FILE), JSON.stringify({ generation: fencedGeneration, state: 'restored', holder: null,
      restoredFrom: manifest.id }, null, 2) + '\n');
    hooks.beforePromote?.();
    renameSync(staging, targetDir);
    fsyncPath(dirname(targetDir));
    return { path: targetDir, record, manifest };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (error instanceof RecoveryError) throw error;
    throw Object.assign(new RecoveryError('RESTORE_FAILED'), { cause: error });
  }
}

/** Reads a restored directory's record and proves every database still matches the backup it came from. */
export function verifyRestored(dir, backupPath) {
  let record;
  try { record = JSON.parse(readFileSync(join(dir, RESTORE_RECORD), 'utf8')); } catch { fail('NOT_RESTORED'); }
  const manifest = verifyBackup(backupPath);
  if (record.backup !== manifest.id || record.manifestSha256 !== sha256File(join(backupPath, MANIFEST))) fail('RESTORE_RECORD_MISMATCH');
  const names = Object.keys(manifest.files).sort();
  if (JSON.stringify(record.files?.slice().sort()) !== JSON.stringify(names) ||
      JSON.stringify(readdirSync(dir).filter(n => n.endsWith('.sqlite')).sort()) !== JSON.stringify(names.map(n => n + '.sqlite').sort())) {
    fail('RESTORE_FILESET_MISMATCH');
  }
  for (const [name, want] of Object.entries(manifest.files)) {
    const got = fingerprint(join(dir, name + '.sqlite'));
    for (const key of ['userVersion', 'applicationId', 'schemaDigest', 'logicalDigest']) {
      if (got[key] !== want[key]) fail('RESTORE_FINGERPRINT_MISMATCH');
    }
  }
  return record;
}

/** Deletes backups beyond the retention policy, newest first kept. Never deletes the last verified backup. */
export function pruneBackups(backupRoot, { keepLast, keepDays, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(keepLast) || keepLast < 1 || !Number.isSafeInteger(keepDays) || keepDays < 1) fail('INVALID_RETENTION');
  const all = readdirSync(backupRoot).filter(n => !n.endsWith('.partial') && existsSync(join(backupRoot, n, MANIFEST)))
    .map(n => ({ n, m: JSON.parse(readFileSync(join(backupRoot, n, MANIFEST), 'utf8')) }))
    .sort((a, b) => b.m.completedAt - a.m.completedAt);
  const removed = [];
  all.forEach(({ n, m }, i) => {
    if (i >= keepLast && now - m.completedAt > keepDays * 86400000) { rmSync(join(backupRoot, n), { recursive: true }); removed.push(n); }
  });
  return { kept: all.length - removed.length, removed };
}
