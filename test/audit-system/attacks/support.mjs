// Shared builders for the system-retest attacks. TEST ONLY: generated keys and synthetic chain views.
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as E from '../../../game/engine.mjs';
import { buildSeedEvidence } from '../../../backend/protocol/evidence.mjs';
import { keccakText, seedCommitment } from '../../../backend/protocol/hashing.mjs';
import { masksToEvents } from '../../../backend/protocol/inputs.mjs';
import { epochWindow } from '../../../backend/protocol/schedule.mjs';
import { vectorSeed } from '../../../backend/protocol/vectors.mjs';
import { advanceInputChain, initialInputCursor, terminalInputRoot } from '../../../backend/protocol/witness.mjs';
import { replayDigest } from '../../../services/verifier/replay.mjs';
import { LiveWitness } from '../../../services/verifier/witness.mjs';

export const protocol = JSON.parse(readFileSync(new URL('../../../backend/protocol/vectors.json', import.meta.url), 'utf8'));
export const tickMs = t => Math.round(t * 1000 / E.TICK_RATE);
export const scratch = name => { mkdirSync('test/scratch', { recursive: true }); return mkdtempSync(join('test/scratch', 'audit-system-' + name + '-')); };
export const hasCode = code => e => { if (e?.code !== code) throw new Error(`expected ${code}, got ${e?.code}: ${e?.message}`); return true; };

/** Build a complete honest-looking paid run from a mask policy. Returns everything an attacker would tamper with. */
export function buildRun({ policy = new Map([[10, 1], [11, 1], [12, 1]]), maxTicks = 20000, batchSize = 1 } = {}) {
  const { header } = protocol.witness;
  const source = vectorSeed(); source.seedCommitment = seedCommitment(source);
  const seedEvidence = buildSeedEvidence(source);
  const entry = { ...seedEvidence, epoch: '42', royal: true, rulesHash: protocol.rulesHash, entryBlockHash: keccakText('audit-system purchase block') };
  const chain = { entry: async () => entry, finalizedBlock: async () => ({ finalized: true, hash: seedEvidence.seedBlockHash }) };
  const anchorMs = epochWindow(42).finalCheckpoint * 1000 - 600_000;
  const initial = E.createPaidRun(seedEvidence.seed, entry.royal);
  let state = initial; const masks = [];
  const pick = typeof policy === 'function' ? policy : s => policy.get(s.tick) ?? 0;
  while (state.alive && state.tick < maxTicks) { const m = state.tick === 0 ? 0 : pick(state); masks.push(m); state = E.stepRun(state, m); }
  const events = masksToEvents(masks);
  const cursor = initialInputCursor(header);
  let next = cursor; const requests = [];
  for (let i = 0; i < events.length; i += batchSize) {
    const batch = events.slice(i, i + batchSize), adv = advanceInputChain(next, batch);
    requests.push({ header, previousRoot: next.root, previousSeq: next.seq, events: batch, ...adv }); next = adv;
  }
  const replayHeader = { ...header, seedEvidence, wallet: entry.wallet, royal: entry.royal, epoch: entry.epoch,
    blockNumber: entry.entryBlock, blockHash: entry.entryBlockHash, purchaseContract: entry.ledger,
    initialCheckpoint: JSON.parse(E.serializeState(initial)), checkpoint: JSON.parse(E.serializeState(state)),
    ackTick: state.tick, ackSeq: next.seq, terminal: { distanceMm: state.distanceMm } };
  const manifest = { inputRoot: next.root, lastSeq: next.seq, lastTick: next.tick, finalTick: state.tick, appliedSeq: next.seq,
    reason: state.alive ? 'max_ticks' : 'death', stateHash: keccakText(E.serializeState(state)), replayHash: replayDigest(replayHeader, events) };
  const terminalRoot = terminalInputRoot(header, manifest);
  const runtime = { seedEvidence, evidence: { replayHeader, inputs: events,
    witness: { header, manifest, terminalRoot, terminalReceipt: { witnessAck: { sessionId: header.sessionId, terminalRoot } } } } };
  return { header, source, seedEvidence, entry, chain, anchorMs, initial, state, events, requests, manifest, terminalRoot, runtime, cursor };
}

/** Feed a run into a real LiveWitness. arrival(tick) -> ms gives the observed clock for each batch. */
export async function witnessRun(dir, run, { arrival = t => run.anchorMs + tickMs(t), name = 'w' } = {}) {
  let now = run.anchorMs;
  const w = new LiveWitness(join(dir, name + '.sqlite'), { clock: () => now });
  await w.open({ header: run.header });
  for (const r of run.requests) { now = arrival(r.tick); await w.append(r); }
  now = arrival(run.state.tick);
  await w.seal({ header: run.header, terminal: run.manifest, terminalRoot: run.terminalRoot });
  return { w, setNow: v => { now = v; } };
}
export { E };
