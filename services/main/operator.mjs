import { createSecretKey } from 'node:crypto';
import { createPeerClient } from '../verifier/transport.mjs';

export const APPROVALS = ['security', 'infrastructure', 'legal', 'rights', 'services'];

export function createOperatorAdapters(config, domain, fetchImpl, clock) {
  const client = settings => createPeerClient({ ...settings, fetchImpl, clock, allowInsecureHttp: false });
  const use = (name, prefix) => {
    const peer = client(config[name]);
    return (operation, input = {}) => peer.request('POST', prefix + '/' + operation, {
      domain, input: Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
    });
  };
  const approval = use('approvals', '/v1/approvals');
  const eligibility = use('eligibility', '/v1/eligibility');
  const custody = use('custody', '/v1/custody');
  const infrastructure = use('supervisor', '/v1/infrastructure');
  const allowed = (call, op, input) => call(op, input).then(response => response?.allowed === true);
  return {
    client,
    approvalReport: () => approval('report'),
    policySource: { getCurrentPolicy: () => approval('policy') },
    evidenceProvider: {
      assess: input => eligibility('assess', input),
      verify: input => allowed(eligibility, 'verify', input),
    },
    // The policy service receives scope and wallet, never the browser's dedicated bearer.
    allowPlayer: ({ wallet, origin, chainId, action, sku, expiresAt }) =>
      allowed(eligibility, 'player', { wallet, origin, chainId, action, sku, expiresAt }),
    allowScore: input => allowed(eligibility, 'score', input),
    allowBroadcast: input => allowed(approval, 'relay', input),
    protectedStorage: () => allowed(infrastructure, 'storage', {}),
    recovery: ({ session, run }) => infrastructure('recover', {
      sessionId: session?.id ?? run.session_id, generation: run.generation, leaseUntil: session?.lease_until ?? null,
      startedMs: run.started_ms, elapsedMs: run.elapsed_ms, wallHighMs: run.wall_high_ms,
    }),
    keyProvider: {
      activeKeyRef: () => custody('active').then(response => response?.keyRef),
      async getKey(keyRef) {
        const response = await custody('key', { keyRef });
        if (response?.keyRef !== keyRef || !/^[0-9a-f]{64}$/.test(response.key ?? '')) throw new Error('Custody key unavailable');
        const bytes = Buffer.from(response.key, 'hex');
        try { return createSecretKey(bytes); } finally { bytes.fill(0); }
      },
    },
  };
}
