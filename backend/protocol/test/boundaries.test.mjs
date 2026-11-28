import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as P from '../index.mjs';
import * as E from '../../../game/engine.mjs';
import { vectorScore, VECTOR_LEDGER } from '../vectors.mjs';
const vectors = JSON.parse(readFileSync(new URL('../vectors.json', import.meta.url)));
const { header, events } = vectors.witness;
const domain = { ledger: VECTOR_LEDGER };
const code = c => e => e.code === c;
const sig = '0x' + '1'.repeat(64) + '2'.repeat(64) + '1b'; // shape-only fixture, no production key
const terminalRoot = P.keccakText('unit-test terminal');
const defer = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

test('schemas match runtime start response and clientTick input transport; reject all length/range escapes', () => {
  const limits = { maxCatchUpTicks: 12, checkpointEveryTicks: 30, lateWindowTicks: 12, aheadWindowTicks: 6, maxEventsPerMessage: 16, maxMessageBytes: 2048,
    maxEventsPerSecond: 20, idleDisconnectMs: 3000, maxRunTicks: E.MAX_RUN_TICKS, maxImpossibleInputs: 8, expirySweepMs: 1000, maxCheckpointsPerLoop: 8 };
  const snapshot = { sessionId: header.sessionId, seedCommitment: header.seedCommitment, seedBlockHash: P.keccakText('test block'), generation: 1, status: 'active', tick: 0,
    distanceMm: 0, distanceM: 0, speedMmPerSec: 7000, heightPx: 0, ducking: false, alive: true, royal: false, livesLeft: 0, royalUsed: false, held: 0, lastSeq: 0, cutoffAtMs: 2000000000000, obstacles: [] };
  const opened = { sessionId: header.sessionId, token: 'unit-test-runtime-token', generation: 1, royal: false, epoch: '42', tickRate: 60, cutoffAtMs: snapshot.cutoffAtMs, limits, snapshot };
  assert.ok(P.validate(P.SCHEMAS.sessionOpenResponse, opened));
  assert.ok(P.validate(P.SCHEMAS.sessionStartResponse, opened));
  assert.throws(() => P.validate(P.SCHEMAS.sessionOpenResponse, { ...opened, entryId: '3', seedStatus: 'ready' }));
  assert.throws(() => P.validate(P.SCHEMAS.sessionOpenResponse, { ...opened, snapshot: { ...snapshot, seed: vectors.seed.seed } }));
  for (const token of ['', 'x'.repeat(257)]) assert.throws(() => P.validate(P.SCHEMAS.sessionStartResponse, { ...opened, token }));
  const client = [{ seq: 1, action: 'jump_start', clientTick: 10 }];
  assert.deepEqual(P.decodeInputBatch(JSON.stringify(client)), client);
  assert.ok(P.validate(P.SCHEMAS.inputBatchRequest, { sessionId: header.sessionId, token: opened.token, events: client }));
  assert.ok(P.validate(P.SCHEMAS.inputPayload, Array.from({ length: 16 }, (_, i) => ({ seq: i + 1, action: 'jump_start', clientTick: 1 }))));
  const badBatches = [[], Array(17).fill(client[0]), events, [{ ...client[0], seq: 0 }], [{ ...client[0], clientTick: -1 }], [{ ...client[0], clientTick: E.MAX_RUN_TICKS }], [{ ...client[0], action: 'jump' }], [{ ...client[0], tick: 10 }], [{ ...client[0], score: 1 }], [{ ...client[0], action: 'x'.repeat(2049) }]];
  for (const batch of badBatches) assert.throws(() => P.validate(P.SCHEMAS.inputPayload, batch));
  for (const requestId of ['', 'x'.repeat(129)]) assert.throws(() => P.validate(P.SCHEMAS.sessionStartRequest, { credential: 'test-token', entryId: '3', requestId }));
  assert.throws(() => P.validate(P.SCHEMAS.sessionStartRequest, { credential: 'test-token', entryId: (2n ** 256n).toString(), requestId: 'req' }));
  assert.throws(() => P.decodeInputBatch(' '.repeat(2049)), code('PAYLOAD_TOO_LARGE'));
  assert.throws(() => P.decodeInputBatch('["' + 'é'.repeat(1023) + '"]'), code('PAYLOAD_TOO_LARGE'));
  assert.throws(() => P.decodeInputBatch('['), code('INVALID_ARGUMENT'));
  assert.throws(() => P.decodeInputBatch('[{"seq":2,"seq":1,"action":"jump_start","clientTick":10}]'), code('INVALID_ARGUMENT'));
  assert.throws(() => P.decodeInputBatch('[{"seq":1e0,"action":"jump_start","clientTick":10}]'), code('INVALID_ARGUMENT'));
  assert.throws(() => P.eventsToMasks(events, Infinity));
  assert.throws(() => P.eventsToMasks(events, E.MAX_RUN_TICKS + 1));
  assert.throws(() => P.eventsToMasks([{ ...events[0], clientTick: 10 }], 20));
  assert.equal(P.assignInputTick(0, 5, 6), 6);
  assert.equal(P.assignInputTick(16, 10, 10), 16);
  assert.throws(() => P.assignInputTick(17, 10, 10), code('INPUT_TOO_EARLY'));
  assert.throws(() => P.assignInputTick(0, 13, 13), code('INPUT_LATE'));
});

test('canonical input chain binds assigned sequence, tick, action, session, ledger, seed commitment and rules', () => {
  const cursor = P.initialInputCursor(header), next = P.advanceInputChain(cursor, events);
  assert.equal(cursor.root, vectors.witness.initialRoot); assert.equal(next.root, vectors.witness.inputRoot);
  assert.deepEqual(P.advanceInputChain(P.advanceInputChain(cursor, [events[0]]), [events[1]]), next);
  for (const [field, value] of Object.entries({ seq: 2, tick: 11, action: 'duck_start' })) assert.notEqual(P.inputHashLink(cursor.root, { ...events[0], [field]: value }), P.inputHashLink(cursor.root, events[0]));
  for (const field of ['sessionId', 'seedCommitment', 'rulesHash']) assert.notEqual(P.initialInputRoot({ ...header, [field]: P.keccakText(field) }), cursor.root);
  assert.notEqual(P.initialInputRoot({ ...header, ledger: '0x' + 'a'.repeat(40) }), cursor.root);
  assert.notEqual(P.initialInputRoot({ ...header, chainId: 11155111 }), cursor.root);
  for (const batch of [[events[1]], [events[0], events[0]], [events[0], { ...events[1], tick: 9 }]]) assert.throws(() => P.advanceInputChain(cursor, batch), code('INPUT_ORDER'));
});

test('witness ACK must precede durable runtime receipt and client ACK; failure never acknowledges', async () => {
  const witnessGate = defer(), commitGate = defer(), order = [];
  const cursor = P.initialInputCursor(header), expected = { sessionId: header.sessionId, ...P.advanceInputChain(cursor, events) };
  let settled = false, stored;
  const pending = P.witnessBeforeClientAck({ header, cursor, events,
    witness: { async append() { order.push('witness called'); return witnessGate.promise; } },
    async commit(record) { order.push('commit called'); stored = record; await commitGate.promise; return record; },
  }).then(result => { settled = true; order.push('client ACK'); return result; });
  await Promise.resolve(); assert.equal(settled, false); assert.deepEqual(order, ['witness called']);
  witnessGate.resolve(expected);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false); assert.deepEqual(order, ['witness called', 'commit called']);
  assert.equal(stored.witnessAck.root, expected.root);
  commitGate.resolve(); const result = await pending;
  assert.deepEqual(result.acks, events.map(({ seq, tick }) => ({ seq, tick })));
  assert.deepEqual(order, ['witness called', 'commit called', 'client ACK']);
  let commits = 0;
  await assert.rejects(P.witnessBeforeClientAck({ header, cursor, events, witness: { async append() { throw new Error('unavailable'); } }, async commit() { commits++; } }), /unavailable/);
  await assert.rejects(P.witnessBeforeClientAck({ header, cursor, events, witness: { async append() { return { ...expected, root: cursor.root }; } }, async commit() { commits++; } }), code('WITNESS_CONFLICT'));
  assert.equal(commits, 0);
  await assert.rejects(P.witnessBeforeClientAck({ header, cursor, events, witness: { async append() { return expected; } }, async commit() { throw new Error('disk failed'); } }), /disk failed/);
  await assert.rejects(P.witnessBeforeClientAck({ header, cursor, events, witness: { async append() { return expected; } }, async commit() { return {}; } }), code('WITNESS_CONFLICT'));
});

test('terminal root binds frozen input history, replay and full state, and sealing commits before return', async () => {
  const cursor = P.advanceInputChain(P.initialInputCursor(header), events);
  const masks = P.eventsToMasks(events, 20), state = E.replay(vectors.seed.seed, false, masks).state;
  const terminal = { inputRoot: cursor.root, lastSeq: cursor.seq, lastTick: cursor.tick, finalTick: state.tick, appliedSeq: cursor.seq, reason: 'forfeit', stateHash: P.keccakText(E.serializeState(state)), replayHash: P.keccakText('test replay') };
  const root = P.terminalInputRoot(header, terminal);
  for (const [key, value] of Object.entries({ inputRoot: P.keccakText('other'), finalTick: 21, appliedSeq: 1, reason: 'cutoff', stateHash: P.keccakText('state'), replayHash: P.keccakText('replay') })) assert.notEqual(P.terminalInputRoot(header, { ...terminal, [key]: value }), root);
  const order = [];
  const result = await P.witnessTerminal({ header, terminal, witness: { async seal(req) { order.push('seal'); return { sessionId: header.sessionId, terminalRoot: req.terminalRoot }; } }, async commit(record) { order.push('commit'); return record; } });
  assert.deepEqual(order, ['seal', 'commit']); assert.equal(result.terminalRoot, root);
  await assert.rejects(P.witnessTerminal({ header, terminal, witness: { async seal() { return { sessionId: header.sessionId, terminalRoot: cursor.root }; } }, async commit() { assert.fail('must not commit'); } }), code('WITNESS_CONFLICT'));
  assert.throws(() => P.terminalInputRoot(header, { ...terminal, appliedSeq: cursor.seq + 1 }));
});

test('role adapters isolate both score authorities and bind one immutable digest per domain/session before signing', async () => {
  const records = new Map(), signed = [];
  const claimScore = async request => {
    const key = request.domainSeparator + request.sessionId;
    const old = records.get(key); if (old) return old;
    records.set(key, { ...request }); return request;
  };
  const args = { address: '0x' + 'a'.repeat(40), signDigest: async d => { signed.push(d); return sig; }, claimScore };
  const authority = P.createScoreAuthorityAdapter(args);
  const replay = P.createReplayVerifierAdapter({ ...args, address: '0x' + 'b'.repeat(40) });
  const admission = P.createAdmissionAdapter({ address: args.address, signDigest: args.signDigest });
  assert.ok(P.assertServiceRoles([authority, admission])); assert.ok(P.assertServiceRoles([replay]));
  assert.throws(() => P.assertServiceRoles([authority, replay]), code('COMBINED_SCORE_AUTHORITY'));
  await assert.rejects(P.signAdmission(authority, domain, {}), code('INVALID_ROLES'));
  await assert.rejects(P.signScoreAuthority(replay, domain, vectorScore(), { terminalRoot }), code('INVALID_ROLES'));
  await assert.rejects(P.signReplayScore(authority, domain, vectorScore(), { terminalRoot }), code('INVALID_ROLES'));
  await assert.rejects(P.signScore(authority, replay, domain, vectorScore()), code('COMBINED_SCORE_AUTHORITY'));
  await assert.rejects(P.signScoreAuthority(authority, domain, vectorScore()), code('TERMINAL_ROOT_REQUIRED'));
  assert.throws(() => P.createScoreAuthorityAdapter({ address: args.address, signDigest: args.signDigest }), code('DURABLE_SCORE_CLAIM_REQUIRED'));
  assert.equal(typeof authority.sign, 'undefined'); assert.equal(typeof authority.signAdmission, 'undefined');
  const first = await P.signScoreAuthority(authority, domain, vectorScore(), { terminalRoot });
  // Recreating the adapter models restart. The storage, not an in-memory signer flag, is authoritative.
  const restarted = P.createScoreAuthorityAdapter(args);
  assert.deepEqual(await P.signScoreAuthority(restarted, domain, vectorScore(), { terminalRoot }), first);
  const before = signed.length;
  for (const field of ['expiry', 'distanceMeters']) await assert.rejects(P.signScoreAuthority(restarted, domain, { ...vectorScore(), [field]: vectorScore()[field] + 1 }, { terminalRoot }), code('SCORE_CONFLICT'));
  await assert.rejects(P.signScoreAuthority(restarted, domain, vectorScore(), { terminalRoot: P.keccakText('new terminal') }), code('SCORE_CONFLICT'));
  assert.equal(signed.length, before);
  const other = { ...vectorScore(), sessionId: P.sessionIdOf(4) };
  const settled = await Promise.allSettled([P.signScoreAuthority(restarted, domain, other, { terminalRoot }), P.signScoreAuthority(restarted, domain, { ...other, distanceMeters: 999 }, { terminalRoot })]);
  assert.equal(settled.filter(x => x.status === 'fulfilled').length, 1); assert.equal(settled.filter(x => x.status === 'rejected').length, 1);
  const failedClaim = P.createScoreAuthorityAdapter({ ...args, async claimScore() { throw new Error('claim storage unavailable'); } });
  await assert.rejects(P.signScoreAuthority(failedClaim, domain, other, { terminalRoot }), /storage unavailable/);
});
