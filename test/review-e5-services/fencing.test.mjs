// E5 service review: adversarial regression tests against the shipped writer fence, SQLite guards, complete backup and
// restore (backend/store/recovery/**). FIXTURE evidence: local files only. Each SR-* test passes while the
// finding REPRODUCES on the reviewed source; a CTRL-* test passes while the defence holds. A fix flips the
// SR test red so docs/review/e5-services/report.json must be re-reviewed rather than silently going stale.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DATABASE_FILES, assertWriter, claimWriter, createBackup, createWriterGate, fenceWriter, openFencedStore,
  pruneBackups, readWriter, restoreBackup, verifyBackup,
} from '../../backend/store/recovery/index.mjs';
import { ScoreReservationStore } from '../../backend/store/index.mjs';
import { ROOT, cleanup, countRows, makeDb, scratch } from './lib.mjs';

// A store constructor that touches its connection during construction (as the shipped stores do), so it enrols.
const eager = file => () => { const c = new DatabaseSync(file); c.exec('SELECT 1'); return c; };

const root = scratch('fencing');
let n = 0;
const fresh = (label) => { const d = join(root, label + '-' + (++n)); mkdirSync(d); return d; };
const assembly = (dir, rows = 1, extra = []) => { for (const name of [...DATABASE_FILES, ...extra]) makeDb(join(dir, name + '.sqlite'), rows); };
const measurements = {};
test.after(() => {
  mkdirSync(join(ROOT, 'test', 'scratch', 'review-e5-services'), { recursive: true });
  writeFileSync(join(ROOT, 'test', 'scratch', 'review-e5-services', 'measurements.json'), JSON.stringify(measurements, null, 2) + '\n');
  cleanup(root);
});

test('SR-01: deleting writer.json after a fence revives the directory and the stale holder token', () => {
  const dir = fresh('revive');
  assembly(dir);
  const stale = claimWriter(dir, 'main-a');
  fenceWriter(dir, { reason: 'primary failed', by: 'operator' });
  assert.throws(() => assertWriter(stale), { code: 'FENCED' });
  assert.throws(() => claimWriter(dir, 'main-a'), { code: 'FENCED' });
  rmSync(join(dir, 'writer.json'));                      // generation is not anchored anywhere else
  const revived = claimWriter(dir, 'main-a');
  assert.equal(revived.generation, stale.generation, 'generation restarts at 1');
  assert.equal(assertWriter(stale), true, 'the fenced token is accepted again');
});

test('SR-02: a stale writer.lock (crash inside the lock) blocks claim AND fence with no stale-lock recovery', () => {
  const dir = fresh('lock');
  assembly(dir);
  claimWriter(dir, 'main-a');
  writeFileSync(join(dir, 'writer.lock'), '');           // what a kill between open(wx) and rm leaves behind
  assert.throws(() => fenceWriter(dir, { reason: 'incident', by: 'operator' }), { code: 'WRITER_LOCKED' });
  assert.throws(() => claimWriter(dir, 'main-b'), { code: 'WRITER_LOCKED' });
  assert.equal(readWriter(dir).state, 'active', 'the directory cannot be fenced until a human removes the lock');
});

test('SR-03: an unclean crash leaves an active random holder; the only exit is fence + restore, which holds purchases forever', async () => {
  const dir = fresh('crash');
  assembly(dir);
  claimWriter(dir, 'main:' + randomUUID());               // services/main/application.mjs claims a random holder
  assert.throws(() => claimWriter(dir, 'main:' + randomUUID()), { code: 'WRITER_ACTIVE' }, 'ordinary restart refused');
  const fence = fenceWriter(dir, { reason: 'crashed', by: 'operator' });
  assert.throws(() => claimWriter(dir, 'main:' + randomUUID()), { code: 'FENCED' }, 'a fence can never be undone');
  const backups = join(root, 'crash-backups');
  const { path } = await createBackup({ dataDir: dir, backupRoot: backups });
  const target = join(root, 'crash-restored-' + n);
  restoreBackup({ backupPath: path, targetDir: target, sourceDir: dir });
  assert.equal(typeof readWriter(target).restoredFrom, 'string', 'restored marker that sets recoveryHold permanently');
  assert.ok(fence.generation >= 2);
});

test('SR-04: lost-host restore trusts the operator generation; the unfenced source and the restored copy both accept writes', async () => {
  const dir = fresh('split');
  assembly(dir, 3);
  const oldWriter = claimWriter(dir, 'main-old');
  const { path } = await createBackup({ dataDir: dir, backupRoot: join(root, 'split-backups') });
  const target = join(root, 'split-restored-' + n);
  restoreBackup({ backupPath: path, targetDir: target, fencedGeneration: oldWriter.generation });   // no sourceDir: "host lost"
  const newWriter = claimWriter(target, 'main-new');
  assert.equal(newWriter.generation, oldWriter.generation + 1);
  assert.equal(assertWriter(oldWriter), true, 'old host still passes its own fence');
  assert.equal(assertWriter(newWriter), true, 'new host passes too: two active writers');
  const a = openFencedStore(createWriterGate(oldWriter), eager(join(dir, 'store.sqlite')));
  const b = openFencedStore(createWriterGate(newWriter), eager(join(target, 'store.sqlite')));
  try {
    a.prepare("INSERT INTO t(v) VALUES ('old-host')").run();
    b.prepare("INSERT INTO t(v) VALUES ('new-host')").run();
  } finally { a.close(); b.close(); }
  assert.equal(countRows(join(dir, 'store.sqlite')), 4);
  assert.equal(countRows(join(target, 'store.sqlite')), 4, 'divergent histories, nothing detects it');
});

test('SR-05: a signer journal restored without fencing its source forks sign-once: two conflicting digests reserved', async () => {
  const dir = fresh('signer');
  const DOMAIN = '0x' + '11'.repeat(32);
  const opts = { role: 'score-authority', domainSeparator: DOMAIN };
  const j1 = new ScoreReservationStore(join(dir, 'authority.sqlite'), opts);
  let j2;
  try {
    const s1 = '0x' + 'a1'.repeat(32), s2 = '0x' + 'b2'.repeat(32);
    j1.claimScore({ domainSeparator: DOMAIN, sessionId: s1, digest: '0x' + '01'.repeat(32), terminalRoot: '0x' + '01'.repeat(32) });
    const { path } = await createBackup({ dataDir: dir, backupRoot: join(root, 'signer-backups'), databases: ['authority'] });
    const restored = restoreBackup({ backupPath: path, targetDir: join(root, 'signer-restored-' + n), fencedGeneration: 1 });
    j2 = new ScoreReservationStore(join(restored.path, 'authority.sqlite'), opts);
    assert.throws(() => j2.claimScore({ domainSeparator: DOMAIN, sessionId: s1, digest: '0x' + '02'.repeat(32), terminalRoot: '0x' + '02'.repeat(32) }),
      { code: 'SCORE_CONFLICT' }, 'CTRL: reservations made before the backup survive');
    j1.claimScore({ domainSeparator: DOMAIN, sessionId: s2, digest: '0x' + '03'.repeat(32), terminalRoot: '0x' + '03'.repeat(32) });
    j2.claimScore({ domainSeparator: DOMAIN, sessionId: s2, digest: '0x' + '04'.repeat(32), terminalRoot: '0x' + '04'.repeat(32) });
    assert.equal(readWriter(dir).state, 'unclaimed', 'the source journal was never fenced and stays writable');
  } finally { j1.close(); j2?.close(); }
});

test('SR-06: SQLite guards are cooperative: applyChangeset on an enrolled connection writes after the fence', () => {
  const dir = fresh('bypass');
  assembly(dir);
  const token = claimWriter(dir, 'main-a');
  const db = openFencedStore(createWriterGate(token), () => {
    const c = new DatabaseSync(join(dir, 'store.sqlite'));
    c.exec('SELECT 1');
    return c;
  });
  const other = new DatabaseSync(':memory:');
  other.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');
  const session = other.createSession();
  other.exec("INSERT INTO t(id, v) VALUES (1000, 'after-fence')");
  const changeset = session.changeset();
  other.close();
  try {
    fenceWriter(dir, { reason: 'drill', by: 'operator' });
    assert.throws(() => db.exec("INSERT INTO t(v) VALUES ('x')"), { code: 'FENCED' }, 'CTRL: exec is guarded');
    assert.throws(() => db.prepare('SELECT 1'), { code: 'FENCED' }, 'CTRL: prepare is guarded');
    assert.equal(db.applyChangeset(changeset), true, 'unguarded API still writes through the open handle');
  } finally { db.close(); }
  assert.equal(countRows(join(dir, 'store.sqlite')), 2, 'a row landed in a fenced (chmod 0400) database');
  // A connection opened during construction but first used afterwards is never enrolled.
  const dir2 = fresh('lazy');
  assembly(dir2);
  const lazyToken = claimWriter(dir2, 'main-a');
  const lazy = openFencedStore(createWriterGate(lazyToken), () => new DatabaseSync(join(dir2, 'store.sqlite')));
  try {
    fenceWriter(dir2, { reason: 'drill', by: 'operator' });
    assert.throws(() => assertWriter(lazyToken), { code: 'FENCED' });
    lazy.prepare("INSERT INTO t(v) VALUES ('lazy-after-fence')").run();
  } finally { lazy.close(); }
  assert.equal(countRows(join(dir2, 'store.sqlite')), 2, 'lazily used connection wrote after the fence');
});

test('SR-07: portable evidence lost before backup is silently omitted from a "complete" default backup', async () => {
  const dir = fresh('portable');
  assembly(dir, 2, ['portable-inputs']);
  claimWriter(dir, 'main-a');
  rmSync(join(dir, 'portable-inputs.sqlite'));            // volume loss / operator error
  const { path, manifest } = await createBackup({ dataDir: dir, backupRoot: join(root, 'portable-backups') });
  assert.deepEqual(Object.keys(manifest.files).sort(), [...DATABASE_FILES].sort());
  assert.ok(verifyBackup(path), 'verifies clean; nothing records that the journal existed');
  await assert.rejects(createBackup({ dataDir: dir, backupRoot: join(root, 'portable-backups-2'),
    databases: [...DATABASE_FILES, 'portable-inputs'] }), 'CTRL: naming the lost store explicitly fails');
});

test('SR-08: a killed backup leaves .partial staging that prune never removes and that blocks reuse of the id', async () => {
  const dir = fresh('partial');
  assembly(dir);
  const backups = join(root, 'partial-backups');
  mkdirSync(join(backups, 'nightly.partial'), { recursive: true });
  await assert.rejects(createBackup({ dataDir: dir, backupRoot: backups, id: 'nightly' }), { code: 'BACKUP_EXISTS' });
  await createBackup({ dataDir: dir, backupRoot: backups, id: 'other' });
  const pruned = pruneBackups(backups, { keepLast: 1, keepDays: 1, now: Date.now() + 10 * 86400000 });
  assert.equal(pruned.removed.length, 0);
  assert.ok(existsSync(join(backups, 'nightly.partial')), 'staging survives retention');
});

test('CTRL-01: fence refuses the very next statement of an open writer, including cached statements and lazy iterators', () => {
  const dir = fresh('ctrl');
  assembly(dir, 5);
  const token = claimWriter(dir, 'main-a');
  const db = openFencedStore(createWriterGate(token), eager(join(dir, 'store.sqlite')));
  try {
    const ins = db.prepare('INSERT INTO t(v) VALUES (?)');
    const it = db.prepare('SELECT v FROM t').iterate();
    it.next();
    db.exec('BEGIN');
    ins.run('inside-transaction');
    const t0 = performance.now();
    fenceWriter(dir, { reason: 'drill', by: 'operator' });
    assert.throws(() => ins.run('late'), { code: 'FENCED' });
    measurements.fenceToRefusalMs = +(performance.now() - t0).toFixed(3);
    assert.throws(() => it.next(), { code: 'FENCED' });
    assert.throws(() => db.exec('COMMIT'), { code: 'FENCED' });
    assert.doesNotThrow(() => db.exec('ROLLBACK'), 'ROLLBACK stays allowed so the lock is released');
  } finally { db.close(); }
  assert.equal(countRows(join(dir, 'store.sqlite')), 5, 'nothing from the fenced transaction committed');
});

test('MEASURE: seven-store backup/verify/restore and per-statement fence overhead (fixture SLO inputs)', async () => {
  const dir = fresh('measure');
  const ROWS = 5000;
  assembly(dir, ROWS, ['portable-inputs']);
  const token = claimWriter(dir, 'main-a');
  let t = performance.now();
  const { path, manifest } = await createBackup({ dataDir: dir, backupRoot: join(root, 'measure-backups') });
  measurements.backupMs = +(performance.now() - t).toFixed(1);
  t = performance.now(); verifyBackup(path); measurements.verifyMs = +(performance.now() - t).toFixed(1);
  measurements.stores = Object.keys(manifest.files).length;
  measurements.rowsPerStore = ROWS;
  fenceWriter(dir, { reason: 'measure', by: 'operator' });
  t = performance.now();
  restoreBackup({ backupPath: path, targetDir: join(root, 'measure-restored'), sourceDir: dir });
  measurements.restoreMs = +(performance.now() - t).toFixed(1);
  assert.throws(() => assertWriter(token), { code: 'FENCED' });
  const dir2 = fresh('overhead');
  makeDb(join(dir2, 'store.sqlite'), 0);
  const gate = createWriterGate(claimWriter(dir2, 'main-b'));
  const N = 3000;
  const plain = new DatabaseSync(join(dir2, 'plain.sqlite'));
  plain.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');
  const guarded = openFencedStore(gate, eager(join(dir2, 'store.sqlite')));
  try {
    const p = plain.prepare('INSERT INTO t(v) VALUES (?)'), g = guarded.prepare('INSERT INTO t(v) VALUES (?)');
    plain.exec('BEGIN'); t = performance.now(); for (let i = 0; i < N; i++) p.run('x'); const plainMs = performance.now() - t; plain.exec('COMMIT');
    guarded.exec('BEGIN'); t = performance.now(); for (let i = 0; i < N; i++) g.run('x'); const guardedMs = performance.now() - t; guarded.exec('COMMIT');
    measurements.plainInsertUs = +(plainMs * 1000 / N).toFixed(2);
    measurements.guardedInsertUs = +(guardedMs * 1000 / N).toFixed(2);
    measurements.fenceOverheadUsPerStatement = +((guardedMs - plainMs) * 1000 / N).toFixed(2);
  } finally { plain.close(); guarded.close(); }
  assert.ok(measurements.backupMs >= 0 && measurements.restoreMs >= 0);
  assert.ok(readdirSync(join(root, 'measure-restored')).includes('portable-inputs.sqlite'));
});
