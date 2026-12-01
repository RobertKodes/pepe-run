// A simple rule-based player for tests and load checks. It only reads what a human sees on screen
// (the obstacles ahead) and returns the input masks it pressed. Not shipped to the site.
import { createRun, stepRun, encodeInputs, MM_PER_PX, TICK_RATE } from '../game/engine.mjs';

/** Play one run. `skill` 0..1 is the chance the bot reacts to each obstacle; 1 never misses on purpose. */
export function botRun(seed, royal = false, { maxTicks = 60 * 60 * 3, skill = 1, random = Math.random } = {}) {
  let state = createRun(seed, royal);
  const masks = [];
  const ignored = new Set();
  let hold = 0, holdMask = 0;
  while (state.alive && masks.length < maxTicks) {
    let mask = 0;
    if (hold > 0) { mask = holdMask; hold--; }
    else {
      const pxPerTick = state.speedMmPerSec / TICK_RATE / MM_PER_PX;
      const next = state.obstacles.find((o) => o.xPx + o.widthPx > -32 && !ignored.has(o.id));
      if (next) {
        if (!ignored.has(next.id) && next.xPx < pxPerTick * 14 && random() > skill) ignored.add(next.id);
        else if (next.kind === 'overhead') {
          if (next.xPx < pxPerTick * 6) { holdMask = 2; hold = Math.ceil((next.xPx + next.widthPx + 40) / pxPerTick); mask = 2; }
        } else if (!state.airborne && next.xPx < pxPerTick * 7 + 6) {
          holdMask = 1; hold = next.kind === 'ground_wide' ? 16 : 12; mask = 1;
        }
      }
    }
    masks.push(mask);
    state = stepRun(state, mask);
  }
  return { state, masks, inputs: encodeInputs(masks) };
}
