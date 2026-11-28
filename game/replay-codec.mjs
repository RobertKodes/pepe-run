// Fixed protocol resource bounds, checked before allocating or simulating.
export const MAX_RUN_TICKS = 60 * 60 * 60 * 2;
export const MAX_REPLAY_BYTES = MAX_RUN_TICKS * 4 - 1;
export const MAX_CHECKPOINT_BYTES = 16384;
export const MAX_OBSTACLES = 16;

/** Bounded JSON with unambiguous tokens: optional whitespace/key order, but no duplicate keys,
 * alternate numeric encodings or escaped aliases. Compare to the parsed object's own key order.
 */
export function parseBoundedJSON(text, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_REPLAY_BYTES) throw new RangeError('invalid JSON byte limit');
  if (typeof text !== 'string' || text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) throw new RangeError('JSON exceeds byte limit');
  const value = JSON.parse(text);
  let compact = '', quoted = false, escaped = false;
  for (const ch of text) {
    if (quoted) {
      compact += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch !== ' ' && ch !== '\n' && ch !== '\r' && ch !== '\t') {
      compact += ch; if (ch === '"') quoted = true;
    }
  }
  if (compact !== JSON.stringify(value)) throw new Error('noncanonical JSON tokens or duplicate keys');
  return value;
}

export function tickLimit(n = MAX_RUN_TICKS) {
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_RUN_TICKS || Object.is(n, -0)) {
    throw new RangeError('maxTicks must be an integer in [0, MAX_RUN_TICKS]');
  }
  return n;
}
export function validateInputs(masks, maxTicks = MAX_RUN_TICKS) {
  tickLimit(maxTicks);
  if ((!Array.isArray(masks) && !(masks instanceof Uint8Array)) || masks.length > maxTicks) {
    throw new RangeError('bounded array or Uint8Array of input masks required');
  }
  for (let i = 0; i < masks.length; i++) {
    if (!Number.isInteger(masks[i]) || masks[i] < 0 || masks[i] > 3 || Object.is(masks[i], -0)) {
      throw new RangeError('buttons must be an integer mask 0..3');
    }
  }
  return masks;
}
/** Unique RLE: no adjacent identical masks, leading zeroes, whitespace or suffixes. */
export function encodeInputs(masks) {
  validateInputs(masks);
  const runs = [];
  for (let i = 0; i < masks.length;) {
    let j = i + 1;
    while (j < masks.length && masks[j] === masks[i]) j++;
    runs.push(`${masks[i]}:${j - i}`); i = j;
  }
  return runs.join(',');
}
export function decodeInputs(text, maxTicks = MAX_RUN_TICKS) {
  tickLimit(maxTicks);
  if (typeof text !== 'string' || text.length > MAX_REPLAY_BYTES) throw new RangeError('replay text too large or not a string');
  if (text === '') return new Uint8Array(0);
  let total = 0, prev = -1, pos = 0;
  // First pass validates all bytes and the expanded length. No split or output allocation.
  const run = /([0-3]):([1-9][0-9]{0,5})(,|$)/y;
  while (pos < text.length) {
    run.lastIndex = pos;
    const m = run.exec(text);
    if (!m || Number(m[1]) === prev || (m[3] === ',' && run.lastIndex === text.length)) throw new Error('noncanonical input run');
    total += Number(m[2]);
    if (total > maxTicks) throw new RangeError('input longer than maxTicks');
    prev = Number(m[1]); pos = run.lastIndex;
  }
  const out = new Uint8Array(total);
  pos = 0; let offset = 0;
  while (pos < text.length) {
    run.lastIndex = pos; const m = run.exec(text); const n = Number(m[2]);
    out.fill(Number(m[1]), offset, offset + n); offset += n; pos = run.lastIndex;
  }
  return out;
}
