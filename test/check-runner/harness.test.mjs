import test from 'node:test';
import assert from 'node:assert/strict';
import { currentStatus, parseTapCounts } from '../../tools/check.mjs';

const ok = (output = '') => ({ status: 0, signal: undefined, error: undefined, stdout: output, stderr: '' });

test('current runner counts TAP results and accepts a real passing check', () => {
  assert.deepEqual(parseTapCounts('# tests 3\n# pass 3\n# fail 0\n# skipped 0'), { pass: 3, fail: 0, skip: 0 });
  assert.equal(currentStatus(ok('check: PASS')).status, 'pass');
  const passingTap = 'TAP version 13\n1..3\n# tests 3\n# pass 3\n# fail 0\n# skipped 0';
  assert.equal(currentStatus(ok(passingTap), passingTap).status, 'pass');
});

test('current runner never promotes missing, empty, skipped, timed-out, or nonzero evidence', () => {
  assert.equal(currentStatus({ status: 1, error: { code: 'ENOENT' } }).status, 'unperformed');
  const emptyTap = 'TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n# skipped 0';
  const skippedTap = 'TAP version 13\n1..1\n# tests 1\n# pass 0\n# fail 0\n# skipped 1';
  assert.equal(currentStatus(ok(emptyTap), emptyTap).status, 'unperformed');
  assert.equal(currentStatus(ok(skippedTap), skippedTap).status, 'fail');
  assert.equal(currentStatus({ status: 1, error: new Error('deadline exceeded after 1s') }).status, 'unperformed');
  assert.equal(currentStatus({ status: 1, error: new Error('assertion failed') }, 'not ok 1 - regression').status, 'fail');
});

test('a skipped or unperformed current step is a blocked candidate', () => {
  const emptyTap = 'TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n# skipped 0';
  const steps = [
    currentStatus(ok('check: PASS')),
    currentStatus(ok(emptyTap), emptyTap),
  ];
  const counts = steps.reduce((a, step) => { a[step.status]++; return a; }, { pass: 0, fail: 0, unperformed: 0 });
  assert.deepEqual(counts, { pass: 1, fail: 0, unperformed: 1 });
  assert.notEqual(counts.fail || counts.unperformed, 0);
});
