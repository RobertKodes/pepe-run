import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRun, stepRun, speedAt, scoreOf, playerHitbox, overlapsPlayer, serializeState,
  RULES_VERSION, BASE_SPEED_MM_S, MAX_SPEED_MM_S, SPEED_RAMP_MM, TICK_RATE, SKIN_COUNT,
  PLAYER_WIDTH_MM, PLAYER_STAND_HEIGHT_PX, PLAYER_DUCK_HEIGHT_PX, MM_PER_PX, OBSTACLE_KINDS,
  FIRST_OBSTACLE_MM, JUMP_BUFFER_TICKS,
} from '../engine.mjs';

const run = (s, masks) => { for (const m of masks) s = stepRun(s, m); return s; };
const rep = (m, n) => Array(n).fill(m);

test('createRun validates seed and exposes the documented state', () => {
  for (const bad of [-1, 1.5, 2 ** 32, NaN, '1', null]) assert.throws(() => createRun(bad));
  assert.throws(() => createRun(1, 'yes'));
  const s = createRun(2 ** 32 - 1);
  assert.equal(s.rulesVersion, RULES_VERSION);
  assert.equal(s.tick, 0);
  assert.equal(s.distanceMm, 0);
  assert.equal(s.speedMmPerSec, BASE_SPEED_MM_S);
  assert.equal(s.heightPx, 0);
  assert.equal(s.ducking, false);
  assert.equal(s.alive, true);
  assert.equal(s.livesLeft, 0);
  assert.equal(createRun(0, true).livesLeft, 1);
  assert.ok(Array.isArray(s.obstacles));
  for (const bad of [-1, 4, 1.5, '1', undefined]) assert.throws(() => stepRun(s, bad));
});

test('one call is one 1/60 s tick; distance integrates speed exactly', () => {
  let s = createRun(9);
  let refMm = 0;
  let refRem = 0;
  for (let i = 0; i < 240; i++) {
    const v = speedAt(refMm);
    refRem += v;
    refMm += Math.floor(refRem / TICK_RATE);
    refRem %= TICK_RATE;
    s = stepRun(s, 0);
    assert.equal(s.tick, i + 1);
    assert.equal(s.distanceMm, refMm);
    assert.equal(s.speedMmPerSec, speedAt(refMm));
  }
  // First second at ~7 m/s: 7000 mm plus the tiny ramp.
  const one = run(createRun(9), rep(0, 60));
  assert.ok(one.distanceMm >= 7000 && one.distanceMm < 7100, String(one.distanceMm));
});

test('speed increases with distance, is bounded, and reaches the cap', () => {
  let prev = 0;
  for (let d = 0; d < 2_000_000; d += 997) {
    const v = speedAt(d);
    assert.ok(v >= prev && v <= MAX_SPEED_MM_S);
    prev = v;
  }
  assert.equal(speedAt(0), BASE_SPEED_MM_S);
  assert.equal(speedAt((MAX_SPEED_MM_S - BASE_SPEED_MM_S) * SPEED_RAMP_MM), MAX_SPEED_MM_S);
  assert.equal(speedAt(10 ** 12), MAX_SPEED_MM_S);
});

test('scoring is whole metres of distanceMm', () => {
  const s = run(createRun(3), rep(0, 200));
  const sc = scoreOf(s);
  assert.equal(sc.distanceM, Math.floor(s.distanceMm / 1000));
  assert.equal(sc.distanceMm, s.distanceMm);
  assert.equal(sc.tick, 200);
  assert.equal(scoreOf({ distanceMm: 999, tick: 1, alive: true, savedAtTick: -1 }).distanceM, 0);
  assert.equal(scoreOf({ distanceMm: 1000, tick: 1, alive: true, savedAtTick: -1 }).distanceM, 1);
});

test('jump starts on the rising edge only; holding does not re-jump', () => {
  let s = createRun(1);
  let jumps = 0;
  let wasAir = false;
  for (let i = 0; i < 200; i++) {
    s = stepRun(s, 1);
    if (s.airborne && !wasAir) jumps++;
    wasAir = s.airborne;
  }
  assert.equal(jumps, 1);
  assert.equal(s.jumps, 1);
  s = stepRun(s, 0);
  s = stepRun(s, 1);
  assert.equal(s.airborne, true);
  assert.equal(s.jumps, 2);
});

test('full jump: 40 airborne ticks, apex 100 px; released jump is lower', () => {
  let s = stepRun(createRun(1), 1);
  let air = 1;
  let apex = s.heightPx;
  while (s.airborne) { s = stepRun(s, 1); apex = Math.max(apex, s.heightPx); if (s.airborne) air++; }
  assert.equal(apex, 100);
  assert.equal(air, 40);
  assert.equal(s.heightPx, 0);
  let t = stepRun(createRun(1), 1);
  let tapApex = 0;
  while (t.airborne) { t = stepRun(t, 0); tapApex = Math.max(tapApex, t.heightPx); }
  assert.ok(tapApex < 40, String(tapApex));
});

test('jump buffer: a press within 6 ticks of landing jumps on landing, earlier does not', () => {
  const landingTicks = (() => { let s = stepRun(createRun(1), 1); let n = 1; while (s.airborne) { s = stepRun(s, 1); n++; } return n; })();
  for (const early of [1, JUMP_BUFFER_TICKS, JUMP_BUFFER_TICKS + 1, JUMP_BUFFER_TICKS + 3]) {
    // Jump, release mid-air (vy capped only while rising, so release after apex), press again `early` ticks before landing.
    let s = createRun(1);
    const masks = [1, ...rep(1, 24), ...rep(0, landingTicks - 25 - early), ...rep(1, early + 2)];
    let jumps = 0;
    for (const m of masks) { s = stepRun(s, m); jumps = s.jumps; }
    assert.equal(jumps, early <= JUMP_BUFFER_TICKS ? 2 : 1, `early=${early}`);
  }
});

test('duck transitions: ground duck, release, fast fall, landing duck, jump wins on ground', () => {
  let s = stepRun(createRun(1), 2);
  assert.equal(s.ducking, true);
  s = stepRun(s, 0);
  assert.equal(s.ducking, false);
  s = stepRun(s, 3); // jump + duck on the ground: jump wins
  assert.equal(s.airborne, true);
  assert.equal(s.ducking, false);
  // duck in the air: not ducking, falls faster, ducking on the landing tick
  let a = stepRun(createRun(1), 1);
  for (let i = 0; i < 10; i++) a = stepRun(a, 1);
  let normal = a; let nTicks = 0; while (normal.airborne) { normal = stepRun(normal, 0); nTicks++; }
  let fast = a; let fTicks = 0;
  while (fast.airborne) { fast = stepRun(fast, 2); fTicks++; if (fast.airborne) assert.equal(fast.ducking, false); }
  assert.ok(fTicks < nTicks, `${fTicks} < ${nTicks}`);
  assert.equal(fast.ducking, true);
  assert.equal(normal.ducking, false);
});

test('hitboxes: Classic and all 20 skins share collision geometry', () => {
  const base = [playerHitbox(0, false), playerHitbox(0, true)];
  for (let k = 1; k <= SKIN_COUNT; k++) {
    assert.deepEqual(playerHitbox(k, false), base[0]);
    assert.deepEqual(playerHitbox(k, true), base[1]);
  }
  assert.equal(base[0].heightPx, PLAYER_STAND_HEIGHT_PX);
  assert.equal(base[1].heightPx, PLAYER_DUCK_HEIGHT_PX);
  for (const bad of [-1, 21, 1.5, '3']) assert.throws(() => playerHitbox(bad));
});

test('hitbox boundaries are exact and half-open', () => {
  const g = { ...OBSTACLE_KINDS.ground_small };
  const w = g.widthPx * MM_PER_PX;
  assert.equal(overlapsPlayer({ ...g, xMm: 0 }, 0, false), false); // touching the leading edge
  assert.equal(overlapsPlayer({ ...g, xMm: -1 }, 0, false), true);
  assert.equal(overlapsPlayer({ ...g, xMm: -PLAYER_WIDTH_MM - w }, 0, false), false); // touching the back
  assert.equal(overlapsPlayer({ ...g, xMm: -PLAYER_WIDTH_MM - w + 1 }, 0, false), true);
  assert.equal(overlapsPlayer({ ...g, xMm: -1 }, g.heightPx, false), false); // feet exactly on top
  assert.equal(overlapsPlayer({ ...g, xMm: -1 }, g.heightPx - 1, false), true);
  const o = { ...OBSTACLE_KINDS.overhead, xMm: -1 };
  assert.equal(overlapsPlayer(o, 0, false), true); // standing hits it
  assert.equal(overlapsPlayer(o, 0, true), false); // ducking clears it
  assert.equal(overlapsPlayer(o, 7, true), true); // cannot pass under it while airborne
  for (let h = 1; h <= 100; h++) assert.equal(overlapsPlayer(o, h, false), true, `jump h=${h}`); // cannot jump over it
});

test('idle run dies on the first obstacle with the expected contact', () => {
  let s = createRun(1);
  while (s.alive) s = stepRun(s, 0);
  assert.equal(s.killedBy, 1);
  assert.equal(s.deathTick, s.tick);
  const ob = s.obstacles.find((o) => o.id === 1);
  assert.ok(overlapsPlayer(ob, s.heightPx, s.ducking));
  assert.ok(s.distanceMm > FIRST_OBSTACLE_MM && s.distanceMm < FIRST_OBSTACLE_MM + 400);
  // Dead state is terminal.
  const after = stepRun(s, 1);
  assert.equal(after, s);
  assert.equal(after.tick, s.tick);
});

test('Royal: survives the first lethal contact keeping distance, the second kills', () => {
  for (const seed of [1, 2, 77, 4096, 2 ** 32 - 1]) {
    let plain = createRun(seed);
    while (plain.alive) plain = stepRun(plain, 0);
    let r = createRun(seed, true);
    let saved = null;
    while (r.alive) {
      const prev = r;
      r = stepRun(r, 0);
      if (r.livesLeft === 0 && prev.livesLeft === 1) {
        saved = r;
        assert.equal(r.alive, true);
        assert.ok(r.distanceMm > prev.distanceMm, 'distance kept and advancing');
      }
    }
    assert.ok(saved, 'royal save happened');
    // First contact is the same tick and distance as the classic death.
    assert.equal(saved.tick, plain.deathTick);
    assert.equal(saved.distanceMm, plain.distanceMm);
    assert.equal(saved.savedAtTick, saved.tick);
    assert.ok(!saved.obstacles.some((o) => o.id === plain.killedBy), 'hit obstacle consumed');
    // Second lethal contact kills; the life is consumed once.
    assert.equal(r.alive, false);
    assert.equal(r.livesLeft, 0);
    assert.ok(r.killedBy > plain.killedBy);
    assert.ok(r.distanceMm > saved.distanceMm);
    assert.equal(r.savedAtTick, saved.tick);
    assert.equal(scoreOf(r).royalUsed, true);
  }
});

test('stepRun is pure: the input state is not mutated', () => {
  let s = createRun(5);
  for (let i = 0; i < 2000 && s.alive; i++) {
    const before = serializeState(s);
    const next = stepRun(s, i % 4);
    assert.equal(serializeState(s), before);
    s = next;
  }
});
