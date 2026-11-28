// Regenerates game/fixtures/replays.json. Run: npm run fixtures:game
// The archived replays-v1.json is immutable. This generator writes only current-rule fixtures.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createRun, stepRun, encodeInputs, hashState, scoreOf, RULES_VERSION,
} from '../engine.mjs';
import { autoplay } from '../test/support/autopilot.mjs';

const CHECKPOINT_EVERY = 600;

function record(name, description, seed, royal, inputs) {
  let s = createRun(seed, royal);
  const checkpoints = [{ tick: 0, hash: hashState(s) }];
  for (const m of inputs) {
    if (!s.alive) throw new Error(`${name}: inputs continue after death`);
    s = stepRun(s, m);
    if (s.tick % CHECKPOINT_EVERY === 0) checkpoints.push({ tick: s.tick, hash: hashState(s), distanceMm: s.distanceMm });
  }
  return {
    name,
    description,
    seed: s.seed,
    royal,
    inputs: encodeInputs(inputs),
    expected: {
      tick: s.tick,
      distanceMm: s.distanceMm,
      distanceM: scoreOf(s).distanceM,
      speedMmPerSec: s.speedMmPerSec,
      alive: s.alive,
      livesLeft: s.livesLeft,
      savedAtTick: s.savedAtTick,
      deathTick: s.deathTick,
      killedBy: s.killedBy,
      jumps: s.jumps,
      finalHash: hashState(s),
    },
    checkpoints,
  };
}

function untilDeath(seed, royal, prefix, filler) {
  let s = createRun(seed, royal);
  const inputs = [];
  for (const m of prefix) { s = stepRun(s, m); inputs.push(m); if (!s.alive) return inputs; }
  while (s.alive) { s = stepRun(s, filler); inputs.push(filler); }
  return inputs;
}

function lcgMasks(seed, n) {
  // Deterministic pseudo-random held inputs that change every 1..16 ticks.
  let x = seed >>> 0;
  const out = [];
  while (out.length < n) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const mask = x >>> 30;
    const len = 1 + ((x >>> 8) & 15);
    for (let i = 0; i < len && out.length < n; i++) out.push(mask);
  }
  return out;
}

const fixtures = [];
const fullSeed = '0x' + '89abcdef'.repeat(7) + '00000001';
fixtures.push(record('full-entropy-seed', 'Paid bytes32 seed with nonzero high 224 bits; Royal idle collisions.', fullSeed, true, untilDeath(fullSeed, true, [], 0)));
fixtures.push(record('idle-death', 'No input: dies on the first obstacle.', 1, false, untilDeath(1, false, [], 0)));
fixtures.push(record('royal-two-collisions', 'Royal, no input: first contact consumes the life, second kills.', 1, true, untilDeath(1, true, [], 0)));
{
  const { inputs } = autoplay(createRun(42), 600_000);
  fixtures.push(record('autopilot-600m-then-idle', 'Reference autopilot to 600 m, then no input until death.', 42, false, untilDeath(42, false, inputs, 0)));
}
{
  const { inputs } = autoplay(createRun(4294967295), 1_200_000);
  fixtures.push(record('autopilot-1200m-max-speed', 'Reference autopilot to 1200 m (speed cap reached), alive at end.', 4294967295, false, inputs));
}
{
  const { inputs } = autoplay(createRun(20261129, true), 300_000);
  fixtures.push(record('royal-autopilot-then-idle', 'Royal: autopilot to 300 m, then idle: save then death.', 20261129, true, untilDeath(20261129, true, inputs, 0)));
}
{
  const masks = lcgMasks(7, 5000);
  let s = createRun(7);
  const used = [];
  for (const m of masks) { if (!s.alive) break; s = stepRun(s, m); used.push(m); }
  fixtures.push(record('random-masks', 'Pseudo-random held masks (all four values, jump edges, duck in air) until death or 5000 ticks.', 7, false, used));
}
{
  const { inputs } = autoplay(createRun(0), 250_000);
  const ducked = untilDeath(0, false, inputs, 2);
  fixtures.push(record('duck-forever', 'Seed 0: autopilot to 250 m then hold duck until a ground obstacle kills.', 0, false, ducked));
}

const out = {
  rulesVersion: RULES_VERSION,
  format: 'inputs = comma-separated "mask:count" runs, one mask per tick from tick 0; hashes = FNV-1a 64 of serializeState()',
  checkpointEvery: CHECKPOINT_EVERY,
  fixtures,
};
const path = fileURLToPath(new URL('../fixtures/replays.json', import.meta.url));
writeFileSync(path, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${fixtures.length} fixtures to ${path}`);
for (const f of fixtures) console.log(f.name, JSON.stringify(f.expected));
