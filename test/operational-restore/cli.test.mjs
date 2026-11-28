// Operator CLI and backup consistency (FIXTURE): uncommitted writes are excluded, a backup taken under a live
// writer verifies, fence/restore produce a new directory above the fenced generation, and retention keeps the newest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { readWriter } from '../../backend/store/recovery/index.mjs';

const scratch = join(process.cwd(), 'test', 'scratch');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'restore-cli-'));
const cli = (...args) => {
  try { return JSON.parse(execFileSync(process.execPath, ['services/main/recovery/cli.mjs', ...args], { encoding: 'utf8' })); }
  catch (e) { return JSON.parse(e.stdout); }
};
test.after(() => rmSync(root, { recursive: true, force: true }));

test('backup excludes an in-flight transaction and the CLI drives verify, fence, restore and prune', () => {
  const data = join(root, 'data'), out = join(root, 'backups');
  mkdirSync(data);
  const writer = new DatabaseSync(join(data, 'store.sqlite'));
  writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES ('committed');");
  const other = new DatabaseSync(join(data, 'store.sqlite'));
  other.exec("BEGIN IMMEDIATE; INSERT INTO t(v) VALUES ('in-flight');");
  const b = cli('backup', '--data=' + data, '--out=' + out, '--databases=store');
  other.exec('ROLLBACK'); other.close(); writer.close();
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.files.store.rows.t, 1, 'only committed rows are in the backup');
  assert.equal(cli('verify', '--backup=' + b.path).verified, true);
  assert.equal(cli('restore', '--backup=' + b.path, '--target=' + join(root, 'r'), '--source=' + data).code, 'SOURCE_NOT_FENCED');
  const f = cli('fence', '--data=' + data, '--by=operator-drill', '--reason=cli drill');
  assert.equal(f.state, 'fenced');
  const r = cli('restore', '--backup=' + b.path, '--target=' + join(root, 'r'), '--source=' + data);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(readWriter(join(root, 'r')).generation, f.fencedGeneration);
  const db = new DatabaseSync(join(root, 'r', 'store.sqlite'));
  assert.deepEqual(db.prepare('SELECT v FROM t').all().map(x => x.v), ['committed']);
  db.close();
  const b2 = cli('backup', '--data=' + data, '--out=' + out, '--databases=store');
  assert.equal(b2.mode, 'fenced');
  assert.deepEqual(cli('prune', '--out=' + out, '--keep-last=5', '--keep-days=35').removed, []);
  assert.equal(cli('bogus').code, 'USAGE');
  assert.equal(cli('verify', '--backup=' + join(root, 'missing')).code, 'MANIFEST_UNREADABLE');
});
