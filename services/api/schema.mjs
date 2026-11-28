import { isUtf8 } from 'node:buffer';
import { parseBoundedJSON, MAX_RUN_TICKS } from '../../game/replay-codec.mjs';
import { validate, CLIENT_EVENT_SCHEMA, ASSIGNED_EVENT_SCHEMA } from '../../backend/protocol/schemas.mjs';
import { validateWitnessHeader, advanceInputChain, terminalInputRoot } from '../../backend/protocol/witness.mjs';
import { fail } from './errors.mjs';

export const MAX_BODY_BYTES = 2048;
export const obj = (properties = {}, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
export const str = (maxLength, pattern, minLength = 1) => ({ type: 'string', minLength, maxLength, ...(pattern ? { pattern } : {}) });
export const int = (maximum = Number.MAX_SAFE_INTEGER, minimum = 0) => ({ type: 'integer', minimum, maximum });
export const ID = str(66, '^0x[0-9a-f]{64}$');
export const WALLET = str(42, '^0x[0-9a-fA-F]{40}$');
export const UINT = { ...str(78, '^(0|[1-9][0-9]{0,77})$'), uint256: true };
export const TOKEN = str(128, '^[A-Za-z0-9_-]{32,128}$');
const shortHex = str(32, '^[0-9a-f]{32}$');
const scope = { action: int(3, 1), sku: int(21) };
const run = { sessionId: ID, token: TOKEN };
const events = { type: 'array', items: CLIENT_EVENT_SCHEMA, minItems: 1, maxItems: 16 };
export const schemas = {
  challenge: obj({ wallet: WALLET, chainId: { const: 1 }, ...scope }),
  login: obj({ wallet: WALLET, chainId: { const: 1 }, challengeId: shortHex, nonce: shortHex, signature: str(132, '^0x[0-9a-fA-F]{130}$') }),
  empty: obj(),
  quote: obj({ ...scope, claims: { type: 'object', maxBytes: 1024 } }, ['action', 'sku']),
  start: obj({ entryId: UINT, requestId: str(128, '^[A-Za-z0-9._:-]+$') }),
  reconnect: obj({ sessionId: ID }), refresh: obj({ sessionId: ID }), result: obj({ sessionId: ID }),
  input: obj({ ...run, events }), snapshot: obj(run), disconnect: obj(run), finish: obj(run), attach: obj(run),
  auth: obj({ wallet: WALLET, csrfToken: TOKEN }),
  inventory: obj({ wallet: WALLET }),
  entry: obj({ entryId: UINT }),
  entries: obj({ wallet: WALLET, after: int(), limit: int(100, 1) }, ['wallet']),
  week: obj({ epoch: UINT }),
  leaderboard: obj({ epoch: UINT, limit: int(100, 1), after: obj({ distanceMeters: int(129600), entryId: { ...UINT, maxLength: 16 } }) }, ['epoch']),
  // player receipt hand-off (timed transcript): resume after the last held window, optionally acknowledging it
  receipts: obj({ entryId: UINT, after: int(Number.MAX_SAFE_INTEGER, -1), ack: int() }, ['entryId']),
  terminal: obj({ state: { enum: ['finished', 'expired', 'invalidated'] }, after: obj({ at: int(), id: str(66, '^(|0x[0-9a-f]{64})$', 0) }), limit: int(100, 1) }, []),
};
export function check(name, value) {
  try { validate(schemas[name], value); }
  catch { fail('INVALID_ARGUMENT'); }
  if (name === 'challenge' || name === 'quote') {
    const { action: a, sku: s } = value;
    if (!(a === 1 && s === 0 || a === 2 && s >= 1 && s <= 20 || a === 3 && s === 21)) fail('ACTION_SKU_MISMATCH');
  }
  return value;
}
export function decode(raw) {
  if (typeof raw !== 'string' && !Buffer.isBuffer(raw)) fail('BAD_JSON');
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) fail('PAYLOAD_TOO_LARGE');
  if (Buffer.isBuffer(raw)) { if (!isUtf8(raw)) fail('BAD_JSON'); raw = raw.toString('utf8'); }
  try { return parseBoundedJSON(raw, MAX_BODY_BYTES); } catch { fail('BAD_JSON'); }
}
export function wsMessage(raw) {
  const v = decode(raw);
  try { validate(obj({ id: str(64, '^[A-Za-z0-9._:-]+$'), op: { enum: ['auth', 'start', 'attach', 'input', 'snapshot', 'disconnect', 'reconnect', 'refresh', 'finish', 'result'] }, body: { type: 'object' } }), v); }
  catch { fail('INVALID_ARGUMENT'); }
  check(v.op, v.body); return v;
}
export function witnessBody(op, v) {
  try {
    const header = { type: 'object' };
    if (op === 'open') validate(obj({ header }), v);
    else if (op === 'append') {
      validate(obj({ header, previousRoot: ID, previousSeq: int(MAX_RUN_TICKS * 2), seq: int(MAX_RUN_TICKS * 2), tick: int(MAX_RUN_TICKS - 1), root: ID,
        events: { type: 'array', items: ASSIGNED_EVENT_SCHEMA, minItems: 1, maxItems: 16 } }), v);
      const next = advanceInputChain({ seq: v.previousSeq, tick: v.previousSeq === 0 ? 0 : v.events[0].tick, root: v.previousRoot }, v.events);
      // Cursor tick is not present in the wire protocol; the witness checks its stored cursor.
      if (next.root !== v.root || next.seq !== v.seq || next.tick !== v.tick) fail('INVALID_ARGUMENT');
    } else {
      validate(obj({ header, terminal: { type: 'object' }, terminalRoot: ID }), v);
      if (terminalInputRoot(v.header, v.terminal) !== v.terminalRoot) fail('INVALID_ARGUMENT');
    }
    validateWitnessHeader(v.header);
  } catch { fail('INVALID_ARGUMENT'); }
  return v;
}
