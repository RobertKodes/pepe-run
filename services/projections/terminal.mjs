import { verifyTerminal } from '../verifier/replay.mjs';
import { canonicalJSON, domainSeparator, scoreDigest } from '../../backend/protocol/hashing.mjs';
import { recoverAddress } from '../../backend/admission/secp256k1.mjs';
import { walletOf, hashOf, fail } from './validation.mjs';

/** Operator-only composition. The caller supplies real role addresses pinned from RunArcade and
 * authenticated runtime/witness clients. No signer, private key or client-submitted evidence enters.
 * Public attestation metadata is NOT authenticated by a Score signature. Replay it independently.
 */
export function createVerifiedTerminalSource({ config, runtime, witness, chain, authority, replay } = {}) {
  if (![1, 11155111].includes(config?.chainId)) fail('TERMINAL_CONFIG_REQUIRED');
  const ledger = walletOf(config.ledger), authorityAddress = walletOf(config.authorityAddress), replayVerifierAddress = walletOf(config.replayVerifierAddress);
  if ([ledger, authorityAddress, replayVerifierAddress].some(a => BigInt(a) === 0n) || authorityAddress === replayVerifierAddress) fail('TERMINAL_CONFIG_REQUIRED');
  if (![runtime?.reveal, witness?.record, chain?.entry, chain?.finalizedBlock, authority?.get, replay?.get].every(f => typeof f === 'function')) fail('TERMINAL_SOURCE_REQUIRED');
  const domain = { chainId: config.chainId, ledger };
  return Object.freeze({
    ...(typeof runtime.index === 'function' ? { index: page => runtime.index(page) } : {}),
    async verify(sessionId) {
      hashOf(sessionId);
      const [run, record, a, r] = await Promise.all([runtime.reveal(sessionId), witness.record(sessionId),
        authority.get('/v1/evidence/' + sessionId), replay.get('/v1/evidence/' + sessionId)]);
      let entry;
      const verified = await verifyTerminal({ sessionId, runtime: run, witness: record, config: domain,
        chain: { entry: async id => { entry = await chain.entry(id); return entry; }, finalizedBlock: n => chain.finalizedBlock(n) } });
      for (const [p, role, address] of [[a, 'score-authority', authorityAddress], [r, 'replay-verifier', replayVerifierAddress]]) {
        if (p?.status !== 'verified') fail('ATTESTATIONS_PENDING');
        if (p.role !== role || p.sessionId !== sessionId || p.signer?.toLowerCase() !== address ||
            p.domainSeparator !== domainSeparator(domain) || p.digest !== scoreDigest(domain, verified.score) ||
            canonicalJSON(p.score) !== canonicalJSON(verified.score) || p.terminalRoot !== verified.terminalRoot ||
            recoverAddress(p.digest, p.signature) !== address) fail('ATTESTATION_MISMATCH');
        for (const key of ['replayHash', 'stateHash', 'finalTick', 'reason', 'distanceMm', 'royalUsed']) {
          if (p[key] !== verified[key]) fail('TERMINAL_METADATA_MISMATCH');
        }
      }
      // Guard chain movement during replay and the multiple independently served evidence reads.
      const [currentEntry, currentSeed] = await Promise.all([chain.entry(entry.entryId), chain.finalizedBlock(verified.seedBlock.number)]);
      if (!currentEntry || currentEntry.entryBlockHash !== entry.entryBlockHash || currentEntry.seedCommitment !== entry.seedCommitment ||
          !currentSeed?.finalized || currentSeed.hash !== verified.seedBlock.hash) fail('TERMINAL_REORGED');
      return Object.freeze({ ...domain, entryId: entry.entryId, wallet: entry.wallet, epoch: String(entry.epoch), royal: entry.royal,
        entryBlockHash: entry.entryBlockHash, seedCommitment: entry.seedCommitment, rulesHash: entry.rulesHash,
        distanceMeters: Number(verified.distanceMeters), distanceMm: verified.distanceMm, finalTick: verified.finalTick,
        reason: verified.reason, royalUsed: verified.royalUsed, replayHash: verified.replayHash, terminalRoot: verified.terminalRoot,
        stateHash: verified.stateHash, digest: verified.digest, seedBlock: verified.seedBlock });
    },
  });
}
