import { fail } from './errors.mjs';

export const APPROVAL_CHECKS = Object.freeze(['security', 'infrastructure', 'legal', 'rights', 'services']);
const functions = (value, names) => names.every(k => typeof value?.[k] === 'function');
// Trusted composition supplies fresh, independently checked approvals. Never take a gate value from
// a request, an environment switch, the presence of a signer, or a client's eligibility claim.
export function createPaidGate({ admission, runtime, indexer, readiness, clock = Date.now }) {
  let pending;
  async function checkReport() {
    // Only one outstanding health/approval probe, even if its remote provider never returns.
    if (!pending) {
      const p = Promise.resolve().then(() => readiness.check({ operation: 'readiness' }));
      pending = p; p.finally(() => { if (pending === p) pending = null; }).catch(() => {});
    }
    let timer;
    try { return await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })]); }
    finally { clearTimeout(timer); }
  }
  async function inspect(session, operation = 'readiness') {
    const reasons = [];
    const add = (code, component) => reasons.push({ code, component });
    if (!functions(admission, ['requestChallenge', 'createSession', 'authenticateSession', 'requestAdmission'])) add('ADMISSION_UNAVAILABLE', 'admission');
    if (!functions(runtime, ['start', 'input', 'snapshot', 'disconnect', 'reconnect', 'refresh', 'finish', 'result'])) add('RUNTIME_UNAVAILABLE', 'runtime');
    if (!functions(indexer, ['resolveEntry']) || !functions(indexer?.readModels, ['entry', 'inventory', 'week', 'leaderboard'])) add('INDEXER_UNAVAILABLE', 'indexer');
    if (!functions(readiness, ['check', 'assertAllowed'])) add('APPROVALS_UNAVAILABLE', 'approvals');
    else {
      let report;
      try { report = await checkReport(); } catch {}
      const now = clock();
      if (!Number.isSafeInteger(report?.expiresAtMs) || report.expiresAtMs <= now || report.expiresAtMs > now + 30000) add('READINESS_STALE', 'approvals');
      for (const k of APPROVAL_CHECKS) if (report?.checks?.[k] !== true) add(k.toUpperCase() + '_NOT_APPROVED', k);
    }
    return { enabled: reasons.length === 0, reasons };
  }
  return Object.freeze({
    inspect,
    async assertAllowed(session, operation) {
      const report = await inspect(session, operation);
      if (!report.enabled) fail('PAID_DISABLED', report.reasons);
      let allowed = false;
      try { allowed = await readiness.assertAllowed({ ...session.credential, action: session.action, sku: session.sku, expiresAt: Math.floor(session.expiresAtMs / 1000) }) === true; } catch {}
      if (!allowed) fail('PAID_DISABLED', [{ code: 'ELIGIBILITY_NOT_APPROVED', component: 'eligibility' }]);
    },
  });
}
