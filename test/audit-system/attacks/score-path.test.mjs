// Attacks on the off-chain score path: fabricated, accelerated, bot, withheld and equivocated evidence,
// against the real LiveWitness, verifyTerminal and ScoreReservationStore.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildRun, witnessRun, scratch, hasCode, tickMs, E } from './support.mjs';
import { verifyTerminal } from '../../../services/verifier/replay.mjs';
import { DEFAULT_TIMING, LiveWitness } from '../../../services/verifier/witness.mjs';
import { ScoreReservationStore } from '../../../backend/store/score-reservations.mjs';
import { advanceInputChain, terminalInputRoot } from '../../../backend/protocol/witness.mjs';
import { domainSeparator, keccakText } from '../../../backend/protocol/index.mjs';
import { buildSeedEvidence } from '../../../backend/protocol/evidence.mjs';

const dir = scratch('score');
const args = (run, w) => ({ sessionId: run.header.sessionId, runtime: run.runtime, witness: w.record(run.header.sessionId), chain: run.chain, config: run.header });

test('baseline: honest run verifies and its score equals engine distance', async () => {
  const run = buildRun(); const { w } = await witnessRun(dir, run, { name: 'honest' });
  const v = await verifyTerminal(args(run, w));
  assert.equal(v.distanceMm, run.state.distanceMm); w.close();
});

test('fabricated replay: inflated distance, substituted input, forged seed opening and reorged seed are all rejected', async () => {
  const run = buildRun(); const { w } = await witnessRun(dir, run, { name: 'fab' }); const a = args(run, w);
  const m1 = structuredClone(run.runtime); m1.evidence.replayHeader.terminal.distanceMm += 50_000;
  await assert.rejects(verifyTerminal({ ...a, runtime: m1 }), hasCode('DISTANCE_MISMATCH'));
  const m2 = structuredClone(run.runtime); m2.evidence.inputs[0].tick += 1;
  await assert.rejects(verifyTerminal({ ...a, runtime: m2 }), hasCode('INPUT_SUBSTITUTED'));
  const m3 = structuredClone(run.runtime); m3.seedEvidence.seedSecret = keccakText('attacker opening');
  await assert.rejects(verifyTerminal({ ...a, runtime: m3 }), hasCode('COMMITMENT_MISMATCH'));
  const m4 = structuredClone(run.runtime); m4.seedEvidence = buildSeedEvidence({ ...run.source, seedBlockHash: keccakText('reorged seed block') });
  m4.evidence.replayHeader.seedEvidence = m4.seedEvidence;
  await assert.rejects(verifyTerminal({ ...a, runtime: m4 }), hasCode('SEED_REORGED'));
  await assert.rejects(verifyTerminal({ ...a, chain: { ...run.chain, finalizedBlock: async () => ({ finalized: false, hash: run.seedEvidence.seedBlockHash }) } }), hasCode('SEED_NOT_FINAL'));
  // A whole fabricated transcript (different inputs) consistently re-rooted by the attacker still fails: witness holds the real stream.
  const alt = buildRun({ policy: new Map([[10, 1], [11, 1], [12, 1], [13, 1], [14, 1]]) });
  await assert.rejects(verifyTerminal({ ...a, runtime: alt.runtime }), e => ['INPUT_SUBSTITUTED', 'WITNESS_CONFLICT', 'TERMINAL_MISMATCH', 'REPLAY_MISMATCH'].includes(e.code));
  w.close();
});

test('accelerated replay: a precomputed transcript delivered faster than real time is refused by the witness clock', async () => {
  const run = buildRun(); let now = run.anchorMs;
  const w = new LiveWitness(join(dir, 'fast.sqlite'), { clock: () => now }); await w.open({ header: run.header });
  now = run.anchorMs + tickMs(run.requests[0].tick) - DEFAULT_TIMING.aheadToleranceMs - 50;
  await assert.rejects(w.append(run.requests[0]), hasCode('WITNESS_TIMING'));
  now = run.anchorMs + tickMs(run.requests[0].tick); await w.append(run.requests[0]);
  for (const r of run.requests.slice(1)) { now = run.anchorMs + tickMs(r.tick); await w.append(r); }
  now = run.anchorMs + tickMs(run.state.tick) - DEFAULT_TIMING.aheadToleranceMs - 1000; // seal claims a terminal tick before real time
  await assert.rejects(w.seal({ header: run.header, terminal: run.manifest, terminalRoot: run.terminalRoot }), hasCode('WITNESS_TIMING'));
  w.close();
});

test('backdated/withheld delivery: inputs arriving past late tolerance are refused (withholding then replaying later fails)', async () => {
  const run = buildRun(); let now = run.anchorMs;
  const w = new LiveWitness(join(dir, 'late.sqlite'), { clock: () => now }); await w.open({ header: run.header });
  now = run.anchorMs + tickMs(run.requests[0].events[0].tick) + DEFAULT_TIMING.lateToleranceMs + 1;
  await assert.rejects(w.append(run.requests[0]), hasCode('WITNESS_TIMING')); w.close();
});

test('RESIDUAL: a real-time bot transcript (frame-perfect autopilot) is accepted exactly like a human run', async () => {
  const bot = s => (s.obstacles ?? []).some(o => o.xPx > 20 && o.xPx < 60) ? 1 : 0;
  const run = buildRun({ policy: bot, maxTicks: 3000 }); const { w } = await witnessRun(dir, run, { name: 'bot' });
  const v = await verifyTerminal(args(run, w));
  assert.equal(v.distanceMm, run.state.distanceMm, 'bot run verified: nothing in witness/replay distinguishes automation');
  w.close();
});

test('RESIDUAL: witness timing is not committed; differently-timed arrivals give identical terminal/replay commitments', async () => {
  const run = buildRun();
  const a = await witnessRun(dir, run, { name: 'ta' });
  const b = await witnessRun(dir, run, { name: 'tb', arrival: t => run.anchorMs + tickMs(t) + 2000 });
  const ra = a.w.record(run.header.sessionId), rb = b.w.record(run.header.sessionId);
  assert.notDeepEqual(ra.events.map(e => e.arrivalMs), rb.events.map(e => e.arrivalMs));
  assert.equal(ra.terminalRoot, rb.terminalRoot, 'signed terminal root does not bind arrival times: timing evidence is witness-private');
  a.w.close(); b.w.close();
});

test('witness anchoring: a forked stream (same seq, different events) and a mismatched terminal are conflicts', async () => {
  const run = buildRun(); const { w, setNow } = await witnessRun(dir, run, { name: 'fork' });
  setNow(run.anchorMs + tickMs(run.state.tick) + 10);
  const fork = { ...run.requests[0], events: [{ ...run.requests[0].events[0], action: 'duck_start' }] };
  Object.assign(fork, advanceInputChain(run.cursor, fork.events));
  await assert.rejects(w.append(fork), e => ['WITNESS_CONFLICT', 'WITNESS_SEALED'].includes(e.code));
  const badTerminal = { ...run.manifest, finalTick: run.manifest.finalTick + 600 };
  await assert.rejects(w.seal({ header: run.header, terminal: badTerminal, terminalRoot: terminalInputRoot(run.header, badTerminal) }), e => ['WITNESS_CONFLICT', 'WITNESS_TIMING', 'WITNESS_SEALED'].includes(e.code));
  w.close();
});

test('digest equivocation: a signer journal refuses a second digest/terminal for the same session', () => {
  const ds = domainSeparator({ chainId: 1, ledger: '0x' + '5a'.repeat(20) });
  const store = new ScoreReservationStore(join(dir, 'res.sqlite'), { role: 'replay-verifier', domainSeparator: ds });
  const sid = keccakText('session'), first = { domainSeparator: ds, sessionId: sid, digest: keccakText('d1'), terminalRoot: keccakText('t1') };
  store.claimScore(first); store.claimScore({ ...first }); // idempotent retry
  assert.throws(() => store.claimScore({ ...first, digest: keccakText('d2') }), hasCode('SCORE_CONFLICT'));
  assert.throws(() => store.claimScore({ ...first, terminalRoot: keccakText('t2') }), hasCode('SCORE_CONFLICT'));
  assert.throws(() => new ScoreReservationStore(join(dir, 'res.sqlite'), { role: 'score-authority', domainSeparator: ds }), hasCode('POLICY_MISMATCH'));
  store.close?.();
});

test('RESIDUAL: equivocation protection is per-operator file; a signer with a fresh journal can sign a second digest', () => {
  const ds = domainSeparator({ chainId: 1, ledger: '0x' + '5a'.repeat(20) });
  const sid = keccakText('session2');
  const a = new ScoreReservationStore(join(dir, 'res-a.sqlite'), { role: 'replay-verifier', domainSeparator: ds });
  const b = new ScoreReservationStore(join(dir, 'res-b.sqlite'), { role: 'replay-verifier', domainSeparator: ds });
  a.claimScore({ domainSeparator: ds, sessionId: sid, digest: keccakText('d1'), terminalRoot: keccakText('t1') });
  assert.doesNotThrow(() => b.claimScore({ domainSeparator: ds, sessionId: sid, digest: keccakText('d2'), terminalRoot: keccakText('t2') }));
  a.close?.(); b.close?.();
});
