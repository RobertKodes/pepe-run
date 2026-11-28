import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { advanceInputChain, initialInputCursor, inputHashLink, terminalInputRoot } from '../protocol/witness.mjs';
import { domainSeparator, keccakText, scoreDigest, sessionIdOf } from '../protocol/hashing.mjs';
import { RULES_DESCRIPTOR, RULES_HASH } from '../protocol/rules.mjs';
import { verifySeedEvidence } from '../protocol/evidence.mjs';
import { SCHEMAS, validate } from '../protocol/schemas.mjs';
import { checkSignatureShape } from '../protocol/signer.mjs';
import { serializeState, deserializeState } from '../../game/engine.mjs';
import { checkRecovery } from './canonical.mjs';

export { ScoreReservationStore } from './score-reservations.mjs';
export { INPUT_ACTIONS } from '../protocol/inputs.mjs';

export class StoreError extends Error {
  constructor(code, message = code) { super(message); this.name = 'StoreError'; this.code = code; }
}
const fail = (code) => { throw new StoreError(code); };
const int = (v, min = 0) => { if (!Number.isSafeInteger(v) || v < min) fail('INVALID_ARGUMENT'); return v; };
const str = (v, max = 256) => { if (typeof v !== 'string' || !v.length || v.length > max) fail('INVALID_ARGUMENT'); return v; };
const hex = (v, n) => { if (typeof v !== 'string' || !new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(v)) fail('INVALID_ARGUMENT'); return v.toLowerCase(); };
const epoch = (v) => { if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(v) || BigInt(v) >= 2n ** 256n) fail('INVALID_ARGUMENT'); return v; };
// Canonical JSON: only JSON values, sorted object keys, safe integers, no undefined.
export function canonicalJSON(value, maxBytes = 65536) {
  const visit = (v, depth = 0) => {
    if (depth > 32) fail('INVALID_JSON');
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
    if (Array.isArray(v)) return v.map(x => visit(x, depth + 1));
    if (v && Object.getPrototypeOf(v) === Object.prototype) {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, visit(v[k], depth + 1)]));
    }
    fail('INVALID_JSON');
  };
  const result = JSON.stringify(visit(value));
  if (Buffer.byteLength(result) > maxBytes) fail('PAYLOAD_TOO_LARGE');
  return result;
}
const parseEvidence = text => {
  try { return JSON.parse(text); } catch { fail('CORRUPT_EVIDENCE'); }
};
const sha = value => '0x' + createHash('sha256').update(value).digest('hex');
const scoreRole = role => {
  if (!['score-authority', 'replay-verifier'].includes(role)) fail('INVALID_ROLE');
  return role;
};
const pageSize = limit => { if (int(limit, 1) > 100) fail('INVALID_ARGUMENT'); return limit; };
export const SCHEMA_VERSION = 4;
export function purchaseKey({ chainId, txHash, logIndex }) {
  if (chainId !== 1) fail('WRONG_CHAIN');
  return `1:${hex(txHash, 64)}:${int(logIndex)}`;
}

/** Trusted server API only. Never expose this object directly to a browser. */
export class SessionStore {
  #db; #clock; #policy; #authorize; #canonicalGuard;
  constructor(path, { purchaseContract, graceMs = 15000, leaseMs = 5000, clock = Date.now, authorize, canonicalGuard } = {}) {
    str(path, 4096);
    if (path === ':memory:') fail('DURABLE_PATH_REQUIRED');
    this.#policy = { purchaseContract: hex(purchaseContract, 40), graceMs: int(graceMs, 1), leaseMs: int(leaseMs, 1) };
    if (BigInt(this.#policy.purchaseContract) === 0n) fail('INVALID_ARGUMENT');
    if (graceMs > 120000 || leaseMs > 60000) fail('INVALID_ARGUMENT');
    if (typeof clock !== 'function') fail('INVALID_ARGUMENT');
    this.#clock = clock;
    if (authorize !== undefined && typeof authorize !== 'function') fail('INVALID_ARGUMENT');
    this.#authorize = authorize;
    if (canonicalGuard !== undefined && typeof canonicalGuard !== 'function') fail('INVALID_ARGUMENT');
    this.#canonicalGuard = canonicalGuard;

    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.#tx(() => {
        const version = this.#one('PRAGMA user_version').user_version;
        if (version > SCHEMA_VERSION) fail('NEWER_SCHEMA');
        if (version === 0) {
          this.#db.exec(readFileSync(new URL('./migrations/001.sql', import.meta.url), 'utf8'));
          this.#db.exec('PRAGMA user_version=1');
          this.#run('INSERT INTO store_meta VALUES (?,?)', 'policy', canonicalJSON(this.#policy));
          this.#run('INSERT INTO store_meta VALUES (?,?)', 'clock', '0');
        }
        // Explicit, ordered, transactional migrations. Each runs exactly once; a crash rolls back to the prior version.
        for (let v = Math.max(version, 1) + 1; v <= SCHEMA_VERSION; v++) {
          this.#db.exec(readFileSync(new URL(`./migrations/${String(v).padStart(3, '0')}.sql`, import.meta.url), 'utf8'));
          this.#db.exec(`PRAGMA user_version=${v}`);
        }
        if (this.#one('SELECT value FROM store_meta WHERE key=?', 'policy')?.value !== canonicalJSON(this.#policy)) fail('POLICY_MISMATCH');
      });
    } catch (error) { this.#db.close(); throw error; }
  }
  #requireAuthority(kind, facts) {
    if (this.#authorize?.(kind, JSON.parse(canonicalJSON(facts, kind.startsWith('canonical-recovery') ? 16 << 20 : 262144))) !== true) fail('PROOF_REQUIRED');
  }
  close() { this.#db.close(); }
  #one(sql, ...args) { return this.#db.prepare(sql).get(...args); }
  #all(sql, ...args) { return this.#db.prepare(sql).all(...args); }
  #run(sql, ...args) { return this.#db.prepare(sql).run(...args); }
  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  #snapshot(fn) {
    this.#db.exec('BEGIN');
    try { const result = fn(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  #protocol(id) {
    const run = this.#one('SELECT * FROM run_protocol WHERE session_id=?', id);
    if (!run) fail('LEGACY_SESSION_READ_ONLY');
    return run;
  }
  #header(s) {
    return { chainId: 1, ledger: this.#policy.purchaseContract, sessionId: s.id,
      rulesHash: RULES_HASH, seedCommitment: s.seed_commitment };
  }
  #canonicalPurchase(s) {
    const p = this.#one('SELECT status,entry_id FROM purchases WHERE entry_key=?', s.entry_key);
    if (p.status !== 'finalized' || this.#one('SELECT 1 FROM replay_quarantines WHERE entry_id=?', p.entry_id)) fail('REORGED');
    if (this.#one('SELECT 1 FROM canonical_recoveries WHERE complete=0') ||
        (this.#canonicalGuard && this.#canonicalGuard() !== true)) fail('CANONICAL_RECOVERY_PENDING');
  }
  #now() {
    const now = Math.max(int(this.#clock()), Number(this.#one('SELECT value FROM store_meta WHERE key=?', 'clock').value));
    this.#run('UPDATE store_meta SET value=? WHERE key=?', String(now), 'clock');
    return now;
  }
  #event(session, entry, kind, now, evidence) {
    this.#run('INSERT INTO events(session_id,entry_key,kind,at,evidence) VALUES (?,?,?,?,?)', session, entry, kind, now, canonicalJSON(evidence, 262144));
  }
  #session(id) { const s = this.#one('SELECT * FROM sessions WHERE id=?', str(id)); if (!s) fail('NOT_FOUND'); return s; }
  #view(s) { return { ...s, royal: !!s.royal, reconnect_used: !!s.reconnect_used, checkpoint: JSON.parse(s.checkpoint), terminal: s.terminal === null ? null : JSON.parse(s.terminal) }; }
  #live(s, now, generation) {
    if (s.state !== 'active') fail('NOT_ACTIVE');
    if (s.generation !== int(generation, 1)) fail('STALE_GENERATION');
    if (now >= s.lease_until) fail('LEASE_EXPIRED');
    this.#canonicalPurchase(s);
  }
  #op(id, requestId, kind, payload, action) {
    str(requestId);
    const encoded = canonicalJSON(payload, 262144);
    const fingerprint = sha(encoded);
    return this.#tx(() => {
      const session = this.#session(id);
      if (this.#protocol(id).archive_digest !== null) fail('ARCHIVED');
      this.#canonicalPurchase(session);
      const old = this.#one('SELECT * FROM operations WHERE session_id=? AND request_id=?', str(id), requestId);
      if (old) {
        if (old.kind !== kind || old.payload !== fingerprint) fail('IDEMPOTENCY_CONFLICT');
        return JSON.parse(old.response);
      }
      const result = action(session, this.#now());
      this.#run('INSERT INTO operations VALUES (?,?,?,?,?)', id, requestId, kind, fingerprint, JSON.stringify(result));
      return result;
    });
  }
  /** Only an authenticated chain indexer may call this after checking finalized ancestry. */
  registerPurchase(p) { return this.#registerPurchase(p, false); }
  /** Canonical indexer redelivery. A quarantined occurrence is acknowledged, never made playable. */
  reconcilePurchase(p) { return this.#registerPurchase(p, true); }
  #registerPurchase(p, reconcile) {
    const key = purchaseKey(p);
    const contract = hex(p.contract, 40);
    if (contract !== this.#policy.purchaseContract) fail('WRONG_CONTRACT');
    const entryId = epoch(p.entryId);
    if (entryId === '0') fail('INVALID_ARGUMENT');
    const seedCommitment = hex(p.seedCommitment, 64), nonce = epoch(p.nonce);
    if (p.rulesHash !== RULES_HASH || BigInt(seedCommitment) === 0n) fail('PROTOCOL_MISMATCH');
    const blockHash = hex(p.blockHash, 64), blockNumber = int(p.blockNumber);
    const wallet = hex(p.wallet, 40), ep = epoch(p.epoch);
    if (BigInt(wallet) === 0n) fail('INVALID_ARGUMENT');
    if (typeof p.royal !== 'boolean' || p.finality?.tag !== 'finalized') fail('FINALITY_REQUIRED');
    const finality = { tag: 'finalized', blockHash: hex(p.finality.blockHash, 64), blockNumber: int(p.finality.blockNumber) };
    if (finality.blockNumber < blockNumber || (finality.blockNumber === blockNumber && finality.blockHash !== blockHash)) fail('FINALITY_REQUIRED');
    const royalEvidence = canonicalJSON(p.royalEvidence);
    this.#requireAuthority('purchase', { ...p, txHash: hex(p.txHash, 64), finality, key, contract,
      seedCommitment, nonce, blockHash, blockNumber, wallet, epoch: ep });
    return this.#tx(() => {
      if (!reconcile && this.#one('SELECT 1 FROM orphaned_purchases WHERE entry_key=?', key)) fail('REORGED');
      const old = this.#one('SELECT * FROM purchases WHERE entry_key=?', key);
      const occurrence = `${blockHash}:${p.logIndex}`;
      if (this.#one('SELECT 1 FROM purchase_history WHERE occurrence=? AND revoked=1', occurrence)) fail('REORGED');
      const canonical = this.#one('SELECT occurrence FROM canonical_purchases WHERE entry_id=?', entryId);
      if (canonical && canonical.occurrence !== occurrence) fail(old ? 'PURCHASE_CONFLICT' : 'ENTRY_USED');
      if (p.replayQuarantined === true) this.#run('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?)', entryId, canonicalJSON(p));
      const quarantined = !!this.#one('SELECT 1 FROM replay_quarantines WHERE entry_id=?', entryId);
      if (reconcile && quarantined) {
        this.#run('INSERT OR IGNORE INTO purchase_history VALUES (?,?,?,0)', occurrence, key, canonicalJSON(p));
        this.#run('INSERT OR REPLACE INTO canonical_purchases VALUES (?,?,?,?,0)', entryId, key, occurrence, canonicalJSON(p));
        return { entry_key: key, entry_id: entryId, canonical: true, replayEligible: false, status: 'quarantined' };
      }
      if (old?.status === 'reorged') {
        if (!reconcile || old.block_hash === blockHash || this.#one('SELECT 1 FROM sessions WHERE entry_key=?', key)) fail('REORGED');
        // The old immutable occurrence and its revocation remain in purchase_history.
        this.#run(`UPDATE purchases SET entry_id=?,seed_commitment=?,admission_nonce=?,block_hash=?,block_number=?,wallet=?,epoch=?,royal=?,royal_evidence=?,finality_evidence=?,status='finalized'
          WHERE entry_key=?`, entryId, seedCommitment, nonce, blockHash, blockNumber, wallet, ep, +p.royal, royalEvidence, canonicalJSON(finality), key);
      } else if (old) {
        if (old.entry_id === null) fail('LEGACY_PURCHASE_READ_ONLY');
        if (old.entry_id !== entryId || old.seed_commitment !== seedCommitment || old.admission_nonce !== nonce || old.contract !== contract || old.block_hash !== blockHash || old.block_number !== blockNumber || old.wallet !== wallet || old.epoch !== ep || old.royal !== +p.royal || old.royal_evidence !== royalEvidence) fail('PURCHASE_CONFLICT');
        return { ...old, royal: !!old.royal };
      } else {
        if (this.#one("SELECT entry_key FROM purchases WHERE entry_id=? AND status='finalized'", entryId)) fail('ENTRY_USED');
        if (this.#one('SELECT epoch FROM settled_epochs WHERE epoch=?', ep)) fail('EPOCH_SETTLED');
        const now = this.#now();
        this.#run('INSERT INTO purchases VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', key, 1, contract, hex(p.txHash,64), p.logIndex, blockHash, blockNumber, wallet, ep, +p.royal, royalEvidence, canonicalJSON(finality), 'finalized', now, entryId, seedCommitment, nonce);
        this.#event(null, key, 'purchase_finalized', now, { finality });
      }
      this.#run('INSERT OR IGNORE INTO purchase_history VALUES (?,?,?,0)', occurrence, key, canonicalJSON(p));
      this.#run('INSERT OR REPLACE INTO canonical_purchases VALUES (?,?,?,?,1)', entryId, key, occurrence, canonicalJSON(p));
      return { ...this.#one('SELECT * FROM purchases WHERE entry_key=?', key), royal: p.royal };
    });
  }
  claim({ entryKey, sessionId, wallet, epoch: ep, seedCommitment, rulesVersion, initialCheckpoint, seedEvidence }) {
    str(entryKey); sessionId = hex(sessionId,64); wallet = hex(wallet, 40); ep = epoch(ep);
    seedCommitment = hex(seedCommitment, 64);
    const checkpoint = canonicalJSON(initialCheckpoint);
    return this.#tx(() => {
      const p = this.#one('SELECT * FROM purchases WHERE entry_key=?', entryKey);
      if (!p) fail('PURCHASE_NOT_FOUND');
      if (p.status !== 'finalized') fail('REORGED');
      if (this.#one('SELECT 1 FROM replay_quarantines WHERE entry_id=?', p.entry_id)) fail('REORGED');
      if (this.#one('SELECT 1 FROM canonical_recoveries WHERE complete=0') ||
          (this.#canonicalGuard && this.#canonicalGuard() !== true)) fail('CANONICAL_RECOVERY_PENDING');
      if (p.entry_id === null) fail('LEGACY_PURCHASE_READ_ONLY');
      if (this.#one('SELECT epoch FROM settled_epochs WHERE epoch=?', ep)) fail('EPOCH_SETTLED');
      if (sessionIdOf(p.entry_id) !== sessionId || rulesVersion !== RULES_DESCRIPTOR.rulesVersion) fail('PROTOCOL_MISMATCH');
      if (p.wallet !== wallet || p.epoch !== ep || p.seed_commitment !== seedCommitment) fail('PURCHASE_MISMATCH');
      const seedJson = canonicalJSON(seedEvidence), seed = JSON.parse(seedJson);
      verifySeedEvidence(seed);
      if (seed.chainId !== 1 || seed.ledger !== p.contract || seed.wallet !== wallet || seed.entryId !== p.entry_id ||
          seed.nonce !== p.admission_nonce || seed.entryBlock !== String(p.block_number) ||
          seed.seedCommitment !== seedCommitment || seed.finality?.tag !== 'finalized' ||
          seed.finality.blockNumber !== seed.seedBlockNumber || seed.finality.blockHash !== seed.seedBlockHash) fail('SEED_MISMATCH');
      const old = this.#one('SELECT * FROM sessions WHERE entry_key=?', entryKey);
      if (old) {
        const original = this.#one('SELECT evidence FROM events WHERE session_id=? AND kind=?', old.id, 'claimed');
        if (old.id !== sessionId) fail('ENTRY_USED');
        const stored = JSON.parse(original.evidence);
        if (old.seed_commitment !== seedCommitment || old.rules_version !== rulesVersion ||
            stored.initialCheckpoint !== checkpoint || canonicalJSON(stored.seedEvidence) !== seedJson) fail('CLAIM_CONFLICT');
        return this.#view(old);
      }
      if (this.#one('SELECT id FROM sessions WHERE id=?', sessionId)) fail('SESSION_ID_USED');
      const initial = this.#engine(initialCheckpoint);
      if (initial.tick !== 0 || initial.royal !== !!p.royal || initial.seed !== seed.seed) fail('CHECKPOINT_CONFLICT');
      this.#requireAuthority('seed', { ...seed, purchaseBlockHash: p.block_hash });
      const now = this.#now();
      this.#run(`INSERT INTO sessions(id,entry_key,wallet,epoch,royal,seed_commitment,rules_version,state,generation,checkpoint,lease_until,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'active',1,?,?,?,?)`, sessionId, entryKey, wallet, ep, p.royal, seedCommitment, rulesVersion, checkpoint, now + this.#policy.leaseMs, now, now);
      const header = this.#header(this.#session(sessionId));
      this.#run('INSERT INTO run_protocol(session_id,input_root,epoch,entry_order) VALUES (?,?,?,?)',
        sessionId, initialInputCursor(header).root, ep, p.entry_id.padStart(78, '0'));
      this.#event(sessionId, entryKey, 'claimed', now, { initialCheckpoint: checkpoint, seedEvidence: seed });
      return this.#view(this.#session(sessionId));
    });
  }
  /** Persist the exact witness request before contacting the independent witness. */
  stageInputs(id, generation, events) {
    return this.#tx(() => {
      const s = this.#session(id), run = this.#protocol(id);
      this.#live(s, this.#now(), generation);
      const header = this.#header(s);
      const cursor = { seq: s.last_seq, tick: s.last_input_tick, root: run.input_root };
      const next = advanceInputChain(cursor, events);
      if (events[0].tick < s.ack_tick) fail('INPUT_ORDER');
      const request = { header, previousRoot: cursor.root, previousSeq: cursor.seq, events, ...next };
      const encoded = canonicalJSON(request);
      if (run.staged !== null && run.staged !== encoded) fail('INPUT_CONFLICT');
      this.#run('UPDATE run_protocol SET staged=? WHERE session_id=?', encoded, id);
      return request;
    });
  }
  inputProgress(id) {
    return this.#snapshot(() => {
      const s = this.#session(id), run = this.#protocol(id);
      return { header: this.#header(s), cursor: { seq: s.last_seq, tick: s.last_input_tick, root: run.input_root },
        staged: JSON.parse(run.staged) };
    });
  }
  /** Called only with a receipt obtained on authenticated witness transport. */
  commitInputs(id, generation, record) {
    const encoded = canonicalJSON(record);
    return this.#tx(() => {
      const s = this.#session(id), run = this.#protocol(id), now = this.#now();
      this.#live(s, now, generation);
      const { request, witnessAck } = record ?? {};
      if (!request || !witnessAck) fail('WITNESS_CONFLICT');
      const old = this.#one('SELECT receipt FROM witness_receipts WHERE session_id=? AND last_seq=?', id, int(request.seq, 1));
      if (old) {
        if (old.receipt !== encoded) fail('WITNESS_CONFLICT');
        return JSON.parse(old.receipt);
      }
      this.#requireAuthority('witness-inputs', record);
      if (run.staged !== canonicalJSON(request)) fail('INPUT_NOT_STAGED');
      const cursor = { seq: s.last_seq, tick: s.last_input_tick, root: run.input_root };
      const next = advanceInputChain(cursor, request.events);
      if (canonicalJSON(witnessAck) !== canonicalJSON({ sessionId: id, ...next }) ||
          request.root !== next.root || request.tick !== next.tick || request.seq !== next.seq) fail('WITNESS_CONFLICT');
      let link = cursor.root;
      for (const event of request.events) {
        link = inputHashLink(link, event);
        this.#run('INSERT INTO inputs VALUES (?,?,?,?,?)', id, event.seq, event.tick, event.action, link);
      }
      this.#run('INSERT INTO witness_receipts VALUES (?,?,?)', id, next.seq, encoded);
      this.#run('UPDATE run_protocol SET input_root=?,staged=NULL WHERE session_id=?', next.root, id);
      this.#run('UPDATE sessions SET last_seq=?,last_input_tick=?,updated_at=? WHERE id=?', next.seq, next.tick, now, id);
      return JSON.parse(encoded);
    });
  }
  readInputReceipt(id, lastSeq) {
    str(id); int(lastSeq, 1);
    return this.#snapshot(() => {
      const s = this.#session(id);
      const run = this.#protocol(id);
      this.#canonicalPurchase(s);
      this.#checkEvidence(s, run);
      const row = this.#one('SELECT receipt FROM witness_receipts WHERE session_id=? AND last_seq=?', id, lastSeq);
      return row ? parseEvidence(row.receipt) : null;
    });
  }
  appendInputs() { fail('WITNESS_REQUIRED'); }
  #engine(checkpoint) {
    const state = checkpoint?.engine ?? checkpoint;
    try { return deserializeState(canonicalJSON(state)); }
    catch { fail('INVALID_ENGINE_CHECKPOINT'); }
  }
  checkpoint(id, requestId, { generation, tick, seq, checkpoint }) {
    int(tick); int(seq); int(generation,1); canonicalJSON(checkpoint);
    return this.#op(id, requestId, 'checkpoint', { generation, tick, seq, checkpoint }, (s, now) => {
      this.#live(s, now, generation);
      if (this.#protocol(id).staged !== null) fail('WITNESS_PENDING');
      const engine = this.#engine(checkpoint);
      if (engine.tick !== tick || engine.royal !== !!s.royal || engine.seed !== this.#engine(JSON.parse(s.checkpoint)).seed) fail('CHECKPOINT_CONFLICT');
      if (tick < s.ack_tick || seq < s.ack_seq || seq > s.last_seq) fail('ACK_ORDER');
      const applied = seq ? this.#one('SELECT tick FROM inputs WHERE session_id=? AND seq=?', id, seq) : null;
      const next = this.#one('SELECT tick FROM inputs WHERE session_id=? AND seq=?', id, seq + 1);
      if ((applied && applied.tick >= tick) || (next && next.tick < tick)) fail('ACK_ORDER');
      const encoded = canonicalJSON(checkpoint);
      if (tick === s.ack_tick && (seq !== s.ack_seq || encoded !== s.checkpoint)) fail('CHECKPOINT_CONFLICT');
      this.#run('UPDATE sessions SET ack_tick=?,ack_seq=?,checkpoint=?,lease_until=?,updated_at=? WHERE id=?', tick, seq, encoded, now + this.#policy.leaseMs, now, id);
      return { generation, ackTick: tick, ackSeq: seq, checkpointHash: sha(encoded) };
    });
  }
  disconnect(id, requestId, { generation }) {
    int(generation,1);
    return this.#op(id, requestId, 'disconnect', { generation }, (s, now) => {
      if (s.generation !== generation) fail('STALE_GENERATION');
      if (s.state === 'disconnected') return { state: s.state, generation, graceDeadline: s.grace_deadline };
      if (s.state !== 'active') fail('NOT_ACTIVE');
      this.#live(s, now, generation);
      this.#disconnect(s, now, now);
      const current = this.#session(id);
      return { state: current.state, generation, graceDeadline: current.grace_deadline };
    });
  }
  #disconnect(s, start, now) {
    if (s.reconnect_used) { this.#terminal(s, 'expired', { reason: 'second_disconnect' }, now); return; }
    this.#run("UPDATE sessions SET state='disconnected',grace_deadline=?,updated_at=? WHERE id=?", start + this.#policy.graceMs, now, s.id);
    this.#event(s.id, s.entry_key, 'disconnected', now, { start, deadline: start + this.#policy.graceMs });
  }
  #expire(s, now) {
    if (s.state === 'disconnected' && now >= s.grace_deadline) this.#terminal(s, 'expired', { reason: 'disconnect_expired' }, now);
  }
  reconnect(id, requestId, { wallet, generation }) {
    wallet = hex(wallet,40); int(generation,1);
    return this.#op(id, requestId, 'reconnect', { wallet, generation }, (s, now) => {
      if (s.wallet !== wallet) fail('WALLET_MISMATCH');
      if (s.generation !== generation) fail('STALE_GENERATION');

      this.#expire(s, now); s = this.#session(id);
      // Expiry is a committed terminal response, not a rolled-back exception.
      if (s.state === 'expired') return { state: s.state, generation };
      if (s.state !== 'disconnected') fail('NOT_DISCONNECTED');
      if (s.reconnect_used) fail('RECONNECT_USED');
      this.#run("UPDATE sessions SET state='active',generation=generation+1,reconnect_used=1,lease_until=?,updated_at=? WHERE id=?", now + this.#policy.leaseMs, now, id);
      this.#event(id, s.entry_key, 'reconnected', now, { generation: generation + 1 });
      return { state: 'active', generation: generation + 1 };
    });
  }
  /** Trusted supervisor takeover after lease loss. Player reconnect cannot invoke this path. */
  recover(id, requestId, { generation }) {
    return this.#op(id, requestId, 'recover', { generation }, (s, now) => {
      if (s.generation !== int(generation, 1)) fail('STALE_GENERATION');
      if (s.state !== 'active') fail('NOT_ACTIVE');
      if (now < s.lease_until) fail('LEASE_ACTIVE');
      if (now >= s.lease_until + this.#policy.graceMs) fail('RECOVERY_EXPIRED');
      this.#requireAuthority('recovery', { sessionId: id, generation, leaseUntil: s.lease_until });
      this.#run('UPDATE sessions SET generation=generation+1,lease_until=?,updated_at=? WHERE id=?',
        now + this.#policy.leaseMs, now, id);
      this.#event(id, s.entry_key, 'recovered', now, { generation: generation + 1 });
      return { generation: generation + 1 };
    });
  }
  expireDue(limit = 100) {
    pageSize(limit);
    return this.#tx(() => {
      const now = this.#now();
      const due = this.#all(`SELECT s.* FROM sessions s JOIN run_protocol r ON r.session_id=s.id
        WHERE (state='active' AND lease_until<=?) OR (state='disconnected' AND grace_deadline<=?)
        ORDER BY s.id LIMIT ?`, now - this.#policy.graceMs, now, limit);
      for (const s of due) {
        if (s.state === 'active') this.#terminal(s, 'expired', { reason: 'recovery_expired' }, now);
        else this.#expire(s, now);
      }
      return due.map(s => this.#view(this.#session(s.id)));
    });
  }
  #replay(s, state, terminal) {
    const p = this.#one('SELECT * FROM purchases WHERE entry_key=?', s.entry_key);
    const claim = JSON.parse(this.#one('SELECT evidence FROM events WHERE session_id=? AND kind=?', s.id, 'claimed').evidence);
    return {
      domain: claim.seedEvidence ? 'PEPE_RUN_PAID_REPLAY_V2' : 'PEPE_RUN_PAID_REPLAY_V1',
      ...(claim.seedEvidence && { seedEvidence: claim.seedEvidence, entryId: p.entry_id }), chainId: 1, purchaseContract: p.contract,
      entryKey: s.entry_key, blockHash: p.block_hash, blockNumber: p.block_number,
      sessionId: s.id, wallet: s.wallet, epoch: s.epoch, royal: !!s.royal,
      royalEvidence: JSON.parse(p.royal_evidence), seedCommitment: s.seed_commitment,
      rulesVersion: s.rules_version, initialCheckpoint: claim.initialCheckpoint,
      ackTick: s.ack_tick, ackSeq: s.ack_seq, checkpoint: JSON.parse(s.checkpoint),
      state, terminal,
    };
  }
  #digest(s, state, terminal) {
    // Streaming framed transcript avoids loading all inputs or imposing a replay size cap.
    const hash = createHash('sha256');
    hash.update(canonicalJSON(this.#replay(s, state, terminal), 524288) + '\n');
    for (const row of this.#db.prepare('SELECT seq,tick,action FROM inputs WHERE session_id=? ORDER BY seq').iterate(s.id)) {
      hash.update(canonicalJSON({ ...row }) + '\n');
    }
    return '0x' + hash.digest('hex');
  }
  #terminal(s, state, terminal, now) {
    const replayDigest = this.#digest(s, state, terminal);
    this.#run('UPDATE sessions SET state=?,terminal=?,terminal_at=?,replay_digest=?,updated_at=? WHERE id=?', state, canonicalJSON(terminal), now, replayDigest, now, s.id);
    this.#event(s.id, s.entry_key, state, now, { terminal, replayDigest });
  }
  /** Freeze the replay before sending the immutable manifest to witness.seal. */
  finish(id, requestId, { generation, reason, evidence }) {
    int(generation, 1);
    if (!['death', 'forfeit', 'cutoff', 'max_ticks'].includes(reason)) fail('INVALID_ARGUMENT');
    canonicalJSON(evidence);
    return this.#op(id, requestId, 'finish', { generation, reason, evidence }, (s, now) => {
      this.#live(s, now, generation);
      const run = this.#protocol(id);
      if (run.staged !== null) fail('WITNESS_PENDING');
      this.#checkEvidence(s, run);
      const engine = this.#engine(JSON.parse(s.checkpoint));
      if ((reason === 'death') === engine.alive) fail('TERMINATION_CONFLICT');
      const distanceMm = engine.distanceMm;
      this.#terminal(s, 'finished', { distanceMm, reason, evidence }, now);
      const terminal = this.#manifest(this.#session(id), run);
      const header = this.#header(s), terminalRoot = terminalInputRoot(header, terminal);
      this.#run('UPDATE run_protocol SET terminal_manifest=?,terminal_root=?,distance_m=? WHERE session_id=?',
        canonicalJSON(terminal), terminalRoot, Math.floor(distanceMm / 1000), id);
      return { header, terminal, terminalRoot };
    });
  }
  #manifest(s, run) {
    const engine = this.#engine(JSON.parse(s.checkpoint));
    return { inputRoot: run.input_root, lastSeq: s.last_seq, lastTick: s.last_input_tick,
      finalTick: s.ack_tick, appliedSeq: s.ack_seq, reason: JSON.parse(s.terminal).reason,
      stateHash: keccakText(serializeState(engine)), replayHash: s.replay_digest };
  }
  /** Called after authenticated witness.seal. Final ACK is separate from prepare. */
  commitTerminal(id, generation, record) {
    const encoded = canonicalJSON(record);
    return this.#tx(() => {
      const s = this.#session(id), run = this.#protocol(id);
      this.#canonicalPurchase(s);
      if (int(generation, 1) !== s.generation) fail('STALE_GENERATION');
      if (s.state !== 'finished') fail('NOT_ATTESTABLE');
      this.#checkEvidence(s, run);
      const expected = { request: { header: this.#header(s), terminal: JSON.parse(run.terminal_manifest),
        terminalRoot: run.terminal_root }, witnessAck: { sessionId: id, terminalRoot: run.terminal_root } };
      if (canonicalJSON(expected) !== encoded) fail('WITNESS_CONFLICT');
      if (run.terminal_receipt === null) {
        if (this.#one('SELECT 1 FROM settled_epochs WHERE epoch=?', s.epoch)) fail('EPOCH_SETTLED');
        this.#requireAuthority('witness-terminal', record);
        this.#run('UPDATE run_protocol SET terminal_receipt=? WHERE session_id=?', encoded, id);
      }
      return JSON.parse(encoded);
    });
  }
  #checkEvidence(s, run) {
    const purchase = this.#one('SELECT * FROM purchases WHERE entry_key=?', s.entry_key);
    if (sessionIdOf(purchase.entry_id) !== s.id || purchase.wallet !== s.wallet || purchase.epoch !== s.epoch ||
        purchase.seed_commitment !== s.seed_commitment || purchase.royal !== s.royal ||
        s.epoch !== run.epoch || purchase.entry_id.padStart(78, '0') !== run.entry_order) fail('CORRUPT_EVIDENCE');
    const header = this.#header(s);
    let cursor = initialInputCursor(header);
    for (const { last_seq, receipt } of this.#db.prepare(
      'SELECT last_seq,receipt FROM witness_receipts WHERE session_id=? ORDER BY last_seq').iterate(s.id)) {
      const { request, witnessAck } = parseEvidence(receipt) ?? {};
      if (!request) fail('CORRUPT_EVIDENCE');
      let next;
      try { next = advanceInputChain(cursor, request.events); } catch { fail('CORRUPT_EVIDENCE'); }
      const expected = { header, previousRoot: cursor.root, previousSeq: cursor.seq, events: request.events, ...next };
      if (!witnessAck || last_seq !== next.seq || receipt !== canonicalJSON({ request: expected, witnessAck: { sessionId: s.id, ...next } })) fail('CORRUPT_EVIDENCE');
      const rows = this.#all('SELECT seq,tick,action,link_root FROM inputs WHERE session_id=? AND seq>? AND seq<=? ORDER BY seq', s.id, cursor.seq, next.seq);
      let root = cursor.root;
      if (rows.length !== request.events.length) fail('CORRUPT_EVIDENCE');
      for (const { link_root, ...event } of rows) {
        try { root = inputHashLink(root, event); } catch { fail('CORRUPT_EVIDENCE'); }
        if (root !== link_root) fail('CORRUPT_EVIDENCE');
      }
      if (root !== next.root) fail('CORRUPT_EVIDENCE');
      cursor = next;
    }
    const extra = this.#one('SELECT 1 FROM inputs WHERE session_id=? AND seq>? LIMIT 1', s.id, cursor.seq);
    if (extra || cursor.seq !== s.last_seq || cursor.tick !== s.last_input_tick || cursor.root !== run.input_root) fail('CORRUPT_EVIDENCE');
    const applied = s.ack_seq ? this.#one('SELECT tick FROM inputs WHERE session_id=? AND seq=?', s.id, s.ack_seq) : null;
    const nextInput = this.#one('SELECT tick FROM inputs WHERE session_id=? AND seq=?', s.id, s.ack_seq + 1);
    if ((s.ack_seq && (!applied || applied.tick >= s.ack_tick)) ||
        (nextInput && nextInput.tick < s.ack_tick)) fail('CORRUPT_EVIDENCE');
    if (s.terminal && this.#digest(s, s.state, parseEvidence(s.terminal)) !== s.replay_digest) fail('CORRUPT_EVIDENCE');
    if (s.state !== 'finished') return;
    const terminal = this.#manifest(s, run);
    const terminalRoot = terminalInputRoot(header, terminal);
    const proof = { request: { header, terminal, terminalRoot }, witnessAck: { sessionId: s.id, terminalRoot } };
    if (run.terminal_manifest !== canonicalJSON(terminal) || run.terminal_root !== terminalRoot ||
        run.distance_m !== Math.floor(this.#engine(JSON.parse(s.checkpoint)).distanceMm / 1000) ||
        (run.terminal_receipt !== null && run.terminal_receipt !== canonicalJSON(proof))) fail('CORRUPT_EVIDENCE');
  }
  #attestable(s, run) {
    this.#canonicalPurchase(s);
    if (s.state !== 'finished' || run.terminal_receipt === null ||
      this.#one('SELECT 1 FROM disputes WHERE session_id=? LIMIT 1', s.id) ||
      this.#one('SELECT 1 FROM settled_epochs WHERE epoch=?', s.epoch)) fail('NOT_ATTESTABLE');
    this.#checkEvidence(s, run);
  }
  #scoreRequest(s, run, score) {
    validate(SCHEMAS.scoreAttestation.properties.score, score);
    if (score.sessionId !== s.id || score.wallet !== s.wallet || score.epoch !== s.epoch ||
        score.royal !== !!s.royal || score.seedCommitment !== s.seed_commitment ||
        score.rulesHash !== RULES_HASH || score.replayHash !== s.replay_digest ||
        score.distanceMeters !== String(run.distance_m)) fail('SCORE_CONFLICT');
    const domain = { chainId: 1, ledger: this.#policy.purchaseContract };
    return { domainSeparator: domainSeparator(domain), sessionId: s.id, digest: scoreDigest(domain, score),
      terminalRoot: run.terminal_root };
  }
  /** Pass request => store.claimScore(role, request, independentlyAuthorizedScore) to the signer adapter. */
  claimScore(role, request, score) {
    scoreRole(role);
    const encoded = canonicalJSON(request), scoreJson = canonicalJSON(score);
    return this.#tx(() => {
      const s = this.#session(request.sessionId), run = this.#protocol(s.id);
      this.#attestable(s, run);
      const expected = this.#scoreRequest(s, run, score);
      if (encoded !== canonicalJSON(expected)) fail('SCORE_CONFLICT');
      const old = this.#one('SELECT * FROM score_reservations WHERE session_id=? AND role=?', s.id, role);
      if (old) {
        if (old.digest !== expected.digest || old.terminal_root !== expected.terminalRoot ||
            old.domain_separator !== expected.domainSeparator || old.score_json !== scoreJson) fail('SCORE_CONFLICT');
      } else {
        this.#requireAuthority('score', { role, score, ...expected });
        this.#run('INSERT INTO score_reservations VALUES (?,?,?,?,?,?)', s.id, role,
          expected.domainSeparator, expected.digest, expected.terminalRoot, scoreJson);
      }
      return expected;
    });
  }
  /** Only authenticated, configured signer results with independently verified signatures may enter here. */
  recordAttestation(id, { role, signer, digest, signature }) {
    scoreRole(role); signer = hex(signer, 40); digest = hex(digest, 64);
    if (BigInt(signer) === 0n) fail('INVALID_ARGUMENT');
    signature = checkSignatureShape(signature);
    return this.#tx(() => {
      const s = this.#session(id), run = this.#protocol(id);
      this.#attestable(s, run);
      const reserved = this.#one('SELECT * FROM score_reservations WHERE session_id=? AND role=?', id, role);
      if (!reserved || reserved.digest !== digest || reserved.terminal_root !== run.terminal_root) fail('SCORE_CONFLICT');
      this.#checkScoreReservation(s, run, reserved);
      const old = this.#one('SELECT * FROM score_attestations WHERE session_id=? AND role=?', id, role);
      if (old) {
        if (old.signer !== signer || old.signature !== signature) fail('ATTESTATION_CONFLICT');
        return { ...old };
      }
      if (this.#one('SELECT 1 FROM score_attestations WHERE session_id=? AND signer=?', id, signer)) fail('ATTESTATION_CONFLICT');
      this.#requireAuthority('attestation', { sessionId: id, role, signer, digest, signature });
      const now = this.#now();
      this.#run('INSERT INTO score_attestations VALUES (?,?,?,?,?)', id, role, signer, signature, now);
      if (this.#one('SELECT id FROM eligible_runs WHERE id=?', id)) {
        this.#run("UPDATE sessions SET attestation_status='accepted',updated_at=? WHERE id=?", now, id);
      }
      return { session_id: id, role, signer, signature, recorded_at: now };
    });
  }
  markReorg(entryKey, evidence) {
    if (!/^1:0x[0-9a-f]{64}:(0|[1-9][0-9]*)$/.test(str(entryKey))) fail('INVALID_ARGUMENT');
    const encoded = canonicalJSON(evidence);
    this.#requireAuthority('reorg', { entryKey, evidence });
    return this.#tx(() => this.#markReorg(entryKey, evidence, encoded));
  }
  #markReorg(entryKey, evidence, encoded = canonicalJSON(evidence)) {
    const p = this.#one('SELECT * FROM purchases WHERE entry_key=?', entryKey);
    if (evidence.entryId && evidence.seedReleased) this.#run('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?)', evidence.entryId, encoded);
    // The canonical occurrence may differ from the immutable session's purchase after a prior reorg.
    const current = this.#one('SELECT * FROM canonical_purchases WHERE entry_key=?', entryKey);
    if (current) {
      const body = JSON.parse(current.body);
      if (evidence.reason === 'seed-block-reorg') {
        this.#run('UPDATE canonical_purchases SET replay_eligible=0 WHERE entry_key=?', entryKey);
      } else if (!evidence.orphanedBlockHash || body.blockHash === evidence.orphanedBlockHash) {
        this.#run('UPDATE purchase_history SET revoked=1 WHERE occurrence=?', current.occurrence);
        this.#run('DELETE FROM canonical_purchases WHERE entry_key=?', entryKey);
      }
    }
    if (!p) {
      if (!this.#one('SELECT 1 FROM orphaned_purchases WHERE entry_key=?', entryKey)) {
        this.#run('INSERT INTO orphaned_purchases VALUES (?,?,?)', entryKey, encoded, this.#now());
      }
      return;
    }
    if (p.status === 'reorged') return;
    if (evidence.reason !== 'seed-block-reorg' && evidence.orphanedBlockHash && p.block_hash !== evidence.orphanedBlockHash) return;
    const now = this.#now();
    if (evidence.reason !== 'seed-block-reorg') this.#run(
      `INSERT INTO purchase_history VALUES (?,?,?,1) ON CONFLICT(occurrence) DO UPDATE SET revoked=1`,
      `${p.block_hash}:${p.log_index}`, entryKey, canonicalJSON({ ...p }));
    this.#run("UPDATE purchases SET status='reorged' WHERE entry_key=?", entryKey);
    const s = this.#one('SELECT * FROM sessions WHERE entry_key=?', entryKey);
    if (s) {
      if (p.entry_id) this.#run('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?)', p.entry_id, encoded);
      if (['active','disconnected'].includes(s.state)) this.#terminal(s, 'invalidated', { reason: 'purchase_reorg' }, now);
      this.#run("UPDATE sessions SET attestation_status='revoked',updated_at=? WHERE id=?", now, s.id);
    }
    this.#event(s?.id ?? null, entryKey, 'purchase_reorged', now, evidence);
  }
  reconcileCanonicalRecovery(recovery) {
    const encoded = checkRecovery(recovery);
    if (recovery.ledger !== this.#policy.purchaseContract || recovery.chainId !== 1) fail('RECOVERY_DOMAIN');
    this.#requireAuthority('canonical-recovery', { recovery });
    return this.#tx(() => {
      const prior = this.#one('SELECT payload FROM canonical_recoveries WHERE id=?', recovery.id);
      const ack = () => ({ reconciled: true, quarantinedEntries: recovery.entries.filter(e =>
        this.#one('SELECT 1 FROM replay_quarantines WHERE entry_id=?', e.entryId)).map(e => e.entryId) });
      if (prior) { if (prior.payload !== encoded) fail('RECOVERY_CONFLICT'); return ack(); }
      this.#run('INSERT INTO canonical_recoveries(id,payload) VALUES (?,?)', recovery.id, encoded);
      for (const e of recovery.entries) this.#markReorg(e.entryKey, { ...e.evidence, entryId: e.entryId, seedReleased: e.seedReleased });
      for (const s of recovery.settlements) {
        const old = this.#one('SELECT evidence FROM settled_epochs WHERE epoch=?', s.epoch);
        const evidence = canonicalJSON(s.evidence);
        this.#run('INSERT OR REPLACE INTO settlement_history VALUES (?,?,?,1)', sha(evidence), s.epoch, evidence);
        if (old && JSON.parse(old.evidence).blockHash === s.evidence.blockHash) {
          this.#run('INSERT OR REPLACE INTO settlement_history VALUES (?,?,?,1)', sha(old.evidence), s.epoch, old.evidence);
          this.#run('DELETE FROM settled_epochs WHERE epoch=?', s.epoch);
        }
      }
      return ack();
    });
  }
  completeCanonicalRecovery(recovery) {
    checkRecovery(recovery);
    this.#requireAuthority('canonical-recovery-complete', { recovery });
    if (!this.#run('UPDATE canonical_recoveries SET complete=1 WHERE id=?', recovery.id).changes) fail('RECOVERY_UNKNOWN');
    return { complete: true };
  }
  canonicalPurchase(entryId) {
    const row = this.#one('SELECT * FROM canonical_purchases WHERE entry_id=?', epoch(entryId));
    return row ? { ...JSON.parse(row.body), replayEligible: !!row.replay_eligible } : null;
  }
  #retentionReady() {
    if (this.#one('SELECT 1 FROM canonical_recoveries WHERE complete=0') || this.#canonicalGuard?.() !== true) fail('RETENTION_HOLD');
  }
  openDispute(id, disputeId, evidence) {
    str(disputeId); const encoded = canonicalJSON(evidence);
    return this.#tx(() => {
      this.#session(id);
      const old = this.#one('SELECT * FROM disputes WHERE session_id=? AND dispute_id=?', id, disputeId);
      if (old) { if (old.evidence !== encoded) fail('DISPUTE_CONFLICT'); return; }
      this.#run('INSERT INTO disputes VALUES (?,?,?,?)', id, disputeId, encoded, this.#now());
    });
  }
  getSession(id) { return this.#view(this.#session(id)); }
  /** Snapshot export. Legacy evidence is available solely for offline review. */
  exportEvidence(id) { return this.#snapshot(() => this.#export(id)); }
  #export(id) {
    const s = this.#session(id);
    const run = this.#one('SELECT * FROM run_protocol WHERE session_id=?', id);
    if (run) this.#checkEvidence(s, run);
    const purchase = { ...this.#one('SELECT * FROM purchases WHERE entry_key=?', s.entry_key) };
    if (purchase.entry_id === null) {
      delete purchase.entry_id;
      delete purchase.seed_commitment;
      delete purchase.admission_nonce;
    }
    const evidence = {

        session: this.#view(s), purchase,
        replayHeader: s.terminal ? this.#replay(s, s.state, JSON.parse(s.terminal)) : null,
        inputs: this.#all('SELECT seq,tick,action FROM inputs WHERE session_id=? ORDER BY seq', id).map(x => ({ ...x })),
        events: this.#all('SELECT * FROM events WHERE session_id=? OR (entry_key=? AND session_id IS NULL) ORDER BY id', id, s.entry_key).map(x => ({ ...x })),
        attestation: this.#one('SELECT * FROM attestations WHERE session_id=?', id) ?? null,
        disputes: this.#all('SELECT * FROM disputes WHERE session_id=? ORDER BY dispute_id', id).map(x => ({ ...x })),
        operations: this.#all('SELECT * FROM operations WHERE session_id=? ORDER BY request_id', id).map(x => ({ ...x })),
    };
    if (run) Object.assign(evidence, {
      witness: { header: this.#header(s), inputRoot: run.input_root, staged: JSON.parse(run.staged),
        manifest: JSON.parse(run.terminal_manifest), terminalRoot: run.terminal_root,
        terminalReceipt: JSON.parse(run.terminal_receipt),
        receipts: this.#all('SELECT receipt FROM witness_receipts WHERE session_id=? ORDER BY last_seq', id)
          .map(row => JSON.parse(row.receipt)) },
      scores: this.#scores(s, run), archiveDigest: run.archive_digest,
    });
    return evidence;
  }
  #checkScoreReservation(s, run, row) {
    const score = parseEvidence(row.score_json);
    let expected;
    try { expected = this.#scoreRequest(s, run, score); } catch { fail('CORRUPT_EVIDENCE'); }
    if (row.digest !== expected.digest || row.terminal_root !== expected.terminalRoot ||
        row.domain_separator !== expected.domainSeparator) fail('CORRUPT_EVIDENCE');
    return score;
  }
  #scores(s, run) {
    const rows = this.#all(`SELECT r.*,a.signer,a.signature,a.recorded_at FROM score_reservations r
      LEFT JOIN score_attestations a USING(session_id,role) WHERE r.session_id=? ORDER BY r.role`, s.id);
    return rows.map(row => {
      const score = this.#checkScoreReservation(s, run, row);
      const { score_json, ...reservation } = row;
      return { ...reservation, score };
    });
  }
  readAttestations(id) {
    return this.#snapshot(() => {
      const s = this.#session(id), run = this.#protocol(id);
      this.#checkEvidence(s, run);
      return { purchaseStatus: this.#one('SELECT status FROM purchases WHERE entry_key=?', s.entry_key).status,
        scores: this.#scores(s, run), eligible: !!this.#one('SELECT id FROM eligible_runs WHERE id=?', id) };
    });
  }
  listTerminalRuns({ state = 'finished', after = { at: 0, id: '' }, limit = 100 } = {}) {
    pageSize(limit); int(after.at);
    if (!['finished', 'invalidated', 'expired'].includes(state) || typeof after.id !== 'string' || after.id.length > 256) fail('INVALID_ARGUMENT');
    return this.#all(`SELECT s.id,s.epoch,s.terminal_at,s.replay_digest,r.terminal_root,
      r.terminal_receipt IS NOT NULL AS sealed,p.status AS purchase_status
      FROM sessions s JOIN run_protocol r ON r.session_id=s.id JOIN purchases p ON p.entry_key=s.entry_key
      WHERE s.state=? AND (s.terminal_at,s.id)>(?,?) ORDER BY s.terminal_at,s.id LIMIT ?`,
    state, after.at, after.id, limit).map(row => ({ ...row, sealed: !!row.sealed }));
  }
  weeklyRankings(ep, { after, limit = 100 } = {}) {
    ep = epoch(ep); pageSize(limit);
    const filter = after ? 'AND (distance_m<? OR (distance_m=? AND entry_order>?))' : '';
    const args = after ? [int(after.distanceM), after.distanceM, epoch(after.entryId).padStart(78, '0')] : [];
    return this.#snapshot(() => {
      const rows = this.#all(`SELECT id,epoch,wallet,entry_id,royal,replay_digest,distance_m,terminal_root FROM eligible_runs
        WHERE epoch=? ${filter} ORDER BY distance_m DESC,entry_order LIMIT ?`, ep, ...args, limit);
      for (const row of rows) this.#checkEligible(row.id);
      return rows.map(row => ({ ...row, royal: !!row.royal }));
    });
  }
  isEligible(id) {
    return this.#snapshot(() => {
      if (this.#one('SELECT 1 FROM canonical_recoveries WHERE complete=0') ||
          (this.#canonicalGuard && this.#canonicalGuard() !== true)) return false;
      if (!this.#one('SELECT id FROM eligible_runs WHERE id=?', str(id))) return false;
      this.#checkEligible(id);
      return true;
    });
  }
  #checkEligible(id) {
    const s = this.#session(id), run = this.#protocol(id);
    this.#checkEvidence(s, run);
    this.#scores(s, run);
  }
  /** Indexer only. Record verified final settlement after all admitted runs are terminal. */
  recordSettledEpoch(ep, evidence) {
    ep = epoch(ep);
    const encoded = canonicalJSON(evidence);
    this.#requireAuthority('settlement', { epoch: ep, evidence });
    return this.#tx(() => {
      if (this.#one('SELECT 1 FROM settlement_history WHERE evidence_hash=? AND revoked=1', sha(encoded))) fail('SETTLEMENT_REVOKED');
      if (evidence.blockHash && this.#one(`SELECT 1 FROM settlement_history WHERE epoch=? AND revoked=1
          AND json_extract(evidence,'$.blockHash')=? AND json_extract(evidence,'$.logIndex')=?`, ep, evidence.blockHash, evidence.logIndex)) fail('SETTLEMENT_REVOKED');
      const old = this.#one('SELECT evidence FROM settled_epochs WHERE epoch=?', ep);
      if (old) {
        if (old.evidence !== encoded) fail('SETTLEMENT_CONFLICT');
        return;
      }
      if (this.#one(`SELECT s.id FROM sessions s JOIN run_protocol r ON r.session_id=s.id
        WHERE s.epoch=? AND s.state IN ('active','disconnected') LIMIT 1`, ep)) fail('EPOCH_ACTIVE');
      this.#run('INSERT INTO settled_epochs VALUES (?,?)', ep, encoded);
      this.#run('INSERT OR IGNORE INTO settlement_history VALUES (?,?,?,0)', sha(encoded), ep, encoded);
    });
  }
  listArchiveCandidates(ep, { after = '', limit = 100 } = {}) {
    ep = epoch(ep); pageSize(limit);
    if (typeof after !== 'string' || after.length > 256) fail('INVALID_ARGUMENT');
    this.#retentionReady();
    return this.#all(`SELECT s.id,r.archive_digest FROM run_protocol r JOIN sessions s ON s.id=r.session_id
      JOIN settled_epochs e ON e.epoch=r.epoch WHERE r.epoch=? AND r.session_id>? AND s.terminal_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.session_id=s.id)
      AND (r.archive_digest IS NULL OR EXISTS (SELECT 1 FROM operations o WHERE o.session_id=s.id))
      ORDER BY r.session_id LIMIT ?`, ep, after, limit).map(row => ({ ...row }));
  }
  #archiveCandidate(id) {
    this.#retentionReady();
    const s = this.#session(id), run = this.#protocol(id);
    if (!s.terminal || !this.#one('SELECT 1 FROM settled_epochs WHERE epoch=?', s.epoch) ||
        this.#one('SELECT 1 FROM disputes WHERE session_id=? LIMIT 1', id)) fail('RETENTION_HOLD');
    return run;
  }
  /** Archive a consistent snapshot externally before acknowledging its digest. */
  prepareArchive(id) {
    return this.#snapshot(() => {
      if (this.#archiveCandidate(id).archive_digest !== null) fail('ARCHIVED');
      const evidence = this.#export(id);
      return { evidence, digest: sha(canonicalJSON(evidence, Infinity)) };
    });
  }
  /** Trusted archiver confirms durable copy. Only retry receipts are pruned, in bounded transactions. */
  pruneArchivedOperations(id, digest, limit = 100) {
    digest = hex(digest, 64); pageSize(limit);
    return this.#tx(() => {
      const run = this.#archiveCandidate(id);
      if (run.archive_digest === null) {
        if (sha(canonicalJSON(this.#export(id), Infinity)) !== digest) fail('ARCHIVE_CONFLICT');
        this.#run('UPDATE run_protocol SET archive_digest=? WHERE session_id=?', digest, id);
      } else if (run.archive_digest !== digest) fail('ARCHIVE_CONFLICT');
      return this.#run(`DELETE FROM operations WHERE session_id=? AND request_id IN
        (SELECT request_id FROM operations WHERE session_id=? ORDER BY request_id LIMIT ?)`, id, id, limit).changes;
    });
  }
}
