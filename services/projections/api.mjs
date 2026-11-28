import { createApi, normalizedHeaders } from '../api/index.mjs';
import { decode, MAX_BODY_BYTES } from '../api/schema.mjs';
import { assertRedacted } from '../../backend/protocol/evidence.mjs';
import { fail, keys, walletOf, uint, epochOfInput, integer, pageLimit } from './validation.mjs';

export const READ_ENDPOINTS = Object.freeze({
  '/v1/projections/leaderboard': 'leaderboard',
  '/v1/projections/week': 'week',
  '/v1/projections/jackpot': 'jackpot',
  '/v1/projections/hall-of-fame': 'hallOfFame',
  '/v1/projections/history': 'history',
  '/v1/projections/profile': 'profile',
  '/v1/projections/inventory': 'inventory',
  '/v1/projections/achievements': 'achievements',
  '/v1/projections/entries': 'entriesByWallet',
  '/v1/projections/entry': 'entry',
  '/v1/projections/launch-status': 'launchStatus',
  '/v1/projections/unpaid': 'unpaid',
});
const HEADERS = Object.freeze({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" });
const missing = () => ({ status: 'unavailable', reason: 'PROJECTIONS_UNAVAILABLE', asOf: null, data: null });
const PRIVATE = new Set(['seedCiphertext', 'seedKeyRef', 'ciphertext', 'keyRef', 'privateKey', 'credential', 'credentials', 'engine', 'secret', 'authorization']);
function publicData(value) {
  assertRedacted(value);
  const walk = v => { if (v && typeof v === 'object') for (const [key, child] of Object.entries(v)) {
    if (PRIVATE.has(key)) fail('INTERNAL'); walk(child);
  } };
  walk(value); return value;
}
const snapshot = value => {
  if (value !== undefined && (typeof value !== 'string' || value.length > 150 || !/^\d+:0x[0-9a-f]{64}:\d+:\d+$/.test(value))) fail('INVALID_ARGUMENT');
};
export function validateRead(operation, body) {
  const page = ['after', 'limit', 'snapshot'];
  if (operation === 'leaderboard') {
    keys(body, ['epoch', 'finality', ...page], ['epoch']); epochOfInput(body.epoch);
    if (body.finality !== undefined && !['finalized', 'pending'].includes(body.finality)) fail('INVALID_ARGUMENT');
    if (body.after !== undefined) {
      keys(body.after, ['distanceMeters', 'entryId'], ['distanceMeters', 'entryId']);
      integer(body.after.distanceMeters, 129600); uint(body.after.entryId, Number.MAX_SAFE_INTEGER, 1);
    }
  } else if (operation === 'week') { keys(body, ['epoch'], ['epoch']); epochOfInput(body.epoch); }
  else if (operation === 'jackpot') keys(body, []);
  else if (operation === 'launchStatus') keys(body, []);
  else if (['profile', 'inventory', 'achievements', 'unpaid'].includes(operation)) { keys(body, ['wallet'], ['wallet']); walletOf(body.wallet); }
  else if (operation === 'entry') { keys(body, ['entryId'], ['entryId']); uint(body.entryId, Number.MAX_SAFE_INTEGER, 1); }
  else if (operation === 'entriesByWallet') {
    keys(body, ['wallet', ...page], ['wallet']); walletOf(body.wallet); if (body.after !== undefined) integer(body.after);
  } else if (['history', 'hallOfFame'].includes(operation)) {
    keys(body, page); if (body.after !== undefined) integer(body.after, 14000000, -1);
  } else fail('NOT_FOUND');
  if (body.limit !== undefined) pageLimit(body.limit);
  snapshot(body.snapshot); return body;
}

/** Mount through the EXISTING API's {handle,begin,errorReply,config,...} contract. Its HTTP/WS
 * listener, body buffering limits, admission gate and shared request limiter are retained intact.
 * New public routes use the same raw JSON, origin and response conventions; there are no writes.
 */
export function mountProjectionReads(api, { projections, allowedOrigins = [] } = {}) {
  const origins = new Set(allowedOrigins);
  for (const origin of origins) {
    let url; try { url = new URL(origin); } catch { fail('INVALID_ARGUMENT'); }
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) fail('INVALID_ARGUMENT');
  }
  if (!api?.begin || !api?.handle || !api?.errorReply) fail('API_REQUIRED');
  return Object.freeze({ ...api,
    async handle(request, existingLease) {
      if (!request.path?.startsWith('/v1/projections/')) return api.handle(request, existingLease);
      let lease, cors = {};
      try {
        lease = existingLease ?? api.begin(request);
        const operation = Object.hasOwn(READ_ENDPOINTS, request.path) && READ_ENDPOINTS[request.path];
        if (!operation) fail('NOT_FOUND');
        const headers = normalizedHeaders(request.headers);
        if (headers.origin !== undefined) {
          if (!origins.has(headers.origin) || headers['sec-fetch-site'] === 'cross-site') fail('ORIGIN_DENIED');
          cors = { 'access-control-allow-origin': headers.origin, 'access-control-allow-credentials': 'true', vary: 'Origin' };
        }
        if (headers.authorization) fail('UNAUTHENTICATED');
        if (!['POST', 'OPTIONS'].includes(request.method)) fail('METHOD_NOT_ALLOWED');
        if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') fail('UNSUPPORTED_MEDIA_TYPE');
        const raw = request.body ?? '';
        if (typeof raw !== 'string' && !Buffer.isBuffer(raw)) fail('BAD_JSON');
        if (Buffer.byteLength(raw) > MAX_BODY_BYTES) fail('PAYLOAD_TOO_LARGE');
        if (headers['content-length'] !== undefined && (!/^(0|[1-9][0-9]*)$/.test(headers['content-length']) || Number(headers['content-length']) !== Buffer.byteLength(raw))) fail('INVALID_ARGUMENT');
        if (request.method === 'OPTIONS') {
          const allowed = ['content-type', 'x-csrf-token', 'x-wallet-address'];
          if (!headers.origin || headers['access-control-request-method'] !== 'POST' || Buffer.byteLength(raw) ||
              (headers['access-control-request-headers'] ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean).some(x => !allowed.includes(x))) fail('ORIGIN_DENIED');
          return { status: 204, headers: { ...HEADERS, ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': allowed.join(', ') }, body: '' };
        }
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers['content-type'] ?? '')) fail('UNSUPPORTED_MEDIA_TYPE');
        const body = validateRead(operation, decode(raw));
        let value = missing();
        if (projections) {
          if (operation === 'leaderboard') value = projections.leaderboard(body.epoch, body);
          else if (operation === 'week') value = projections.week(body.epoch);
          else if (operation === 'entriesByWallet') value = projections.entriesByWallet(body.wallet, body);
          else if (['profile', 'inventory', 'achievements', 'unpaid'].includes(operation)) value = projections[operation](body.wallet);
          else if (operation === 'entry') value = projections.entry(body.entryId);
          else value = projections[operation](body);
        }
        const encoded = JSON.stringify(publicData(value));
        if (Buffer.byteLength(encoded) > 128 * 1024) fail('UNAVAILABLE');
        return { status: 200, headers: { ...HEADERS, ...cors }, body: encoded };
      } catch (e) { const reply = api.errorReply(e); return { ...reply, headers: { ...reply.headers, ...cors } }; }
      finally { lease?.release(); }
    },
  });
}

/** Preferred composition entry point: same createApi options, plus projections. No paid gate changes. */
export function createProjectionApi({ projections, ...options } = {}) {
  return mountProjectionReads(createApi(options), { projections, allowedOrigins: options.allowedOrigins });
}
