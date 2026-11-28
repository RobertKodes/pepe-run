// Read-only client for services/projections (/v1/projections/*). Without an API origin every read
// resolves {status:'not-connected'} so the UI never shows fabricated figures.
//
// Result statuses (each is rendered explicitly by web/js/app/panels.mjs):
//   ok             fresh envelope from the projection API (status:'ok')
//   stale          envelope status:'stale' (PROJECTION_BEHIND / INDEXER_STALE / PROJECTION_FAILED / CURSOR_STALE); data kept, labelled stale
//   reorged        envelope status:'unavailable' with reason REORG_RECONCILIATION (chain reorg being reconciled); no data
//   unavailable    any other unavailable envelope (INDEXER_UNAVAILABLE, PROJECTION_CATCHING_UP, DEPLOYMENT_MISMATCH, ...); no data
//   error          HTTP error reply {error:{code}} (400 INVALID_ARGUMENT, 403 ORIGIN_DENIED, 429 RATE_LIMITED, ...); no data
//   unreachable    network failure; no data
//   not-connected  no API origin published; nothing is fetched
const OPS = { leaderboard: 'leaderboard', week: 'week', jackpot: 'jackpot', hallOfFame: 'hall-of-fame', history: 'history',
  profile: 'profile', inventory: 'inventory', achievements: 'achievements', entries: 'entries', entry: 'entry' };
const MAX_EPOCH = 14_000_000;
const code = (v) => (typeof v === 'string' ? v.replace(/[^A-Z0-9_]/gi, '').slice(0, 48) : null);

/**
 * Serialize a week epoch the way the projection API validates it (services/projections/validation.mjs epochOfInput):
 * a decimal string without leading zeros in [0, 14000000]. Accepts a safe integer or such a string; anything else throws.
 */
export function epochParam(epoch) {
  if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0 && epoch <= MAX_EPOCH) return String(epoch);
  if (typeof epoch === 'string' && /^(0|[1-9][0-9]{0,7})$/.test(epoch) && Number(epoch) <= MAX_EPOCH) return epoch;
  throw Object.assign(new RangeError('BAD_EPOCH'), { code: 'BAD_EPOCH' });
}

/** Snapshot token format echoed by the API (block:hash:generation:revision). */
const SNAPSHOT = /^\d+:0x[0-9a-f]{64}:\d+:\d+$/;
function asOfOf(a) {
  if (!a || typeof a !== 'object') return null;
  const n = Number.isSafeInteger(a.blockNumber) ? a.blockNumber : (typeof a.blockNumber === 'string' && /^\d{1,16}$/.test(a.blockNumber) ? Number(a.blockNumber) : null);
  return Object.freeze({ blockNumber: n, blockHash: typeof a.blockHash === 'string' && /^0x[0-9a-f]{64}$/i.test(a.blockHash) ? a.blockHash : null,
    observedAt: Number.isFinite(a.observedAt) ? a.observedAt : null });
}

/** Normalize one projection envelope (or HTTP reply) into a display status. Exported for tests. */
export function envelopeOf(httpOk, j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { status: 'unavailable', reason: 'BAD_RESPONSE', data: null, asOf: null, snapshot: null };
  if (!httpOk) return { status: 'error', reason: code(j.error?.code) || 'HTTP_ERROR', data: null, asOf: null, snapshot: null };
  const snapshot = typeof j.snapshot === 'string' && SNAPSHOT.test(j.snapshot) ? j.snapshot : null;
  if (j.status === 'unavailable') {
    const reason = code(j.reason) || 'UNAVAILABLE';
    return { status: reason === 'REORG_RECONCILIATION' ? 'reorged' : 'unavailable', reason, data: null, asOf: null, snapshot: null };
  }
  if (j.status === 'stale') return { status: 'stale', reason: code(j.reason) || 'STALE', data: j.data ?? null, asOf: asOfOf(j.asOf), snapshot };
  if (j.status === 'ok') return { status: 'ok', reason: null, data: j.data ?? null, asOf: asOfOf(j.asOf), snapshot };
  return { status: 'unavailable', reason: 'BAD_RESPONSE', data: null, asOf: null, snapshot: null };
}

export function createProjectionClient({ base, fetch = globalThis.fetch } = {}) {
  return Object.freeze({
    connected: !!base,
    async read(op, body = {}) {
      if (!base) return { status: 'not-connected', data: null };
      if (!Object.hasOwn(OPS, op)) throw new TypeError('UNKNOWN_READ');
      let res;
      try {
        res = await fetch(new URL('/v1/projections/' + OPS[op], base).toString(), { method: 'POST', credentials: 'omit', redirect: 'error',
          cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      } catch { return { status: 'unreachable', reason: 'NETWORK', data: null, asOf: null, snapshot: null }; }
      let j; try { j = await res.json(); } catch { return { status: res.ok ? 'unavailable' : 'error', reason: res.ok ? 'BAD_RESPONSE' : 'HTTP_' + (res.status | 0), data: null, asOf: null, snapshot: null }; }
      return envelopeOf(res.ok, j);
    },
  });
}
