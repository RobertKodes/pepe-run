import { randomBytes as nodeRandomBytes, createHash } from 'node:crypto';
import { MAX_RUN_TICKS, TICK_RATE } from '../../game/engine.mjs';
import { ACTION, epochOf, epochWindow } from '../protocol/schedule.mjs';
import { admissionDigest, canonicalJSON, documentHash, isHex, keccak256, seedCommitment } from '../protocol/hashing.mjs';
import { signAdmission } from '../protocol/signer.mjs';
import { recoverAddress, personalMessageDigest } from './secp256k1.mjs';
import { AdmissionStore } from './store.mjs';
import { isSeedEnvelope } from './custody.mjs';

export const CHAIN_ID = 1;
export const DEFAULT_CHALLENGE_TTL_S = 300;
export const DEFAULT_QUOTE_TTL_S = 120;
export const MIN_FINALITY_WINDOW_S = 1200;
export const MIN_PLAY_WINDOW_S = Math.ceil(MAX_RUN_TICKS / TICK_RATE);
const TOKEN = /^[0-9a-f]{64}$/;
const CHALLENGE = /^[0-9a-f]{32}$/;

export class AdmissionError extends Error {
  constructor(code, message = code) { super(message); this.name = 'AdmissionError'; this.code = code; }
}
const fail = (code, message) => { throw new AdmissionError(code, message); };
const uint = (v, name) => { if (!Number.isSafeInteger(v) || v < 0) fail('INVALID_ARGUMENT', name); return v; };
const h32 = (v, name) => { if (!isHex(v, 32)) fail('INVALID_POLICY', name); return v.toLowerCase(); };
const address = (v, name = 'wallet') => { if (!isHex(v, 20)) fail('INVALID_ARGUMENT', name); return v.toLowerCase(); };
const sha256 = (v) => `0x${createHash('sha256').update(v).digest('hex')}`;
const policyFail = (message) => fail('POLICY_UNAVAILABLE', message);

function originOf(value) {
  if (typeof value !== 'string' || value.length > 512) fail('INVALID_ORIGIN');
  let u; try { u = new URL(value); } catch { fail('INVALID_ORIGIN'); }
  if (u.protocol !== 'https:' || u.origin !== value || u.username || u.password || u.pathname !== '/' || u.search || u.hash) fail('INVALID_ORIGIN');
  return u.origin.toLowerCase();
}
function actionSku(action, sku) {
  uint(action, 'action'); uint(sku, 'sku');
  if ((action === ACTION.GAME_ENTRY && sku === 0) || (action === ACTION.SKIN_PURCHASE && sku >= 1 && sku <= 20) || (action === ACTION.ROYAL_PURCHASE && sku === 21)) return;
  fail('ACTION_SKU_MISMATCH');
}
function nonEmptyString(value, field) { if (typeof value !== 'string' || !value.trim() || value.length > 1024) policyFail(field); return value; }
function currentApproval(value, field, now) {
  if (!value || typeof value !== 'object') policyFail(field);
  nonEmptyString(value.reference, `${field}.reference`); h32(value.hash, `${field}.hash`);
  if (value.status !== 'approved' || !Number.isSafeInteger(value.approvedAt) || !Number.isSafeInteger(value.expiresAt) || value.approvedAt > now || value.expiresAt <= now) policyFail(`${field}.stale`);
}

/** Validate explicit owner-provisioned policy. There is intentionally no default policy or allow-list. */
export function validateProvisionedPolicy(policy, now) {
  if (!policy || Object.getPrototypeOf(policy) !== Object.prototype) policyFail('missing policy');
  nonEmptyString(policy.policyId, 'policyId'); nonEmptyString(policy.operator, 'operator'); nonEmptyString(policy.version, 'version');
  if (policy.status !== 'approved' || !Number.isSafeInteger(policy.provisionedAt) || !Number.isSafeInteger(policy.approvedAt) || policy.provisionedAt > now || policy.approvedAt > now || !Number.isSafeInteger(policy.expiresAt) || policy.expiresAt <= now) policyFail('policy stale');
  if (!Array.isArray(policy.allowedOrigins) || !policy.allowedOrigins.length) policyFail('allowedOrigins');
  const origins = [...new Set(policy.allowedOrigins.map(originOf))]; if (origins.length !== policy.allowedOrigins.length) policyFail('duplicate origin');
  if (!Array.isArray(policy.jurisdictions) || !policy.jurisdictions.length || !policy.jurisdictions.every(x => typeof x === 'string' && /^[A-Z]{2}(-[A-Z0-9]{1,8})?$/.test(x))) policyFail('jurisdictions');
  if (!policy.eligibility || !Number.isSafeInteger(policy.eligibility.minAge) || policy.eligibility.minAge < 18 || !Array.isArray(policy.eligibility.requiredAssessments) ||
      !['age', 'location', 'sanctions'].every(x => policy.eligibility.requiredAssessments.includes(x))) policyFail('eligibility');
  h32(policy.termsHash, 'termsHash'); h32(policy.privacyHash, 'privacyHash');
  currentApproval(policy.pepeRightsEvidence, 'pepeRightsEvidence', now);
  currentApproval(policy.legalApproval, 'legalApproval', now);
  currentApproval(policy.securityApproval, 'securityApproval', now);
  if (!policy.royal || policy.royal.samePaidRanking !== true || policy.royal.expiresWeekly !== true) policyFail('royal disclosure');
  h32(policy.royal.advantageDisclosureHash, 'royal.advantageDisclosureHash');
  // The self-hash lets a signer and chain verifier bind the complete legal/security posture, including privacy.
  const policyHash = documentHash(canonicalJSON(policy));
  return Object.freeze({ ...policy, allowedOrigins: origins, policyHash });
}

/** Exact personal_sign message. Clients must show this string byte-for-byte to the wallet. */
export function challengeMessage(c) {
  const digits = c.wallet.slice(2).toLowerCase();
  const checksum = keccak256(Buffer.from(digits)).slice(2);
  const wallet = '0x' + Array.from(digits, (digit, i) =>
    parseInt(checksum[i], 16) >= 8 ? digit.toUpperCase() : digit).join('');
  return `${new URL(c.origin).host} wants you to sign in with your Ethereum account:\n${wallet}\n\nSign in to PEPE RUN paid admission. This proof does not authorize a transaction.\n\nURI: ${c.origin}\nVersion: 1\nChain ID: ${c.chainId}\nNonce: ${c.nonce}\nIssued At: ${new Date(c.issuedAt * 1000).toISOString()}\nExpiration Time: ${new Date(c.expiry * 1000).toISOString()}\nResources:\n- urn:pepe-run:action:${c.action}\n- urn:pepe-run:sku:${c.sku}\n- urn:pepe-run:challenge:${c.id}`;
}

function clientHash(clientId) {
  if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 256) fail('INVALID_CLIENT');
  return sha256(clientId);
}

function approvalExpiry(policy) {
  return Math.min(policy.expiresAt, policy.pepeRightsEvidence.expiresAt,
    policy.legalApproval.expiresAt, policy.securityApproval.expiresAt);
}

export class AdmissionService {
  #store; #ledger; #rulesHash; #authority; #policySource; #evidenceProvider;
  #finalitySource; #custody; #clock; #cfg;

  constructor({
    databasePath, ledger, rulesHash, authority, policySource, evidenceProvider, finalitySource, seedCustody,
    clock = () => Math.floor(Date.now() / 1000),
    challengeTtlS = DEFAULT_CHALLENGE_TTL_S, sessionTtlS = 900, quoteTtlS = DEFAULT_QUOTE_TTL_S,
    minFinalityWindowS = MIN_FINALITY_WINDOW_S, minPlayWindowS = MIN_PLAY_WINDOW_S,
    maxFinalizedAgeS = 1200, challengeCapacity = 4096, sessionCapacity = 4096, signatureAttempts = 3,
    rateLimit = {},
  }) {
    this.#ledger = address(ledger, 'ledger');
    this.#rulesHash = h32(rulesHash, 'rulesHash');
    if (BigInt(this.#ledger) === 0n) fail('INVALID_ARGUMENT', 'ledger');
    if (authority?.role !== 'admission-authority' || !isHex(authority.address, 20) ||
        BigInt(authority.address) === 0n || typeof authority.sign !== 'function') fail('INVALID_AUTHORITY');
    if (typeof policySource?.getCurrentPolicy !== 'function') fail('POLICY_SOURCE_REQUIRED');
    if (typeof evidenceProvider?.assess !== 'function' || typeof evidenceProvider.verify !== 'function') fail('EVIDENCE_PROVIDER_REQUIRED');
    if (typeof clock !== 'function') fail('INVALID_ARGUMENT', 'clock');
    const limits = { global: 2048, client: 60, wallet: 8, windowS: 60, ...rateLimit };
    const bounds = {
      challengeTtlS: [challengeTtlS, 1, 300], sessionTtlS: [sessionTtlS, 1, 900],
      quoteTtlS: [quoteTtlS, 1, 300], maxFinalizedAgeS: [maxFinalizedAgeS, 1, 1200],
      minFinalityWindowS: [minFinalityWindowS, MIN_FINALITY_WINDOW_S, 86400],
      minPlayWindowS: [minPlayWindowS, MIN_PLAY_WINDOW_S, 86400],
      challengeCapacity: [challengeCapacity, 1, 4096], sessionCapacity: [sessionCapacity, 1, 4096],
      signatureAttempts: [signatureAttempts, 1, 5], global: [limits.global, 1, 2048],
      client: [limits.client, 1, 2048], wallet: [limits.wallet, 1, 2048], windowS: [limits.windowS, 1, 3600],
    };
    for (const [field, [value, min, max]] of Object.entries(bounds)) {
      if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_ARGUMENT', field);
    }
    this.#cfg = { challengeTtlS, sessionTtlS, quoteTtlS, minFinalityWindowS, minPlayWindowS,
      maxFinalizedAgeS, challengeCapacity, sessionCapacity, signatureAttempts, limits };
    this.#clock = clock;
    this.#authority = authority;
    this.#policySource = policySource;
    this.#evidenceProvider = evidenceProvider;
    this.#finalitySource = finalitySource;
    this.#custody = seedCustody;
    this.#store = new AdmissionStore(databasePath, { clock: () => this.#now() });
  }

  close() { this.#store.close(); }
  cleanup() { this.#store.cleanup(); }

  #now() {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 331200 || now > 253402300000) fail('INVALID_CLOCK');
    return now;
  }
  #rate(operation, clientId) {
    const { global, client, windowS } = this.#cfg.limits;
    // Charge the outer bucket even if the caller has exhausted an inner bucket.
    this.#store.rateLimit(operation + ':global', global, windowS, { prune: true });
    const hash = clientHash(clientId);
    this.#store.rateLimit(operation + ':client:' + hash, client, windowS);
    return hash;
  }
  #walletRate(operation, wallet) {
    const { wallet: limit, windowS } = this.#cfg.limits;
    this.#store.rateLimit(operation + ':wallet:' + wallet, limit, windowS);
  }
  async #policy(origin) {
    let policy;
    try {
      const raw = structuredClone(await this.#policySource.getCurrentPolicy());
      policy = validateProvisionedPolicy(raw, this.#now());
    } catch (error) {
      if (error instanceof AdmissionError) throw error;
      fail('POLICY_UNAVAILABLE');
    }
    if (!policy.allowedOrigins.includes(origin)) fail('ORIGIN_NOT_APPROVED');
    return policy;
  }

  async requestChallenge({ wallet, origin, action, sku, clientId }) {
    const client = this.#rate('challenge', clientId);
    wallet = address(wallet);
    origin = originOf(origin);
    actionSku(action, sku);
    this.#walletRate('challenge', wallet);
    const policy = await this.#policy(origin);
    const issuedAt = this.#now();
    const c = {
      id: nodeRandomBytes(16).toString('hex'), nonce: nodeRandomBytes(16).toString('hex'),
      wallet, origin, chainId: CHAIN_ID, action, sku, issuedAt,
      expiry: Math.min(issuedAt + this.#cfg.challengeTtlS, approvalExpiry(policy)),
    };
    this.#store.createChallenge(c, client, this.#cfg.challengeCapacity);
    return Object.freeze({ ...c, message: challengeMessage(c) });
  }

  async createSession({ challengeId, nonce, signature, origin, chainId, clientId }) {
    const client = this.#rate('proof', clientId);
    origin = originOf(origin);
    if (chainId !== CHAIN_ID || typeof challengeId !== 'string' || !CHALLENGE.test(challengeId) ||
        typeof nonce !== 'string' || !CHALLENGE.test(nonce)) fail('INVALID_ARGUMENT');
    const proof = { id: challengeId, nonce, origin, chainId, clientHash: client };
    const candidate = this.#store.checkChallenge(proof);
    this.#walletRate('proof', candidate.wallet);
    const c = this.#store.claimAttempt(proof, this.#cfg.signatureAttempts);
    const message = challengeMessage({
      id: c.id, nonce, wallet: c.wallet, origin: c.origin, chainId: c.chain_id,
      action: c.action, sku: c.sku, issuedAt: c.issued_at, expiry: c.expiry,
    });
    let wallet;
    try { wallet = recoverAddress(personalMessageDigest(message), signature); }
    catch { fail('WALLET_SIGNATURE_INVALID'); }
    if (wallet !== c.wallet) fail('WALLET_SIGNATURE_MISMATCH');
    const policy = await this.#policy(origin);
    const token = nodeRandomBytes(32).toString('hex');
    const expiresAt = Math.min(this.#now() + this.#cfg.sessionTtlS, approvalExpiry(policy));
    this.#store.createSession(proof, token, expiresAt, this.#cfg.sessionCapacity);
    return Object.freeze({ token, wallet, origin, chainId, action: c.action, sku: c.sku, expiresAt });
  }

  authenticateSession({ token, wallet, origin, chainId }) {
    if (typeof token !== 'string' || !TOKEN.test(token)) fail('INVALID_SESSION');
    wallet = address(wallet);
    origin = originOf(origin);
    const s = this.#store.session(token);
    if (!s || s.wallet !== wallet || s.origin !== origin || s.chain_id !== chainId) fail('INVALID_SESSION');
    return Object.freeze({ wallet, origin, chainId, action: s.action, sku: s.sku, expiresAt: s.expiry });
  }

  async #verifyEvidence({ wallet, origin, action, sku, epoch, policy, claims }) {
    let assessment, verified;
    const context = Object.freeze({ wallet, origin, chainId: CHAIN_ID, action, sku, epoch, policyHash: policy.policyHash });
    try {
      assessment = structuredClone(await this.#evidenceProvider.assess({
        ...context, policy: { policyId: policy.policyId, version: policy.version, policyHash: policy.policyHash }, claims,
      }));
      verified = await this.#evidenceProvider.verify({ ...context, assessment: structuredClone(assessment) });
    } catch { fail('EVIDENCE_UNAVAILABLE'); }
    if (!assessment || assessment.decision !== 'approved' || verified !== true ||
        !Number.isSafeInteger(assessment.expiresAt) || assessment.expiresAt <= this.#now() ||
        typeof assessment.providerId !== 'string' || !assessment.providerId || assessment.providerId.length > 256 ||
        typeof assessment.assessmentId !== 'string' || !assessment.assessmentId || assessment.assessmentId.length > 1024 ||
        !isHex(assessment.evidenceHash, 32) || !assessment.assessments ||
        policy.eligibility.requiredAssessments.some(k => assessment.assessments[k] !== 'approved') ||
        !Number.isSafeInteger(assessment.ageAtLeast) || assessment.ageAtLeast < policy.eligibility.minAge ||
        !policy.jurisdictions.includes(assessment.jurisdiction)) fail('EVIDENCE_DENIED');
    return assessment;
  }

  async #finalizedHead() {
    let head;
    try { head = await this.#finalitySource.getFinalizedHead(); }
    catch { fail('FINALITY_UNAVAILABLE'); }
    const now = this.#now();
    if (head?.status !== 'agreed' || head.chainId !== CHAIN_ID ||
        !Number.isSafeInteger(head.blockNumber) || head.blockNumber <= 0 ||
        !isHex(head.blockHash, 32) || BigInt(head.blockHash) === 0n ||
        !Number.isSafeInteger(head.timestamp) || !Number.isSafeInteger(head.observedAt) ||
        head.timestamp < 331200 || head.timestamp > head.observedAt || head.observedAt > now ||
        now - head.timestamp > this.#cfg.maxFinalizedAgeS || now - head.observedAt > 30) fail('FINALITY_UNAVAILABLE');
    return now;
  }

  #window(action, epoch, now) {
    const w = epochWindow(epoch);
    const finality = this.#cfg.minFinalityWindowS;
    let lastExpiry = w.end - 1;
    if (action === ACTION.GAME_ENTRY) {
      lastExpiry = Math.min(lastExpiry, w.entryCutoff - finality - 1,
        w.finalCheckpoint - finality - this.#cfg.minPlayWindowS);
      if (lastExpiry <= now) fail('INSUFFICIENT_PLAY_WINDOW');
    } else if (action === ACTION.ROYAL_PURCHASE) {
      lastExpiry = Math.min(lastExpiry, w.royalCutoff - finality - 1);
      if (lastExpiry <= now) fail('INSUFFICIENT_FINALITY_WINDOW');
    }
    return Math.min(now + this.#cfg.quoteTtlS, lastExpiry);
  }

  #aad(admission) {
    return Buffer.from(canonicalJSON({ purpose: 'pepe-run:admission-seed:v1', chainId: CHAIN_ID,
      ledger: this.#ledger, admission }));
  }
  async #openSeed(envelope, admission) {
    let secret;
    try {
      if (!isSeedEnvelope(envelope)) fail('CUSTODY_UNAVAILABLE');
      secret = await this.#custody.open(envelope, this.#aad(admission));
      if (!Buffer.isBuffer(secret) || secret.length !== 32) fail('CUSTODY_UNAVAILABLE');
      const seedSecret = '0x' + secret.toString('hex');
      if (seedCommitment({ ledger: this.#ledger, wallet: admission.wallet, nonce: admission.nonce, seedSecret }) !==
          admission.seedCommitment) fail('CUSTODY_UNAVAILABLE');
      return seedSecret;
    } catch { fail('CUSTODY_UNAVAILABLE'); }
    finally { if (Buffer.isBuffer(secret)) secret.fill(0); }
  }
  async #newQuote(session, policy, evidence, epoch, expiry) {
    const { wallet, origin, action, sku } = session;
    const nonce = BigInt('0x' + nodeRandomBytes(32).toString('hex')).toString();
    const secret = nodeRandomBytes(32);
    const admission = { wallet, action, sku, epoch: String(epoch), nonce, expiry: String(expiry),
      rulesHash: this.#rulesHash, termsHash: h32(policy.termsHash, 'termsHash'), policyHash: policy.policyHash,
      seedCommitment: seedCommitment({ ledger: this.#ledger, wallet, nonce, seedSecret: '0x' + secret.toString('hex') }) };
    let envelope;
    try {
      const sealed = await this.#custody.seal(secret, this.#aad(admission));
      envelope = { keyRef: sealed.keyRef, ciphertext: sealed.ciphertext };
    } catch { fail('CUSTODY_UNAVAILABLE'); }
    finally { secret.fill(0); }
    await this.#openSeed(envelope, admission);
    return {
      id: nodeRandomBytes(16).toString('hex'), wallet, origin, action, sku, epoch: String(epoch),
      policyHash: admission.policyHash, termsHash: admission.termsHash, rulesHash: admission.rulesHash,
      evidenceProvider: evidence.providerId, evidenceReference: evidence.assessmentId,
      evidenceHash: evidence.evidenceHash.toLowerCase(), evidenceExpiry: evidence.expiresAt,
      seedCommitment: admission.seedCommitment, seedCiphertext: envelope.ciphertext, seedKeyRef: envelope.keyRef,
      admissionJson: canonicalJSON(admission), expiry,
    };
  }

  async #checkBeforeRelease({ row, session, policy, evidence, epoch }) {
    const current = await this.#policy(session.origin);
    if (current.policyHash !== policy.policyHash || row.policy_hash !== current.policyHash ||
        row.origin !== session.origin || row.rules_hash !== this.#rulesHash) fail('POLICY_CHANGED');
    const now = await this.#finalizedHead();
    if (epochOf(now) !== epoch || row.expiry <= now || row.expiry > Math.min(
      this.#window(session.action, epoch, now), approvalExpiry(current), session.expiresAt,
      evidence.expiresAt, row.evidence_expiry,
    )) fail('ADMISSION_EXPIRED');
  }

  async requestAdmission({ token, wallet, origin, chainId, action, sku, claims, clientId }) {
    this.#rate('quote', clientId);
    const session = this.authenticateSession({ token, wallet, origin, chainId });
    if (action !== session.action || sku !== session.sku) fail('SESSION_SCOPE_MISMATCH');
    this.#walletRate('quote', session.wallet);
    if (typeof this.#custody?.seal !== 'function' || typeof this.#custody.open !== 'function') fail('CUSTODY_UNAVAILABLE');
    const policy = await this.#policy(session.origin);
    const initial = await this.#finalizedHead();
    const epoch = epochOf(initial);
    this.#window(action, epoch, initial);
    const evidence = await this.#verifyEvidence({ ...session, epoch, policy, claims });
    const now = await this.#finalizedHead();
    if (epochOf(now) !== epoch) fail('ADMISSION_EXPIRED');
    const expiry = Math.min(this.#window(action, epoch, now), session.expiresAt, approvalExpiry(policy), evidence.expiresAt);
    if (expiry <= now) fail('ADMISSION_EXPIRED');
    const quote = await this.#newQuote(session, policy, evidence, epoch, expiry);
    const scope = `${session.wallet}:${action}:${sku}:${epoch}`;
    const { row, created } = this.#store.reserveQuote(scope, quote);
    const admission = JSON.parse(row.admission_json);
    if (!created) {
      if (row.state !== 'signed') fail('ADMISSION_IN_PROGRESS');
      await this.#openSeed({ keyRef: row.seed_key_ref, ciphertext: row.seed_ciphertext }, admission);
      await this.#checkBeforeRelease({ row, session, policy, evidence, epoch });
      if (this.#store.wasUsed(row.digest)) fail('ADMISSION_USED');
      return this.#quoteResponse(row, admission);
    }
    try {
      await this.#checkBeforeRelease({ row, session, policy, evidence, epoch });
      const domain = { ledger: this.#ledger };
      const digest = admissionDigest(domain, admission);
      let signature;
      try {
        signature = await signAdmission(this.#authority, domain, Object.freeze(admission));
        if (recoverAddress(digest, signature) !== this.#authority.address.toLowerCase()) fail('AUTHORITY_SIGNATURE_MISMATCH');
      } catch (error) {
        if (error instanceof AdmissionError) throw error;
        fail('AUTHORITY_UNAVAILABLE');
      }
      await this.#checkBeforeRelease({ row, session, policy, evidence, epoch });
      return this.#quoteResponse(this.#store.completeQuote(row.id, digest, signature), admission);
    } catch (error) {
      this.#store.failQuote(row.id);
      throw error;
    }
  }

  #quoteResponse(row, admission) {
    return Object.freeze({ quoteId: row.id, ledger: this.#ledger, chainId: CHAIN_ID,
      admission: Object.freeze(admission), digest: row.digest, signature: row.signature });
  }

  /** Confirm an exact issued quote using the stored, already-recovered signature. */
  async verifyIssuedAdmission({ response, wallet, origin, action, sku }) {
    wallet = address(wallet);
    origin = originOf(origin);
    actionSku(action, sku);
    if (response?.ledger !== this.#ledger || response.chainId !== CHAIN_ID ||
        response.admission?.wallet !== wallet || response.admission.action !== action ||
        response.admission.sku !== sku || !isHex(response.digest, 32)) fail('ADMISSION_MISMATCH');
    const row = this.#store.quoteByDigest(response.digest);
    if (!row || row.id !== response.quoteId) fail('ADMISSION_NOT_ISSUED');
    if (row.signature !== response.signature) fail('INVALID_ADMISSION_SIGNATURE');
    let serialized;
    try { serialized = canonicalJSON(response.admission, 2048); }
    catch { fail('ADMISSION_MISMATCH'); }
    if (serialized !== row.admission_json) fail('ADMISSION_MISMATCH');
    const policy = await this.#policy(origin);
    if (row.origin !== origin) fail('ADMISSION_MISMATCH');
    if (row.policy_hash !== policy.policyHash || row.rules_hash !== this.#rulesHash) fail('POLICY_CHANGED');
    if (row.expiry <= this.#now()) fail('ADMISSION_EXPIRED');
    if (this.#store.wasUsed(row.digest)) fail('ADMISSION_USED');
    return true;
  }

  /** Trusted indexer only. An exact retry is idempotent. */
  recordAdmissionUse({ digest, useEvidence }) {
    if (!isHex(digest, 32) || typeof useEvidence !== 'string' || !useEvidence || useEvidence.length > 8192) fail('INVALID_ARGUMENT');
    return this.#store.recordUse(digest.toLowerCase(), useEvidence);
  }
  reconcileCanonicalRecovery(recovery) {
    if (recovery.ledger !== this.#ledger || recovery.chainId !== CHAIN_ID) fail('RECOVERY_DOMAIN');
    return this.#store.reconcileCanonicalRecovery(recovery);
  }
  completeCanonicalRecovery(recovery) { return this.#store.completeCanonicalRecovery(recovery); }

  /** Trusted runtime/verifier only, after the indexer records a finalized game admission use. */
  async openUsedGameSeed({ digest }) {
    if (!isHex(digest, 32)) fail('INVALID_ARGUMENT');
    digest = digest.toLowerCase();
    const row = this.#store.quoteByDigest(digest);
    if (!row || row.action !== ACTION.GAME_ENTRY || !this.#store.activeUse(digest)) fail('FINALIZED_GAME_USE_REQUIRED');
    const useHash = this.#store.claimSeedRelease(digest);
    const admission = JSON.parse(row.admission_json);
    const seedSecret = await this.#openSeed({ keyRef: row.seed_key_ref, ciphertext: row.seed_ciphertext }, admission);
    this.#store.confirmSeedRelease(digest, useHash);
    return Object.freeze({ admission: Object.freeze(admission), seedSecret });
  }
}

export { AdmissionStore, AdmissionStoreError } from './store.mjs';
export { createSeedCustody } from './custody.mjs';
export { recoverAddress, personalMessageDigest } from './secp256k1.mjs';
