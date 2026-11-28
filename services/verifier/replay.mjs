// Independent replay core. Inputs: the runtime's authenticated terminal export (evidence only), this
// service's OWN witness record, and canonical chain facts it fetched itself. Output: the exact Score struct
// and EIP-712 digest both score roles must sign, or a coded refusal. No key, no network, no clock here.
import { createHash } from 'node:crypto';
import * as E from '../../game/engine.mjs';
import { MAX_RUN_TICKS } from '../../game/replay-codec.mjs';
import { canonicalJSON, fail, isHex, keccakText, sessionIdOf, entryIdOf, scoreDigest, domainSeparator, initialInputCursor,
  advanceInputChain, terminalInputRoot, verifySeedEvidence, eventsToMasks, epochWindow, RULES_HASH, SEED_BLOCK_OFFSET, lower } from './util.mjs';

/** Codes that mean "not yet / evidence missing" rather than "evidence is wrong". */
export const INCOMPLETE_CODES = Object.freeze(['WITNESS_MISSING', 'WITNESS_UNSEALED', 'ENTRY_NOT_FINAL', 'SEED_NOT_FINAL', 'TERMINAL_UNSEALED', 'SESSION_NOT_LIVE', 'UNAVAILABLE', 'CHAIN_UNAVAILABLE']);
const same = (a, b, code, msg) => { if (canonicalJSON(a, 1 << 20) !== canonicalJSON(b, 1 << 20)) fail(code, msg); };
const eq = (a, b, code, msg) => { if (a !== b) fail(code, msg ?? `${a} != ${b}`); };
const engineOf = c => { const v = typeof c === 'string' ? JSON.parse(c) : c; return v?.engine ?? v; };

/** Store replay digest (backend/store #digest): sha256 over canonical header + one canonical line per input. */
export function replayDigest(replayHeader, inputs) {
  const h = createHash('sha256');
  h.update(canonicalJSON(replayHeader, 524288) + '\n');
  for (const e of inputs) h.update(canonicalJSON({ seq: e.seq, tick: e.tick, action: e.action }) + '\n');
  return '0x' + h.digest('hex');
}

/** Rebuild from createRun (never a supplied checkpoint) over the witnessed masks for exactly finalTick ticks. */
export function rebuild(seed, royal, events, finalTick) {
  if (!Number.isSafeInteger(finalTick) || finalTick < 0 || finalTick > MAX_RUN_TICKS) fail('REPLAY_MISMATCH', 'finalTick');
  const masks = eventsToMasks(events.filter(e => e.tick < finalTick).map(({ seq, tick, action }) => ({ seq, tick, action })), finalTick);
  const initial = E.createPaidRun(seed, royal);
  let state = initial;
  for (let i = 0; i < finalTick; i++) {
    if (!state.alive) fail('REPLAY_MISMATCH', 'inputs continue after death');
    state = E.stepRun(state, masks[i]);
  }
  return { initial, state };
}

/** Score expiry is deterministic so both independent signers derive the identical digest: last second of the week. */
export const scoreExpiry = epoch => String(epochWindow(Number(epoch)).end - 1);

/**
 * verifyTerminal: throws ProtocolError(code) on any mismatch. config = {chainId, ledger}.
 * runtime = PaidRuntime.revealForVerifier() result; witness = LiveWitness.record(); chain = createChainEvidence().
 */
export async function verifyTerminal({ sessionId, runtime, witness, chain, config }) {
  const { chainId, ledger } = config;
  if (!isHex(sessionId, 32)) fail('INVALID_ARGUMENT');
  const entryId = entryIdOf(sessionId);
  if (!witness) fail('WITNESS_MISSING', 'this verifier never witnessed the live input stream');
  if (!witness.terminalRoot) fail('WITNESS_UNSEALED');
  if (!runtime?.evidence) fail('TERMINAL_UNSEALED');
  const ev = runtime.evidence, rw = ev.witness;
  if (!rw?.terminalReceipt || !rw.manifest || !rw.terminalRoot) fail('TERMINAL_UNSEALED');

  // 1. Header: our own witness header must name this ledger/session/rules; runtime must agree.
  const header = witness.header;
  eq(header.chainId, chainId, 'WRONG_CHAIN'); eq(header.ledger, lower(ledger), 'WRONG_LEDGER');
  eq(header.sessionId, sessionId, 'SESSION_MISMATCH'); eq(header.rulesHash, RULES_HASH, 'RULES_MISMATCH');
  same(rw.header, header, 'WITNESS_CONFLICT', 'runtime header differs from witnessed header');

  // 2. Canonical entry, fetched independently.
  const entry = await chain.entry(entryId);
  if (!entry) fail('ENTRY_NOT_FINAL');
  eq(sessionIdOf(entry.entryId), sessionId, 'SESSION_MISMATCH');
  eq(entry.rulesHash, RULES_HASH, 'RULES_MISMATCH'); eq(entry.seedCommitment, header.seedCommitment, 'COMMITMENT_MISMATCH');
  const purchase = ev.replayHeader;
  if (!purchase) fail('TERMINAL_UNSEALED');
  if (String(purchase.blockNumber) !== String(entry.entryBlock) || purchase.blockHash !== entry.entryBlockHash) fail('ENTRY_REORGED', 'runtime purchase block is not the canonical entry block');
  eq(lower(purchase.wallet), entry.wallet, 'ENTRY_MISMATCH', 'wallet'); eq(String(purchase.epoch), String(entry.epoch), 'ENTRY_MISMATCH', 'epoch');
  eq(!!purchase.royal, !!entry.royal, 'ENTRY_MISMATCH', 'royal'); eq(lower(purchase.purchaseContract), lower(ledger), 'WRONG_LEDGER');

  // 3. Seed: commitment opening and finalized entryBlock+2 hash from our own providers.
  const seedEv = runtime.seedEvidence;
  verifySeedEvidence(seedEv);
  same(purchase.seedEvidence, seedEv, 'SEED_EVIDENCE_MISMATCH');
  eq(seedEv.chainId, chainId, 'WRONG_CHAIN'); eq(seedEv.ledger, lower(ledger), 'WRONG_LEDGER'); eq(seedEv.entryId, entry.entryId, 'SEED_EVIDENCE_MISMATCH');
  eq(seedEv.wallet, entry.wallet, 'SEED_EVIDENCE_MISMATCH'); eq(seedEv.nonce, entry.nonce, 'SEED_EVIDENCE_MISMATCH', 'nonce');
  eq(seedEv.entryBlock, entry.entryBlock, 'SEED_EVIDENCE_MISMATCH'); eq(seedEv.seedCommitment, entry.seedCommitment, 'COMMITMENT_MISMATCH');
  const seedBlockNumber = Number(entry.entryBlock) + SEED_BLOCK_OFFSET;
  eq(seedEv.seedBlockNumber, String(seedBlockNumber), 'WRONG_SEED_BLOCK');
  const fin = await chain.finalizedBlock(seedBlockNumber);
  if (!fin?.finalized) fail('SEED_NOT_FINAL');
  if (fin.hash !== seedEv.seedBlockHash) fail('SEED_REORGED', 'seed block hash is not the canonical finalized hash');

  // 4. Input stream: OUR witnessed events, chain recomputed from the initial root; runtime copy must be identical.
  const events = witness.events.map(({ seq, tick, action }) => ({ seq, tick, action }));
  let cursor = initialInputCursor(header);
  for (let i = 0; i < events.length; i += 16) cursor = advanceInputChain(cursor, events.slice(i, i + 16));
  same(cursor, witness.cursor, 'WITNESS_CONFLICT', 'witness chain does not recompute');
  same(ev.inputs.map(({ seq, tick, action }) => ({ seq, tick, action })), events, 'INPUT_SUBSTITUTED', 'runtime inputs differ from the witnessed stream');

  // 5. Terminal: manifest sealed by OUR witness == runtime manifest; recompute the root.
  const terminal = witness.terminal;
  same(rw.manifest, terminal, 'TERMINAL_MISMATCH');
  eq(terminal.inputRoot, cursor.root, 'TERMINAL_MISMATCH', 'inputRoot'); eq(terminal.lastSeq, cursor.seq, 'TERMINAL_MISMATCH');
  const terminalRoot = terminalInputRoot(header, terminal);
  eq(terminalRoot, witness.terminalRoot, 'TERMINAL_MISMATCH'); eq(rw.terminalRoot, terminalRoot, 'TERMINAL_MISMATCH', 'runtime terminal root');
  same(rw.terminalReceipt?.witnessAck, { sessionId, terminalRoot }, 'TERMINAL_MISMATCH', 'runtime terminal receipt');

  // 6. Rebuild from createRun with the chain's Royal flag and the canonical seed.
  const { initial, state } = rebuild(seedEv.seed, !!entry.royal, events, terminal.finalTick);
  eq(state.tick, terminal.finalTick, 'REPLAY_MISMATCH', 'tick');
  eq(keccakText(E.serializeState(state)), terminal.stateHash, 'REPLAY_MISMATCH', 'stateHash');
  if ((terminal.reason === 'death') !== !state.alive) fail('REPLAY_MISMATCH', 'termination reason');
  if (terminal.reason === 'max_ticks' && state.tick !== MAX_RUN_TICKS) fail('REPLAY_MISMATCH', 'max_ticks');
  eq(E.serializeState(engineOf(purchase.initialCheckpoint)), E.serializeState(initial), 'CHECKPOINT_MISMATCH', 'initial checkpoint');
  eq(E.serializeState(engineOf(purchase.checkpoint)), E.serializeState(state), 'CHECKPOINT_MISMATCH', 'terminal checkpoint');
  const ckEngine = engineOf(ev.session?.checkpoint);
  if (ckEngine) eq(E.serializeState(ckEngine), E.serializeState(state), 'CHECKPOINT_MISMATCH', 'session checkpoint');
  eq(purchase.ackTick, terminal.finalTick, 'CHECKPOINT_MISMATCH', 'ackTick'); eq(purchase.ackSeq, terminal.appliedSeq, 'CHECKPOINT_MISMATCH', 'ackSeq');
  if (purchase.terminal?.distanceMm !== state.distanceMm) fail('DISTANCE_MISMATCH');
  const royalUsed = state.savedAtTick >= 0;
  if (royalUsed && !entry.royal) fail('REPLAY_MISMATCH', 'royal revive without entitlement');
  const te = purchase.terminal?.evidence ?? {};
  if ('royalUsed' in te && te.royalUsed !== royalUsed) fail('ROYAL_MISMATCH');
  if ('finalTick' in te && te.finalTick !== state.tick) fail('REPLAY_MISMATCH', 'runtime terminal evidence tick');
  if ('stateHash' in te && te.stateHash !== terminal.stateHash) fail('REPLAY_MISMATCH', 'runtime terminal evidence state');

  // 7. Replay hash: recompute over the header the runtime published and OUR events.
  eq(replayDigest(purchase, events), terminal.replayHash, 'REPLAY_HASH_MISMATCH');
  eq(purchase.sessionId, sessionId, 'SESSION_MISMATCH'); eq(purchase.seedCommitment, entry.seedCommitment, 'COMMITMENT_MISMATCH');

  // 8. Timing from OUR witness clock: sealed before the on-chain receipt deadline.
  const w = epochWindow(Number(entry.epoch));
  if (!(witness.sealMs < w.end * 1000)) fail('DEADLINE_PASSED');
  if (witness.lastMs !== null && witness.lastMs > w.finalCheckpoint * 1000) fail('DEADLINE_PASSED', 'input after the final checkpoint');

  const distanceMeters = String(Math.floor(state.distanceMm / 1000));
  const score = { wallet: entry.wallet, sessionId, epoch: String(entry.epoch), distanceMeters, royal: !!entry.royal,
    seedCommitment: entry.seedCommitment, rulesHash: RULES_HASH, replayHash: terminal.replayHash, expiry: scoreExpiry(entry.epoch) };
  const domain = { chainId, ledger: lower(ledger) };
  return Object.freeze({ sessionId, entryId: entry.entryId, score, domainSeparator: domainSeparator(domain), digest: scoreDigest(domain, score), terminalRoot,
    replayHash: terminal.replayHash, stateHash: terminal.stateHash, finalTick: terminal.finalTick, reason: terminal.reason, distanceMm: state.distanceMm,
    distanceMeters, royalUsed, entryBlock: { number: entry.entryBlock, hash: entry.entryBlockHash }, anchor: witness.anchor, witnessedEvents: events.length, seedBlock: { number: seedBlockNumber, hash: fin.hash } });
}
