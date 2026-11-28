// Weekly competition calendar. All times are integer UNIX seconds, UTC.
import { fail } from './hashing.mjs';

export const WEEK_S = 604800;
/** Epoch 0 starts Sunday 1970-01-04T20:00:00Z. Week n = [ANCHOR + n*WEEK, ANCHOR + (n+1)*WEEK). */
export const EPOCH_ANCHOR_S = 331200;
export const ENTRY_CUTOFF_BEFORE_END_S = 1800;     // entries and Royal purchases close 19:30 UTC
export const FINAL_CHECKPOINT_BEFORE_END_S = 300;  // runs are force-checkpointed/terminated 19:55 UTC
export const SKU = Object.freeze({ CLASSIC: 0, PERMANENT_FIRST: 1, PERMANENT_LAST: 20, ROYAL: 21 });
export const ACTION = Object.freeze({ GAME_ENTRY: 1, SKIN_PURCHASE: 2, ROYAL_PURCHASE: 3 });
export const PRICE_IMD = Object.freeze({ game: 1n, skin: 5n, royal: 10n }); // whole IMD; multiply by 10**decimals read on-chain
export const SPLIT_BPS = Object.freeze({ jackpot: 5000, burn: 2500, developer: 2500 });

const sec = (t) => { if (!Number.isSafeInteger(t) || t < EPOCH_ANCHOR_S) fail('INVALID_TIME'); return t; };
export const epochOf = (t) => Math.floor((sec(t) - EPOCH_ANCHOR_S) / WEEK_S);
export function epochWindow(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 0) fail('INVALID_EPOCH');
  const start = EPOCH_ANCHOR_S + epoch * WEEK_S, end = start + WEEK_S;
  return {
    epoch, start, end,
    entryCutoff: end - ENTRY_CUTOFF_BEFORE_END_S,       // entry allowed iff start <= t < entryCutoff
    royalCutoff: end - ENTRY_CUTOFF_BEFORE_END_S,
    finalCheckpoint: end - FINAL_CHECKPOINT_BEFORE_END_S,
    scoreReceiptDeadline: end,                          // on-chain receipt block.timestamp < end
    royalExpiry: end,                                   // Royal valid iff t < royalExpiry
  };
}
export const canEnter = (t, epoch) => { const w = epochWindow(epoch); return t >= w.start && t < w.entryCutoff; };
export const scoreReceiptOnTime = (blockTimestamp, epoch) => { const w = epochWindow(epoch); return blockTimestamp >= w.start && blockTimestamp < w.end; };
/** Classic 0, permanent 1..20, Royal 21. */
export function skuKind(sku) {
  if (sku === SKU.CLASSIC) return 'classic';
  if (Number.isSafeInteger(sku) && sku >= SKU.PERMANENT_FIRST && sku <= SKU.PERMANENT_LAST) return 'permanent';
  if (sku === SKU.ROYAL) return 'royal';
  fail('INVALID_SKU');
}
/** Paid ranking order: higher integer meters first; equal meters -> lower entryId first. Royal shares this ranking. */
export function compareScores(a, b) {
  const da = BigInt(a.distanceMeters), db = BigInt(b.distanceMeters);
  if (da !== db) return da > db ? -1 : 1;
  const ea = BigInt(a.entryId), eb = BigInt(b.entryId);
  return ea === eb ? 0 : ea < eb ? -1 : 1;
}
