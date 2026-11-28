#!/usr/bin/env node
// node services/verifier/check.mjs — offline acceptance suite. Real engine, protocol, store schema 3, runtime
// and the real HMAC transports (over an in-memory fetch). Keys are generated fresh per run and never persisted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { signAsync, getPublicKey } from '../../backend/admission/vendor/noble-secp256k1-2.3.0/index.js';
import { recoverAddress } from '../../backend/admission/secp256k1.mjs';
import { ScoreReservationStore } from '../../backend/store/score-reservations.mjs';
import { combineScoreAttestations, scoreDigest, keccak256, keccakText, RULES_HASH, initialInputCursor, advanceInputChain, terminalInputRoot, sessionIdOf, domainSeparator } from '../../backend/protocol/index.mjs';
import * as E from '../../game/engine.mjs';
import { MAX_RUN_TICKS } from '../../game/replay-codec.mjs';
import { makeEnv, testClock, EPOCH, LEDGER } from '../../backend/runtime/test/fixtures.mjs';
import { LiveWitness } from './witness.mjs';
import { verifyTerminal, replayDigest } from './replay.mjs';
import { AttestationService } from './service.mjs';
import { createChainEvidence } from './chain.mjs';
import { loadRoleConfig } from './config.mjs';
import { buildRole } from './main.mjs';
import { createPeerHandler, createPeerClient, createPublicClient, createRemoteSigner, createWitnessRecordClient, createWitnessClient, runtimeFromPaidRuntime } from './transport.mjs';
import { JsonRpcClient, ProviderQuorum } from '../indexer/rpc.mjs';
import { encodeLog, EVENTS } from '../indexer/abi.mjs';

mkdirSync('test/scratch', { recursive: true });
const dirs = [], closers = [], results = [];
const dir = () => { const d = mkdtempSync('test/scratch/verifier-'); dirs.push(d); return d; };
const CONFIG = { chainId: 1, ledger: LEDGER };
const CRED = 'verifier-fixture-credential';
const code = async (fn, expected) => assert.rejects(async () => fn(), e => { assert.equal(e.code, expected, e.stack); return true; });
const clone = v => JSON.parse(JSON.stringify(v));
async function test(name, fn) {
  const t = performance.now();
  try { const d = await fn(); results.push(true); console.log(`ok ${name} (${(performance.now() - t).toFixed(0)} ms)${d ? ': ' + d : ''}`); }
  catch (e) { results.push(false); console.log(`FAIL ${name}\n${e.stack}${e.actual?.stack ? '\n' + e.actual.stack : ''}`); }
}

// ---------------------------------------------------------------- fixtures
const newKey = () => { const k = randomBytes(32); return { k, address: '0x' + keccak256(getPublicKey(k, false).subarray(1)).slice(-40) }; };
const signWith = key => async digest => { const s = await signAsync(Buffer.from(digest.slice(2), 'hex'), key); return '0x' + s.toCompactHex() + (27 + s.recovery).toString(16); };
const secret = () => '0x' + randomBytes(32).toString('hex');
/** In-memory fetch routing https://<host>/... to createPeerHandler handlers. Exercises the real HMAC client/server code. */
function memoryNet() {
  const hosts = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), h = hosts.get(u.host);
    if (!h) throw new Error('unreachable');
    const out = await h({ method: init.method ?? 'GET', path: u.pathname + u.search, headers: init.headers ?? {}, body: init.body ?? '' });
    return new Response(out.body, { status: out.status, headers: out.headers });
  };
  return { hosts, fetchImpl };
}
function kms(net, host, selfId, peerId, sec, key) { // remote signer test double that holds exactly one key
  net.hosts.set(host, createPeerHandler({ selfId, peers: { [peerId]: sec }, routes: [{ method: 'POST', path: /^\/v1\/sign$/, peers: [peerId], run: async ({ body }) => ({ signature: await signWith(key)(body.digest) }) }] }));
}
/** Fixture chain built from the runtime fixture's purchases. Mutable to simulate reorgs. */
function fixtureChain(env, buys) {
  const over = new Map(); let finalizedUpTo = Infinity;
  return { over, setFinalized(n) { finalizedUpTo = n; },
    async entry(id) { const b = buys.get(String(id)); if (!b) return null;
      return { entryId: String(id), wallet: b.wallet, epoch: String(EPOCH), royal: b.royal, seedCommitment: b.seedCommitment, rulesHash: RULES_HASH, nonce: b.nonce,
        entryBlock: String(b.entryBlock), entryBlockHash: over.get(b.entryBlock) ?? env.blockHash(b.entryBlock) }; },
    async finalizedBlock(n) { return n > finalizedUpTo ? null : { number: n, hash: over.get(n) ?? env.blockHash(n), finalized: true }; } };
}
/** Plays a real paid run through PaidRuntime with the verifier's LiveWitness as the runtime's witness. */
async function playRun({ id = 1, royal = false, autopilot = true, maxTicks = 3000, witnessClock, finish = true } = {}) {
  const d = dir(), c = testClock(), env = makeEnv(d, c); closers.push(env.store, env.witness);
  const lw = new LiveWitness(`${d}/live-witness.sqlite`, { clock: witnessClock?.(c) ?? (() => c.now) }); closers.push(lw);
  const rt = env.runtime({}, { witness: lw }); closers.push(rt);
  const b = env.buy(id, { royal }), o = await rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'start-' + id });
  let seq = 0, held = -1;
  for (let i = 0; i < maxTicks; i++) {
    c.advance(); await rt.tickAll();
    const st = rt.inspect(o.sessionId); if (!st || st.status !== 'active') break;
    const s = st.state; if (!s.alive) break;
    if (i % 60 === 0) rt.snapshot(o.sessionId, o.token);
    if (!autopilot) continue;
    if (held < 0 && !s.airborne && s.obstacles.some(ob => ob.kind !== 'overhead' && ob.xPx > 20 && ob.xPx < 60)) {
      await rt.input(o.sessionId, o.token, [{ seq: ++seq, action: 'jump_start', clientTick: s.tick }]); held = s.tick;
    } else if (held >= 0 && s.tick - held >= 14) { await rt.input(o.sessionId, o.token, [{ seq: ++seq, action: 'jump_end', clientTick: s.tick }]); held = -1; }
  }
  if (finish && rt.inspect(o.sessionId)?.status === 'active') await rt.finish(o.sessionId, o.token).catch(() => {});
  if (finish) for (let i = 0; i < 5; i++) { c.advance(); await rt.tickAll(); }
  const buys = new Map([[b.entryId, { ...b, royal }]]);
  return { d, c, env, lw, rt, b, o, chain: fixtureChain(env, buys), runtime: runtimeFromPaidRuntime(rt, CRED) };
}
async function verifyWith(run, mutate = {}) {
  const runtime = clone(await run.rt.revealForVerifier(run.o.sessionId, CRED));
  const witness = clone(run.lw.record(run.o.sessionId));
  mutate.runtime?.(runtime); mutate.witness?.(witness);
  return verifyTerminal({ sessionId: run.o.sessionId, runtime, witness: mutate.noWitness ? null : witness, chain: run.chain, config: CONFIG });
}
/** Both role services over the real transports. */
function services(run, { rvKey = newKey(), saKey = newKey(), rvSigningKey, saReservations } = {}) {
  const net = memoryNet(), d = mkdtempSync(`${run.d}/svc-`);
  const s = { rvRec: secret(), rvKms: secret(), saKms: secret() };
  kms(net, 'kms-rv.test', 'kms-rv', 'replay-verifier', s.rvKms, rvSigningKey ?? rvKey.k);
  kms(net, 'kms-sa.test', 'kms-sa', 'score-authority', s.saKms, saKey.k);
  const dom = domainSeparator(CONFIG);
  const rvRes = new ScoreReservationStore(`${d}/rv-res.sqlite`, { role: 'replay-verifier', domainSeparator: dom });
  const saRes = saReservations ?? new ScoreReservationStore(`${d}/sa-res.sqlite`, { role: 'score-authority', domainSeparator: dom });
  closers.push(rvRes, saRes);
  const rvSigner = createRemoteSigner(createPeerClient({ baseUrl: 'https://kms-rv.test', selfId: 'replay-verifier', peerId: 'kms-rv', secret: s.rvKms, fetchImpl: net.fetchImpl }), 'rv-key');
  const saSigner = createRemoteSigner(createPeerClient({ baseUrl: 'https://kms-sa.test', selfId: 'score-authority', peerId: 'kms-sa', secret: s.saKms, fetchImpl: net.fetchImpl }), 'sa-key');
  const rv = new AttestationService({ role: 'replay-verifier', address: rvKey.address, signDigest: rvSigner, reservations: rvRes, evidenceDbPath: `${d}/rv-ev.sqlite`,
    runtime: run.runtime, witness: run.lw, chain: run.chain, config: CONFIG });
  net.hosts.set('rv.test', rv.handler({ selfId: 'replay-verifier', peers: { 'score-authority': s.rvRec }, witness: run.lw, runtimePeers: [], scoreAuthorityPeers: ['score-authority'] }));
  const record = createWitnessRecordClient(createPeerClient({ baseUrl: 'https://rv.test', selfId: 'score-authority', peerId: 'replay-verifier', secret: s.rvRec, fetchImpl: net.fetchImpl }));
  const sa = new AttestationService({ role: 'score-authority', address: saKey.address, signDigest: saSigner, reservations: saRes, evidenceDbPath: `${d}/sa-ev.sqlite`,
    runtime: run.runtime, witness: record, chain: run.chain, config: CONFIG, peerEvidence: createPublicClient({ baseUrl: 'https://rv.test', fetchImpl: net.fetchImpl }), replayVerifierAddress: rvKey.address });
  closers.push(rv, sa);
  return { rv, sa, rvKey, saKey, net, s, rvRes, saRes };
}

// ---------------------------------------------------------------- tests
const royalRun = await playRun({ id: 1, royal: true, autopilot: false });
const longRun = await playRun({ id: 2, royal: false, autopilot: true, maxTicks: 3600 });

await test('valid end-to-end: live witness, independent chain, replay, one digest, two role signatures recover on-chain roles', async () => {
  const out = [];
  for (const run of [royalRun, longRun]) {
    const { rv, sa, rvKey, saKey } = services(run);
    const id = run.o.sessionId;
    const sa0 = await sa.attest(id); assert.equal(sa0.status, 'incomplete'); assert.equal(sa0.reason, 'PEER_INCOMPLETE'); // authority waits for the replay verifier
    const a = await rv.attest(id); assert.equal(a.status, 'verified', a.reason);
    const b = await sa.attest(id); assert.equal(b.status, 'verified', b.reason);
    assert.equal(a.digest, b.digest); assert.equal(a.digest, scoreDigest(CONFIG, a.score));
    assert.equal(recoverAddress(a.digest, a.signature), rvKey.address); assert.equal(recoverAddress(b.digest, b.signature), saKey.address);
    const combined = combineScoreAttestations({ role: 'score-authority', address: saKey.address, digest: b.digest, signature: b.signature },
      { role: 'replay-verifier', address: rvKey.address, digest: a.digest, signature: a.signature }, { authority: saKey.address, replayVerifier: rvKey.address });
    assert.equal(combined.digest, a.digest);
    const ex = run.env.store.exportEvidence(id);
    assert.equal(a.score.replayHash, ex.witness.manifest.replayHash); assert.equal(a.terminalRoot, ex.witness.terminalRoot);
    assert.equal(a.score.distanceMeters, String(Math.floor(ex.replayHeader.terminal.distanceMm / 1000)));
    assert.equal(a.score.royal, run === royalRun);
    // public evidence never carries the seed, secret or RNG state
    const pub = JSON.stringify(rv.publicEvidence(id)) + JSON.stringify(sa.publicEvidence(id));
    for (const s of [ex.replayHeader.seedEvidence.seed, run.b.seedSecret, 'seedSecret', 'rngState']) assert.ok(!pub.includes(s));
    assert.deepEqual(await rv.attest(id), a); // retry is idempotent: same digest, same signature, no second KMS digest
    out.push(`${a.distanceMeters ?? a.score.distanceMeters} m, ${a.finalTick} ticks, ${a.witnessedEvents} inputs, royalUsed=${a.royalUsed}`);
  }
  assert.ok(royalRun && (await verifyWith(royalRun)).royalUsed, 'royal run used its one revive');
  return out.join('; ');
});

await test('forged distance and forged runtime terminal evidence are rejected', async () => {
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.replayHeader.terminal.distanceMm += 1000; } }), 'DISTANCE_MISMATCH');
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.witness.manifest.stateHash = keccakText('forged'); } }), 'TERMINAL_MISMATCH');
  // a consistent forgery of manifest + our witness record still fails the replay from createRun
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.witness.manifest.finalTick += 30; }, witness: w => { w.terminal.finalTick += 30; } }), 'TERMINAL_MISMATCH');
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.replayHeader.royal = true; } }), 'ENTRY_MISMATCH');
});

await test('forged seed: secret, derived seed, block hash and commitment', async () => {
  await code(() => verifyWith(longRun, { runtime: r => { r.seedEvidence.seedSecret = keccakText('other'); } }), 'COMMITMENT_MISMATCH');
  await code(() => verifyWith(longRun, { runtime: r => { r.seedEvidence.seed = keccakText('other'); } }), 'SEED_EVIDENCE_MISMATCH');
  await code(() => verifyWith(longRun, { runtime: r => { r.seedEvidence = { ...r.seedEvidence }; r.evidence.replayHeader.seedEvidence.seed = keccakText('x'); } }), 'SEED_EVIDENCE_MISMATCH');
  const ch = longRun.chain, n = longRun.b.entryBlock + 2;
  ch.over.set(n, keccakText('attacker-chosen-block')); // runtime's evidence is self-consistent for a non-canonical block
  try { await code(() => verifyWith(longRun), 'SEED_REORGED'); } finally { ch.over.delete(n); }
});

await test('modified checkpoints are rejected', async () => {
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.replayHeader.checkpoint.engine.distanceMm += 20; } }), 'CHECKPOINT_MISMATCH');
  await code(() => verifyWith(longRun, { runtime: r => { const ck = JSON.parse(r.evidence.replayHeader.initialCheckpoint); ck.engine.livesLeft = 1; r.evidence.replayHeader.initialCheckpoint = JSON.stringify(ck); } }), 'CHECKPOINT_MISMATCH');
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.session.checkpoint.engine.jumps += 1; } }), 'CHECKPOINT_MISMATCH');
});

await test('missing or substituted witness chain: runtime export alone is never trusted', async () => {
  await code(() => verifyWith(longRun, { noWitness: true }), 'WITNESS_MISSING');
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.inputs.pop(); } }), 'INPUT_SUBSTITUTED');
  await code(() => verifyWith(longRun, { runtime: r => { r.evidence.inputs[0].tick += 1; } }), 'INPUT_SUBSTITUTED');
  await code(() => verifyWith(longRun, { witness: w => { w.events[1].tick += 1; } }), 'WITNESS_CONFLICT');
  await code(() => verifyWith(longRun, { witness: w => { w.terminalRoot = null; } }), 'WITNESS_UNSEALED');
  // a run witnessed by someone else (runtime fixture witness): our verifier has no stream and withholds
  const d = dir(), c = testClock(), env = makeEnv(d, c); closers.push(env.store, env.witness);
  const rt = env.runtime(); closers.push(rt); const b = env.buy(9);
  const o = await rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'x' });
  for (let i = 0; i < 20; i++) { c.advance(); await rt.tickAll(); }
  await rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: rt.inspect(o.sessionId).state.tick }]);
  const lw = new LiveWitness(`${d}/empty-witness.sqlite`, { clock: () => c.now }); closers.push(lw);
  const run = { d, rt, lw, o, b, env, chain: fixtureChain(env, new Map([[b.entryId, b]])), runtime: runtimeFromPaidRuntime(rt, CRED) };
  const { rv } = services(run);
  assert.equal((await rv.attest(o.sessionId)).status, 'withheld'); // still live: nothing is revealed
  await rt.finish(o.sessionId, o.token); for (let i = 0; i < 5; i++) { c.advance(); await rt.tickAll(); }
  const r = await rv.attest(o.sessionId); assert.equal(r.status, 'incomplete'); assert.equal(r.reason, 'WITNESS_MISSING');
});

await test('accelerated, backdated, forked and over-rate inputs are refused before ACK', async () => {
  const d = dir(); let now = 1_800_000_000_000;
  const w = new LiveWitness(`${d}/w.sqlite`, { clock: () => now }); closers.push(w);
  const header = { chainId: 1, ledger: LEDGER, sessionId: sessionIdOf(77), rulesHash: RULES_HASH, seedCommitment: keccakText('c') };
  const req = (cursor, events) => ({ header, previousRoot: cursor.root, previousSeq: cursor.seq, events, ...advanceInputChain(cursor, events) });
  await w.open({ header });
  let cur = initialInputCursor(header);
  now += 1000; // 60 ticks of real time
  await code(() => w.append(req(cur, [{ seq: 1, tick: 600, action: 'jump_start' }])), 'WITNESS_TIMING'); // 10 s of inputs after 1 s
  const r1 = req(cur, [{ seq: 1, tick: 60, action: 'jump_start' }]);
  const a1 = await w.append(r1); assert.deepEqual(a1, { sessionId: header.sessionId, seq: 1, tick: 60, root: r1.root });
  assert.deepEqual(await w.append(r1), a1); // exact retry
  await code(() => w.append(req(cur, [{ seq: 1, tick: 61, action: 'jump_start' }])), 'WITNESS_CONFLICT'); // fork of seq 1
  cur = { seq: a1.seq, tick: a1.tick, root: a1.root }; now += 10_000;
  await code(() => w.append(req(cur, [{ seq: 2, tick: 70, action: 'jump_end' }])), 'WITNESS_TIMING'); // backdated 10 s
  const batch = k => Array.from({ length: 16 }, (_, i) => ({ seq: 2 + 16 * k + i, tick: 660 + 16 * k + i, action: i % 2 ? 'jump_start' : 'jump_end' }));
  for (let k = 0; k < 3; k++) { const a = await w.append(req(cur, batch(k))); cur = { seq: a.seq, tick: a.tick, root: a.root }; now += 300; }
  await code(() => w.append(req(cur, batch(3))), 'WITNESS_TIMING'); // 64 events inside one second: > 20/s + burst
  const terminal = { inputRoot: cur.root, lastSeq: cur.seq, lastTick: cur.tick, finalTick: 5000, appliedSeq: cur.seq, reason: 'death', stateHash: keccakText('s'), replayHash: keccakText('r') };
  await code(() => w.seal({ header, terminal, terminalRoot: terminalInputRoot(header, terminal) }), 'WITNESS_TIMING'); // 83 s run sealed after 11 s
  const t2 = { ...terminal, finalTick: 710 }, root = terminalInputRoot(header, t2);
  assert.deepEqual(await w.seal({ header, terminal: t2, terminalRoot: root }), { sessionId: header.sessionId, terminalRoot: root });
  const t3 = { ...t2, finalTick: 711 };
  await code(() => w.seal({ header, terminal: t3, terminalRoot: terminalInputRoot(header, t3) }), 'WITNESS_CONFLICT');
  await code(() => w.append(req(cur, [{ seq: cur.seq + 1, tick: cur.tick + 1, action: 'duck_start' }])), 'WITNESS_SEALED');
  // through the real runtime: a runtime clock running at 2x the witness's real time cannot get an ACK
  const fast = await playRun({ id: 3, autopilot: false, maxTicks: 10, finish: false, witnessClock: c => () => Math.round(c.now - c.mono / 2) });
  const send = (seq, action) => fast.rt.input(fast.o.sessionId, fast.o.token, [{ seq, action, clientTick: fast.rt.inspect(fast.o.sessionId).state.tick }]);
  await send(1, 'duck_start'); // anchors the witness timeline
  for (let i = 0; i < 240; i++) { fast.c.advance(); await fast.rt.tickAll(); if (i % 30 === 0) fast.rt.snapshot(fast.o.sessionId, fast.o.token); }
  assert.equal(fast.rt.inspect(fast.o.sessionId)?.status, 'active');
  await assert.rejects(() => send(2, 'duck_end'), e => ['WITNESS_UNAVAILABLE', 'WITNESS_TIMING', 'WITNESS_CONFLICT'].includes(e.code));
  assert.equal(fast.lw.record(fast.o.sessionId).cursor.seq, 1); // the accelerated input was never witnessed, so never ACKed

});

await test('duplicate conflicting signatures: one durable digest per session, wrong-key signatures and peer conflicts refused', async () => {
  const d = dir(), dom = domainSeparator(CONFIG);
  const store = new ScoreReservationStore(`${d}/res.sqlite`, { role: 'replay-verifier', domainSeparator: dom }); closers.push(store);
  const sid = longRun.o.sessionId;
  await store.claimScore({ domainSeparator: dom, sessionId: sid, digest: keccakText('a'), terminalRoot: keccakText('t') });
  await code(async () => store.claimScore({ domainSeparator: dom, sessionId: sid, digest: keccakText('b'), terminalRoot: keccakText('t') }), 'SCORE_CONFLICT');
  // a pre-existing reservation for a different digest: the service never reaches the KMS
  let kmsCalls = 0; const key = newKey();
  const svc = new AttestationService({ role: 'replay-verifier', address: key.address, signDigest: async dg => { kmsCalls++; return signWith(key.k)(dg); }, reservations: store,
    evidenceDbPath: `${d}/ev.sqlite`, runtime: longRun.runtime, witness: longRun.lw, chain: longRun.chain, config: CONFIG }); closers.push(svc);
  await code(() => svc.attest(sid), 'SCORE_CONFLICT'); assert.equal(kmsCalls, 0);
  // a signing endpoint that returns another key's signature is detected and nothing verified is published
  const { rv } = services(longRun, { rvSigningKey: newKey().k });
  await code(() => rv.attest(sid), 'SIGNER_MISMATCH'); assert.equal(rv.publicEvidence(sid).status, 'rejected');
  // score authority refuses a replay-verifier publication signed by the wrong key or for a different digest
  const good = services(longRun), a = await good.rv.attest(sid);
  const forgedNet = memoryNet();
  forgedNet.hosts.set('rv.test', createPeerHandler({ selfId: 'replay-verifier', peers: {}, routes: [{ method: 'GET', path: /^\/v1\/evidence\/(0x[0-9a-f]{64})$/, peers: 'public', run: () => ({ ...a, signature: 'X' }) }] }));
  for (const [label, body, expected] of [['wrong key', { ...a, signature: null }, 'PEER_SIGNATURE_INVALID'], ['other digest', { ...a, digest: keccakText('other') }, 'SCORE_CONFLICT'], ['other signer', { ...a, signer: newKey().address }, 'PEER_SIGNER_MISMATCH']]) {
    const sig = label === 'wrong key' ? await signWith(newKey().k)(a.digest) : a.signature;
    forgedNet.hosts.set('rv.test', createPeerHandler({ selfId: 'replay-verifier', peers: {}, routes: [{ method: 'GET', path: /^\/v1\/evidence\/(0x[0-9a-f]{64})$/, peers: 'public', run: () => ({ ...body, signature: sig }) }] }));
    const sa = new AttestationService({ role: 'score-authority', address: good.saKey.address, signDigest: async () => assert.fail('must not sign'), reservations: { claimScore: async () => assert.fail('must not reserve') },
      evidenceDbPath: `${dir()}/sa.sqlite`, runtime: longRun.runtime, witness: longRun.lw, chain: longRun.chain, config: CONFIG,
      peerEvidence: createPublicClient({ baseUrl: 'https://rv.test', fetchImpl: forgedNet.fetchImpl }), replayVerifierAddress: good.rvKey.address }); closers.push(sa);
    const r = await sa.attest(sid); assert.equal(r.status, 'rejected', label); assert.equal(r.reason, expected, label);
  }
  assert.throws(() => combineScoreAttestations({ role: 'score-authority', address: good.saKey.address, digest: keccakText('x'), signature: a.signature },
    { role: 'replay-verifier', address: good.rvKey.address, digest: a.digest, signature: a.signature }, { authority: good.saKey.address, replayVerifier: good.rvKey.address }));
  assert.throws(() => new AttestationService({ role: 'score-authority', address: good.rvKey.address, signDigest: async () => 0, reservations: store, evidenceDbPath: `${d}/x.sqlite`,
    config: CONFIG, peerEvidence: { get() {} }, replayVerifierAddress: good.rvKey.address }), { code: 'INVALID_ROLES' });
});

await test('reorgs: entry block replaced, seed block replaced or not yet finalized', async () => {
  const ch = longRun.chain;
  ch.over.set(longRun.b.entryBlock, keccakText('reorged-entry-block'));
  try { await code(() => verifyWith(longRun), 'ENTRY_REORGED'); } finally { ch.over.delete(longRun.b.entryBlock); }
  ch.setFinalized(longRun.b.entryBlock + 1);
  try { await code(() => verifyWith(longRun), 'SEED_NOT_FINAL'); } finally { ch.setFinalized(Infinity); }
  const run = await playRun({ id: 4, autopilot: true, maxTicks: 400 });
  const { rv } = services(run); run.chain.over.set(run.b.entryBlock + 2, keccakText('reorg'));
  const r = await rv.attest(run.o.sessionId); assert.equal(r.status, 'rejected'); assert.equal(r.reason, 'SEED_REORGED');
  run.chain.over.clear(); run.chain.setFinalized(0);
  const r2 = await rv.attest(run.o.sessionId); assert.equal(r2.status, 'incomplete'); assert.equal(r2.reason, 'SEED_NOT_FINAL'); // re-attest after finality
  run.chain.setFinalized(Infinity); assert.equal((await rv.attest(run.o.sessionId)).status, 'verified');
});

await test('real chain adapter: two agreeing JSON-RPC providers, entryOf + AdmissionConsumed + finalized seed block', async () => {
  const arcade = LEDGER, b = longRun.b, head = b.entryBlock + 64;
  const blockHash = n => longRun.env.blockHash(n);
  const word = (t, v) => t === 'bool' ? (v ? 1n : 0n).toString(16).padStart(64, '0') : BigInt(v).toString(16).padStart(64, '0');
  const entryRet = '0x' + [['address', b.wallet], ['uint64', EPOCH], ['bool', false], ['bool', false], ['uint64', b.entryBlock], ['uint256', 0], ['bytes32', b.seedCommitment], ['bytes32', RULES_HASH]].map(([t, v]) => word(t, v)).join('');
  const log = encodeLog('AdmissionConsumed', { entryId: b.entryId, wallet: b.wallet, epoch: EPOCH, action: 1, sku: 0, nonce: b.nonce, seedCommitment: b.seedCommitment, rulesHash: RULES_HASH, termsHash: keccakText('t'), policyHash: keccakText('p') });
  const provider = (name, tweak = {}) => async (url, init) => {
    const { id, method, params } = JSON.parse(init.body); const q = n => '0x' + n.toString(16);
    const blk = n => ({ number: q(n), hash: tweak.hash?.(n) ?? blockHash(n), parentHash: blockHash(n - 1), timestamp: q(1754254800 + n) });
    let result;
    if (method === 'eth_getBlockByNumber') result = blk(params[0] === 'finalized' ? head : Number(params[0]));
    else if (method === 'eth_call') result = entryRet;
    else if (method === 'eth_getLogs') result = [{ address: arcade, blockNumber: q(b.entryBlock), blockHash: tweak.hash?.(b.entryBlock) ?? blockHash(b.entryBlock), transactionHash: keccakText('tx'), transactionIndex: '0x0', logIndex: '0x0', topics: log.topics, data: log.data, removed: false }];
    else if (method === 'eth_chainId') result = '0x1';
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
  };
  const make = (tweakB) => createChainEvidence({ arcade, quorum: new ProviderQuorum([new JsonRpcClient({ name: 'a', url: 'https://rpc-a.test', fetchImpl: provider('a') }), new JsonRpcClient({ name: 'b', url: 'https://rpc-b.test', fetchImpl: provider('b', tweakB) })]) });
  const ch = make();
  const e = await ch.entry(b.entryId);
  assert.deepEqual(e, { entryId: b.entryId, wallet: b.wallet, epoch: String(EPOCH), royal: false, seedCommitment: b.seedCommitment, rulesHash: RULES_HASH, nonce: b.nonce, entryBlock: String(b.entryBlock), entryBlockHash: blockHash(b.entryBlock), headNumber: head });
  assert.deepEqual(await ch.finalizedBlock(b.entryBlock + 2), { number: b.entryBlock + 2, hash: blockHash(b.entryBlock + 2), finalized: true });
  assert.equal(await ch.finalizedBlock(head + 1), null);
  const v = await verifyTerminal({ sessionId: longRun.o.sessionId, runtime: await longRun.rt.revealForVerifier(longRun.o.sessionId, CRED), witness: longRun.lw.record(longRun.o.sessionId), chain: ch, config: CONFIG });
  assert.equal(v.score.wallet, b.wallet);
  await code(() => make({ hash: n => n === b.entryBlock + 2 ? keccakText('fork') : blockHash(n) }).finalizedBlock(b.entryBlock + 2), 'RPC_DISAGREEMENT');
});

await test('authenticated transports: peer identity, replay protection, forged responses, absent providers unavailable, role isolation', async () => {
  const net = memoryNet(), sec = secret();
  const w = new LiveWitness(`${dir()}/t.sqlite`); closers.push(w);
  net.hosts.set('w.test', createPeerHandler({ selfId: 'replay-verifier', peers: { runtime: sec }, routes: [{ method: 'GET', path: /^\/v1\/witness\/health$/, peers: ['runtime'], run: async () => ({ ok: await w.health() }) }] }));
  const ok = createWitnessClient(createPeerClient({ baseUrl: 'https://w.test', selfId: 'runtime', peerId: 'replay-verifier', secret: sec, fetchImpl: net.fetchImpl }));
  assert.equal(await ok.health(), true);
  const bad = createWitnessClient(createPeerClient({ baseUrl: 'https://w.test', selfId: 'runtime', peerId: 'replay-verifier', secret: secret(), fetchImpl: net.fetchImpl }));
  await code(() => bad.health(), 'PEER_UNAUTHENTICATED'); // server answers 401 unsigned; client refuses an unauthenticated response
  const imposter = createWitnessClient(createPeerClient({ baseUrl: 'https://w.test', selfId: 'runtime', peerId: 'someone-else', secret: sec, fetchImpl: net.fetchImpl }));
  await code(() => imposter.health(), 'PEER_UNAUTHENTICATED');
  let captured; const replayNet = async (url, init) => { captured ??= { url, init }; return net.fetchImpl(url, init); };
  await createPeerClient({ baseUrl: 'https://w.test', selfId: 'runtime', peerId: 'replay-verifier', secret: sec, fetchImpl: replayNet }).request('GET', '/v1/witness/health');
  assert.equal((await net.fetchImpl(captured.url, captured.init)).status, 401); // replayed nonce
  assert.throws(() => createPeerClient({ baseUrl: 'http://w.test', selfId: 'runtime', peerId: 'replay-verifier', secret: sec }), { code: 'CONFIG_INVALID' });
  assert.equal(createPeerClient({ baseUrl: undefined, selfId: 'runtime', peerId: 'x', secret: sec }), null);
  await code(() => createWitnessClient(null).append({}), 'UNAVAILABLE');
  assert.equal(createRemoteSigner(null, 'k'), null);
  const built = buildRole('replay-verifier', { env: {} }); assert.equal(built.status, 'unavailable'); assert.ok(built.missing.length > 10);
  assert.throws(() => loadRoleConfig('score-authority', { PEPERUN_REPLAY_VERIFIER_SIGNER_URL: 'https://kms.example' }), { code: 'COMBINED_SCORE_AUTHORITY' });
  await code(async () => new AttestationService({ role: 'replay-verifier', address: newKey().address, signDigest: null, reservations: {}, evidenceDbPath: 'x', config: CONFIG }), 'UNAVAILABLE');
});

await test('maximum-length replay duration is bounded and measured', async () => {
  // Throughput of the real engine on an alive state (Royal autopilot-free run measured until death, then repeated).
  const seed = (await verifyWith(longRun)).seedBlock && longRun.env.store.exportEvidence(longRun.o.sessionId).replayHeader.seedEvidence.seed;
  let ticks = 0; const t0 = performance.now();
  while (performance.now() - t0 < 400) { let s = E.createPaidRun(seed, false); while (s.alive && s.tick < 2000) { s = E.stepRun(s, s.tick % 40 < 14 ? 1 : 0); ticks++; } }
  const engineTps = ticks / ((performance.now() - t0) / 1000);
  // Witness chain: worst case 20 events/s for 2 h = 144000 events (protocol cap is 2/tick).
  const header = { chainId: 1, ledger: LEDGER, sessionId: sessionIdOf(1), rulesHash: RULES_HASH, seedCommitment: keccakText('c') };
  let cur = initialInputCursor(header); const t1 = performance.now(), N = 4000;
  for (let i = 0; i < N; i += 16) cur = advanceInputChain(cur, Array.from({ length: 16 }, (_, j) => ({ seq: i + j + 1, tick: 1 + Math.floor((i + j) / 2) * 3, action: (i + j) % 2 ? 'jump_end' : 'jump_start' })));
  const linkPerSec = N / ((performance.now() - t1) / 1000);
  const evMax = 20 * MAX_RUN_TICKS / 60, replaySec = MAX_RUN_TICKS / engineTps, chainSec = evMax / linkPerSec;
  const digestInputs = Array.from({ length: 20000 }, (_, i) => ({ seq: i + 1, tick: i + 1, action: 'jump_start' }));
  const t2 = performance.now(); replayDigest({ a: 1 }, digestInputs); const digestSec = (performance.now() - t2) / 1000 * evMax / 20000;
  const total = replaySec + chainSec * 2 + digestSec;
  assert.ok(total < 600, `max replay ${total}s`);
  return `engine ${Math.round(engineTps)} ticks/s, link ${Math.round(linkPerSec)} events/s; MAX_RUN_TICKS=${MAX_RUN_TICKS} (2 h) with ${evMax} events -> replay ${replaySec.toFixed(1)} s + chain ${(chainSec * 2).toFixed(1)} s + digest ${digestSec.toFixed(1)} s = ${total.toFixed(1)} s on this machine`;
});

for (const c of closers.reverse()) { try { c.close?.(); } catch {} }
for (const d of dirs) rmSync(d, { recursive: true, force: true });
const failed = results.filter(x => !x).length;
console.log(`${results.length - failed}/${results.length} verifier checks passed`);
console.log('Limits: valid bots that play within real-time bounds and colluding signer operators (both keys, or runtime+witness operator) are NOT eliminated.');
process.exitCode = failed ? 1 : 0;
