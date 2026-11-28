import { RULES_HASH } from '../../backend/protocol/rules.mjs';
import { ApiError, MAX_BODY_BYTES, createApi } from '../api/index.mjs';
import { createPaidGate } from '../api/readiness.mjs';
import { mountProjectionReads } from '../projections/api.mjs';
import { createSettlementHandler } from '../settlement/application.mjs';

// services/settlement/README.md: `POST /v1/settlement/runs/:id/relay`, no wallet login, no request body.
export const RELAY_ROUTE = /^\/v1\/settlement\/runs\/0x[0-9a-f]{64}\/relay$/;
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const bodyBytes = body => body == null ? 0 : typeof body === 'string' ? Buffer.byteLength(body) : body.length ?? 0;

/**
 * Public journal and relay surface in front of the API. GET reads stay read-only; the one documented
 * POST relay is answered here before the read-only refusal, under the API's own quota lease.
 */
export function mountPublic(api, { settlement, status, deployment, allowedOrigins = [] }) {
  const relay = settlement && createSettlementHandler(settlement);
  const origins = new Set(allowedOrigins);
  // A supplied Origin must be an approved HTTPS origin; non-browser relayers omit it.
  function originOf(headers = {}) {
    const origin = headers.origin;
    if (origin === undefined) return undefined;
    if (!origins.has(origin) || headers['sec-fetch-site'] === 'cross-site') throw new ApiError('ORIGIN_DENIED');
    return origin;
  }
  const cors = origin => origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {};
  return {
    ...api,
    async handle(request, existingLease) {
      const [path, ...query] = String(request.path ?? '').split('?');
      if (!['/v1/health', '/v1/config'].includes(path) && !path.startsWith('/v1/settlement/')) {
        return api.handle(request, existingLease);
      }
      let lease = existingLease;
      try {
        lease ??= api.begin(request);
        const bytes = bodyBytes(request.body);
        if (RELAY_ROUTE.test(path)) {
          if (request.method !== 'POST') throw new ApiError('METHOD_NOT_ALLOWED');
          if (bytes > MAX_BODY_BYTES) throw new ApiError('PAYLOAD_TOO_LARGE');
          if (bytes || query.length) throw new ApiError('INVALID_ARGUMENT');
          const origin = originOf(request.headers);
          if (!relay) throw new ApiError('UNAVAILABLE');
          const out = await relay({ method: 'POST', path });
          return { ...out, headers: { ...HEADERS, ...out.headers, ...cors(origin) } };
        }
        // Everything else here is a read-only public journal.
        if (request.method !== 'GET' || bytes) throw new ApiError('METHOD_NOT_ALLOWED');
        if (path.startsWith('/v1/settlement/')) {
          if (!relay) throw new ApiError('UNAVAILABLE');
          return await relay(request);
        }
        const ready = await status();
        return {
          status: 200,
          headers: HEADERS,
          body: JSON.stringify(path === '/v1/health'
            ? { ok: true, freePlay: true, paidReady: ready.enabled, paidReasons: ready.reasons }
            : { chainId: 1, rulesHash: RULES_HASH, deployment, freePlay: true, paidReady: ready.enabled }),
        };
      } catch (error) { return api.errorReply(error); }
      finally { lease?.release(); }
    },
  };
}

/** The assembled HTTP surface: API, projection reads, public journal/relay, and drain-on-close. */
export function createAssembledApi(options, { allowedOrigins = [], clock = Date.now, monotonicClock = () => performance.now(), limits } = {}) {
  const underlying = createApi({ ...options, allowedOrigins, clock, monotonicClock, ...(limits ? { limits } : {}) });
  let closed;
  const base = { ...underlying, close: () => closed ??= underlying.close() };
  const projections = mountProjectionReads(base, { projections: options.projections, allowedOrigins });
  const gate = createPaidGate({ ...options, clock });
  const mounted = mountPublic(projections, {
    settlement: options.settlement, deployment: options.deployment ?? null, allowedOrigins,
    async status() {
      const result = await gate.inspect();
      if (!options.startWitness) {
        result.enabled = false;
        result.reasons.push({ code: 'WITNESS_ANCHOR_UNAVAILABLE', component: 'witness' });
      }
      return result;
    },
  });
  const pending = new Set();
  const track = handle => async (...args) => {
    const task = handle(...args);
    pending.add(task);
    try { return await task; } finally { pending.delete(task); }
  };
  return {
    ...mounted,
    handle: track(mounted.handle),
    message: track(mounted.message),
    async close() {
      await mounted.close();
      await Promise.allSettled(pending);
    },
  };
}
