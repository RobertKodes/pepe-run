import { DatabaseSync } from 'node:sqlite';
import { SessionStore } from '../index.mjs';
import { facts, options, stepRun } from './fixtures.mjs';

const [path, mode] = process.argv.slice(2);
const run = facts();
if (mode === 'committed') {
  const store = new SessionStore(path, { ...options, clock: () => 1000 });
  store.checkpoint(run.id, 'crash-checkpoint', { generation: 1, tick: 1, seq: 0, checkpoint: stepRun(run.checkpoint, 0) });
} else {
  const db = new DatabaseSync(path);
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE sessions SET ack_tick=999 WHERE id=?').run(run.id);
}
// Deliberately skip close to emulate an abrupt exit.
process.exit(0);
