// Role-isolated adapters. Each score service owns exactly one signer and a durable digest claim store.
// Raw keys never enter this module. Signatures are checked structurally; RunVerifier recovers the signer.
import { fail, isHex, admissionDigest, scoreDigest, domainSeparator, canonicalJSON } from './hashing.mjs';

export const ROLES = Object.freeze(['admission-authority', 'score-authority', 'replay-verifier']);
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const addressOK = a => isHex(a, 20) && BigInt(a) !== 0n;

export function checkSignatureShape(sig) {
  if (!isHex(sig, 65)) fail('INVALID_SIGNATURE');
  const r = BigInt('0x' + sig.slice(2, 66)), s = BigInt('0x' + sig.slice(66, 130)), v = parseInt(sig.slice(130), 16);
  if (r === 0n || r >= N || s === 0n || s > HALF_N || (v !== 27 && v !== 28)) fail('INVALID_SIGNATURE');
  return sig.toLowerCase();
}
/** claimScore(request) must atomically persist-or-compare the whole request and return it AFTER durability.
 * Unique key: (domainSeparator, sessionId), NOT role, digest, expiry or rulesHash.
 * A retry may sign the exact same digest; a different digest/root must fail even after restart.
 */
export function createSignerAdapter({ role, address, signDigest, claimScore }) {
  if (!ROLES.includes(role) || !addressOK(address) || typeof signDigest !== 'function') fail('INVALID_SIGNER');
  if (role !== 'admission-authority' && typeof claimScore !== 'function') fail('DURABLE_SCORE_CLAIM_REQUIRED');
  const identity = { role, address: address.toLowerCase() };
  if (role === 'admission-authority') {
    // Existing admission service adapters expose sign(digest). Keep that admission-only interface.
    const sign = async digest => {
      if (!isHex(digest, 32)) fail('INVALID_DIGEST');
      return checkSignatureShape(await signDigest(digest));
    };
    return Object.freeze({ ...identity, sign,
      async signAdmission(domain, admission) { return sign(admissionDigest(domain, admission)); },
    });
  }
  return Object.freeze({ ...identity,
    async signScore(domain, score, { terminalRoot } = {}) {
      if (!isHex(terminalRoot, 32)) fail('TERMINAL_ROOT_REQUIRED');
      const digest = scoreDigest(domain, score);
      const claim = Object.freeze({ domainSeparator: domainSeparator(domain), sessionId: score.sessionId.toLowerCase(), digest, terminalRoot: terminalRoot.toLowerCase() });
      const stored = await claimScore(claim);
      if (canonicalJSON(stored) !== canonicalJSON(claim)) fail('SCORE_CONFLICT');
      return Object.freeze({ ...identity, digest, signature: checkSignatureShape(await signDigest(digest)) });
    },
  });
}
export const createAdmissionAdapter = args => createSignerAdapter({ ...args, role: 'admission-authority' });
export const createScoreAuthorityAdapter = args => createSignerAdapter({ ...args, role: 'score-authority' });
export const createReplayVerifierAdapter = args => createSignerAdapter({ ...args, role: 'replay-verifier' });
export function assertDistinctScoreSigners(authority, replayVerifier) {
  if (authority?.role !== 'score-authority' || replayVerifier?.role !== 'replay-verifier' || !addressOK(authority.address) || !addressOK(replayVerifier.address) || authority.address.toLowerCase() === replayVerifier.address.toLowerCase()) fail('INVALID_ROLES');
  return true;
}
/** Service startup guard. Operational separation also requires independent operators, keys and storage. */
export function assertServiceRoles(adapters) {
  if (!Array.isArray(adapters) || adapters.some(a => !ROLES.includes(a?.role))) fail('INVALID_ROLES');
  const roles = new Set(adapters.map(a => a.role));
  if (roles.has('score-authority') && roles.has('replay-verifier')) fail('COMBINED_SCORE_AUTHORITY');
  return true;
}
export async function signAdmission(adapter, domain, admission) {
  if (adapter?.role !== 'admission-authority' || !addressOK(adapter.address)) fail('INVALID_ROLES');
  if (typeof adapter.signAdmission === 'function') return checkSignatureShape(await adapter.signAdmission(domain, admission));
  if (typeof adapter.sign === 'function') return checkSignatureShape(await adapter.sign(admissionDigest(domain, admission)));
  fail('INVALID_ROLES');
}
export async function signScoreAuthority(adapter, domain, score, terminal) {
  if (adapter?.role !== 'score-authority' || typeof adapter.signScore !== 'function') fail('INVALID_ROLES');
  return adapter.signScore(domain, score, terminal);
}
export async function signReplayScore(adapter, domain, score, terminal) {
  if (adapter?.role !== 'replay-verifier' || typeof adapter.signScore !== 'function') fail('INVALID_ROLES');
  return adapter.signScore(domain, score, terminal);
}
/** Compatibility name now signs ONE half only. Old (authority, replayVerifier, domain, score) fails closed. */
export async function signScore(adapter, domain, score, terminal) {
  if (domain?.role) fail('COMBINED_SCORE_AUTHORITY');
  if (adapter?.role === 'score-authority') return signScoreAuthority(adapter, domain, score, terminal);
  return signReplayScore(adapter, domain, score, terminal);
}
/** Assembly has no key or signing callback. Chain verification remains mandatory. */
export function combineScoreAttestations(authority, replayVerifier, expected) {
  assertDistinctScoreSigners(authority, replayVerifier);
  if (!expected || authority.address.toLowerCase() !== expected.authority?.toLowerCase() || replayVerifier.address.toLowerCase() !== expected.replayVerifier?.toLowerCase() || authority.digest !== replayVerifier.digest || !isHex(authority.digest, 32)) fail('INVALID_ROLES');
  return { digest: authority.digest, authoritySignature: checkSignatureShape(authority.signature), replaySignature: checkSignatureShape(replayVerifier.signature) };
}
