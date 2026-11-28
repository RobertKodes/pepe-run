import { createPeerClient, createPublicClient, createRemoteSigner, createRuntimeEvidenceClient,
  createWitnessRecordClient } from '../verifier/transport.mjs';
import { Settlement, SettlementChain } from './index.mjs';

/** Wire the existing verifier, RPC and signer transports. Eligibility and approval are deployment inputs. */
export function buildSettlement({ chain, runtime, witness, authority, replay, eligibility, signer, ...options }) {
  const signDigest = createRemoteSigner(signer?.peer && createPeerClient(signer.peer), signer?.keyId);
  const publication = cfg => {
    const client = createPublicClient(cfg ?? {});
    return client && { get: id => client.get('/v1/evidence/' + id) };
  };
  return new Settlement({
    ...options,
    chain: new SettlementChain(chain),
    sources: {
      runtime: createRuntimeEvidenceClient(runtime && createPeerClient(runtime)),
      witness: createWitnessRecordClient(witness && createPeerClient(witness)),
      authority: publication(authority),
      replay: publication(replay),
      eligibility,
    },
    signer: { address: signer?.address, signDigest },
  });
}

/** Only the funded transaction signer and chain configuration are required for weekly settlement. */
export function buildKeeper({ chain, signer, deploymentBlock, ...options }) {
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 0) throw new TypeError('Invalid keeper deployment block');
  const signDigest = createRemoteSigner(createPeerClient({ ...signer?.peer, allowInsecureHttp: false }), signer?.keyId);
  return new Settlement({
    ...options, chain: new SettlementChain(chain), keeperStart: deploymentBlock,
    signer: { address: signer?.address, signDigest },
  });
}

const runPath = /^\/v1\/settlement\/runs\/(0x[0-9a-f]{64})(\/history|\/relay)?$/;
const weekPath = /^\/v1\/settlement\/weeks\/(0|[1-9][0-9]{0,19})$/;
const reply = (status, value) => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  body: JSON.stringify(value),
});
const missing = () => reply(404, { error: { code: 'NOT_FOUND' } });

/** Public route handler compatible with the existing verifier HTTP listener or an API router. */
export function createSettlementHandler(settlement) {
  return async ({ method, path }) => {
    try {
      const url = new URL(path, 'https://settlement.invalid');
      const { pathname, searchParams } = url;
      const limit = Number(searchParams.get('limit') ?? 100);
      const run = runPath.exec(pathname);
      const week = weekPath.exec(pathname);
      if (method === 'POST' && run?.[2] === '/relay') {
        const existing = settlement.status(run[1]);
        if (existing?.calldata) return reply(200, existing);
        return reply(200, await settlement.relay(run[1]));
      }
      if (method !== 'GET') return missing();
      if (pathname === '/v1/settlement/runs') {
        return reply(200, settlement.publicPage({ after: searchParams.get('after') ?? '', limit }));
      }
      if (run && !run[2]) {
        const status = settlement.status(run[1]);
        return status ? reply(200, status) : missing();
      }
      if (run?.[2] === '/history') {
        return reply(200, settlement.history(run[1], { after: Number(searchParams.get('after') ?? 0), limit }));
      }
      if (week) {
        const status = settlement.settlementStatus(week[1]);
        return status ? reply(200, status) : missing();
      }
      return missing();
    } catch (e) {
      const code = /^[A-Z_]{1,64}$/.test(e?.code ?? '') ? e.code : 'UNAVAILABLE';
      if (['SESSION_ID', 'PUBLIC_PAGE'].includes(code)) return reply(400, { error: { code } });
      if (['VALIDATION_BUSY', 'VALIDATION_IN_PROGRESS'].includes(code)) return reply(429, { error: { code } });
      return reply(503, { error: { code } });
    }
  };
}
