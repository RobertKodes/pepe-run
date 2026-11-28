// Wires one role from its configuration: transports, chain evidence, durable stores and one signing adapter.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ScoreReservationStore } from '../../backend/store/score-reservations.mjs';
import { domainSeparator } from './util.mjs';
import { loadRoleConfig } from './config.mjs';
import { chainFromConfig } from './chain.mjs';
import { LiveWitness } from './witness.mjs';
import { AttestationService } from './service.mjs';
import { createPeerClient, createPublicClient, createRuntimeEvidenceClient, createRemoteSigner, createWitnessRecordClient, listen } from './transport.mjs';

export function buildRole(role, { env = process.env, fetchImpl, readFile, beforeSign } = {}) {
  const loaded = loadRoleConfig(role, env, readFile);
  if (!loaded.ok) return { status: 'unavailable', role, missing: loaded.missing };
  const c = loaded.config;
  mkdirSync(c.dataDir, { recursive: true });
  const peer = (p) => createPeerClient({ ...p, selfId: c.selfId, ...(fetchImpl ? { fetchImpl } : {}) });
  const chain = chainFromConfig({ ...c, arcade: c.ledger }, { fetchImpl });
  const domain = { chainId: c.chainId, ledger: c.ledger };
  const runtime = createRuntimeEvidenceClient(peer(c.runtime), { domain });
  const remoteSign = createRemoteSigner(peer(c.signer), c.signer.keyId);
  const signDigest = async (digest, verified, checkCanonical) => {
    await beforeSign?.(digest, verified, checkCanonical);
    return remoteSign(digest);
  };
  const reservations = new ScoreReservationStore(join(c.dataDir, `${role}-reservations.sqlite`), { role, domainSeparator: domainSeparator({ chainId: c.chainId, ledger: c.ledger }) });
  let witness = null, witnessSource;
  if (role === 'replay-verifier') { witness = new LiveWitness(join(c.dataDir, 'witness.sqlite')); witnessSource = witness; }
  else witnessSource = createWitnessRecordClient(peer(c.replayVerifier), { domain });
  const service = new AttestationService({ role, address: c.signer.address, signDigest, reservations, evidenceDbPath: join(c.dataDir, `${role}-evidence.sqlite`),
    runtime, witness: witnessSource, chain, config: { chainId: c.chainId, ledger: c.ledger },
    ...(role === 'score-authority' ? { peerEvidence: createPublicClient({ baseUrl: c.replayVerifier.baseUrl, fetchImpl }), replayVerifierAddress: c.replayVerifier.address } : {}) });
  const peers = role === 'replay-verifier' ? c.witness.peers : {};
  const handle = service.handler({ selfId: c.selfId, peers, witness, runtimePeers: c.witness?.runtimePeers ?? [], scoreAuthorityPeers: c.witness?.recordPeers ?? [] });
  return { status: 'ready', role, config: c, service, witness, runtime, handle, close() { service.close(); witness?.close(); reservations.close(); } };
}

/** Process entry: serve, then attest every newly terminal run listed by the runtime's verifier index. */
export async function main(role) {
  let built;
  try { built = buildRole(role); } catch (e) { console.log(JSON.stringify({ status: 'refused', role, code: e.code ?? 'INTERNAL', message: e.message })); process.exitCode = 2; return; }
  if (built.status !== 'ready') { console.log(JSON.stringify(built)); process.exitCode = 2; return; }
  const server = await listen(built.handle, built.config.bind);
  console.log(JSON.stringify({ status: 'serving', role, signer: built.service.address, port: built.config.bind.port }));
  let after = { at: 0, id: '' }, stopping = false;
  const stop = () => { stopping = true; server.close(); built.close(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  while (!stopping) {
    try {
      const page = await built.runtime.index({ after, limit: 100 });
      for (const row of page) {
        const r = await built.service.attest(row.id);
        if (!['incomplete', 'withheld'].includes(r.status)) after = { at: row.terminal_at, id: row.id };
        console.log(JSON.stringify({ sessionId: row.id, status: r.status, reason: r.reason ?? null }));
      }
    } catch (e) { console.error(JSON.stringify({ status: 'unavailable', code: e.code ?? 'INTERNAL' })); }
    await new Promise(r => setTimeout(r, built.config.pollMs));
  }
}
