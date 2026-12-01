# PEPE RUN simulation — rules `peperun-physics/3`

`game/engine.mjs` is the single source of truth for PEPE RUN movement, course
generation, collision and scoring. Free practice runs it in the browser, the game
server runs it authoritatively, and the independent verifier replays submitted
inputs with it. Physics uses only integer arithmetic (all values stay
far below 2^53), and is a pure function of `(seed, royal, input masks)`. The synchronous
course PRF imports the existing vendored noble Keccak-256. Its complete browser import
closure and source hashes are pinned by `game/rules-manifest.json`.

Any change to a rule, a constant or the serialization below is a new rules version:
bump `RULES_VERSION` and regenerate `game/fixtures/replays.json`
(`npm run fixtures:game`). Servers must store the rules version with every run.

## API

```js
import { createRun, stepRun, scoreOf, replay } from './game/engine.mjs';
let s = createRun(seed /* bytes32 lowercase hex */, royal /* boolean, default false */);
s = stepRun(s, buttons /* 0..3 held mask */); // exactly one 1/60 s tick
scoreOf(s).distanceM; // whole metres
```

* Paid seeds are full bytes32 lowercase hex. `createPaidRun` enforces that representation.
  `createRun(uint32)` remains a practice convenience via `practiceSeed`, a domain-separated
  Keccak expansion. It always selects current rules; it never selects old mulberry rules.
  `game/versions.mjs` selects archived v1 fixtures only by explicit `rulesVersion`.
* `buttons` is the mask held **during** the tick: bit 0 (`1`) jump, bit 1 (`2`) duck.
  Anything other than an integer 0..3 throws.
* `stepRun` never mutates its argument and returns a new deeply frozen state. On a dead state it
  returns the same object unchanged (death is terminal; `tick` stops).
* `replay(seed, royal, masks)` steps a fresh run through `masks`, stops at death,
  and returns `{ state, ticks, trailingInputs }`. A valid submission has
  `trailingInputs === 0`.
* `generateCourse(seed, untilMm)` returns the obstacle sequence with no player. The
  course depends only on the seed, never on input.
* Skins are cosmetic and never enter the simulation. `playerHitbox(skinId, ducking)`
  returns the same box for Classic (0) and skins 1..20.

## Units

| quantity | unit |
|---|---|
| time | tick = 1/60 s (`TICK_RATE = 60`) |
| distance, horizontal positions | millimetres (integers); `distanceRem` holds the remainder in 1/60 mm |
| speed | mm per second |
| screen/world scale | 1 px = 20 mm (`MM_PER_PX`) |
| vertical position/velocity | Q8 px (1/256 px): `yQ8`, `vyQ8`; `heightPx = yQ8 >> 8` |

## State

Exposed fields named by the brief: `tick`, `distanceMm`, `speedMmPerSec` (the speed
the **next** tick will use, `speedAt(distanceMm)`), `heightPx` (feet above ground),
`ducking`, `alive`, `livesLeft`, `obstacles`.

Each obstacle is `{ id, kind, xPx, widthPx, bottomPx, heightPx, xMm, worldMm, gapTicks }`.
`xMm = worldMm − distanceMm` is the obstacle's left edge relative to the player's
**leading edge**; `xPx = floor(xMm / 20)` is the same value for rendering.
Collision uses `xMm`. `gapTicks` is the generator's gap after that obstacle.

Additional fields: `rulesVersion`, `seed`, `royal`, `distanceRem`, `yQ8`, `vyQ8`,
`airborne`, `prevButtons`, `jumpBuffer`, `jumps`, `savedAtTick` (tick of the Royal save,
−1 if none), `deathTick` (−1 while alive), `killedBy` (obstacle id, 0 while alive),
`rngState`, `nextSpawnMm`, `nextObstacleId`.

## Constants

| name | value |
|---|---|
| `BASE_SPEED_MM_S` / `MAX_SPEED_MM_S` | 7000 / 36000 |
| `SPEED_RAMP_MM` | 80: `speedAt(d) = min(36000, 7000 + floor(d / 80))` (cap reached at 2320 m) |
| `JUMP_VY_Q8` / `GRAVITY_Q8` / `FAST_FALL_GRAVITY_Q8` | 2458 / 123 / 369 |
| `JUMP_CUT_VY_Q8` | 768 |
| `JUMP_BUFFER_TICKS` | 6 |
| player width / standing height / ducking height | 32 px (640 mm) / 44 px / 24 px |
| `ground_small` | 24 × 30 px, bottom 0 |
| `ground_tall` | 22 × 46 px, bottom 0 |
| `ground_wide` | 56 × 28 px, bottom 0 |
| `overhead` | 64 × 120 px, bottom 30 (duck under it; it cannot be jumped) |
| `FIRST_OBSTACLE_MM` | 30000 |
| `SPAWN_AHEAD_MM` / `VIEW_AHEAD_MM` / `DESPAWN_BEHIND_MM` | 20000 / 16000 / 4000 |
| `LEVEL_LENGTH_MM`, `MAX_LEVEL` | 150000, 6: `levelAt(x) = min(6, floor(x / 150000))` |
| `MIN_GAP_TICKS[level]` | 72, 66, 60, 56, 52, 48, 46 |
| `EXTRA_GAP_TICKS[level]` | 48, 44, 40, 36, 32, 28, 24 |
| `KIND_WEIGHTS[level]` (small, tall, wide, overhead; sum 100) | L0 60,40,0,0 · L1 40,30,0,30 · L2–3 30,25,20,25 · L4 28,25,22,25 · L5 26,25,22,27 · L6 25,25,22,28 |

A full held jump lasts 40 airborne ticks and peaks at 100 px; a 1-tick tap peaks below 40 px.

## Random generator

The seed is the entire 256-bit derivation mix. For draw counter `c`, starting at zero:

```
block = keccak256(abi.encode(keccak256("PEPE_RUN_COURSE_PRF_V2"), seed, uint256(c)))
u = uint32(bytes4(block)) // first four bytes, big-endian
```

The full key is used every time; only the output used for obstacle selection is truncated.
`rngNext(seed,c)` returns `[u,c+1]`. `rngState` is now a nonsecret draw counter, starting at 0.
Each obstacle uses two counters, first for kind, then gap. Private paid seed derivation is
specified in `docs/protocol.md`; the seed must not reach the browser during live play.

`drawInt(u, n) = floor(u * n / 2^32)`, computed exactly (n < 2^21).
The old mulberry32 implementation is preserved byte-for-byte in `game/legacy/engine-v1.mjs`
for explicit archive verification only.

## Course generation (spawnObstacle)

Generator state: full `seed`, `rngState` (draw counter), `nextSpawnMm` (starts at 30000), `nextObstacleId` (starts at 1).
Each spawn:

1. `x = nextSpawnMm`, `level = levelAt(x)`.
2. Draw `roll = drawInt(next(), 100)`; pick the first kind (order small, tall, wide,
   overhead) whose cumulative weight in `KIND_WEIGHTS[level]` is greater than `roll`.
3. Draw `gapTicks = MIN_GAP_TICKS[level] + drawInt(next(), EXTRA_GAP_TICKS[level] + 1)`.
4. `end = x + widthPx * 20`; `v = speedAt(end + ceil(gapTicks * 36000 / 60))`;
   `gapMm = ceil(gapTicks * v / 60)`; `nextSpawnMm = end + gapMm`; id = `nextObstacleId++`.

Because `v` is at least the speed the player can have anywhere in the gap, the real gap
is never shorter than `gapTicks` ticks. Spawning happens while
`nextSpawnMm < distanceMm + 20000`, so every obstacle appears off screen (beyond 800 px).
`createRun` performs this fill with `distanceMm = 0`, so it spawns nothing.

## Tick order (stepRun) — exact

Given `state` (alive) and `buttons`:

1. `jumpHeld = buttons & 1`, `duckHeld = buttons & 2`,
   `jumpEdge = jumpHeld && !(prevButtons & 1)`.
   `jumpBuffer = !jumpHeld ? 0 : jumpEdge ? 7 : max(0, jumpBuffer − 1)`
   (a held press may start a jump on any tick up to 6 ticks after the press).
2. Vertical, using `airborne` from the previous state:
   * if not airborne and `jumpBuffer > 0`: `vy = 2458`, `airborne = true`, `jumpBuffer = 0`, `jumps += 1`.
   * if airborne: if `!jumpHeld && vy > 768` then `vy = 768` (variable jump height);
     `y += vy`; `vy −= duckHeld ? 369 : 123`; if `y <= 0` then `y = 0, vy = 0, airborne = false`.
   * `ducking = !airborne && duckHeld`; `heightPx = y >> 8`.
   Jump has priority over duck on the ground; duck in the air means fast fall and
   becomes a duck on the landing tick if still held. Duck enter/exit is immediate.
3. Horizontal: `v = speedAt(distanceMm)` (old distance); `total = distanceRem + v`;
   `distanceMm += floor(total / 60)`; `distanceRem = total mod 60`.
4. Course: recompute `xMm`/`xPx` of every obstacle for the new distance; drop those with
   `xMm + widthPx*20 < −(640 + 4000)`; then spawn (above) for the new distance, appending.
5. Collision, in obstacle-list order, against the player box
   x ∈ [−640, 0) mm, y ∈ [heightPx, heightPx + (ducking ? 24 : 44)) px and obstacle box
   x ∈ [xMm, xMm + widthPx·20) mm, y ∈ [bottomPx, bottomPx + heightPx) px (half-open:
   touching is not contact). Let `H` be all overlapping obstacles.
   * if `H` is non-empty and `livesLeft > 0` (Royal): `livesLeft −= 1`,
     `savedAtTick = tick + 1`, every obstacle in `H` is removed. Distance, speed and
     vertical motion are kept.
   * if `H` is non-empty and `livesLeft == 0`: `alive = false`, `deathTick = tick + 1`,
     `killedBy = id of the first obstacle in H`.
6. `tick += 1`, `prevButtons = buttons`, `speedMmPerSec = speedAt(distanceMm)`.

Royal: `createRun(seed, true)` starts with `livesLeft = 1`; there is never more than one
life (no stacking). Classic runs start with 0.

## Scoring

`distanceM = floor(distanceMm / 1000)`. The death score is the state at `deathTick`.
`scoreOf(state)` also reports `royalUsed` (`savedAtTick >= 0`).

## Serialization

`serializeState(state)` is canonical JSON with no whitespace and keys in this order:

`rulesVersion, seed, royal, tick, distanceMm, distanceRem, speedMmPerSec, heightPx, yQ8,
vyQ8, airborne, ducking, alive, livesLeft, prevButtons, jumpBuffer, jumps, savedAtTick,
deathTick, killedBy, rngState, nextSpawnMm, nextObstacleId, obstacles`

with each obstacle's keys in order `id, kind, xPx, widthPx, bottomPx, heightPx, xMm, worldMm,
gapTicks`. `deserializeState` validates exact keys, booleans, integer ranges, seed encoding,
geometry, obstacle order/positions, counters and Royal/terminal consistency. A checkpoint is
at most 16 KiB / 16 obstacles. Structural validity is not proof of reachability:
`verifyCheckpoint(trustedSeed,trustedRoyal,inputs,checkpoint)` replays from initial state and
compares the entire canonical state. Independent verification must use this boundary.
`hashState(state)` = FNV-1a 64 (offset 0xcbf29ce484222325, prime 0x100000001b3) over the
ASCII bytes of that string, printed as 16 lowercase hex digits. This is a debug/fixture hash,
not cryptographic proof. The live witness uses Keccak-256 of the full canonical state.

## Inputs

A run's inputs are one mask per tick from tick 0. Text form: comma-separated
`mask:count` runs, mask `0..3`, count a positive decimal with no leading zero
(`encodeInputs` / `decodeInputs`), e.g. `0:120,1:20,0:30,2:15`. Adjacent identical
masks, whitespace, leading zeroes and malformed masks are rejected. There are at most
432,000 ticks (2 hours) / 1,727,999 text bytes, checked before allocation. Caller limits
may only be lower. All replay masks are validated before simulation, including trailing
masks after death. Verification rejects trailing inputs and starts from trusted tick zero.

## Fixtures and checks

* `game/fixtures/replays.json`: eight current-version headless replays (including a full-width paid seed).
  `game/fixtures/replays-v1.json` preserves the original seven headless replays (idle death, Royal double
  collision, autopilot runs to 600 m and 1200 m, Royal autopilot, pseudo-random masks,
  hold-duck). Each lists seed, royal flag, inputs, the final state summary and hash,
  and a state hash every 600 ticks — an independent implementation must reproduce
  every hash.
* `npm test` runs `game/test/*.test.mjs` with `node:test` (no dependencies):
  engine rules, hitboxes, Royal, scoring, purity, replay identity, serialization,
  static course rules over 1500 seeds × 3 km, and a reference autopilot
  (`game/test/support/autopilot.mjs`) that survives 2.4 km on 200 seeds without Royal,
  through the speed cap.

* `node game/check.mjs` is the bounded rules target check: game/protocol regression and security
  tests, explicit archive migration, manifest/import closure, witness ordering, isolated signers,
  and executable Solidity vectors and signature fuzzing. It never regenerates fixtures.
