// Transport errors are deliberately independent of adapter messages, paths and secrets.
export class ApiError extends Error {
  constructor(code, details) { super(code); this.name = 'ApiError'; this.code = code; this.details = details; }
}
export const fail = (code, details) => { throw new ApiError(code, details); };
const groups = {
  400: ['INVALID_ARGUMENT', 'BAD_JSON', 'WRONG_CHAIN', 'ACTION_SKU_MISMATCH', 'SCHEMA', 'INVALID_PATH'],
  401: ['UNAUTHENTICATED', 'INVALID_SESSION', 'EXPIRED', 'TOKEN_EXPIRED', 'WALLET_SIGNATURE_INVALID', 'WALLET_SIGNATURE_MISMATCH', 'CHALLENGE_INVALID', 'CHALLENGE_EXPIRED', 'CHALLENGE_USED'],
  403: ['ORIGIN_DENIED', 'CSRF_INVALID', 'WALLET_MISMATCH', 'NOT_ELIGIBLE', 'EVIDENCE_DENIED', 'SESSION_SCOPE_MISMATCH', 'ORIGIN_NOT_APPROVED'],
  404: ['NOT_FOUND'],
  405: ['METHOD_NOT_ALLOWED'],
  409: ['ENTRY_USED', 'ENTRY_CLOSED', 'SESSION_NOT_LIVE', 'STALE_GENERATION', 'INPUT_ORDER', 'INPUT_CONFLICT', 'INPUT_STATE', 'INPUT_LATE', 'INPUT_TOO_EARLY', 'INPUT_ZERO_LENGTH', 'DEADLINE_PASSED', 'SEED_NOT_READY', 'TERMINAL_UNSEALED', 'WITNESS_UNSEALED', 'WITNESS_CONFLICT', 'WITNESS_TIMING', 'WITNESS_SEALED', 'WITNESS_INCOMPLETE', 'WITNESS_PENDING', 'ADMISSION_USED', 'ADMISSION_EXPIRED', 'ADMISSION_IN_PROGRESS', 'POLICY_CHANGED', 'RECOVERY_REQUIRED', 'RUNTIME_BEHIND', 'TRANSPORT_IN_USE', 'NOT_ACTIVE', 'REORGED', 'LEASE_EXPIRED', 'NOT_DISCONNECTED', 'RECONNECT_USED', 'RECOVERY_EXPIRED', 'EPOCH_SETTLED', 'IDEMPOTENCY_CONFLICT', 'ADMISSION_UNLINKED', 'MANIFEST_STALE'],
  413: ['PAYLOAD_TOO_LARGE', 'EVIDENCE_TOO_LARGE'],
  415: ['UNSUPPORTED_MEDIA_TYPE'],
  429: ['RATE_LIMITED', 'CAPACITY', 'BACKPRESSURE'],
  503: ['PAID_DISABLED', 'UNAVAILABLE', 'WITNESS_UNAVAILABLE', 'POLICY_UNAVAILABLE', 'EVIDENCE_UNAVAILABLE', 'FINALITY_UNAVAILABLE', 'FINALITY_STALE', 'AUTHORITY_UNAVAILABLE', 'CUSTODY_UNAVAILABLE', 'STORAGE_PROTECTION_REQUIRED', 'TIME_SOURCE_REQUIRED', 'CLOCK_FAULT', 'CLOSED', 'PEER_UNAUTHENTICATED'],
};
const statuses = new Map(Object.entries(groups).flatMap(([n, codes]) => codes.map(code => [code, Number(n)])));
export function publicError(error) {
  const code = statuses.has(error?.code) ? error.code : 'INTERNAL';
  return { status: statuses.get(code) ?? 500, error: { code, message: code,
    ...(code === 'PAID_DISABLED' && error instanceof ApiError ? { reasons: error.details } : {}) } };
}
export function safeAdapterError(error) { return new ApiError(publicError(error).error.code); }
