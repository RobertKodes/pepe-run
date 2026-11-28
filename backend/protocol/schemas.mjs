// Bounded JSON Schema subset for runtime and API transports. No coercion or dropped fields.
import { fail, canonicalJSON, MAX_UINT256 } from './hashing.mjs';
import { MAX_RUN_TICKS, MAX_OBSTACLES, parseBoundedJSON } from '../../game/replay-codec.mjs';

export const MAX_BATCH_EVENTS = 16;
export const MAX_MESSAGE_BYTES = 2048;
export const MAX_REQUEST_ID_LENGTH = 128;
export const MAX_TOKEN_LENGTH = 256;
const str = (minLength, maxLength, pattern) => ({ type: 'string', minLength, maxLength, ...(pattern ? { pattern } : {}) });
const integer = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const H32 = str(66, 66, '^0x[0-9a-f]{64}$');
const ADDR = str(42, 42, '^0x[0-9a-f]{40}$');
const UINT = { ...str(1, 78, '^(0|[1-9][0-9]{0,77})$'), uint256: true };
const SIG = str(132, 132, '^0x[0-9a-f]{130}$');
const TOKEN = str(1, MAX_TOKEN_LENGTH);
const REQUEST_ID = str(1, MAX_REQUEST_ID_LENGTH);
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const arr = (items, maxItems, minItems = 0) => ({ type: 'array', items, minItems, maxItems });
const ADMISSION = obj({ wallet: ADDR, action: { ...integer(1, 3), enum: [1, 2, 3] }, sku: integer(0, 21), epoch: UINT, nonce: UINT, expiry: UINT, rulesHash: H32, termsHash: H32, policyHash: H32, seedCommitment: H32 });
const SCORE = obj({ wallet: ADDR, sessionId: H32, epoch: UINT, distanceMeters: UINT, royal: { type: 'boolean' }, seedCommitment: H32, rulesHash: H32, replayHash: H32, expiry: UINT });
const ACTION = { type: 'string', enum: ['jump_start', 'jump_end', 'duck_start', 'duck_end'], maxLength: 10 };
export const CLIENT_EVENT_SCHEMA = obj({ seq: integer(1, MAX_RUN_TICKS * 2), action: ACTION, clientTick: integer(0, MAX_RUN_TICKS - 1) });
export const ASSIGNED_EVENT_SCHEMA = obj({ seq: integer(1, MAX_RUN_TICKS * 2), tick: integer(1, MAX_RUN_TICKS - 1), action: ACTION });
const OBSTACLE = obj({ id: integer(1, MAX_RUN_TICKS), kind: { type: 'string', enum: ['ground_small', 'ground_tall', 'ground_wide', 'overhead'] }, xMm: integer(-10000, 16000), xPx: integer(-500, 800), widthPx: integer(1, 64), bottomPx: integer(0, 30), heightPx: integer(1, 120) });
const SNAPSHOT = obj({ sessionId: H32, seedCommitment: H32, seedBlockHash: H32, generation: integer(1), status: { type: 'string', enum: ['active', 'disconnected', 'finished', 'expired', 'invalidated', 'fenced'] },
  tick: integer(0, MAX_RUN_TICKS), distanceMm: integer(0, MAX_RUN_TICKS * 300), distanceM: integer(0, MAX_RUN_TICKS * 0.3), speedMmPerSec: integer(7000, 18000), heightPx: integer(0, 100),
  ducking: { type: 'boolean' }, alive: { type: 'boolean' }, royal: { type: 'boolean' }, livesLeft: integer(0, 1), royalUsed: { type: 'boolean' }, held: integer(0, 3), lastSeq: integer(0, MAX_RUN_TICKS * 2), cutoffAtMs: integer(0), obstacles: arr(OBSTACLE, MAX_OBSTACLES) });
const LIMITS = obj({ maxCatchUpTicks: integer(1, 60), checkpointEveryTicks: integer(1, MAX_RUN_TICKS), lateWindowTicks: integer(0, 12), aheadWindowTicks: integer(0, 6),
  maxEventsPerMessage: integer(1, MAX_BATCH_EVENTS), maxMessageBytes: integer(1, MAX_MESSAGE_BYTES), maxEventsPerSecond: integer(1, 20), idleDisconnectMs: integer(1, 60000),
  maxRunTicks: integer(1, MAX_RUN_TICKS), maxImpossibleInputs: integer(0, 8), expirySweepMs: integer(1, 60000), maxCheckpointsPerLoop: integer(1, 1024) });
const START_REQUEST = obj({ credential: TOKEN, entryId: UINT, requestId: REQUEST_ID });
const START_RESPONSE = obj({ sessionId: H32, token: TOKEN, generation: integer(1), royal: { type: 'boolean' }, epoch: UINT, tickRate: { const: 60 }, cutoffAtMs: integer(0), limits: LIMITS, snapshot: SNAPSHOT });
const INPUT_PAYLOAD = { ...arr(CLIENT_EVENT_SCHEMA, MAX_BATCH_EVENTS, 1), maxBytes: MAX_MESSAGE_BYTES };
export const ERROR_CODES = Object.freeze(['INVALID_ARGUMENT', 'UNAUTHENTICATED', 'WRONG_CHAIN', 'NOT_ELIGIBLE', 'ENTRY_CLOSED', 'EXPIRED', 'NONCE_USED', 'NOT_FOUND', 'SESSION_NOT_LIVE', 'STALE_GENERATION', 'INPUT_ORDER', 'INPUT_CONFLICT', 'INPUT_STATE', 'INPUT_LATE', 'INPUT_TOO_EARLY', 'INPUT_ZERO_LENGTH', 'PAYLOAD_TOO_LARGE', 'SEED_NOT_READY', 'REPLAY_MISMATCH', 'WITNESS_UNAVAILABLE', 'WITNESS_CONFLICT', 'SCORE_CONFLICT', 'DEADLINE_PASSED', 'ALREADY_SETTLED', 'RATE_LIMITED', 'INTERNAL']);
export const SCHEMAS = Object.freeze({
  error: obj({ error: obj({ code: { type: 'string', enum: ERROR_CODES }, message: str(1, 512), requestId: REQUEST_ID }, ['code', 'message']) }),
  walletAuthRequest: obj({ wallet: ADDR, chainId: { const: 1 }, nonce: str(32, 32, '^[0-9a-f]{32}$'), issuedAt: UINT, message: str(1, 4096), signature: SIG }),
  admissionRequest: obj({ wallet: ADDR, action: { ...integer(1, 3), enum: [1, 2, 3] }, sku: integer(0, 21), termsHash: H32, policyHash: H32 }),
  admissionResponse: obj({ ledger: ADDR, chainId: { const: 1 }, admission: ADMISSION, digest: H32, signature: SIG }),
  sessionStartRequest: START_REQUEST, sessionOpenRequest: START_REQUEST,
  sessionStartResponse: START_RESPONSE, sessionOpenResponse: START_RESPONSE,
  inputPayload: INPUT_PAYLOAD,
  inputBatchRequest: { ...obj({ sessionId: H32, token: TOKEN, events: INPUT_PAYLOAD }), maxBytes: MAX_MESSAGE_BYTES },
  inputBatchResponse: arr(obj({ seq: integer(1, MAX_RUN_TICKS * 2), tick: integer(1, MAX_RUN_TICKS - 1), duplicate: { type: 'boolean' } }, ['seq', 'tick']), MAX_BATCH_EVENTS, 1),
  assignedEvent: ASSIGNED_EVENT_SCHEMA,
  liveSnapshot: SNAPSHOT,
  replayResponse: obj({ sessionId: H32, replayHash: H32, rulesHash: H32, seedEvidence: { type: 'object', maxBytes: 8192 }, events: arr(ASSIGNED_EVENT_SCHEMA, MAX_RUN_TICKS * 2), distanceMeters: UINT, terminalRoot: H32 }),
  scoreAttestation: obj({ score: SCORE, digest: H32, authoritySignature: SIG, replaySignature: SIG }),
  leaderboardRead: obj({ epoch: UINT, ranking: { type: 'string', enum: ['paid', 'practice'] }, entries: arr(obj({ rank: integer(1), entryId: UINT, wallet: ADDR, distanceMeters: UINT, royal: { type: 'boolean' } }), 1000) }),
  settlementRead: obj({ epoch: UINT, status: { type: 'string', enum: ['open', 'closed', 'settled', 'rolled_over'] }, jackpot: UINT, winnerEntryId: { anyOf: [UINT, { type: 'null' }] }, winner: { anyOf: [ADDR, { type: 'null' }] }, txHash: { anyOf: [H32, { type: 'null' }] } }),
});
const typeOk = (t, v) => t === 'integer' ? Number.isSafeInteger(v) && !Object.is(v, -0) : t === 'null' ? v === null : t === 'array' ? Array.isArray(v) : t === 'object' ? (v !== null && Object.getPrototypeOf(v) === Object.prototype) : typeof v === t;
export function validate(schema, value, path = '$', depth = 0) {
  if (depth > 32) fail('SCHEMA', `${path} depth`);
  if (schema.anyOf) {
    if (!schema.anyOf.some(s => { try { validate(s, value, path, depth + 1); return true; } catch { return false; } })) fail('SCHEMA', `${path} anyOf`);
    return true;
  }
  if ('const' in schema && value !== schema.const) fail('SCHEMA', `${path} const`);
  if (schema.type && ![].concat(schema.type).some(t => typeOk(t, value))) fail('SCHEMA', `${path} type`);
  if (schema.enum && !schema.enum.includes(value)) fail('SCHEMA', `${path} enum`);
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) fail('SCHEMA', `${path} range`);
  if (typeof value === 'string') {
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) fail('SCHEMA', `${path} length`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail('SCHEMA', `${path} pattern`);
    if (schema.uint256 && BigInt(value) > MAX_UINT256) fail('SCHEMA', `${path} uint256`);
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? 0)) fail('SCHEMA', `${path} items`);
    if (schema.items) for (let i = 0; i < value.length; i++) validate(schema.items, value[i], `${path}[${i}]`, depth + 1);
  }
  if (schema.properties && typeOk('object', value)) {
    for (const k of schema.required ?? []) if (!Object.hasOwn(value, k)) fail('SCHEMA', `${path}.${k} required`);
    for (const k of Reflect.ownKeys(value)) {
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (!d.enumerable || !('value' in d)) fail('SCHEMA', `${path} descriptor`);
      if (Object.hasOwn(schema.properties, k)) validate(schema.properties[k], d.value, `${path}.${String(k)}`, depth + 1);
      else if (schema.additionalProperties === false) fail('SCHEMA', `${path}.${String(k)} unexpected`);
    }
  }
  if (schema.maxBytes !== undefined) {
    try { canonicalJSON(value, schema.maxBytes); } catch { fail('SCHEMA', `${path} bytes`); }
  }
  return true;
}
/** Reject wire size before parsing; dispatch adapters must also limit their raw HTTP/WS frame. */
export function decodeInputBatch(text) {
  if (typeof text !== 'string' || text.length > MAX_MESSAGE_BYTES || Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) fail('PAYLOAD_TOO_LARGE');
  let value; try { value = parseBoundedJSON(text, MAX_MESSAGE_BYTES); } catch { fail('INVALID_ARGUMENT'); }
  validate(SCHEMAS.inputPayload, value);
  return value;
}
