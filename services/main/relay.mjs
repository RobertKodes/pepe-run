import { ApiError } from '../api/index.mjs';

/**
 * Score relay and settlement policy for the assembled Settlement worker.
 * A valid doubly signed score is a payout path: it never depends on purchase readiness, the paid-play
 * approval report or the contract's purchase pause. It stays bound to the live canonical guard, the
 * current agreed finalized head and the operator's independent score/broadcast approvals.
 */
export function createRelayPolicy({ canonicalReady, assertCurrentHead, operator, domain, address, sign }) {
  if (typeof canonicalReady !== 'function' || typeof assertCurrentHead !== 'function' || typeof sign !== 'function' ||
      typeof operator?.allowScore !== 'function' || typeof operator?.allowBroadcast !== 'function') {
    throw new TypeError('Relay policy needs canonical, head, approval and signer adapters');
  }
  return {
    eligibility: { async check(input) {
      try { return canonicalReady() && await operator.allowScore(input) === true && canonicalReady(); } catch { return false; }
    } },
    signer: { address, async signDigest(digest) {
      if (!canonicalReady()) throw new ApiError('UNAVAILABLE');
      if (await operator.allowBroadcast({ ...domain, signer: address }) !== true) throw new ApiError('RELAY_NOT_APPROVED');
      await assertCurrentHead();
      return sign(digest);
    } },
    async approveBroadcast(input) {
      try { return canonicalReady() && await operator.allowBroadcast(input) === true && canonicalReady(); } catch { return false; }
    },
  };
}
