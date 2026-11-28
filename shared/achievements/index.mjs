// Browser-safe, pure display rules. These functions confer no on-chain entitlement.
export const ACHIEVEMENT_VERSION = 'peperun-achievements/1';
export const ACHIEVEMENTS = Object.freeze([
  { id: 'first-finish', name: 'First finish', description: 'Finish a run.' },
  { id: 'metres-100', name: '100 metres', description: 'Reach 100 metres in one run.' },
  { id: 'metres-500', name: '500 metres', description: 'Reach 500 metres in one run.' },
  { id: 'metres-1000', name: '1,000 metres', description: 'Reach 1,000 metres in one run.' },
  { id: 'royal-revive', name: 'Royal return', description: 'Use the Royal revive during a run.' },
].map(a => Object.freeze({ ...a, reward: 'none' })));

/** Input is a terminal run fact, never a button press, purchase, client score, or live snapshot.
 * The caller establishes provenance: independent replay for paid, local engine for practice.
 * Returning the same set for the same facts makes both retries and duplicate events idempotent.
 */
export function awardsForRun(run) {
  if (!run || !['practice', 'paid'].includes(run.mode) || run.terminal !== true ||
      !['death', 'max_ticks', 'cutoff', 'forfeit'].includes(run.reason) ||
      !Number.isSafeInteger(run.distanceMm) || run.distanceMm < 0 || run.distanceMm > 129600000 ||
      typeof run.royal !== 'boolean' || typeof run.royalUsed !== 'boolean' || run.royalUsed && !run.royal) {
    throw new TypeError('INVALID_TERMINAL_RUN');
  }
  const ids = ['first-finish'];
  for (const m of [100, 500, 1000]) if (run.distanceMm >= m * 1000) ids.push('metres-' + m);
  if (run.royalUsed) ids.push('royal-revive');
  return Object.freeze(ids);
}

/** Constant-size, local-only storage value. Never upload this as paid evidence. */
export function practiceAwards(previous, run) {
  if (run?.mode !== 'practice') throw new TypeError('PRACTICE_ONLY');
  const old = previous?.version === ACHIEVEMENT_VERSION && previous?.mode === 'practice' &&
    previous?.localOnly === true && Array.isArray(previous.unlocked) ? previous.unlocked : [];
  const unlocked = new Set([...old.slice(0, ACHIEVEMENTS.length), ...awardsForRun(run)]);
  return Object.freeze({ version: ACHIEVEMENT_VERSION, mode: 'practice', localOnly: true,
    label: 'Practice · local to this browser', reward: 'none',
    unlocked: Object.freeze(ACHIEVEMENTS.filter(a => unlocked.has(a.id)).map(a => a.id)) });
}

/** Convenience adapter for the existing deterministic engine's completed practice state. */
export function practiceTerminal(state, reason = 'death') {
  if (!state || state.alive !== false && !['max_ticks', 'cutoff', 'forfeit'].includes(reason)) throw new TypeError('NOT_TERMINAL');
  if (reason === 'max_ticks' && state.tick !== 432000) throw new TypeError('NOT_TERMINAL');
  const run = { mode: 'practice', terminal: true, reason, distanceMm: state.distanceMm,
    royal: state.royal, royalUsed: state.savedAtTick >= 0 };
  awardsForRun(run);
  return run;
}
