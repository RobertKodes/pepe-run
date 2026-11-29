import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claimWriter, releaseWriter, createWriterGate, fenceWriter, openFencedStore,
  DATABASE_FILES, createBackup, restoreBackup, verifyRestored } from '../../backend/store/recovery/index.mjs';

const directories = [];
test.after(() => { for (const dir of directories) rmSync(dir, { recursive: true, force: true }); });
function directory() {
  const scratch = join(process.cwd(), 'test/scratch');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'restore-boundary-'));
  directories.push(dir);
  return dir;
}
function store(dir, name = 'store') {
  const db = new DatabaseSync(join(dir, name + '.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE evidence(id INTEGER PRIMARY KEY, value TEXT)');
  return db;
}

test('connection guards cover cached statements, lazy steps, pending callbacks, and rollback without leaking to other connections', async t => {
  const dir = directory(t), other = directory(t);
  const gate = createWriterGate(claimWriter(dir, 'boundary'));
  const original = { exec: DatabaseSync.prototype.exec, prepare: DatabaseSync.prototype.prepare };
  const db = openFencedStore(gate, () => store(dir));
  const unrelated = store(other);
  t.after(() => { db.close(); unrelated.close(); });
  assert.equal(DatabaseSync.prototype.exec, original.exec);
  assert.equal(DatabaseSync.prototype.prepare, original.prepare);
  const insert = db.prepare('INSERT INTO evidence VALUES (?,?)');
  insert.run(1, 'acknowledged');
  const returning = db.prepare('INSERT INTO evidence VALUES (?,?) RETURNING id');
  const iterator = returning.iterate(2, 'late');
  const pending = Promise.withResolvers();
  const late = pending.promise.then(() => insert.run(3, 'late callback'));
  db.exec('BEGIN IMMEDIATE');
  insert.run(4, 'uncommitted');
  fenceWriter(dir, { reason: 'test', by: 'operator' });
  assert.throws(() => insert.run(5, 'late run'), { code: 'FENCED' });
  assert.throws(() => returning.get(6, 'late get'), { code: 'FENCED' });
  assert.throws(() => returning.all(7, 'late all'), { code: 'FENCED' });
  assert.throws(() => iterator.next(), { code: 'FENCED' });
  iterator.return();
  assert.throws(() => db.exec('COMMIT'), { code: 'FENCED' });
  assert.doesNotThrow(() => db.exec('ROLLBACK'));
  pending.resolve();
  await assert.rejects(late, { code: 'FENCED' });
  unrelated.exec("INSERT INTO evidence VALUES (1,'unaffected')");
  const reader = new DatabaseSync(join(dir, 'store.sqlite'), { readOnly: true });
  try { assert.deepEqual(reader.prepare('SELECT value FROM evidence').all().map(r => r.value), ['acknowledged']); }
  finally { reader.close(); }
});

test('failed construction restores the SQLite prototype and close cannot release a newer generation', t => {
  const dir = directory(t), token = claimWriter(dir, 'writer'), gate = createWriterGate(token);
  const exec = DatabaseSync.prototype.exec;
  assert.throws(() => openFencedStore(gate, () => { throw new Error('construction failed'); }), /construction failed/);
  let partial;
  assert.throws(() => openFencedStore(gate, () => { partial = store(dir); throw new Error('after open'); }), /after open/);
  assert.equal(partial.isOpen, false, 'failed construction closes its partial connection');
  assert.equal(DatabaseSync.prototype.exec, exec);
  assert.equal(releaseWriter(token), true);
  const next = claimWriter(dir, 'next-writer');
  assert.equal(next.generation, token.generation + 1);
  assert.equal(releaseWriter(token), false);
  assert.throws(gate.assert, { code: 'FENCED' });
  assert.equal(createWriterGate(next).check(), true);
});

test('complete backups refuse omitted optional data and an inventory/generation change during capture', async t => {
  const dir = directory(t), backups = directory(t);
  for (const name of [...DATABASE_FILES, 'portable-inputs']) store(dir, name).close();
  claimWriter(dir, 'primary');
  await assert.rejects(createBackup({ dataDir: dir, backupRoot: backups, databases: DATABASE_FILES }), { code: 'INCOMPLETE_ASSEMBLY_BACKUP' });
  await assert.rejects(createBackup({ dataDir: dir, backupRoot: backups, hooks: {
    afterDatabase(name) { if (name === 'store') fenceWriter(dir, { reason: 'during capture', by: 'operator' }); },
  } }), { code: 'BACKUP_SOURCE_CHANGED' });
  const backup = await createBackup({ dataDir: dir, backupRoot: backups });
  const target = join(directory(t), 'restored');
  assert.throws(() => restoreBackup({ backupPath: backup.path, targetDir: target, sourceDir: dir, fencedGeneration: 99 }),
    { code: 'FENCE_GENERATION_MISMATCH' });
  restoreBackup({ backupPath: backup.path, targetDir: target, sourceDir: dir });
  verifyRestored(target, backup.path);
  const changed = new DatabaseSync(join(target, 'portable-inputs.sqlite'));
  changed.exec("INSERT INTO evidence VALUES (1,'unbacked write')"); changed.close();
  assert.throws(() => verifyRestored(target, backup.path), { code: 'RESTORE_FINGERPRINT_MISMATCH' });
  unlinkSync(join(target, 'portable-inputs.sqlite'));
  assert.throws(() => verifyRestored(target, backup.path), { code: 'RESTORE_FILESET_MISMATCH' });
});
