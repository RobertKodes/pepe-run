// Role-separated attestation services. A process holds exactly ONE signing adapter: replay-verifier OR
// score-authority. Each reserves (domainSeparator, sessionId) -> digest durably before any signing call,
// verifies the address recovered from the returned signature, and publishes only public evidence.
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { createReplayVerifierAdapter, createScoreAuthorityAdapter, assertServiceRoles, checkSignatureShape } from '../../backend/protocol/signer.mjs';
import { recoverAddress } from '../../backend/admission/secp256k1.mjs';
import { verifyTerminal, INCOMPLETE_CODES } from './replay.mjs';
import { canonicalJSON, fail, isHex, lower, assertRedacted } from './util.mjs';
import { createPeerHandler } from './transport.mjs';
import { createEvidencePager, TRANSPORT_CODES } from './evidence-pages.mjs';

export const PUBLIC_STATUSES = Object.freeze(['verified', 'incomplete', 'withheld', 'rejected', 'unknown']);
const WITHHELD = ['SESSION_NOT_LIVE', 'TERMINAL_UNSEALED', 'WITNESS_UNSEALED'];

export class AttestationService {
  #role; #adapter; #address; #db; #runtime; #witness; #chain; #config; #peer; #replayVerifier; #verified = new AsyncLocalStorage();
  /**
   * role: 'replay-verifier' | 'score-authority'
   * signDigest: the ONE signing callback (remote KMS) for this role's key; address: its expected signer address.
   * reservations: { claimScore(request) } durable store (backend/store ScoreReservationStore) pinned to this role.
   * runtime: { reveal(id) }; witness: { record(id) } (own LiveWitness for replay-verifier; peer record client for score-authority).
   * chain: createChainEvidence(); peerEvidence (score-authority only): { get('/v1/evidence/<id>') } of the replay verifier.
   */
  constructor({ role, address, signDigest, reservations, evidenceDbPath, runtime, witness, chain, config, peerEvidence, replayVerifierAddress }) {
    if (!['replay-verifier', 'score-authority'].includes(role)) fail('INVALID_ROLES');
    if (typeof signDigest !== 'function') fail('UNAVAILABLE', 'signing endpoint');
    if (typeof reservations?.claimScore !== 'function') fail('DURABLE_SCORE_CLAIM_REQUIRED');
    if (!evidenceDbPath || evidenceDbPath === ':memory:') fail('DURABLE_EVIDENCE_REQUIRED');
    if (!isHex(config?.ledger, 20) || ![1, 11155111].includes(config?.chainId)) fail('CONFIG_INVALID', 'chainId/ledger');
    const make = role === 'replay-verifier' ? createReplayVerifierAdapter : createScoreAuthorityAdapter;
    this.#adapter = make({ address, claimScore: request => reservations.claimScore(request), signDigest: async digest => {
      const verified = this.#verified.getStore();
      if (verified?.digest !== digest) fail('RESERVATION_REQUIRED');
      await this.#checkCanonical(verified);
      return signDigest(digest, verified, () => this.#checkCanonical(verified));
    } });
    assertServiceRoles([this.#adapter]);
    if (role === 'score-authority') {
      if (typeof peerEvidence?.get !== 'function' || !isHex(replayVerifierAddress, 20)) fail('UNAVAILABLE', 'replay verifier evidence endpoint');
      if (lower(replayVerifierAddress) === lower(address)) fail('INVALID_ROLES', 'score authority and replay verifier must be different keys');
    }
    this.#role = role; this.#address = lower(address); this.#runtime = runtime; this.#witness = witness; this.#chain = chain;
    this.#config = { chainId: config.chainId, ledger: lower(config.ledger) }; this.#peer = peerEvidence; this.#replayVerifier = lower(replayVerifierAddress);
    this.#db = new DatabaseSync(evidenceDbPath);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS public_evidence(session_id TEXT PRIMARY KEY, status TEXT NOT NULL, body TEXT NOT NULL, digest TEXT, updated_ms INTEGER NOT NULL);`);
  }
  get role() { return this.#role; }
  get address() { return this.#address; }
  close() { this.#db.close(); }

  #publish(sessionId, body) {
    assertRedacted(body);
    const old = this.#db.prepare('SELECT * FROM public_evidence WHERE session_id=?').get(sessionId);
    if (old?.status === 'verified') {
      if (body.status === 'verified' && old.digest !== body.digest) fail('SCORE_CONFLICT');
      return JSON.parse(old.body); // a published attestation is final; later reorg/withdrawal is reported by the chain, not rewritten
    }
    this.#db.prepare('INSERT OR REPLACE INTO public_evidence VALUES (?,?,?,?,?)').run(sessionId, body.status, canonicalJSON(body, 1 << 16), body.digest ?? null, Date.now());
    return body;
  }
  publicEvidence(sessionId) {
    if (!isHex(sessionId, 32)) fail('INVALID_ARGUMENT');
    const row = this.#db.prepare('SELECT body FROM public_evidence WHERE session_id=?').get(sessionId.toLowerCase());
    return row ? JSON.parse(row.body) : { sessionId: sessionId.toLowerCase(), role: this.#role, status: 'unknown' };
  }

  async #peerCheck(v) {
    const p = await this.#peer.get(`/v1/evidence/${v.sessionId}`);
    if (p?.status !== 'verified') fail(p?.status === 'rejected' ? 'PEER_REJECTED' : 'PEER_INCOMPLETE', `replay verifier status ${p?.status}`);
    if (p.role !== 'replay-verifier' || lower(p.signer) !== this.#replayVerifier) fail('PEER_SIGNER_MISMATCH');
    if (p.digest !== v.digest || p.terminalRoot !== v.terminalRoot || canonicalJSON(p.score) !== canonicalJSON(v.score)) fail('SCORE_CONFLICT', 'replay verifier attested a different digest');
    if (recoverAddress(v.digest, checkSignatureShape(p.signature)) !== this.#replayVerifier) fail('PEER_SIGNATURE_INVALID');
    return p;
  }

  async #checkCanonical(v) {
    if (this.#chain.assertAnchors) await this.#chain.assertAnchors(v);
    else {
      const [entry, seed] = await Promise.all([
        this.#chain.finalizedBlock(Number(v.entryBlock.number)),
        this.#chain.finalizedBlock(Number(v.seedBlock.number)),
      ]);
      if (entry?.finalized !== true || entry.hash !== v.entryBlock.hash) fail('ENTRY_REORGED');
      if (seed?.finalized !== true || seed.hash !== v.seedBlock.hash) fail('SEED_REORGED');
    }
    await this.#runtime.assertAttestable?.(v.sessionId);
  }

  /** Verify independently, reserve exactly one digest, sign once, check the signer, publish. */
  async attest(sessionId) {
    sessionId = String(sessionId).toLowerCase();
    let v;
    try {
      if (!this.#runtime || !this.#witness || !this.#chain) fail('UNAVAILABLE', 'runtime, witness or chain evidence');
      const [runtime, witness] = await Promise.all([this.#runtime.reveal(sessionId), this.#witness.record(sessionId)]);
      v = await verifyTerminal({ sessionId, runtime, witness, chain: this.#chain, config: this.#config });
      if (this.#role === 'score-authority') await this.#peerCheck(v);
    } catch (e) {
      const code = e.code ?? 'INTERNAL';
      const status = WITHHELD.includes(code) ? 'withheld' : INCOMPLETE_CODES.includes(code) || TRANSPORT_CODES.includes(code) || code.startsWith('PEER_INCOMPLETE') ? 'incomplete' : 'rejected';
      const prior = this.publicEvidence(sessionId);
      if (prior.status === 'verified') return prior;
      return this.#publish(sessionId, { sessionId, role: this.#role, status, reason: code });
    }
    const domain = this.#config;
    const signed = await this.#verified.run(v, () => this.#adapter.signScore(domain, v.score, { terminalRoot: v.terminalRoot }));
    await this.#checkCanonical(v);
    if (signed.digest !== v.digest) fail('SCORE_CONFLICT');
    const recovered = recoverAddress(v.digest, signed.signature);
    if (recovered !== this.#address) {
      this.#publish(sessionId, { sessionId, role: this.#role, status: 'rejected', reason: 'SIGNER_MISMATCH' });
      fail('SIGNER_MISMATCH', `signing endpoint returned a signature by ${recovered}`);
    }
    return this.#publish(sessionId, { sessionId, role: this.#role, status: 'verified', signer: this.#address, digest: v.digest, signature: signed.signature,
      domainSeparator: v.domainSeparator, score: v.score, terminalRoot: v.terminalRoot, replayHash: v.replayHash, stateHash: v.stateHash, finalTick: v.finalTick,
      reason: v.reason, distanceMm: v.distanceMm, royalUsed: v.royalUsed, witnessAnchor: v.anchor.kind, witnessedEvents: v.witnessedEvents, seedBlock: v.seedBlock });
  }

  /** Public + peer routes. Witness routes are attached only by the replay-verifier entry point. */
  handler({ selfId, peers = {}, witness, runtimePeers = [], scoreAuthorityPeers = [], pager = {}, clock }) {
    const routes = [
      { method: 'GET', path: /^\/v1\/evidence\/(0x[0-9a-f]{64})$/, peers: 'public', run: ({ params }) => this.publicEvidence(params[0]) },
      { method: 'GET', path: /^\/v1\/health$/, peers: 'public', run: () => ({ ok: true, role: this.#role, signer: this.#address }) },
    ];
    if (witness) routes.push(...witnessRoutes(witness, runtimePeers, scoreAuthorityPeers, pager));
    return createPeerHandler({ selfId, peers, routes, ...(clock ? { clock } : {}) });
  }
}

/** Pager over sealed witness records only: a live (unsealed) record never leaves the witness. */
export function createWitnessPager(witness, options = {}) {
  return createEvidencePager({ kind: 'witness', keyOf: id => id, ...options, load: async id => {
    const r = await witness.record(id);
    if (!r) { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; throw e; }
    if (!r.terminalRoot) { const e = new Error('WITNESS_UNSEALED'); e.code = 'WITNESS_UNSEALED'; throw e; } // inputs stay private while live
    return r;
  } });
}

export function witnessRoutes(witness, runtimePeers, recordPeers, pagerOptions = {}) {
  const pager = pagerOptions.pager ?? createWitnessPager(witness, pagerOptions);
  return [
    { method: 'GET', path: /^\/v1\/witness\/health$/, peers: runtimePeers, run: async () => ({ ok: await witness.health() }) },
    { method: 'POST', path: /^\/v1\/witness\/open$/, peers: runtimePeers, run: ({ body }) => witness.open(body) },
    { method: 'POST', path: /^\/v1\/witness\/append$/, peers: runtimePeers, run: ({ body }) => witness.append(body) },
    { method: 'POST', path: /^\/v1\/witness\/seal$/, peers: runtimePeers, run: ({ body }) => witness.seal(body) },
    // Sealed record transfer: an immutable manifest, then hash-committed bounded pages bound to its root.
    { method: 'GET', path: /^\/v1\/witness\/sessions\/(0x[0-9a-f]{64})\/manifest$/, peers: recordPeers, run: ({ params, peer }) => pager.manifest(params[0], { peer }) },
    { method: 'GET', path: /^\/v1\/witness\/sessions\/(0x[0-9a-f]{64})\/pages\/(0x[0-9a-f]{64})\/(0|[1-9][0-9]{0,3})$/, peers: recordPeers,
      run: ({ params, peer }) => pager.page(params[0], params[1], Number(params[2]), { peer }) },
  ];
}
