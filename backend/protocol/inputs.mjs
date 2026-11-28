// Persisted input events <-> engine held masks (game/engine.mjs: bit 1 jump, bit 2 duck).
import { fail } from './hashing.mjs';
import { MAX_RUN_TICKS, validateInputs } from '../../game/replay-codec.mjs';

export const INPUT_ACTIONS = Object.freeze(['jump_start', 'jump_end', 'duck_start', 'duck_end']);
export const LEGACY_ACTIONS = Object.freeze(['jump']);
const BIT = { jump: 1, duck: 2 };

/**
 * Converts ordered events {seq, tick, action} into one held mask per tick, ticks [0, totalTicks).
 * An event at tick t takes effect for engine tick t (the mask held during that tick).
 * jump_start/jump_end and duck_start/duck_end toggle bits; a start while held, an end while released,
 * or an end on the start's own tick is rejected (masks cannot express zero-length holds).
 * Legacy `jump` (protocol v1 evidence) is a one-tick tap: held for tick t, released from t+1.
 */
export function eventsToMasks(events, totalTicks) {
  return convertEvents(events, totalTicks, false);
}
export function eventsToMasksLegacyV1(events, totalTicks) {
  return convertEvents(events, totalTicks, true);
}
function convertEvents(events, totalTicks, legacy) {
  if (!Number.isSafeInteger(totalTicks) || totalTicks < 0 || totalTicks > MAX_RUN_TICKS || !Array.isArray(events) || events.length > totalTicks * 2) fail('INVALID_ARGUMENT');
  const masks = new Uint8Array(totalTicks);
  let held = 0, lastSeq = 0, lastTick = 0, tapRelease = -1;
  const since = { 1: -1, 2: -1 };
  const changes = new Map(); // tick -> mask from that tick on
  for (const e of events) {
    if (!e || Object.getPrototypeOf(e) !== Object.prototype || Object.keys(e).length !== 3 || !['seq', 'tick', 'action'].every(k => Object.hasOwn(e, k))) fail('INVALID_ARGUMENT');
    if (!Number.isSafeInteger(e.seq) || e.seq !== lastSeq + 1) fail('INPUT_ORDER');
    if (!Number.isSafeInteger(e.tick) || e.tick < 1 || e.tick < lastTick || e.tick >= totalTicks) fail('INPUT_ORDER');
    if (tapRelease >= 0 && e.tick >= tapRelease) { held &= ~1; changes.set(tapRelease, held); tapRelease = -1; }
    const [kind, edge] = e.action === 'jump' ? ['jump', 'tap'] : String(e.action).split('_');
    const bit = BIT[kind];
    if (!bit || !['start', 'end', 'tap'].includes(edge) || !(INPUT_ACTIONS.includes(e.action) || (legacy && e.action === 'jump'))) fail('INVALID_ACTION');
    if (edge === 'tap') {
      if (held & 1) fail('INPUT_STATE');
      held |= 1; since[1] = e.tick; tapRelease = e.tick + 1;
    } else if (edge === 'start') {
      if (held & bit) fail('INPUT_STATE');
      held |= bit; since[bit] = e.tick;
    } else {
      if (!(held & bit)) fail('INPUT_STATE');
      if (since[bit] === e.tick) fail('INPUT_ZERO_LENGTH');
      held &= ~bit;
    }
    changes.set(e.tick, held);
    lastSeq = e.seq; lastTick = e.tick;
  }
  if (tapRelease >= 0 && tapRelease < totalTicks) changes.set(tapRelease, held & ~1);
  let cur = 0;
  for (let t = 0; t < totalTicks; t++) { if (changes.has(t)) cur = changes.get(t); masks[t] = cur; }
  return masks;
}

/** Inverse for v2 evidence: masks -> explicit start/end events (never emits legacy `jump`). Tick 0 must be 0. */
export function masksToEvents(masks) {
  validateInputs(masks);
  const out = []; let prev = 0, seq = 0;
  for (let t = 0; t < masks.length; t++) {
    const m = masks[t];
    if (!Number.isInteger(m) || m < 0 || m > 3) fail('INVALID_MASK');
    if (t === 0 && m !== 0) fail('INPUT_AT_TICK_ZERO');
    for (const [bit, kind] of [[1, 'jump'], [2, 'duck']]) {
      if ((m & bit) !== (prev & bit)) out.push({ seq: ++seq, tick: t, action: `${kind}_${m & bit ? 'start' : 'end'}` });
    }
    prev = m;
  }
  return out;
}
