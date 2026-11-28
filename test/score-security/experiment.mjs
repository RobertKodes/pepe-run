import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import * as E from '../../game/engine.mjs';
import { buildSeedEvidence } from '../../backend/protocol/evidence.mjs';
import { keccakText, seedCommitment } from '../../backend/protocol/hashing.mjs';
import { masksToEvents } from '../../backend/protocol/inputs.mjs';
import { epochWindow, scoreReceiptOnTime } from '../../backend/protocol/schedule.mjs';
import { vectorSeed } from '../../backend/protocol/vectors.mjs';
import { advanceInputChain, initialInputCursor, terminalInputRoot } from '../../backend/protocol/witness.mjs';
import { rebuild, replayDigest, verifyTerminal } from '../../services/verifier/replay.mjs';
import { DEFAULT_TIMING, LiveWitness } from '../../services/verifier/witness.mjs';

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const protocol = json('../../backend/protocol/vectors.json');
const physics = json('../../game/fixtures/replays.json');
const hasCode = code => err => err.code === code;
const warmSamples = 21;

function measureVectors() {
  assert.equal(physics.rulesVersion, E.RULES_VERSION);
  return physics.fixtures.map(fixture => {
    const masks = E.decodeInputs(fixture.inputs);
    const reference = E.replay(fixture.seed, fixture.royal, masks);
    assert.equal(reference.trailingInputs, 0, fixture.name);
    assert.equal(E.hashState(reference.state), fixture.expected.finalHash, fixture.name);
    assert.equal(reference.state.distanceMm, fixture.expected.distanceMm, fixture.name);

    // Tick-zero non-idle fixtures exercise engine practice only. Paid events require tick >= 1.
    const events = masks[0] === 0 ? masksToEvents(masks) : null;
    const run = () => events
      ? rebuild(fixture.seed, fixture.royal, events, masks.length).state
      : E.replay(fixture.seed, fixture.royal, masks).state;
    assert.equal(E.serializeState(run()), E.serializeState(reference.state), fixture.name);
    const samples = Array.from({ length: warmSamples }, () => {
      const start = performance.now();
      run();
      return performance.now() - start;
    }).sort((a, b) => a - b);
    return {
      name: fixture.name,
      mode: events ? 'paid-event replay kernel' : 'engine masks only',
      ticks: masks.length,
      distanceMm: reference.state.distanceMm,
      events: events?.length ?? null,
      packedMaskBytes: Math.ceil(masks.length / 4),
      medianMs: Number(samples[10].toFixed(3)),
      p95Ms: Number(samples[19].toFixed(3)),
    };
  });
}

async function measureEvidence() {
  const { header, events, initialRoot, inputRoot } = protocol.witness;
  const source = vectorSeed();
  source.seedCommitment = seedCommitment(source);
  const seedEvidence = buildSeedEvidence(source);
  assert.equal(seedEvidence.seed, protocol.seed.seed);
  assert.equal(seedEvidence.seedCommitment, header.seedCommitment);
  const entry = {
    ...seedEvidence, epoch: '42', royal: true, rulesHash: protocol.rulesHash,
    entryBlockHash: keccakText('score-security fixture purchase block'),
  };
  const chain = {
    entry: async id => {
      assert.equal(id, entry.entryId);
      return entry;
    },
    finalizedBlock: async number => {
      assert.equal(number, Number(entry.entryBlock) + 2);
      return { finalized: true, hash: seedEvidence.seedBlockHash };
    },
  };
  const window = epochWindow(Number(entry.epoch));
  const anchorMs = window.finalCheckpoint * 1000 - 10_000;
  const tickMs = tick => Math.round(tick * 1000 / E.TICK_RATE);
  const cursor = initialInputCursor(header);
  assert.equal(cursor.root, initialRoot);
  const next = advanceInputChain(cursor, events);
  assert.equal(next.root, inputRoot);

  const initial = E.createPaidRun(seedEvidence.seed, entry.royal);
  let state = initial;
  const masks = new Map([[10, 1], [11, 1], [12, 1]]);
  while (state.alive) state = E.stepRun(state, masks.get(state.tick) ?? 0);
  const replayHeader = {
    ...header, seedEvidence, wallet: entry.wallet, royal: entry.royal, epoch: entry.epoch,
    blockNumber: entry.entryBlock, blockHash: entry.entryBlockHash, purchaseContract: entry.ledger,
    initialCheckpoint: JSON.parse(E.serializeState(initial)), checkpoint: JSON.parse(E.serializeState(state)),
    ackTick: state.tick, ackSeq: next.seq, terminal: { distanceMm: state.distanceMm },
  };
  const manifest = {
    inputRoot: next.root, lastSeq: next.seq, lastTick: next.tick,
    finalTick: state.tick, appliedSeq: next.seq, reason: 'death',
    stateHash: keccakText(E.serializeState(state)), replayHash: replayDigest(replayHeader, events),
  };
  const terminalRoot = terminalInputRoot(header, manifest);
  const request = { header, previousRoot: cursor.root, previousSeq: cursor.seq, events, ...next };
  const runtime = {
    seedEvidence, evidence: {
      replayHeader, inputs: events,
      witness: { header, manifest, terminalRoot, terminalReceipt: { witnessAck: { sessionId: header.sessionId, terminalRoot } } },
    },
  };

  mkdirSync('test/scratch', { recursive: true });
  const temporary = mkdtempSync('test/scratch/score-security-');
  let now = anchorMs;
  const onTime = new LiveWitness(join(temporary, 'timely.sqlite'), { clock: () => now });
  const late = new LiveWitness(join(temporary, 'late.sqlite'), { clock: () => now });
  try {
    await onTime.open({ header });
    await late.open({ header });
    now = anchorMs + tickMs(next.tick);
    await onTime.append(request);
    now = anchorMs + tickMs(events[0].tick) + DEFAULT_TIMING.lateToleranceMs + 1;
    await assert.rejects(late.append(request), hasCode('WITNESS_TIMING'));
    now = anchorMs + tickMs(state.tick);
    await onTime.seal({ header, terminal: manifest, terminalRoot });
    const witness = onTime.record(header.sessionId);
    const args = { sessionId: header.sessionId, runtime, witness, chain, config: header };
    const start = performance.now();
    const candidate = await verifyTerminal(args);
    const checkMs = Number((performance.now() - start).toFixed(3));
    assert.equal(candidate.distanceMm, state.distanceMm);
    assert.equal(candidate.distanceMeters, String(Math.floor(state.distanceMm / 1000)));

    const wrongDistance = structuredClone(args.runtime);
    wrongDistance.evidence.replayHeader.terminal.distanceMm += 1000;
    await assert.rejects(verifyTerminal({ ...args, runtime: wrongDistance }), hasCode('DISTANCE_MISMATCH'));

    const wrongSecret = structuredClone(args.runtime);
    wrongSecret.seedEvidence.seedSecret = keccakText('different opening');
    await assert.rejects(verifyTerminal({ ...args, runtime: wrongSecret }), hasCode('COMMITMENT_MISMATCH'));

    const wrongSeed = structuredClone(args.runtime);
    wrongSeed.seedEvidence = buildSeedEvidence({ ...source, seedBlockHash: keccakText('different block') });
    wrongSeed.evidence.replayHeader.seedEvidence = wrongSeed.seedEvidence;
    await assert.rejects(verifyTerminal({ ...args, runtime: wrongSeed }), hasCode('SEED_REORGED'));
    const unfinalized = { ...chain, finalizedBlock: async () => ({ finalized: false, hash: seedEvidence.seedBlockHash }) };
    await assert.rejects(verifyTerminal({ ...args, chain: unfinalized }), hasCode('SEED_NOT_FINAL'));
    const wrongInput = structuredClone(args.runtime);
    wrongInput.evidence.inputs[0].tick++;
    await assert.rejects(verifyTerminal({ ...args, runtime: wrongInput }), hasCode('INPUT_SUBSTITUTED'));

    await assert.rejects(verifyTerminal({ ...args, runtime: undefined }), hasCode('TERMINAL_UNSEALED'));
    await assert.rejects(verifyTerminal({ ...args, witness: null }), hasCode('WITNESS_MISSING'));

    // Hashes and deterministic replay commit to events, not their independently observed arrival time.
    function publicProjection(record) {
      const transcript = record.events.map(({ seq, tick, action }) => ({ seq, tick, action }));
      const input = advanceInputChain(cursor, transcript);
      return {
        input: input.root,
        replay: replayDigest(replayHeader, transcript),
        terminal: terminalInputRoot(header, { ...manifest, inputRoot: input.root }),
      };
    }
    const delayedCopy = {
      ...witness,
      events: witness.events.map(event => ({
        ...event, arrivalMs: anchorMs + tickMs(event.tick) + DEFAULT_TIMING.lateToleranceMs + 1,
      })),
    };
    assert.notEqual(delayedCopy.events[0].arrivalMs, witness.events[0].arrivalMs);
    assert.deepEqual(publicProjection(witness), publicProjection(delayedCopy));
    // SR-04: with the opening and finalized hash known, future draws need no client input.
    assert.deepEqual(E.generateCourse(seedEvidence.seed, 200_000).slice(0, 8), protocol.course[0].firstEight);

    return { ticks: candidate.finalTick, distanceMm: candidate.distanceMm, checkMs,
      scoreSignatures: 0, payloadReady: true, currentLedgerAcceptsUnsigned: false,
      rejected: ['DISTANCE_MISMATCH', 'COMMITMENT_MISMATCH', 'SEED_REORGED', 'SEED_NOT_FINAL',
        'INPUT_SUBSTITUTED', 'TERMINAL_UNSEALED', 'WITNESS_MISSING', 'WITNESS_TIMING'],
      timingProjectionEqual: true, seedHolderCoursePredictable: true };
  } finally {
    onTime.close();
    late.close();
    rmSync(temporary, { recursive: true, force: true });
  }
}

function deadlineEnvelope() {
  const window = epochWindow(42);
  const availableSeconds = window.end - window.finalCheckpoint;
  const fullRunSeconds = E.MAX_RUN_TICKS / E.TICK_RATE;
  const latestEntryToCheckpointSeconds = window.finalCheckpoint - window.entryCutoff;
  assert.equal(availableSeconds, 300);
  assert.equal(fullRunSeconds, 7200);
  assert.equal(latestEntryToCheckpointSeconds, 1500);
  assert.equal(scoreReceiptOnTime(window.end - 1, 42), true);
  assert.equal(scoreReceiptOnTime(window.end, 42), false);
  return {
    maxTicks: E.MAX_RUN_TICKS, fullRunSeconds, latestEntryToCheckpointSeconds,
    packedMaskBytes: Math.ceil(E.MAX_RUN_TICKS / 4),
    availableSeconds,
    // Timestamp model of a candidate forced to wait for data/proof/inclusion.
    acceptedWithoutDelay: scoreReceiptOnTime(window.finalCheckpoint, 42),
    acceptedAfterFullMargin: scoreReceiptOnTime(window.finalCheckpoint + availableSeconds, 42),
    challengeFitsAllCurrentlyTimelyClaims: scoreReceiptOnTime(window.end - 1 + 1, 42),
  };
}

export async function experiment() {
  return { vectors: measureVectors(), evidence: await measureEvidence(), envelope: deadlineEnvelope(),
    feasibility: 'native validity check only; production prerequisites unresolved', paidEligible: false };
}
