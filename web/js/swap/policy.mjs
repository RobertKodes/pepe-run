// Public swap policy (schema peperun-swap-policy/1). The operator/assembly publishes it as a same-origin JSON file named by
// <meta name="peperun-swap-policy" content="…json">. No policy ships: absent, invalid or unreachable means "Swap unavailable".
// The file carries public data only. Every key is whitelisted; anything else (keys, secrets, prices, quotes) is refused.
//
// {
//   "schema": "peperun-swap-policy/1",
//   "chainId": 1,
//   "enabled": true,
//   "approvalRef": "<legal/eligibility approval id, 3..128 of [A-Za-z0-9._:/-]>",
//   "eligibility": { "endpoint": "/v1/…" },          // POST {wallet} on the published game API origin -> {"eligible": true|false}
//   "route": { "poolId", "poolManager", "stateView", "quoter", "router", "imd" }, // must equal web/js/swap/route.mjs pins exactly
//   "limits": { "maxSlippageBps": 1..500, "maxDeadlineS": 60..1200, "maxAmountOutImd": "<decimal IMD>" },  // optional, tighten only
//   "build": { "commit": "<40 hex>" }                 // optional, assembly's build binding (informational, public)
// }
import { CONTRACTS, POOL_ID, LIMITS, IMD_DECIMALS } from './route.mjs';
import { parseUnits } from './encode.mjs';

export const POLICY_SCHEMA = 'peperun-swap-policy/1';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const onlyKeys = (o, allowed, required = []) => plain(o) && Object.keys(o).every((k) => allowed.includes(k)) && required.every((k) => Object.hasOwn(o, k));

/** Route binding the policy must restate; built from the pins, never from the policy. */
export const ROUTE_BINDING = Object.freeze({ poolId: POOL_ID, poolManager: CONTRACTS.poolManager.address, stateView: CONTRACTS.stateView.address,
  quoter: CONTRACTS.quoter.address, router: CONTRACTS.router.address, imd: CONTRACTS.imd.address });

/** Validate a parsed policy document. Returns {ok, reasons, public} — `public` is a frozen copy of the whitelisted data. */
export function validatePolicyDocument(doc) {
  const bad = (r) => Object.freeze({ ok: false, reasons: Object.freeze([r]), public: null });
  if (!onlyKeys(doc, ['schema', 'chainId', 'enabled', 'approvalRef', 'eligibility', 'route', 'limits', 'build'], ['schema', 'chainId', 'enabled', 'approvalRef', 'eligibility', 'route'])) return bad('SWAP_POLICY_INVALID');
  if (doc.schema !== POLICY_SCHEMA || doc.chainId !== 1 || typeof doc.enabled !== 'boolean') return bad('SWAP_POLICY_INVALID');
  if (typeof doc.approvalRef !== 'string' || !/^[A-Za-z0-9._:/-]{3,128}$/.test(doc.approvalRef)) return bad('APPROVAL_MISSING');
  if (!onlyKeys(doc.eligibility, ['endpoint'], ['endpoint']) || typeof doc.eligibility.endpoint !== 'string'
    || !/^\/v1\/[a-z0-9][a-z0-9/-]{0,62}$/.test(doc.eligibility.endpoint) || doc.eligibility.endpoint.includes('//')) return bad('ELIGIBILITY_CHECK_MISSING');
  const rk = Object.keys(ROUTE_BINDING);
  if (!onlyKeys(doc.route, rk, rk)) return bad('SWAP_ROUTE_MISMATCH');
  for (const k of rk) if (!same(doc.route[k], ROUTE_BINDING[k]) || (k !== 'poolId' && !ADDR.test(doc.route[k]))) return bad('SWAP_ROUTE_MISMATCH');
  const limits = { maxSlippageBps: LIMITS.maxSlippageBps, maxDeadlineS: LIMITS.maxDeadlineS, maxAmountOut: LIMITS.maxAmountOut };
  if (doc.limits !== undefined) {
    if (!onlyKeys(doc.limits, ['maxSlippageBps', 'maxDeadlineS', 'maxAmountOutImd'])) return bad('SWAP_POLICY_INVALID');
    const { maxSlippageBps: s, maxDeadlineS: d, maxAmountOutImd: a } = doc.limits;
    if (s !== undefined) { if (!Number.isInteger(s) || s < LIMITS.minSlippageBps || s > LIMITS.maxSlippageBps) return bad('SWAP_POLICY_INVALID'); limits.maxSlippageBps = s; }
    if (d !== undefined) { if (!Number.isInteger(d) || d < LIMITS.minDeadlineS || d > LIMITS.maxDeadlineS) return bad('SWAP_POLICY_INVALID'); limits.maxDeadlineS = d; }
    if (a !== undefined) {
      let v; try { v = parseUnits(a, IMD_DECIMALS); } catch { return bad('SWAP_POLICY_INVALID'); }
      if (v <= 0n || v > LIMITS.maxAmountOut) return bad('SWAP_POLICY_INVALID'); limits.maxAmountOut = v;
    }
  }
  if (doc.build !== undefined && !(onlyKeys(doc.build, ['commit'], ['commit']) && /^[0-9a-f]{40}$/.test(doc.build.commit))) return bad('SWAP_POLICY_INVALID');
  const pub = Object.freeze({ schema: POLICY_SCHEMA, chainId: 1, enabled: doc.enabled, approvalRef: doc.approvalRef,
    eligibilityEndpoint: doc.eligibility.endpoint, route: ROUTE_BINDING, limits: Object.freeze(limits), build: doc.build ? Object.freeze({ commit: doc.build.commit }) : null });
  return Object.freeze({ ok: true, reasons: Object.freeze([]), public: pub });
}

/** Eligibility check bound to the published game API origin (credentials omitted; the answer is a public yes/no). */
export function eligibilityCheck({ apiBase, endpoint, fetch }) {
  return async function eligibility(account) {
    if (typeof account !== 'string' || !ADDR.test(account)) throw Object.assign(new Error(), { code: 'ELIGIBILITY_UNAVAILABLE' });
    const res = await fetch(new URL(endpoint, apiBase).toString(), { method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: account.toLowerCase() }) });
    if (!res.ok) throw Object.assign(new Error(), { code: 'ELIGIBILITY_UNAVAILABLE' });
    const j = await res.json();
    if (!plain(j) || typeof j.eligible !== 'boolean') throw Object.assign(new Error(), { code: 'ELIGIBILITY_UNAVAILABLE' });
    return Object.freeze({ eligible: j.eligible });
  };
}

/**
 * Load the published policy. Returns {status, reasons, policy, public}:
 *   status 'none' (no meta), 'unreachable', 'invalid' or 'loaded'. `policy` is the createSwapClient policy
 *   ({enabled, approvalRef, eligibility(fn)}) or null. Without an API origin the eligibility check is missing.
 */
export async function loadSwapPolicy({ url, apiBase, fetch = globalThis.fetch } = {}) {
  const out = (status, reasons, policy = null, pub = null) => Object.freeze({ status, reasons: Object.freeze(reasons), policy, public: pub });
  if (!url) return out('none', ['SWAP_POLICY_MISSING']);
  let doc;
  try {
    const res = await fetch(url, { credentials: 'omit', redirect: 'error', cache: 'no-store' });
    if (!res.ok) return out(res.status === 404 ? 'none' : 'unreachable', [res.status === 404 ? 'SWAP_POLICY_MISSING' : 'SWAP_POLICY_UNREACHABLE']);
    doc = await res.json();
  } catch { return out('unreachable', ['SWAP_POLICY_UNREACHABLE']); }
  const v = validatePolicyDocument(doc);
  if (!v.ok) return out('invalid', [...v.reasons]);
  const policy = Object.freeze({ enabled: v.public.enabled, approvalRef: v.public.approvalRef,
    eligibility: apiBase ? eligibilityCheck({ apiBase, endpoint: v.public.eligibilityEndpoint, fetch }) : undefined });
  return out('loaded', [], policy, v.public);
}
