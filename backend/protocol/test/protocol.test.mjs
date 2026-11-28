import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as P from '../index.mjs';
import { vectorAdmission, vectorScore, vectorSeed, VECTOR_LEDGER } from '../vectors.mjs';
import { createRun, stepRun, replay, decodeInputs, hashState, RULES_VERSION } from '../../../game/engine.mjs';

const root = new URL('../../../', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('backend/protocol/vectors.json', root), 'utf8'));
const sol = readFileSync(new URL('test/RunVerifier.t.sol', root), 'utf8');
const code = c => e => e.code === c;

test('keccak256 (vendored noble) known answers', () => {
  assert.equal(P.keccakText(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(P.keccakText('abc'), '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
});
test('legacy v1 Admission digest reproduces the pre-v2 Solidity vector', () => {
  const d = { ledger: VECTOR_LEDGER, version: '1' };
  assert.equal(P.domainSeparator(d), vectors.legacyV1.domainSeparator);
  const sh = P.keccak256(P.abiEncode(['bytes32', 'address', 'uint8', 'uint256', 'uint256', 'uint256', 'uint256'],
    [P.keccakText(vectors.legacyV1.admissionType), vectorAdmission().wallet, 1, 5, 42, 9, 2000000000]));
  assert.equal(P.keccak256('0x1901' + P.domainSeparator(d).slice(2) + sh.slice(2)), vectors.legacyV1.admissionDigest);
});
test('v3 EIP-712 vectors match vectors.json and test/RunVerifier.t.sol', () => {
  const d = { ledger: VECTOR_LEDGER };
  const got = {
    admissionType: P.ADMISSION_TYPE, scoreType: P.SCORE_TYPE, domainSeparator: P.domainSeparator(d),
    admissionDigest: P.admissionDigest(d, vectorAdmission()), scoreDigest: P.scoreDigest(d, vectorScore()),
  };
  assert.deepEqual(got, vectors.v3);
  const old = { ledger: VECTOR_LEDGER, version: '2' };
  assert.equal(P.domainSeparator(old), vectors.v2.domainSeparator);
  assert.equal(P.admissionDigest(old, vectorAdmission()), vectors.v2.admissionDigest);
  assert.equal(P.scoreDigest(old, vectorScore()), vectors.v2.scoreDigest);
  assert.notEqual(got.domainSeparator, vectors.v2.domainSeparator);
  for (const k of ['domainSeparator', 'admissionDigest', 'scoreDigest']) assert.ok(sol.includes(got[k]), `${k} missing from Solidity test`);
  assert.ok(readFileSync(new URL('src/RunVerifier.sol', root), 'utf8').includes(P.ADMISSION_TYPE));
  // chain and ledger binding
  assert.notEqual(P.admissionDigest({ ledger: '0x' + '3'.repeat(40) }, vectorAdmission()), got.admissionDigest);
  assert.notEqual(P.admissionDigest({ ledger: VECTOR_LEDGER, chainId: 8453 }, vectorAdmission()), got.admissionDigest);
  for (const [, f] of P.ADMISSION_FIELDS) {
    const a = vectorAdmission(); a[f] = f === 'wallet' ? '0x' + '9'.repeat(40) : typeof a[f] === 'string' ? '0x' + '0'.repeat(63) + 'f' : a[f] + 1;
    assert.notEqual(P.admissionDigest(d, a), got.admissionDigest, f);
  }
});
test('seed commitment and derivation vectors; finality, block offset and commitment enforced', () => {
  const s = vectorSeed(); s.seedCommitment = P.seedCommitment(s);
  assert.equal(s.seedCommitment, vectors.seed.seedCommitment);
  const { seed, mix } = P.deriveSeed(s);
  assert.deepEqual({ seed, mix }, { seed: vectors.seed.seed, mix: vectors.seed.mix });
  assert.ok(sol.includes(vectors.seed.seedCommitment.slice(2)) && sol.includes(String(vectors.seed.seed)));
  assert.match(seed, /^0x[0-9a-f]{64}$/);
  assert.equal(seed, mix);
  createRun(seed);
  assert.deepEqual(P.deriveSeedLegacyV1(s), { seed: vectors.legacySeedV1.seed, mix: vectors.legacySeedV1.mix });
  assert.throws(() => P.deriveSeed({ ...s, finalized: false }), code('SEED_BLOCK_NOT_FINAL'));
  assert.throws(() => P.deriveSeed({ ...s, seedBlockNumber: 101 }), code('WRONG_SEED_BLOCK'));
  assert.throws(() => P.deriveSeed({ ...s, seedSecret: '0x' + '11'.repeat(32) }), code('COMMITMENT_MISMATCH'));
  const ev = P.buildSeedEvidence(s);
  assert.equal(ev.sessionId, P.sessionIdOf(3));
  assert.ok(P.verifySeedEvidence(ev));
  assert.throws(() => P.verifySeedEvidence({ ...ev, seed: '0x' + '11'.repeat(32) }), code('SEED_EVIDENCE_MISMATCH'));
  const browser = P.redactForBrowser({ ...ev, tick: 5 });
  assert.ok(P.assertRedacted(browser));
  assert.throws(() => P.assertRedacted({ nested: ev }), code('UNREDACTED'));
});
test('sessionId = bytes32(entryId)', () => {
  assert.equal(P.sessionIdOf(3), vectorScore().sessionId);
  assert.equal(P.entryIdOf(P.sessionIdOf('123456789012345678901234567890')), '123456789012345678901234567890');
});
test('rulesHash binds engine bytes and rules version', () => {
  const engineSha256 = P.sha256Hex(readFileSync(new URL('game/engine.mjs', root)));
  const h = P.rulesHash({ ...P.RULES_DESCRIPTOR, rulesVersion: RULES_VERSION, engineSha256 });
  assert.match(h, /^0x[0-9a-f]{64}$/);
  assert.equal(h, P.RULES_HASH);
  assert.throws(() => P.rulesHash({ ...P.RULES_DESCRIPTOR, rulesVersion: RULES_VERSION + 'x', engineSha256 }), code('INVALID_RULES'));
});
test('events -> held masks reproduce engine variable-height jumping', () => {
  const run = (masks) => { let s = createRun(1); let peak = 0; for (const m of masks) { s = stepRun(s, m); peak = Math.max(peak, s.heightPx); } return { s, peak }; };
  const short = P.eventsToMasks([{ seq: 1, tick: 10, action: 'jump_start' }, { seq: 2, tick: 13, action: 'jump_end' }], 120);
  const full = P.eventsToMasks([{ seq: 1, tick: 10, action: 'jump_start' }, { seq: 2, tick: 60, action: 'jump_end' }], 120);
  const tap = P.eventsToMasksLegacyV1([{ seq: 1, tick: 10, action: 'jump' }], 120); // explicitly legacy
  assert.throws(() => P.eventsToMasks([{ seq: 1, tick: 10, action: 'jump' }], 120));
  assert.deepEqual([...short.slice(9, 14)], [0, 1, 1, 1, 0]);
  assert.deepEqual([...tap.slice(9, 12)], [0, 1, 0]);
  const a = run(short).peak, b = run(full).peak, c = run(tap).peak;
  assert.equal(b, 100); assert.ok(c < 40 && a > c && a < b, `${c} ${a} ${b}`);
  const both = P.eventsToMasks([{ seq: 1, tick: 2, action: 'duck_start' }, { seq: 2, tick: 4, action: 'jump_start' }, { seq: 3, tick: 6, action: 'duck_end' }, { seq: 4, tick: 7, action: 'jump_end' }], 9);
  assert.deepEqual([...both], [0, 0, 2, 2, 3, 3, 1, 0, 0]);
  assert.throws(() => P.eventsToMasks([{ seq: 1, tick: 3, action: 'jump_end' }], 9), code('INPUT_STATE'));
  assert.throws(() => P.eventsToMasks([{ seq: 1, tick: 3, action: 'jump_start' }, { seq: 2, tick: 3, action: 'jump_end' }], 9), code('INPUT_ZERO_LENGTH'));
  assert.throws(() => P.eventsToMasks([{ seq: 2, tick: 3, action: 'jump_start' }], 9), code('INPUT_ORDER'));
});
test('engine fixtures survive masks -> events -> masks and replay to the same final hash', () => {
  const fx = JSON.parse(readFileSync(new URL('game/fixtures/replays.json', root), 'utf8'));
  for (const f of fx.fixtures) {
    const masks = decodeInputs(f.inputs);
    const back = P.eventsToMasks(P.masksToEvents(masks), masks.length);
    assert.deepEqual([...back], [...masks], f.name);
    const r = replay(f.seed, f.royal, back);
    assert.equal(hashState(r.state), f.expected.finalHash, f.name);
  }
});
test('weekly schedule, cutoffs and ranking', () => {
  const sun = Date.UTC(2026, 10, 29, 20, 0, 0) / 1000; // Sunday 2026-11-29 20:00 UTC
  const e = P.epochOf(sun), w = P.epochWindow(e);
  assert.equal(w.start, sun); assert.equal(P.epochOf(sun - 1), e - 1);
  assert.equal(new Date(w.entryCutoff * 1000).toISOString(), '2026-12-06T19:30:00.000Z');
  assert.equal(new Date(w.finalCheckpoint * 1000).toISOString(), '2026-12-06T19:55:00.000Z');
  assert.ok(P.canEnter(w.entryCutoff - 1, e) && !P.canEnter(w.entryCutoff, e));
  assert.ok(P.scoreReceiptOnTime(w.end - 1, e) && !P.scoreReceiptOnTime(w.end, e));
  const rows = [{ entryId: 9, distanceMeters: 500 }, { entryId: 4, distanceMeters: 500 }, { entryId: 1, distanceMeters: 499 }];
  assert.deepEqual(rows.sort(P.compareScores).map(r => r.entryId), [4, 9, 1]);
  assert.deepEqual([0, 1, 20, 21].map(P.skuKind), ['classic', 'permanent', 'permanent', 'royal']);
  assert.throws(() => P.skuKind(22), code('INVALID_SKU'));
});
test('schemas validate examples and reject extras', () => {
  const d = { ledger: VECTOR_LEDGER };
  const sig = '0x' + '1'.repeat(64) + '2'.repeat(64) + '1b';
  const adm = { ...vectorAdmission(), epoch: '42', nonce: '9', expiry: '2000000000' };
  assert.ok(P.validate(P.SCHEMAS.admissionResponse, { ledger: VECTOR_LEDGER, chainId: 1, admission: adm, digest: P.admissionDigest(d, vectorAdmission()), signature: sig }));
  assert.throws(() => P.validate(P.SCHEMAS.admissionResponse, { ledger: VECTOR_LEDGER, chainId: 1, admission: { ...adm, extra: 1 }, digest: P.keccakText(''), signature: sig }), code('SCHEMA'));
  assert.ok(P.validate(P.SCHEMAS.error, { error: { code: 'ENTRY_CLOSED', message: 'entries close 19:30 UTC' } }));
  assert.ok(P.validate(P.SCHEMAS.inputBatchRequest, { sessionId: P.sessionIdOf(3), token: 'test-connection', events: [{ seq: 1, action: 'jump_start', clientTick: 1 }] }));
});
test('signer adapters: shape checks, distinct score signers', async () => {
  const sig = '0x' + '1'.repeat(64) + '2'.repeat(64) + '1c';
  const a = P.createScoreAuthorityAdapter({ address: '0x' + 'a'.repeat(40), signDigest: async () => sig, claimScore: async x => x });
  const r = P.createReplayVerifierAdapter({ address: '0x' + 'b'.repeat(40), signDigest: async () => sig, claimScore: async x => x });
  const terminal = { terminalRoot: P.keccakText('unit-test terminal') };
  const ah = await P.signScoreAuthority(a, { ledger: VECTOR_LEDGER }, vectorScore(), terminal);
  const rh = await P.signReplayScore(r, { ledger: VECTOR_LEDGER }, vectorScore(), terminal);
  const out = P.combineScoreAttestations(ah, rh, { authority: a.address, replayVerifier: r.address });
  assert.equal(out.digest, vectors.v3.scoreDigest);
  await assert.rejects(P.signScore(a, r, { ledger: VECTOR_LEDGER }, vectorScore()), code('COMBINED_SCORE_AUTHORITY'));
  assert.throws(() => P.checkSignatureShape('0x' + '1'.repeat(64) + 'f'.repeat(64) + '1b'), code('INVALID_SIGNATURE'));
});
