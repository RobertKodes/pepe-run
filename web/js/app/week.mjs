// Weekly jackpot calendar, mirroring src/RunArcade.sol constants (docs/arcade.md).
// Weeks start Sunday 20:00 UTC; entries and Royal close 30 minutes before the week closes.
export const EPOCH_ANCHOR = 331200;
export const WEEK = 604800;
export const ENTRY_CUTOFF_OFFSET = WEEK - 1800;

export function weekOf(tSec) {
  if (!Number.isFinite(tSec) || tSec < EPOCH_ANCHOR) throw new RangeError('BAD_TIME');
  const epoch = Math.floor((tSec - EPOCH_ANCHOR) / WEEK);
  const start = EPOCH_ANCHOR + epoch * WEEK;
  return Object.freeze({ epoch, start, cutoff: start + ENTRY_CUTOFF_OFFSET, close: start + WEEK });
}

export function formatCountdown(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400), h = Math.floor(sec / 3600) % 24, m = Math.floor(sec / 60) % 60, s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return (d ? d + 'd ' : '') + p(h) + ':' + p(m) + ':' + p(s);
}

/** Countdown text for the current week at local clock tSec (display only; the chain decides). */
export function countdown(tSec) {
  const w = weekOf(tSec);
  const entriesOpen = tSec < w.cutoff;
  return Object.freeze({ ...w, entriesOpen,
    text: entriesOpen ? 'Entries close in ' + formatCountdown(w.cutoff - tSec) : 'Entries closed · week ends in ' + formatCountdown(w.close - tSec) });
}
