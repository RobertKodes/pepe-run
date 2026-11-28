// Live witness transport contract and deterministic hash-chain helpers. No signer or clock is hidden here.
import { abiEncode, canonicalJSON, fail, isHex, keccak256, keccakText, PROTOCOL_VERSION } from './hashing.mjs';
import { validate, ASSIGNED_EVENT_SCHEMA, MAX_BATCH_EVENTS, MAX_MESSAGE_BYTES } from './schemas.mjs';
import { MAX_RUN_TICKS } from '../../game/replay-codec.mjs';

export const LIVE_INPUT_TAG = 'PEPE_RUN_LIVE_INPUTS_V1';
export const INPUT_LINK_TAG = 'PEPE_RUN_INPUT_LINK_V1';
export const TERMINAL_TAG = 'PEPE_RUN_TERMINAL_V1';
const exact = (v, fields) => {
  if (!v || Object.getPrototypeOf(v) !== Object.prototype || Reflect.ownKeys(v).length !== fields.length || fields.some(k => !Object.hasOwn(v, k) || !('value' in Object.getOwnPropertyDescriptor(v, k)))) fail('INVALID_WITNESS');
};
const hex = (s, bytes = 32) => { if (!isHex(s, bytes) || s !== s.toLowerCase()) fail('INVALID_WITNESS'); };
const int = (n, max = MAX_RUN_TICKS) => { if (!Number.isSafeInteger(n) || Object.is(n, -0) || n < 0 || n > max) fail('INVALID_WITNESS'); };
const freeze = value => {
  if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
};
export function validateWitnessHeader(h) {
  exact(h, ['chainId', 'ledger', 'sessionId', 'rulesHash', 'seedCommitment']);
  if (![1, 11155111].includes(h.chainId)) fail('WRONG_CHAIN');
  hex(h.ledger, 20); hex(h.sessionId); hex(h.rulesHash); hex(h.seedCommitment);
  if (BigInt(h.ledger) === 0n || BigInt(h.sessionId) === 0n) fail('INVALID_WITNESS');
  return h;
}
export function initialInputRoot(header) {
  validateWitnessHeader(header);
  return keccakText(canonicalJSON({ domain: LIVE_INPUT_TAG, protocolVersion: PROTOCOL_VERSION, ...header }));
}
export const initialInputCursor = header => Object.freeze({ seq: 0, tick: 0, root: initialInputRoot(header) });
export function inputHashLink(previousRoot, event) {
  hex(previousRoot); validate(ASSIGNED_EVENT_SCHEMA, event);
  return keccak256(abiEncode(['bytes32', 'bytes32', 'bytes32'], [keccakText(INPUT_LINK_TAG), previousRoot, keccakText(canonicalJSON(event))]));
}
export function advanceInputChain(cursor, events) {
  exact(cursor, ['seq', 'tick', 'root']); int(cursor.seq, MAX_RUN_TICKS * 2); int(cursor.tick, MAX_RUN_TICKS - 1); hex(cursor.root);
  if ((cursor.seq === 0) !== (cursor.tick === 0)) fail('INVALID_WITNESS');
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_BATCH_EVENTS) fail('PAYLOAD_TOO_LARGE');
  try { canonicalJSON(events, MAX_MESSAGE_BYTES); } catch { fail('PAYLOAD_TOO_LARGE'); }
  let { seq, tick, root } = cursor;
  for (const event of events) {
    validate(ASSIGNED_EVENT_SCHEMA, event);
    if (event.seq !== seq + 1 || event.tick < tick) fail('INPUT_ORDER');
    root = inputHashLink(root, event); seq = event.seq; tick = event.tick;
  }
  return Object.freeze({ seq, tick, root });
}
/** Assigned tick for an admitted client event; controls still need per-button edge validation.
 * nextTick is the authoritative engine tick BEFORE applying its next input mask.
 */
export function assignInputTick(clientTick, nextTick, lastInputTick) {
  int(clientTick, MAX_RUN_TICKS - 1); int(nextTick, MAX_RUN_TICKS - 1); int(lastInputTick, MAX_RUN_TICKS - 1);
  if (clientTick < nextTick - 12) fail('INPUT_LATE');
  if (clientTick > nextTick + 6) fail('INPUT_TOO_EARLY');
  return Math.max(1, clientTick, nextTick, lastInputTick);
}
/** Terminal commits all ACKed inputs, including queued inputs that did not apply before termination.
 * finalTick counts applied masks; event at tick t applies only when t < finalTick.
 * stateHash is keccak256(UTF8 serializeState(rebuiltState)), never the debug FNV hash.
 */
export function terminalInputRoot(header, terminal) {
  validateWitnessHeader(header);
  exact(terminal, ['inputRoot', 'lastSeq', 'lastTick', 'finalTick', 'appliedSeq', 'reason', 'stateHash', 'replayHash']);
  hex(terminal.inputRoot); hex(terminal.stateHash); hex(terminal.replayHash);
  int(terminal.lastSeq, MAX_RUN_TICKS * 2); int(terminal.lastTick, MAX_RUN_TICKS - 1); int(terminal.finalTick); int(terminal.appliedSeq, terminal.lastSeq);
  if (!['death', 'forfeit', 'cutoff', 'max_ticks', 'disconnect', 'invalidated'].includes(terminal.reason)) fail('INVALID_WITNESS');
  if ((terminal.lastSeq === 0) !== (terminal.lastTick === 0)) fail('INVALID_WITNESS');
  if (terminal.lastSeq === 0 && terminal.inputRoot !== initialInputRoot(header)) fail('WITNESS_CONFLICT');
  return keccakText(canonicalJSON({ domain: TERMINAL_TAG, protocolVersion: PROTOCOL_VERSION, ...header, ...terminal }));
}
/**
 * witness.append(request) -> authenticated durable {sessionId,seq,tick,root}.
 * commit(record) -> the same record after runtime storage commits the witness receipt.
 * Caller serializes this operation per session and may send its return value to the client ONLY after await.
 * No ACK on timeout, ambiguous commit, mismatch, failed witness authentication or a forked root.
 * The remote witness must persist before returning, enforce its own live timing, reject forks and terminal
 * appends, and allow only exact retries. A callback returning a hash is NOT an independent witness.
 */
export async function witnessBeforeClientAck({ header, cursor, events, witness, commit }) {
  validateWitnessHeader(header);
  if (typeof witness?.append !== 'function' || typeof commit !== 'function') fail('WITNESS_UNAVAILABLE');
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_BATCH_EVENTS) fail('PAYLOAD_TOO_LARGE');
  // Detach caller-owned objects before crossing an async boundary.
  const frozenEvents = Object.freeze(events.map(e => Object.freeze({ ...e })));
  const next = advanceInputChain(cursor, frozenEvents);
  if (cursor.seq === 0 && cursor.root !== initialInputRoot(header)) fail('WITNESS_CONFLICT');
  const request = Object.freeze({ header: Object.freeze({ ...header }), previousRoot: cursor.root, previousSeq: cursor.seq, events: frozenEvents, ...next });
  const expected = { sessionId: header.sessionId, ...next };
  const ack = await witness.append(request);
  if (canonicalJSON(ack) !== canonicalJSON(expected)) fail('WITNESS_CONFLICT');
  const record = freeze({ request, witnessAck: expected });
  if (canonicalJSON(await commit(record)) !== canonicalJSON(record)) fail('WITNESS_CONFLICT');
  return Object.freeze({ cursor: next, acks: Object.freeze(frozenEvents.map(({ seq, tick }) => Object.freeze({ seq, tick }))) });
}
/** Seal remotely and locally before revealing the seed or authorizing either score signer. */
export async function witnessTerminal({ header, terminal, witness, commit }) {
  if (typeof witness?.seal !== 'function' || typeof commit !== 'function') fail('WITNESS_UNAVAILABLE');
  const root = terminalInputRoot(header, terminal);
  const request = freeze(JSON.parse(canonicalJSON({ header, terminal, terminalRoot: root })));
  const expected = { sessionId: header.sessionId, terminalRoot: root };
  const ack = await witness.seal(request);
  if (canonicalJSON(ack) !== canonicalJSON(expected)) fail('WITNESS_CONFLICT');
  const record = freeze({ request, witnessAck: expected });
  if (canonicalJSON(await commit(record)) !== canonicalJSON(record)) fail('WITNESS_CONFLICT');
  return Object.freeze(expected);
}
