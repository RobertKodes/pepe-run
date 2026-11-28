// TEST ONLY: generated identities and a simulated finalized chain. No deployment values or approvals.
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { getPublicKey, signAsync } from '../../../backend/admission/vendor/noble-secp256k1-2.3.0/index.js';
import { AdmissionService, createSeedCustody, personalMessageDigest } from '../../../backend/admission/index.mjs';
import { PaidRuntime, createRuntimeClock } from '../../../backend/runtime/index.mjs';
import { ChainIndexer, ProviderQuorum, createRuntimeEntryResolver } from '../../indexer/index.mjs';
import { FakeChain } from '../../indexer/test/fake-chain.mjs';
import { LiveWitness } from '../../verifier/witness.mjs';
import { RULES_HASH, keccak256, keccakText } from '../../../backend/protocol/index.mjs';
import { createApi } from '../index.mjs';

export const ORIGIN = 'https://peperun.imd.site';
export const key = () => { const secret = randomBytes(32); return { secret, wallet: '0x' + keccak256(getPublicKey(secret, false).subarray(1)).slice(-40) }; };
export async function sign(digest, secret) { const s = await signAsync(Buffer.from(digest.slice(2), 'hex'), secret); return '0x' + s.toCompactHex() + (27 + s.recovery).toString(16); }
export const proof = (message, identity) => sign(personalMessageDigest(message), identity.secret);
export const unwrap = out => ({ ...out, data: JSON.parse(out.body || '{}') });
export function browser(api, identity = key(), clientId = 'test-client') {
  const jar = new Map(); let csrfToken;
  const b = { identity, clientId, jar, get csrfToken() { return csrfToken; },
    headers(extra = {}) { return { origin: ORIGIN, 'content-type': 'application/json', 'x-wallet-address': identity.wallet,
      ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}), ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}), ...extra }; },
    async call(path, body, options = {}) {
      const input = { method: body === undefined ? 'GET' : 'POST', path, headers: b.headers(), body: body === undefined ? '' : JSON.stringify(body), clientId, ...options };
      const out = unwrap(await api.handle(input));
      for (const value of [].concat(out.headers['set-cookie'] ?? [])) {
        const [name, v] = value.split(';')[0].split('='); if (v) jar.set(name, v); else jar.delete(name);
      }
      if (out.data.csrfToken) csrfToken = out.data.csrfToken;
      return out;
    },
    async challenge(action = 1, sku = 0) {
      const out = await b.call('/v1/auth/challenge', { wallet: identity.wallet, chainId: 1, action, sku });
      assert.equal(out.status, 200, out.body); return out.data;
    },
    async login(action = 1, sku = 0) {
      const c = await b.challenge(action, sku);
      const out = await b.call('/v1/auth/login', { wallet: identity.wallet, chainId: 1, challengeId: c.id, nonce: c.nonce, signature: await proof(c.message, identity) });
      assert.equal(out.status, 200, out.body); return out;
    },
  };
  return b;
}
export async function fixture(t, options = {}) {
  mkdirSync('test/scratch/api', { recursive: true });
  const dir = mkdtempSync('test/scratch/api/run-');
  const chain = new FakeChain({ baseTimestamp: Date.UTC(2026, 10, 23, 12) / 1000 }); chain.finalize();
  const initial = chain.nowMs(); const c = { now: initial, mono: 0, advance(ms) { this.mono += ms; this.now = initial + this.mono; } };
  const clock = () => Math.floor(c.now), nowS = () => Math.floor(c.now / 1000);
  const authority = key(), custodyKey = createSecretKey(randomBytes(32)), verifierCredential = randomBytes(32).toString('base64url');
  const timeSource = createRuntimeClock({ initialUnixMs: initial, wallClock: clock, monotonicClock: () => c.mono });
  // Explicit synthetic trust boundaries for test files only.
  const store = timeSource.openStore(dir + '/store.sqlite', { purchaseContract: chain.arcade, authorize: () => true });
  const policy = () => {
    const now = nowS(), approval = { reference: 'generated-test-approval', hash: keccakText('test-approval'), status: 'approved', approvedAt: now - 1, expiresAt: now + 86400 };
    return { policyId: 'test-policy', operator: 'test-operator', version: 'v1', status: 'approved', provisionedAt: now - 1, approvedAt: now - 1, expiresAt: now + 86400,
      allowedOrigins: [ORIGIN], jurisdictions: ['DE'], eligibility: { minAge: 18, requiredAssessments: ['age', 'location', 'sanctions'] },
      termsHash: keccakText('terms'), privacyHash: keccakText('privacy'), pepeRightsEvidence: approval, legalApproval: approval, securityApproval: approval,
      royal: { samePaidRanking: true, expiresWeekly: true, advantageDisclosureHash: keccakText('royal') } };
  };
  let indexer;
  const admission = new AdmissionService({ databasePath: dir + '/admission.sqlite', ledger: chain.arcade, rulesHash: RULES_HASH, clock: nowS,
    authority: { role: 'admission-authority', address: authority.wallet, sign: digest => sign(digest, authority.secret) },
    seedCustody: createSeedCustody({ keyProvider: { activeKeyRef: () => 'ephemeral-test-key', getKey: () => custodyKey } }),
    policySource: { getCurrentPolicy: policy }, finalitySource: { getFinalizedHead: () => indexer.getFinalizedHead() },
    evidenceProvider: { assess: () => ({ decision: 'approved', providerId: 'test-assessor', assessmentId: 'test-only', evidenceHash: keccakText('test-evidence'),
      expiresAt: nowS() + 1800, ageAtLeast: 18, jurisdiction: 'DE', assessments: { age: 'approved', location: 'approved', sanctions: 'approved' } }), verify: () => true } });
  indexer = new ChainIndexer({ config: { arcade: chain.arcade, verifier: chain.verifier, deploymentBlock: chain.deployBlock, databasePath: dir + '/indexer.sqlite',
    providers: [{ name: 'fixture-alpha', url: 'https://alpha.example.invalid' }, { name: 'fixture-beta', url: 'https://beta.example.invalid' }] },
    quorum: new ProviderQuorum([chain.provider('alpha'), chain.provider('beta')]), sinks: { store, admission }, clock });
  await indexer.start(); await indexer.syncOnce();
  const witness = new LiveWitness(dir + '/witness.sqlite', { clock });
  const state = { approved: true, eligible: true, witnessFailure: false, checks: null, events: [], runtimeCalls: 0 };
  const readiness = { check: () => ({ expiresAtMs: clock() + 10000, checks: state.checks ?? Object.fromEntries(['security', 'infrastructure', 'legal', 'rights', 'services'].map(k => [k, state.approved])) }),
    assertAllowed: () => state.eligible };
  const runtime = new PaidRuntime({ store, runtimeDbPath: dir + '/runtime.sqlite', purchaseContract: chain.arcade, timeSource,
    admission: { authenticate: credential => admission.authenticateSession(credential), ...createRuntimeEntryResolver({ indexer, admission }) }, chain: indexer,
    verifierAuth: { authenticate: credential => { if (credential !== verifierCredential) throw new Error('denied'); return { verifierId: 'test-verifier' }; } },
    witness: { health: () => witness.health(), append: r => { if (state.witnessFailure) throw new Error('private-custody-details'); return witness.append(r); }, seal: r => witness.seal(r) },
    storageProtection: { assertProtected: () => true }, recoveryAuthority: { authorize: () => { throw new Error('not part of API test'); } },
    limits: { idleDisconnectMs: 60000 }, witnessTimeoutMs: 100 });
  const secrets = { verifier: '0x' + randomBytes(32).toString('hex'), runtime: '0x' + randomBytes(32).toString('hex'), reader: '0x' + randomBytes(32).toString('hex') };
  const apiOptions = { allowedOrigins: [ORIGIN], admission, runtime, indexer, readiness, startWitness: witness, witness,
    peerConfig: { selfId: 'api', peers: { verifier: { secret: secrets.verifier, roles: ['verifier'], runtimeCredential: verifierCredential },
      runtime: { secret: secrets.runtime, roles: ['runtime'] }, reader: { secret: secrets.reader, roles: ['witness-reader'] } } },
    clock, monotonicClock: () => c.mono, onEvent: ev => state.events.push(ev), ...options };
  const api = createApi(apiOptions); let nextEntry = 1;
  t.after(async () => { await api.close(); await runtime.close(); witness.close(); indexer.close(); admission.close(); store.close(); });
  async function buy(b) {
    const quote = await b.call('/v1/admission/quote', { action: 1, sku: 0 });
    assert.equal(quote.status, 200, quote.body); const id = String(nextEntry++);
    chain.purchase({ ...quote.data.admission, entryId: id }); chain.mine(); chain.mineN(3); chain.finalize();
    c.advance(chain.nowMs() - c.now); const sync = await indexer.syncOnce(); assert.equal(sync.delivery.failed, 0);
    return id;
  }
  async function start(b, entryId) { const out = await b.call('/v1/runs/start', { entryId, requestId: 'request-' + entryId }); assert.equal(out.status, 200, out.body); return out.data; }
  return { api, apiOptions, chain, c, clock, admission, runtime, indexer, witness, store, state, secrets, verifierCredential, buy, start, dir };
}
