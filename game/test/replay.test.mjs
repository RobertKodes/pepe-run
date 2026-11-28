import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createRun, stepRun, replay, encodeInputs, decodeInputs, serializeState, deserializeState,
  hashState, scoreOf, RULES_VERSION,
} from '../engine.mjs';
import { autoplay } from './support/autopilot.mjs';

const fixtures = JSON.parse(readFileSync(new URL('../fixtures/replays.json', import.meta.url), 'utf8'));

test('fixtures pin the current rules version', () => {
  assert.equal(fixtures.rulesVersion, RULES_VERSION);
  assert.ok(fixtures.fixtures.length >= 6);
});

for (const f of fixtures.fixtures) {
  test(`headless replay fixture: ${f.name}`, () => {
    const inputs = decodeInputs(f.inputs);
    assert.equal(encodeInputs(inputs), f.inputs);
    const cps = new Map(f.checkpoints.map((c) => [c.tick, c]));
    let s = createRun(f.seed, f.royal);
    assert.equal(hashState(s), cps.get(0).hash);
    for (const m of inputs) {
      s = stepRun(s, m);
      const cp = cps.get(s.tick);
      if (cp) {
        assert.equal(hashState(s), cp.hash, `checkpoint tick ${s.tick}`);
        assert.equal(serializeState(deserializeState(serializeState(s))), serializeState(s));
      }
    }
    const e = f.expected;
    assert.equal(s.tick, e.tick);
    assert.equal(s.distanceMm, e.distanceMm);
    assert.equal(scoreOf(s).distanceM, e.distanceM);
    assert.equal(s.speedMmPerSec, e.speedMmPerSec);
    assert.equal(s.alive, e.alive);
    assert.equal(s.livesLeft, e.livesLeft);
    assert.equal(s.savedAtTick, e.savedAtTick);
    assert.equal(s.deathTick, e.deathTick);
    assert.equal(s.killedBy, e.killedBy);
    assert.equal(s.jumps, e.jumps);
    assert.equal(hashState(s), e.finalHash);
    const r = replay(f.seed, f.royal, inputs);
    assert.equal(hashState(r.state), e.finalHash);
    assert.equal(r.trailingInputs, 0);
  });
}

test('identical replay: same seed + inputs give identical states every tick', () => {
  const { inputs } = autoplay(createRun(31337), 500_000);
  let a = createRun(31337);
  let b = createRun(31337);
  for (const m of inputs) {
    a = stepRun(a, m);
    b = stepRun(b, m);
    assert.equal(serializeState(a), serializeState(b));
  }
  const r = replay(31337, false, Uint8Array.from(inputs));
  assert.equal(hashState(r.state), hashState(a));
  // Same inputs on another seed do not survive identically.
  assert.notEqual(hashState(replay(31338, false, inputs).state), hashState(a));
});

test('replay reports inputs supplied after death', () => {
  const inputs = new Uint8Array(5000); // idle: dies near 30 m
  const r = replay(1, false, inputs);
  assert.equal(r.state.alive, false);
  assert.equal(r.trailingInputs, 5000 - r.state.deathTick);
  assert.ok(r.trailingInputs > 0);
});

test('serialization round-trips and a restored state continues identically', () => {
  const { inputs } = autoplay(createRun(99), 300_000);
  let s = createRun(99);
  for (let i = 0; i < inputs.length; i++) {
    s = stepRun(s, inputs[i]);
    if (i === 1234) {
      const restored = deserializeState(serializeState(s));
      assert.equal(serializeState(restored), serializeState(s));
      let x = restored;
      let y = s;
      for (const m of inputs.slice(i + 1)) { x = stepRun(x, m); y = stepRun(y, m); }
      assert.equal(hashState(x), hashState(y));
    }
  }
  assert.throws(() => deserializeState(serializeState(s).replace(RULES_VERSION, 'peperun-physics/0')));
  assert.throws(() => deserializeState('{"rulesVersion":"' + RULES_VERSION + '"}'));
});

test('input encoding round-trips and rejects malformed runs', () => {
  const masks = [0, 0, 0, 1, 1, 3, 2, 2, 2, 2, 0];
  assert.equal(encodeInputs(masks), '0:3,1:2,3:1,2:4,0:1');
  assert.deepEqual([...decodeInputs('0:3,1:2,3:1,2:4,0:1')], masks);
  assert.equal(decodeInputs('').length, 0);
  for (const bad of ['4:1', '0:0', '0:-1', '1:01', 'a:1', '0:1,', '0:1;1:1']) assert.throws(() => decodeInputs(bad), bad);
  assert.throws(() => decodeInputs('0:999999999', 1000));
});
