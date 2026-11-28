// Deterministic stand-in with the same contract as ../game/engine.mjs, used only by the
// web tests so controls/HUD/session logic can be checked before the engine item lands.
// It is NOT shipped to players and has no say over scores.

export const calls = { create: [], step: [] };

export function createRun(seed, royal = false) {
  calls.create.push({ seed, royal });
  return {
    tick: 0, distanceMm: 0, speedMmPerSec: 8000, heightPx: 0, vy: 0, ducking: false, alive: true,
    obstacles: [{ id: 1, kind: 'cactus', xPx: 300, widthPx: 20, bottomPx: 0, heightPx: 30 }],
    seed,
  };
}

// Pure: returns a new state. Jump when grounded with bit 1; duck while bit 2 is held.
export function stepRun(s, buttons) {
  calls.step.push(buttons);
  if (!s.alive) return s;
  let { heightPx, vy } = s;
  if (buttons & 1 && heightPx === 0) vy = 6;
  heightPx = Math.max(0, heightPx + vy);
  vy = heightPx > 0 ? vy - 0.4 : 0;
  const ducking = !!(buttons & 2) && heightPx === 0;
  const speedMmPerSec = s.speedMmPerSec + 10;
  const dMm = speedMmPerSec / 60;
  const pxPerMm = 0.05;
  const obstacles = s.obstacles.map((o) => ({ ...o, xPx: o.xPx - dMm * pxPerMm }));
  const hit = obstacles.some((o) => o.xPx < 0 && o.xPx + o.widthPx > -24 && o.bottomPx === 0 && heightPx < o.heightPx);
  return { ...s, tick: s.tick + 1, distanceMm: s.distanceMm + dMm, speedMmPerSec, heightPx, vy, ducking, alive: !hit, obstacles };
}
