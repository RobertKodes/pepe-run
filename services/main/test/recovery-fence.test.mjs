// Writer-generation fence wired into the assembly boundary, plus complete-inventory backup/restore.
// Fixture evidence only: local SQLite files and a stub composition; no fork, no live chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBackup, verifyBackup, restoreBackup, verifyRestored, fenceWriter, claimWriter, createWriterGate,
  presentDatabases, DATABASE_FILES } from '../../../backend/store/recovery/index.mjs';
import { startRecoveredService } from '../recovery/index.mjs';
import { createApplication } from '../application.mjs';

const scratch = join(process.cwd(), 'test', 'scratch');
mkdirSync(scratch, { recursive: true });
const directories = [];
// Suite cleanup runs after the per-test handle/service close hooks (node:test after hooks are FIFO).
test.after(() => { for (const d of directories) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(scratch, 'pepe-fence-')); directories.push(d); return d; };
let now = 1_800_000_000_000; const clock = () => (now += 7);
function seed(dir, names) {
  for (const n of names) {
    const db = new DatabaseSync(join(dir, n + '.sqlite'));
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS ev(k TEXT PRIMARY KEY, v TEXT)");
    db.prepare('INSERT OR REPLACE INTO ev VALUES (?,?)').run('acked', n);
    db.close();
  }
}
const read = (dir, n) => { const db = new DatabaseSync(join(dir, n + '.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT k,v FROM ev ORDER BY k').all().map(r => ({ ...r })); } finally { db.close(); } };

test('inventory includes portable-inputs only when the assembly opened it', t => {
  const d = tmp(t);
  assert.deepEqual(presentDatabases(d), DATABASE_FILES);
  seed(d, ['portable-inputs']);
  assert.deepEqual(presentDatabases(d), [...DATABASE_FILES, 'portable-inputs']);
});

test('open stale writer is refused at write/send boundaries, pending callbacks included, then a complete restore', async t => {
  const src = tmp(t), root = tmp(t), dst = join(tmp(t), 'restored');
  seed(src, [...DATABASE_FILES, 'portable-inputs']);
  const token = claimWriter(src, 'main-a', { clock });
  const gate = createWriterGate(token);
  const open = new DatabaseSync(join(src, 'settlement.sqlite')); // handle stays open across the fence
  t.after(() => open.close());
  const sends = [];
  const boundary = async (label, fn) => { gate.assert(); await Promise.resolve(); gate.assert(); sends.push(label); return fn(); };
  await boundary('tx-1', () => open.prepare('INSERT INTO ev VALUES (?,?)').run('tx-1', 'acked'));
  let release; const late = new Promise(r => { release = r; });
  const pendingAck = late.then(() => boundary('late-ack', () => open.prepare('INSERT INTO ev VALUES (?,?)').run('late', 'x')));
  fenceWriter(src, { reason: 'drill', by: 'operator', clock });
  assert.equal(gate.check(), false);
  release();
  await assert.rejects(pendingAck, { code: 'FENCED' });
  await assert.rejects(boundary('late-send', () => {}), { code: 'FENCED' });
  assert.deepEqual(sends, ['tx-1']);
  const backup = await createBackup({ dataDir: src, backupRoot: root, clock });
  assert.ok(backup.manifest.files['portable-inputs']);
  assert.equal(backup.manifest.mode, 'fenced');
  verifyBackup(backup.path);
  restoreBackup({ backupPath: backup.path, targetDir: dst, sourceDir: src, clock });
  verifyRestored(dst, backup.path);
  for (const n of [...DATABASE_FILES, 'portable-inputs']) assert.ok(existsSync(join(dst, n + '.sqlite')), n);
  assert.deepEqual(read(dst, 'settlement'), [{ k: 'acked', v: 'settlement' }, { k: 'tx-1', v: 'acked' }]);
  assert.deepEqual(read(dst, 'portable-inputs'), [{ k: 'acked', v: 'portable-inputs' }]);
  assert.throws(() => claimWriter(src, 'main-a'), { code: 'FENCED' });
});

test('recovered service hands its writer token to the composition and stays closed for purchases', async t => {
  const src = tmp(t), root = tmp(t), dst = join(tmp(t), 'restored');
  seed(src, DATABASE_FILES);
  fenceWriter(src, { reason: 'drill', by: 'operator', clock });
  const backup = await createBackup({ dataDir: src, backupRoot: root, clock });
  restoreBackup({ backupPath: backup.path, targetDir: dst, sourceDir: src, clock });
  let seen;
  const createApplicationImpl = async (config, options) => {
    assert.equal(options.recoveryHold, true);
    seen = createWriterGate(options.writerToken);
    return { api: { async handle() { return { status: 200, body: JSON.stringify({ paidReady: false }) }; }, health: async () => ({ paidReady: false }), close() {} },
      start() {}, async close() {} };
  };
  const svc = await startRecoveredService({ dataDir: dst, backupPath: backup.path, holder: 'main-r1', publicRoot: root,
    providers: ['a', 'b'].map(name => ({ name, finalized: async () => ({ number: 10, hash: '0x' + '1'.repeat(64), timestamp: 100 }), blockHash: async () => null })), cursor: null, nowSeconds: 100,
    createApplicationImpl, options: { recoveryHold: false, writerToken: null }, guardIntervalMs: 3_600_000, schedule: false });
  t.after(() => svc.close());
  assert.equal(svc.health.paidReady, false);
  assert.equal(seen.check(), true);
  fenceWriter(dst, { reason: 'second drill', by: 'operator', clock });
  assert.equal(seen.check(), false, 'fence refuses immediately, not at the polling interval');
});

test('unconfigured assembly keeps purchases closed and accepts the writerToken option', async () => {
  const app = await createApplication({}, { writerToken: null });
  assert.ok(app.missing.length > 0);
  await app.close();
});
