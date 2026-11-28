// Private seed evidence (server/verifier only) versus redacted browser snapshots.
import { fail, isHex, deriveSeed, deriveSeedLegacyV1, canonicalJSON, sessionIdOf, CHAIN_ID, SEED_BLOCK_OFFSET, SEED_DERIVATION_VERSION, SEED_ENCODING, RULES_VERSION } from './hashing.mjs';

export const PRIVATE_SEED_FIELDS = Object.freeze(['seedSecret', 'seed', 'mix', 'rngState', 'courseKey', 'rngKey', 'rngCounter', 'nextSpawnMm', 'nextObstacleId', 'gapTicks', 'worldMm']);
/**
 * Full derivation evidence, bound to the immutable entryId. Created once per entry; a second call with a
 * different secret or block is a reselection and must be refused by the caller's storage (store unique key).
 */
export function buildSeedEvidence(input) {
  const { seed, mix } = deriveSeed(input);
  return Object.freeze({
    domain: 'PEPE_RUN_SEED_EVIDENCE_V2', rulesVersion: RULES_VERSION, seedDerivationVersion: SEED_DERIVATION_VERSION, seedEncoding: SEED_ENCODING,
    chainId: input.chainId ?? CHAIN_ID, ledger: input.ledger.toLowerCase(),
    entryId: String(input.entryId), sessionId: sessionIdOf(input.entryId), wallet: input.wallet.toLowerCase(),
    nonce: String(input.nonce), entryBlock: String(input.entryBlock), seedBlockOffset: SEED_BLOCK_OFFSET,
    seedBlockNumber: String(input.seedBlockNumber), seedBlockHash: input.seedBlockHash.toLowerCase(),
    finality: input.finality ?? null, seedCommitment: input.seedCommitment.toLowerCase(),
    seedSecret: input.seedSecret.toLowerCase(), mix, seed,
  });
}
/** Re-derives and compares every field. Throws on any mismatch. */
export function verifySeedEvidence(ev) {
  if (ev?.domain !== 'PEPE_RUN_SEED_EVIDENCE_V2') fail('UNSUPPORTED_SEED_EVIDENCE');
  const again = buildSeedEvidence({ ...ev, finalized: true });
  if (canonicalJSON(again) !== canonicalJSON(ev)) fail('SEED_EVIDENCE_MISMATCH');
  return true;
}
/** Explicit read-only archive verifier. Finality still requires an independent canonical-chain check. */
export function verifySeedEvidenceLegacyV1(ev) {
  if (ev?.domain !== 'PEPE_RUN_SEED_EVIDENCE_V1') fail('UNSUPPORTED_SEED_EVIDENCE');
  const { seed, mix } = deriveSeedLegacyV1({ ...ev, finalized: true });
  if (seed !== ev.seed || mix !== ev.mix || ev.sessionId !== sessionIdOf(ev.entryId) || ev.seedBlockOffset !== SEED_BLOCK_OFFSET) fail('SEED_EVIDENCE_MISMATCH');
  return true;
}
/** Live snapshot safe for the browser: never seed, secret, mix or RNG state while the run is live. */
export function redactForBrowser(snapshot) {
  const walk = (v, depth = 0) => {
    if (depth > 32) fail('INVALID_ARGUMENT');
    if (Array.isArray(v)) return v.map(x => walk(x, depth + 1));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !PRIVATE_SEED_FIELDS.includes(k)).map(([k, x]) => [k, walk(x, depth + 1)]));
    return v;
  };
  return walk(snapshot);
}
export function assertRedacted(obj) {
  const walk = (v, depth = 0) => {
    if (depth > 32) fail('INVALID_ARGUMENT');
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (PRIVATE_SEED_FIELDS.includes(k)) fail('UNREDACTED', k); walk(x, depth + 1); }
  };
  walk(obj); return true;
}
export const isSessionId = (v) => isHex(v, 32);
