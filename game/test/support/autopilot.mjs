// Reference player used only by tests and fixture generation to prove that a
// generated course has a survivable path. Not shipped to clients.
//
// Policy (greedy earliest-clearing jump, which is optimal for ground obstacles:
// landing earlier never removes options for the next obstacle):
//  - airborne: hold jump while rising; if the next obstacle is overhead, hold
//    duck instead (fast fall); otherwise release.
//  - grounded, next obstacle overhead and close: hold duck.
//  - grounded, next obstacle on the ground: jump on the first tick for which a
//    simulated full jump clears it without any contact.
import { stepRun, MM_PER_PX, PLAYER_WIDTH_MM, TICK_RATE } from '../../engine.mjs';

export function nextObstacle(state) {
  let best = null;
  for (const ob of state.obstacles) {
    if (ob.xMm + ob.widthPx * MM_PER_PX <= -PLAYER_WIDTH_MM) continue; // passed
    if (!best || ob.xMm < best.xMm) best = ob;
  }
  return best;
}

function airPolicy(state) {
  const ob = nextObstacle(state);
  if (ob && ob.kind === 'overhead') return 2;
  return state.vyQ8 > 0 && (state.prevButtons & 1) ? 1 : 0;
}

/** Simulate jumping now; true if the jump lands with ob passed and no contact. */
export function jumpClears(state, ob) {
  const lives = state.livesLeft;
  let s = stepRun(state, 1);
  if (!s.airborne) return false;
  for (let n = 0; n < 240 && s.airborne; n++) {
    if (!s.alive || s.livesLeft !== lives) return false;
    s = stepRun(s, airPolicy(s));
  }
  if (!s.alive || s.livesLeft !== lives) return false;
  const passed = s.obstacles.every((o) => o.id !== ob.id || o.xMm + o.widthPx * MM_PER_PX <= -PLAYER_WIDTH_MM);
  return passed;
}

export function autopilotInput(state) {
  if (state.airborne) return airPolicy(state);
  const ob = nextObstacle(state);
  if (!ob) return 0;
  const reachMm = Math.ceil((state.speedMmPerSec * 24) / TICK_RATE) + 200;
  if (ob.kind === 'overhead') return ob.xMm < reachMm ? 2 : 0;
  // Ground obstacle: earliest jump that clears it. Release first if jump is still held.
  if (state.prevButtons & 1) return 0;
  const airMm = Math.ceil((state.speedMmPerSec * 45) / TICK_RATE);
  if (ob.xMm > airMm) return 0;
  return jumpClears(state, ob) ? 1 : 0;
}

/** Play until death or distance; returns { state, inputs }. */
export function autoplay(state, untilMm, maxTicks = 1e7) {
  const inputs = [];
  while (state.alive && state.distanceMm < untilMm && inputs.length < maxTicks) {
    const b = autopilotInput(state);
    inputs.push(b);
    state = stepRun(state, b);
  }
  return { state, inputs };
}
