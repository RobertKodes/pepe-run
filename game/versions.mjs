// Explicit archive dispatch. No seed type, fixture shape or numeric value selects old rules implicitly.
import * as current from './engine.mjs';
import * as v1 from './legacy/engine-v1.mjs';
import { validateInputs, decodeInputs, MAX_RUN_TICKS } from './replay-codec.mjs';

export const LEGACY_RULES_VERSION = 'peperun-physics/1';
export const SUPPORTED_RULES_VERSIONS = Object.freeze([LEGACY_RULES_VERSION, current.RULES_VERSION]);
export function engineForVersion(rulesVersion) {
  if (rulesVersion === current.RULES_VERSION) return current;
  if (rulesVersion === LEGACY_RULES_VERSION) return legacyV1;
  throw new RangeError(`unsupported rules version ${rulesVersion}`);
}
export function replayVersioned({ rulesVersion, seed, royal, inputs }) {
  const masks = typeof inputs === 'string' ? decodeInputs(inputs) : validateInputs(inputs);
  return engineForVersion(rulesVersion).replay(seed, royal, masks);
}
export const legacyV1 = Object.freeze({
  RULES_VERSION: LEGACY_RULES_VERSION,
  createRun: v1.createRun,
  stepRun(state, buttons) {
    if (state?.rulesVersion !== LEGACY_RULES_VERSION || !Number.isSafeInteger(state.tick) || state.tick < 0 || state.tick >= MAX_RUN_TICKS) throw new RangeError('invalid legacy state/version');
    return v1.stepRun(state, buttons);
  },
  replay(seed, royal, inputs) { validateInputs(inputs); return v1.replay(seed, royal, inputs); },
  hashState: v1.hashState, serializeState: v1.serializeState, scoreOf: v1.scoreOf,
});
