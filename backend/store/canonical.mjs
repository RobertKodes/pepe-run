// Shared private sink protocol. Callers authenticate the indexer; a content digest is not authority.
import { canonicalJSON, keccakText, isHex } from '../protocol/hashing.mjs';

export const RECOVERY_SINKS = Object.freeze(['store', 'admission', 'projections', 'settlement']);
export const recoveryBody = value => canonicalJSON(value, 16 << 20);
export function makeRecovery(body) { return { ...body, id: keccakText(recoveryBody(body)) }; }
export function checkRecovery(value) {
  const { id, ...body } = value ?? {};
  if (!isHex(id, 32) || keccakText(recoveryBody(body)) !== id || ![1, 11155111].includes(body.chainId) ||
      !isHex(body.ledger, 20) || !Number.isSafeInteger(body.generation) || body.generation < 1 ||
      !Number.isSafeInteger(body.fork?.number) || body.fork.number < 0 || !isHex(body.fork?.hash, 32) ||
      !Array.isArray(body.entries) || !Array.isArray(body.admissions) || !Array.isArray(body.settlements)) {
    throw Object.assign(new Error('RECOVERY_INVALID'), { code: 'RECOVERY_INVALID' });
  }
  return recoveryBody(value);
}
