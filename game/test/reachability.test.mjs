// Generated sequences: static fairness rules over many seeds, and a dynamic
// proof of a survivable path (reference autopilot) across the full speed range.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRun, stepRun, generateCourse, speedAt, levelAt, OBSTACLE_KINDS, KIND_CODES,
  MIN_GAP_TICKS, MM_PER_PX, TICK_RATE, MAX_SPEED_MM_S, BASE_SPEED_MM_S, VIEW_AHEAD_MM,
  PLAYER_STAND_HEIGHT_PX, PLAYER_DUCK_HEIGHT_PX, FIRST_OBSTACLE_MM,
} from '../engine.mjs';
import { autoplay, autopilotInput, nextObstacle, jumpClears } from './support/autopilot.mjs';

const FULL_JUMP_APEX_PX = 100;
const MIN_REACTION_TICKS = 30; // obstacle on screen at least 0.5 s before contact

test('every obstacle kind has exactly one readable answer', () => {
  for (const kind of KIND_CODES) {
    const g = OBSTACLE_KINDS[kind];
    if (g.overhead) {
      assert.ok(g.bottomPx >= PLAYER_DUCK_HEIGHT_PX, 'duck clears');
      assert.ok(g.bottomPx < PLAYER_STAND_HEIGHT_PX, 'standing hits');
      assert.ok(g.bottomPx + g.heightPx > FULL_JUMP_APEX_PX + PLAYER_STAND_HEIGHT_PX, 'cannot be jumped');
    } else {
      assert.equal(g.bottomPx, 0);
      assert.ok(g.heightPx < FULL_JUMP_APEX_PX - 40, 'jump clears with margin');
      assert.ok(g.heightPx > PLAYER_DUCK_HEIGHT_PX, 'ducking does not help');
    }
  }
});

test('generated courses obey gap and reaction-window rules (1500 seeds × 3 km)', () => {
  let count = 0;
  let minGapTicksSeen = Infinity;
  const kindsSeen = new Set();
  for (let seed = 0; seed < 1500; seed++) {
    const s = (seed * 2654435761) >>> 0;
    const course = generateCourse(s, 3_000_000);
    assert.equal(course[0].worldMm, FIRST_OBSTACLE_MM);
    for (let i = 1; i < course.length; i++) {
      const a = course[i - 1];
      const b = course[i];
      const gapMm = b.worldMm - (a.worldMm + a.widthPx * MM_PER_PX);
      // Gap measured in ticks at the fastest speed reachable at b.
      const gapTicks = (gapMm * TICK_RATE) / speedAt(b.worldMm);
      assert.ok(gapTicks >= MIN_GAP_TICKS[levelAt(a.worldMm)], `seed ${s} #${b.id}: ${gapTicks}`);
      minGapTicksSeen = Math.min(minGapTicksSeen, gapTicks);
      assert.equal(b.id, a.id + 1);
      kindsSeen.add(b.kind);
      count++;
    }
  }
  assert.equal(kindsSeen.size, KIND_CODES.length);
  assert.ok(minGapTicksSeen >= Math.min(...MIN_GAP_TICKS));
  assert.ok(count > 100_000);
});

test('generated courses differ by seed and are input-independent', () => {
  const a = generateCourse(1, 1_000_000).map((o) => o.kind + o.worldMm).join();
  const b = generateCourse(2, 1_000_000).map((o) => o.kind + o.worldMm).join();
  assert.notEqual(a, b);
  // The course met while playing equals the standalone course, whatever the inputs.
  const { state, inputs } = autoplay(createRun(1), 400_000);
  assert.ok(state.alive && inputs.length > 0);
  const met = new Map();
  let s = createRun(1);
  for (const m of inputs) { s = stepRun(s, m); for (const o of s.obstacles) met.set(o.id, o.kind + o.worldMm); }
  const standalone = generateCourse(1, 1_000_000);
  for (const [id, v] of met) assert.equal(v, standalone[id - 1].kind + standalone[id - 1].worldMm);
});

test('every obstacle appears off screen and is visible ≥ 0.5 s before contact', () => {
  for (let seed = 100; seed < 130; seed++) {
    let s = createRun(seed);
    const seen = new Set(s.obstacles.map((o) => o.id));
    const visibleAt = new Map();
    while (s.alive && s.distanceMm < 1_500_000) {
      s = stepRun(s, autopilotInput(s));
      for (const o of s.obstacles) {
        if (!seen.has(o.id)) { seen.add(o.id); assert.ok(o.xMm >= VIEW_AHEAD_MM, `spawned on screen at ${o.xMm}`); }
        if (!visibleAt.has(o.id) && o.xMm < VIEW_AHEAD_MM) visibleAt.set(o.id, s.tick);
        if (o.xMm < 0 && visibleAt.has(o.id) && !visibleAt.get(o.id).done) {
          const t = visibleAt.get(o.id);
          assert.ok(s.tick - t >= MIN_REACTION_TICKS, `reaction ${s.tick - t} ticks`);
          visibleAt.set(o.id, { done: true });
        }
      }
    }
    assert.ok(s.alive);
  }
});

test('reachable path: autopilot survives 2.4 km on 200 seeds without Royal, across all speeds', () => {
  const speeds = new Set();
  let ticks = 0;
  for (let seed = 0; seed < 200; seed++) {
    const s0 = (seed * 2246822519 + 7) >>> 0;
    const { state, inputs } = autoplay(createRun(s0), 2_400_000);
    assert.ok(state.alive, `seed ${s0} died at ${state.distanceMm} mm on #${state.killedBy}`);
    assert.equal(state.livesLeft, 0);
    ticks += inputs.length;
    speeds.add(Math.floor(state.speedMmPerSec / 1000));
  }
  assert.ok(speeds.has(MAX_SPEED_MM_S / 1000), 'reached the speed cap');
  assert.ok(ticks > 200 * 60 * 60, 'over a minute of play per seed');
  assert.equal(speedAt(0), BASE_SPEED_MM_S);
});

test('jump windows: every ground obstacle has a clearing window of ≥ 8 ticks, at every speed band', () => {
  // From the tick the autopilot would first jump, count consecutive later ticks that also clear.
  const minByBand = new Map();
  for (let seed = 500; seed < 520; seed++) {
    let s = createRun(seed);
    const measured = new Set();
    while (s.alive && s.distanceMm < 1_800_000) {
      const ob = nextObstacle(s);
      if (ob && !ob.kind.startsWith('overhead') && !s.airborne && !(s.prevButtons & 1) && !measured.has(ob.id) && jumpClears(s, ob)) {
        measured.add(ob.id);
        let w = 0;
        let probe = s;
        while (w < 60 && jumpClears(probe, ob)) { w++; probe = stepRun(probe, 0); if (!probe.alive) break; }
        const band = Math.floor(s.speedMmPerSec / 2000) * 2;
        minByBand.set(band, Math.min(minByBand.get(band) ?? Infinity, w));
      }
      s = stepRun(s, autopilotInput(s));
    }
    assert.ok(s.alive);
  }
  for (const [band, w] of minByBand) assert.ok(w >= 8, `band ${band} m/s window ${w}`);
  assert.ok(minByBand.has(18), 'max-speed band measured');
  console.log('# min jump window (ticks) by speed band (m/s):', JSON.stringify([...minByBand].sort((a, b) => a[0] - b[0])));
});
