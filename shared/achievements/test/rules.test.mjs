import test from 'node:test';
import assert from 'node:assert/strict';
import { ACHIEVEMENTS, awardsForRun, practiceAwards, practiceTerminal } from '../index.mjs';
import { createRun, stepRun } from '../../../game/engine.mjs';

test('actual engine death awards once; identical retries and local import are idempotent', () => {
  let state = createRun(42, false);
  assert.throws(() => practiceTerminal(state));
  for (let i = 0; i < 10000 && state.alive; i++) state = stepRun(state, 0);
  assert.equal(state.alive, false);
  const run = practiceTerminal(state), original = structuredClone(run);
  const first = practiceAwards(null, run);
  assert.deepEqual(practiceAwards(first, run), first); assert.deepEqual(run, original);
  assert.equal(first.mode, 'practice'); assert.equal(first.localOnly, true); assert.equal(first.reward, 'none');
  assert.ok(first.unlocked.includes('first-finish'));
  assert.throws(() => practiceAwards(first, { ...run, mode: 'paid' }));
});

test('metre thresholds use actual millimetres, Royal use needs entitlement, no economic grants exist', () => {
  const run = { mode: 'paid', terminal: true, reason: 'death', distanceMm: 99999, royal: false, royalUsed: false };
  assert.deepEqual(awardsForRun(run), ['first-finish']);
  assert.ok(awardsForRun({ ...run, distanceMm: 100000 }).includes('metres-100'));
  assert.deepEqual(awardsForRun({ ...run, distanceMm: 1000000, royal: true, royalUsed: true }), ACHIEVEMENTS.map(a => a.id));
  for (const invalid of [{ ...run, terminal: false }, { ...run, royalUsed: true }, { ...run, distanceMm: Infinity },
    { ...run, reason: 'invalidated' }, { ...run, reason: 'disconnect' }, { ...run, distanceMm: -1 }]) assert.throws(() => awardsForRun(invalid));
  assert.ok(ACHIEVEMENTS.every(a => a.reward === 'none'));
});
