// Offline, source-bound review of native event delivery recorded by lifecycle-run.
// Browser execution is explicit, not silently replaced by a DOM mock when absent.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { lifecycleSources } from './lifecycle-sources.mjs';
import { advanceInputChain, initialInputCursor } from '../../../backend/protocol/witness.mjs';
import { eventsToMasks, keccakText } from '../../../backend/protocol/index.mjs';
import * as E from '../../../game/engine.mjs';
execFileSync(process.execPath, ['web/tests/practice.test.mjs'], { stdio: 'inherit' });
const evidence = JSON.parse(await readFile(new URL('./lifecycle-evidence.json', import.meta.url)));
assert.equal(evidence.schema, 'peperun.mounted-lifecycle/1');
assert.equal(evidence.kind, 'fixture');
assert.equal(evidence.physicalDevices, 'not tested');
assert.equal(evidence.live, 'not tested');
assert.equal(evidence.fork, 'not tested');
assert.deepEqual(evidence.sources, await lifecycleSources(), 'Native evidence source drift: rerun lifecycle-run.mjs');
assert.equal(evidence.browser.name, 'chromium');
assert.match(evidence.browser.version, /^\d+\./);
assert.deepEqual(evidence.checks.map(c => c.mode), ['keyboard', 'portrait', 'landscape']);
for (const { mode, status, observed: o, error } of evidence.checks) {
  assert.equal(status, 'pass', error);
  assert.equal(o.mode, mode);
  assert.equal(o.syntheticRejected, true);
  assert.equal(o.reconnects, 1);
  assert.ok(o.frozen >= o.practice.tick && o.practice.tick > 0);
  assert.ok(o.frames.length >= 10);
  assert.deepEqual(o.acks.map(a => a.seq), o.frames.map((_, i) => i + 1));
  assert.ok(o.native.some(e => e.type === 'blur' && e.trusted));
  assert.ok(o.native.some(e => e.type === 'keydown' && e.trusted));
  assert.ok(o.native.some(e => e.type === 'keyup' && e.trusted));
  assert.deepEqual(o.observations.slice(0, 2).map(c => c.action), ['jump', 'duck']);
  for (const c of o.observations.slice(0, 2)) {
    assert.deepEqual(c.input.map(e => e.action), [c.action + '_start', c.action + '_end']);
    assert.ok(c.ack[1].tick > c.ack[0].tick + 1, 'native hold must span ticks');
    assert.ok(c.action === 'jump' ? c.held.heightPx > 0 : c.held.ducking);
  }
  if (mode !== 'keyboard') {
    assert.ok(o.native.some(e => e.type === 'pointercancel' && e.trusted && e.pointerType === 'touch'));
    assert.ok(o.native.some(e => e.type === 'pointerup' && e.trusted && e.pointerType === 'touch'));
    assert.ok(o.native.some(e => /orientation/.test(e.type) && e.trusted));
    assert.deepEqual(o.observations.find(c => c.afterOrientation).afterOrientation, ['jump_start', 'jump_end', 'duck_start', 'duck_end']);
    const audio = o.observations.find(c => c.orientation).orientation;
    assert.ok(audio.after.time > audio.before.time + 0.1);
    assert.equal(audio.after.paused, false);
    console.log('BR-04', mode, audio.musicInterrupted ? 'interruption observed' : 'not observed', '(emulated, muted audio output)');
  }
  let cursor = initialInputCursor(o.witness[0].request.header);
  const durable = [];
  for (const { request, ack } of o.witness) {
    assert.equal(request.previousRoot, cursor.root);
    assert.equal(request.previousSeq, cursor.seq);
    cursor = advanceInputChain(cursor, request.events);
    assert.deepEqual(ack, { sessionId: request.header.sessionId, ...cursor });
    durable.push(...request.events);
  }
  assert.deepEqual(durable, o.acks.map((ack, i) => ({ seq: ack.seq, tick: ack.tick, action: o.frames[i].action })));
  assert.deepEqual(durable, o.replay.inputs);
  assert.match(o.terminalRoot, /^0x[0-9a-f]{64}$/);
  const { seed, inputs, ticks } = o.replay;
  let replay = E.createRun(seed, true), revives = 0;
  for (const mask of eventsToMasks(inputs.filter(e => e.tick < ticks), ticks)) {
    const prev = replay.livesLeft;
    replay = E.stepRun(replay, mask);
    if (replay.livesLeft < prev) revives++;
  }
  assert.equal(revives, 1);
  assert.equal(replay.alive, false);
  assert.equal(o.final.matchesReplay, true);
  assert.equal(replay.tick, o.final.tick);
  assert.equal(replay.distanceMm, o.final.distanceMm);
  assert.equal(keccakText(E.serializeState(replay)), o.final.stateHash);
  assert.equal(o.result.distanceMm, replay.distanceMm);
  assert.equal(o.result.state, 'finished');
  assert.equal(o.result.reason, 'death');
  assert.equal(o.mountedResult.distanceM, Math.floor(replay.distanceMm / 1000));
  assert.equal(o.hud, Math.floor(replay.distanceMm / 1000) + ' m');
  assert.ok(o.errors.every(e => e === 'snapshot: NOT_FOUND'), 'Only terminal snapshot expiry is expected');
  console.log('PASS native fixture', mode, 'replayed', replay.tick, 'ticks,', replay.distanceMm, 'mm, one Royal revive');
}
console.log('3 native fixture modes passed, 0 failed. Physical devices, other browsers, fork and live: not tested in this repair.');
