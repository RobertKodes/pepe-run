// Same sorted-key JSON representation as the store, without importing a database runtime.
// Limits and exact JSON values make this suitable for hash preimages, not general JS objects.
export function canonicalJSON(value, maxBytes = 65536) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 16 * 1024 * 1024) throw new RangeError('invalid JSON limit');
  let budget = maxBytes;
  const visit = (v, depth = 0) => {
    if (depth > 32 || --budget < 0) throw new Error('INVALID_JSON');
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'string') { budget -= v.length; if (budget < 0) throw new Error('PAYLOAD_TOO_LARGE'); return v; }
    if (typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0)) return v;
    if (Array.isArray(v)) {
      if (v.length > budget) throw new Error('PAYLOAD_TOO_LARGE');
      return Array.from(v, x => visit(x, depth + 1));
    }
    if (v && Object.getPrototypeOf(v) === Object.prototype) {
      const keys = Reflect.ownKeys(v);
      if (keys.some(k => typeof k !== 'string')) throw new Error('INVALID_JSON');
      return Object.fromEntries(keys.sort().map(k => {
        const d = Object.getOwnPropertyDescriptor(v, k);
        if (!d.enumerable || !('value' in d)) throw new Error('INVALID_JSON');
        budget -= k.length;
        return [k, visit(d.value, depth + 1)];
      }));
    }
    throw new Error('INVALID_JSON');
  };
  const result = JSON.stringify(visit(value));
  if (new TextEncoder().encode(result).length > maxBytes) throw new Error('PAYLOAD_TOO_LARGE');
  return result;
}
