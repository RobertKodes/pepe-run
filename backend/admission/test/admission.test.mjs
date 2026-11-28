import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AdmissionService, createSeedCustody, MIN_FINALITY_WINDOW_S, MIN_PLAY_WINDOW_S,
  personalMessageDigest, recoverAddress } from '../index.mjs';
import { Signature, signAsync } from '../vendor/noble-secp256k1-2.3.0/index.js';
import { epochOf, epochWindow } from '../../protocol/schedule.mjs';
import { seedCommitment } from '../../protocol/hashing.mjs';

const ROOT = 'test/scratch/admission';
const ORIGIN = 'https://peperun.imd.site';
const LEDGER = '0x' + '11'.repeat(20);
const H32 = '0x' + '44'.repeat(32);
const WALLET = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
const AUTHORITY = '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf';
const walletKey = Buffer.alloc(32);
walletKey[31] = 1;
const authorityKey = Buffer.alloc(32);
authorityKey[31] = 2;
const START = Date.UTC(2026, 10, 30, 12) / 1000;
const WINDOW = epochWindow(epochOf(START));
const CLIENT = 'trusted-test-client';
const code = (expected) => ({ code: expected });

async function sign(digest, key = walletKey) {
  const sig = await signAsync(Buffer.from(digest.slice(2), 'hex'), key);
  return '0x' + sig.toCompactHex() + (27 + sig.recovery).toString(16);
}
function policy(now) {
  const approval = { reference: 'test-approval', hash: H32, status: 'approved',
    approvedAt: now - 1, expiresAt: now + 86400 };
  return {
    policyId: 'test-policy', operator: 'test-operator', version: 'test-v1', status: 'approved',
    provisionedAt: now - 1, approvedAt: now - 1, expiresAt: now + 86400,
    allowedOrigins: [ORIGIN, 'https://second.example'], jurisdictions: ['DE'],
    eligibility: { minAge: 18, requiredAssessments: ['age', 'location', 'sanctions'] },
    termsHash: H32, privacyHash: H32, pepeRightsEvidence: { ...approval },
    legalApproval: { ...approval }, securityApproval: { ...approval },
    royal: { samePaidRanking: true, expiresWeekly: true, advantageDisclosureHash: H32 },
  };
}
function fixture(t, now = START, options = {}) {
  mkdirSync(ROOT, { recursive: true });
  const folder = mkdtempSync(ROOT + '/db-');
  const databasePath = folder + '/db.sqlite';
  let time = now;
  const f = {
    databasePath, policy: policy(now), head: {}, active: 'key-v1',
    keys: new Map([['key-v1', createSecretKey(randomBytes(32))]]),
    setTime: (value) => { time = value; },
    getTime: () => time,
    signCount: 0,
  };
  f.custody = createSeedCustody({
    keyProvider: { activeKeyRef: () => f.active, getKey: (ref) => f.keys.get(ref) },
  });
  f.config = {
    databasePath, ledger: LEDGER, rulesHash: H32, clock: () => time, seedCustody: f.custody,
    policySource: { getCurrentPolicy: () => f.policy },
    authority: { role: 'admission-authority', address: AUTHORITY, async sign(digest) {
      f.signCount++;
      if (f.onSign) await f.onSign();
      return sign(digest, authorityKey);
    } },
    finalitySource: { getFinalizedHead: () => ({ status: 'agreed', chainId: 1, blockNumber: 100,
      blockHash: H32, timestamp: time - 850, observedAt: time, ...f.head }) },
    evidenceProvider: {
      assess: () => ({ decision: 'approved', providerId: 'test-assessor', assessmentId: 'test-reference',
        evidenceHash: H32, expiresAt: time + 1800, assessments: { age: 'approved', location: 'approved', sanctions: 'approved' },
        ageAtLeast: 18, jurisdiction: 'DE' }),
      verify: (request) => f.verify ? f.verify(request) : true,
    },
    ...options,
  };
  f.service = new AdmissionService(f.config);
  t.after(() => { f.service.close(); rmSync(folder, { recursive: true, force: true }); });
  return f;
}

async function proof(f, { action = 1, sku = 0 } = {}) {
  const c = await f.service.requestChallenge({ wallet: WALLET, origin: ORIGIN, action, sku, clientId: CLIENT });
  assert.match(c.message, /^peperun\.imd\.site wants you to sign in with your Ethereum account:\n0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf\n/);
  return { challengeId: c.id, nonce: c.nonce, signature: await sign(personalMessageDigest(c.message)),
    origin: ORIGIN, chainId: 1, clientId: CLIENT, expiry: c.expiry, message: c.message };
}
async function session(f, scope) {
  const s = await f.service.createSession(await proof(f, scope));
  return { ...s, clientId: CLIENT };
}

test('persists only hashed sessions and encrypted seeds, verifies issued quotes, and opens finalized game seeds', async (t) => {
  const f = fixture(t);
  const s = await session(f);
  const q = await f.service.requestAdmission(s);
  assert.equal(q.chainId, 1);
  assert.equal(q.admission.wallet, WALLET);
  assert.equal(await f.service.verifyIssuedAdmission({ ...s, response: q }), true);
  await assert.rejects(f.service.verifyIssuedAdmission({ ...s, response: { ...q, signature: 'forged' } }), code('INVALID_ADMISSION_SIGNATURE'));
  await assert.rejects(f.service.verifyIssuedAdmission({ ...s, response: { ...q, admission: { ...q.admission, nonce: '1' } } }), code('ADMISSION_MISMATCH'));
  await assert.rejects(f.service.openUsedGameSeed(q), code('FINALIZED_GAME_USE_REQUIRED'));
  const use = { digest: q.digest, useEvidence: 'finalized-chain-event' };
  assert.equal(f.service.recordAdmissionUse(use).duplicate, false);
  assert.equal(f.service.recordAdmissionUse(use).duplicate, true);
  assert.throws(() => f.service.recordAdmissionUse({ ...use, useEvidence: 'different-event' }), code('ADMISSION_USED'));
  assert.equal(await f.service.verifyIssuedAdmission({ ...s, response: q }).catch(e => e.code), 'ADMISSION_USED');
  const { admission, seedSecret } = await f.service.openUsedGameSeed(q);
  assert.equal(seedCommitment({ ledger: LEDGER, wallet: WALLET, nonce: admission.nonce, seedSecret }), admission.seedCommitment);
  const db = new DatabaseSync(f.databasePath);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT name FROM pragma_table_info('admission_quotes') WHERE name='seed_secret'").get(), undefined);
  const row = db.prepare('SELECT seed_ciphertext, seed_key_ref FROM admission_quotes').get();
  assert.match(row.seed_ciphertext, /^v1:[0-9a-f]{120}$/);
  assert.ok(!row.seed_ciphertext.includes(seedSecret.slice(2)));
  assert.equal(row.seed_key_ref, 'key-v1');
  const tokens = db.prepare('SELECT * FROM admission_sessions').all();
  assert.ok(!JSON.stringify(tokens).includes(s.token));
  assert.match(tokens[0].token_hash, /^[0-9a-f]{64}$/);
  f.keys.set('key-v2', f.keys.get('key-v1'));
  db.prepare("UPDATE admission_quotes SET seed_key_ref='key-v2'").run();
  await assert.rejects(f.service.openUsedGameSeed(q), code('CUSTODY_UNAVAILABLE'));
  db.prepare("UPDATE admission_quotes SET seed_key_ref='key-v1',seed_ciphertext=?").run(row.seed_ciphertext.slice(0, -2) + (row.seed_ciphertext.endsWith('00') ? '01' : '00'));
  await assert.rejects(f.service.openUsedGameSeed(q), code('CUSTODY_UNAVAILABLE'));
  db.prepare('UPDATE admission_quotes SET seed_ciphertext=?').run(row.seed_ciphertext);
  f.keys.set('key-v1', createSecretKey(randomBytes(32)));
  await assert.rejects(f.service.openUsedGameSeed(q), code('CUSTODY_UNAVAILABLE'));
});

test('checks nonce, origin, client and chain before reserving a signature attempt', async (t) => {
  const f = fixture(t, START, { signatureAttempts: 1 });
  const p = await proof(f);
  await assert.rejects(f.service.createSession({ ...p, challengeId: '01'.repeat(16) }), code('CHALLENGE_NOT_FOUND'));
  await assert.rejects(f.service.createSession({ ...p, nonce: '00'.repeat(16), signature: 'garbage' }), code('CHALLENGE_MISMATCH'));
  await assert.rejects(f.service.createSession({ ...p, origin: 'https://second.example' }), code('CHALLENGE_MISMATCH'));
  await assert.rejects(f.service.createSession({ ...p, clientId: 'other' }), code('CHALLENGE_MISMATCH'));
  await assert.rejects(f.service.createSession({ ...p, chainId: 11155111 }), code('INVALID_ARGUMENT'));
  const s = await f.service.createSession(p);
  await assert.rejects(f.service.createSession(p), code('CHALLENGE_REPLAY'));
  assert.throws(() => f.service.authenticateSession({ ...s, wallet: AUTHORITY }), code('INVALID_SESSION'));
  assert.throws(() => f.service.authenticateSession({ ...s, origin: 'https://second.example' }), code('INVALID_SESSION'));
  assert.throws(() => f.service.authenticateSession({ ...s, chainId: 2 }), code('INVALID_SESSION'));
  await assert.rejects(f.service.requestAdmission({ ...s, action: 2, sku: 1, clientId: CLIENT }), code('SESSION_SCOPE_MISMATCH'));
});

test('bounds failed attempts and rejects an altered SIWE message', async (t) => {
  const f = fixture(t, START, { signatureAttempts: 2 });
  const p = await proof(f);
  const altered = await sign(personalMessageDigest(p.message.replace('Chain ID: 1', 'Chain ID: 2')));
  await assert.rejects(f.service.createSession({ ...p, signature: altered }), code('WALLET_SIGNATURE_MISMATCH'));
  await assert.rejects(f.service.createSession({ ...p, signature: 'invalid' }), code('WALLET_SIGNATURE_INVALID'));
  await assert.rejects(f.service.createSession(p), code('CHALLENGE_ATTEMPTS_EXHAUSTED'));
});

test('enforces challenge and session TTL, storage capacity, and expiry cleanup', async (t) => {
  const f = fixture(t, START, { challengeTtlS: 10, sessionTtlS: 20, challengeCapacity: 1, sessionCapacity: 1 });
  const p = await proof(f);
  await assert.rejects(proof(f), code('CHALLENGE_CAPACITY'));
  f.setTime(p.expiry);
  await assert.rejects(f.service.createSession(p), code('CHALLENGE_EXPIRED'));
  const s = await session(f);
  f.setTime(p.expiry + 10);
  const p2 = await proof(f);
  await assert.rejects(f.service.createSession(p2), code('SESSION_CAPACITY'));
  f.setTime(s.expiresAt);
  assert.throws(() => f.service.authenticateSession(s), code('INVALID_SESSION'));
  f.setTime(START + 81);
  f.service.cleanup();
  const db = new DatabaseSync(f.databasePath);
  try {
    for (const table of ['admission_challenges', 'admission_sessions', 'admission_rate_windows']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
    }
  } finally { db.close(); }
  await session(f);
});

test('charges global, client and wallet limits for distinct callers and invalid submissions', async (t) => {
  const f = fixture(t, START, { rateLimit: { global: 4, client: 1, wallet: 1, windowS: 10 } });
  const request = { wallet: WALLET, origin: ORIGIN, action: 1, sku: 0, clientId: CLIENT };
  await f.service.requestChallenge(request);
  await assert.rejects(f.service.requestChallenge({ ...request, wallet: AUTHORITY }), code('RATE_LIMITED'));
  await assert.rejects(f.service.requestChallenge({ ...request, clientId: 'other' }), code('RATE_LIMITED'));
  await assert.rejects(f.service.requestChallenge({ ...request, clientId: 'third', wallet: 'bad' }), code('INVALID_ARGUMENT'));
  await assert.rejects(f.service.requestChallenge({ ...request, clientId: 'fourth', wallet: AUTHORITY }), code('RATE_LIMITED'));
  f.setTime(START + 10);
  await f.service.requestChallenge(request);
});

test('caps game quotes at the finality-plus-play deadline, Royal before cutoff, skins before epoch end', async (t) => {
  const gameExpiry = WINDOW.finalCheckpoint - MIN_FINALITY_WINDOW_S - MIN_PLAY_WINDOW_S;
  const game = fixture(t, gameExpiry - 2);
  const s = await session(game);
  assert.equal(Number((await game.service.requestAdmission(s)).admission.expiry), gameExpiry);
  game.setTime(gameExpiry);
  await assert.rejects(game.service.requestAdmission(s), code('INSUFFICIENT_PLAY_WINDOW'));
  const royalExpiry = WINDOW.royalCutoff - MIN_FINALITY_WINDOW_S - 1;
  const royal = fixture(t, royalExpiry - 2);
  const r = await session(royal, { action: 3, sku: 21 });
  assert.equal(Number((await royal.service.requestAdmission(r)).admission.expiry), royalExpiry);
  royal.setTime(royalExpiry);
  await assert.rejects(royal.service.requestAdmission(r), code('INSUFFICIENT_FINALITY_WINDOW'));
  const skin = fixture(t, WINDOW.end - 2);
  const p = await session(skin, { action: 2, sku: 20 });
  assert.equal(Number((await skin.service.requestAdmission(p)).admission.expiry), WINDOW.end - 1);
  skin.setTime(WINDOW.end - 1);
  await assert.rejects(skin.service.requestAdmission(p), code('ADMISSION_EXPIRED'));
});

test('requires fresh agreed finality and rechecks before releasing a slow signature', async (t) => {
  const f = fixture(t);
  const s = await session(f);
  for (const head of [{ status: 'disputed' }, { timestamp: START - 1201 },
    { observedAt: START - 31 }, { chainId: 2 }, { timestamp: START + 1 }]) {
    f.head = head;
    await assert.rejects(f.service.requestAdmission(s), code('FINALITY_UNAVAILABLE'));
  }
  assert.equal(f.signCount, 0);
  f.head = {};
  f.onSign = () => { f.head = { status: 'disputed' }; };
  await assert.rejects(f.service.requestAdmission(s), code('FINALITY_UNAVAILABLE'));
  f.onSign = () => { f.setTime(START + 120); };
  f.head = {};
  await assert.rejects(f.service.requestAdmission(s), code('ADMISSION_EXPIRED'));
  f.onSign = null;
  await f.service.requestAdmission(s);
});

test('fails closed on custody, policy approvals and independent evidence', async (t) => {
  const f = fixture(t);
  const s = await session(f);
  f.verify = ({ wallet, policyHash }) => {
    assert.equal(wallet, WALLET);
    assert.match(policyHash, /^0x[\da-f]{64}$/);
    return false;
  };
  await assert.rejects(f.service.requestAdmission(s), code('EVIDENCE_DENIED'));
  f.verify = () => { throw new Error('unavailable'); };
  await assert.rejects(f.service.requestAdmission(s), code('EVIDENCE_UNAVAILABLE'));
  f.verify = null;
  for (const field of ['legalApproval', 'pepeRightsEvidence', 'securityApproval']) {
    const approval = f.policy[field];
    delete f.policy[field];
    await assert.rejects(f.service.requestAdmission(s), code('POLICY_UNAVAILABLE'));
    f.policy[field] = approval;
  }
  f.policy.eligibility.minAge = undefined;
  await assert.rejects(f.service.requestAdmission(s), code('POLICY_UNAVAILABLE'));
  f.policy = policy(START);
  f.active = 'missing-key';
  await assert.rejects(f.service.requestAdmission(s), code('CUSTODY_UNAVAILABLE'));
  assert.equal(f.signCount, 0);
});

test('across service instances, one proof creates one session and one scope signs once', async (t) => {
  const f = fixture(t);
  const second = new AdmissionService(f.config);
  t.after(() => second.close());
  const p = await proof(f);
  const sessions = await Promise.allSettled([f.service.createSession(p), second.createSession(p)]);
  assert.deepEqual(sessions.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(sessions.find(r => r.status === 'rejected').reason.code, 'CHALLENGE_REPLAY');
  const s = { ...sessions.find(r => r.status === 'fulfilled').value, clientId: CLIENT };
  const results = await Promise.allSettled([f.service.requestAdmission(s), second.requestAdmission(s)]);
  const q = results.find(r => r.status === 'fulfilled').value;
  const error = results.find(r => r.status === 'rejected');
  if (error) assert.equal(error.reason.code, 'ADMISSION_IN_PROGRESS');
  assert.equal((await second.requestAdmission(s)).digest, q.digest);
  assert.equal(f.signCount, 1);
});

test('recovery matches known Ethereum addresses and rejects noncanonical signatures', async () => {
  const digest = personalMessageDigest('PEPE RUN');
  const signed = await sign(digest);
  assert.equal(recoverAddress(digest, signed), WALLET);
  const compact = Signature.fromCompact(signed.slice(2, -2));
  const highS = (0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - compact.s).toString(16).padStart(64, '0');
  assert.throws(() => recoverAddress(digest, signed.slice(0, 66) + highS + signed.slice(-2)));
});

test('refuses a populated legacy plaintext seed database', (t) => {
  const f = fixture(t);
  const db = new DatabaseSync(f.databasePath);
  try {
    db.exec(`DROP TABLE admission_quotes;
      CREATE TABLE admission_quotes(id TEXT PRIMARY KEY, seed_secret TEXT NOT NULL);
      INSERT INTO admission_quotes VALUES ('legacy-id', 'test-legacy-seed');`);
    assert.throws(() => new AdmissionService(f.config), code('LEGACY_SEED_MIGRATION_REQUIRED'));
    db.exec('DELETE FROM admission_quotes');
    const upgraded = new AdmissionService(f.config);
    upgraded.close();
    assert.equal(db.prepare("SELECT name FROM pragma_table_info('admission_quotes') WHERE name='seed_secret'").get(), undefined);
  } finally { db.close(); }
});

test('blocks bad authority signatures and caps expiry at the earliest approval', async (t) => {
  const f = fixture(t);
  f.policy.legalApproval.expiresAt = START + 20;
  const s = await session(f);
  assert.equal(s.expiresAt, START + 20);
  const wrongSigner = new AdmissionService({ ...f.config,
    authority: { role: 'admission-authority', address: AUTHORITY, sign } });
  t.after(() => wrongSigner.close());
  await assert.rejects(wrongSigner.requestAdmission(s), code('AUTHORITY_SIGNATURE_MISMATCH'));
  const q = await f.service.requestAdmission(s);
  assert.equal(Number(q.admission.expiry), START + 20);
  f.policy.termsHash = '0x' + '99'.repeat(32);
  await assert.rejects(f.service.verifyIssuedAdmission({ ...s, response: q }), code('POLICY_CHANGED'));
  await assert.rejects(f.service.requestAdmission(s), code('POLICY_CHANGED'));
});
