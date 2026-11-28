// FROZEN copy of the schema-v1 store (commit c37a478) used only to create legacy databases for migration tests. Do not edit.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export class StoreError extends Error {
  constructor(code, message = code) { super(message); this.name = 'StoreError'; this.code = code; }
}
const fail = (code) => { throw new StoreError(code); };
const int = (v, min = 0) => { if (!Number.isSafeInteger(v) || v < min) fail('INVALID_ARGUMENT'); return v; };
const str = (v, max = 256) => { if (typeof v !== 'string' || !v.length || v.length > max) fail('INVALID_ARGUMENT'); return v; };
const hex = (v, n) => { if (typeof v !== 'string' || !new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(v)) fail('INVALID_ARGUMENT'); return v.toLowerCase(); };
const epoch = (v) => { if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(v)) fail('INVALID_ARGUMENT'); return v; };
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
export function purchaseKey({ chainId, txHash, logIndex }) {
  if (chainId !== 1) fail('WRONG_CHAIN');
  return `1:${hex(txHash, 64)}:${int(logIndex)}`;
}

/** Trusted server API only. Never expose this object directly to a browser. */
export class SessionStore {
  #db; #clock; #policy;
  constructor(path, { purchaseContract, graceMs = 15000, leaseMs = 5000, clock = Date.now } = {}) {
    str(path, 4096);
    if (path === ':memory:') fail('DURABLE_PATH_REQUIRED');
    this.#policy = { purchaseContract: hex(purchaseContract, 40), graceMs: int(graceMs, 1), leaseMs: int(leaseMs, 1) };
    if (graceMs > 120000 || leaseMs > 60000) fail('INVALID_ARGUMENT');
    if (typeof clock !== 'function') fail('INVALID_ARGUMENT');
    this.#clock = clock;
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.#tx(() => {
        const version = this.#one('PRAGMA user_version').user_version;
        if (version > 1) fail('NEWER_SCHEMA');
        if (version === 0) {
          this.#db.exec(readFileSync(new URL('../../migrations/001.sql', import.meta.url), 'utf8'));
          this.#db.exec('PRAGMA user_version=1');
          this.#run('INSERT INTO store_meta VALUES (?,?)', 'policy', canonicalJSON(this.#policy));
          this.#run('INSERT INTO store_meta VALUES (?,?)', 'clock', '0');
        }
        if (this.#one('SELECT value FROM store_meta WHERE key=?', 'policy')?.value !== canonicalJSON(this.#policy)) fail('POLICY_MISMATCH');
      });
    } catch (error) { this.#db.close(); throw error; }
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
  #now() {
    const now = Math.max(int(this.#clock()), Number(this.#one('SELECT value FROM store_meta WHERE key=?', 'clock').value));
    this.#run('UPDATE store_meta SET value=? WHERE key=?', String(now), 'clock');
    return now;
  }
  #event(session, entry, kind, now, evidence) {
    this.#run('INSERT INTO events(session_id,entry_key,kind,at,evidence) VALUES (?,?,?,?,?)', session, entry, kind, now, canonicalJSON(evidence));
  }
  #session(id) { const s = this.#one('SELECT * FROM sessions WHERE id=?', str(id)); if (!s) fail('NOT_FOUND'); return s; }
  #view(s) { return { ...s, royal: !!s.royal, reconnect_used: !!s.reconnect_used, checkpoint: JSON.parse(s.checkpoint), terminal: s.terminal === null ? null : JSON.parse(s.terminal) }; }
  #live(s, now, generation) {
    if (s.state !== 'active') fail('NOT_ACTIVE');
    if (s.generation !== int(generation, 1)) fail('STALE_GENERATION');
    if (now >= s.lease_until) fail('LEASE_EXPIRED');
    if (this.#one('SELECT status FROM purchases WHERE entry_key=?', s.entry_key).status !== 'finalized') fail('REORGED');
  }
  #op(id, requestId, kind, payload, action) {
    str(requestId);
    const encoded = canonicalJSON(payload);
    return this.#tx(() => {
      const old = this.#one('SELECT * FROM operations WHERE session_id=? AND request_id=?', str(id), requestId);
      if (old) {
        if (old.kind !== kind || old.payload !== encoded) fail('IDEMPOTENCY_CONFLICT');
        return JSON.parse(old.response);
      }
      const result = action(this.#session(id), this.#now());
      this.#run('INSERT INTO operations VALUES (?,?,?,?,?)', id, requestId, kind, encoded, JSON.stringify(result));
      return result;
    });
  }
  /** Only an authenticated chain indexer may call this after checking finalized ancestry. */
  registerPurchase(p) {
    const key = purchaseKey(p);
    const contract = hex(p.contract, 40);
    if (contract !== this.#policy.purchaseContract) fail('WRONG_CONTRACT');
    const blockHash = hex(p.blockHash, 64), blockNumber = int(p.blockNumber);
    const wallet = hex(p.wallet, 40), ep = epoch(p.epoch);
    if (typeof p.royal !== 'boolean' || p.finality?.tag !== 'finalized') fail('FINALITY_REQUIRED');
    const finality = { tag: 'finalized', blockHash: hex(p.finality.blockHash, 64), blockNumber: int(p.finality.blockNumber) };
    if (finality.blockNumber < blockNumber || (finality.blockNumber === blockNumber && finality.blockHash !== blockHash)) fail('FINALITY_REQUIRED');
    const royalEvidence = canonicalJSON(p.royalEvidence);
    return this.#tx(() => {
      const old = this.#one('SELECT * FROM purchases WHERE entry_key=?', key);
      if (old) {
        if (old.status !== 'finalized') fail('REORGED');
        if (old.contract !== contract || old.block_hash !== blockHash || old.block_number !== blockNumber || old.wallet !== wallet || old.epoch !== ep || old.royal !== +p.royal || old.royal_evidence !== royalEvidence) fail('PURCHASE_CONFLICT');
        return { ...old, royal: !!old.royal };
      }
      const now = this.#now();
      this.#run('INSERT INTO purchases VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', key, 1, contract, hex(p.txHash,64), p.logIndex, blockHash, blockNumber, wallet, ep, +p.royal, royalEvidence, canonicalJSON(finality), 'finalized', now);
      this.#event(null, key, 'purchase_finalized', now, { finality });
      return { ...this.#one('SELECT * FROM purchases WHERE entry_key=?', key), royal: p.royal };
    });
  }
  claim({ entryKey, sessionId, wallet, epoch: ep, seedCommitment, rulesVersion, initialCheckpoint }) {
    str(entryKey); str(sessionId); wallet = hex(wallet, 40); ep = epoch(ep);
    seedCommitment = hex(seedCommitment, 64); str(rulesVersion);
    const checkpoint = canonicalJSON(initialCheckpoint);
    return this.#tx(() => {
      const p = this.#one('SELECT * FROM purchases WHERE entry_key=?', entryKey);
      if (!p) fail('PURCHASE_NOT_FOUND');
      if (p.status !== 'finalized') fail('REORGED');
      if (p.wallet !== wallet || p.epoch !== ep) fail('PURCHASE_MISMATCH');
      const old = this.#one('SELECT * FROM sessions WHERE entry_key=?', entryKey);
      if (old) {
        const original = this.#one('SELECT evidence FROM events WHERE session_id=? AND kind=?', old.id, 'claimed');
        if (old.id !== sessionId) fail('ENTRY_USED');
        if (old.seed_commitment !== seedCommitment || old.rules_version !== rulesVersion || JSON.parse(original.evidence).initialCheckpoint !== checkpoint) fail('CLAIM_CONFLICT');
        return this.#view(old);
      }
      if (this.#one('SELECT id FROM sessions WHERE id=?', sessionId)) fail('SESSION_ID_USED');
      const now = this.#now();
      this.#run(`INSERT INTO sessions(id,entry_key,wallet,epoch,royal,seed_commitment,rules_version,state,generation,checkpoint,lease_until,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'active',1,?,?,?,?)`, sessionId, entryKey, wallet, ep, p.royal, seedCommitment, rulesVersion, checkpoint, now + this.#policy.leaseMs, now, now);
      this.#event(sessionId, entryKey, 'claimed', now, { initialCheckpoint: checkpoint });
      return this.#view(this.#session(sessionId));
    });
  }
  /** Inserts a whole batch or nothing. Exact duplicates are harmless, including after termination. */
  appendInputs(id, generation, inputs) {
    int(generation, 1);
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > 256) fail('INVALID_ARGUMENT');
    const batch = inputs.map(i => {
      int(i.seq,1); int(i.tick,1);
      if (!['jump','duck_start','duck_end'].includes(i.action)) fail('INVALID_ARGUMENT');
      return { seq: i.seq, tick: i.tick, action: i.action };
    });
    return this.#tx(() => {
      const s = this.#session(id), now = this.#now();
      let seq = s.last_seq, tick = s.last_input_tick;
      for (const i of batch) {
        const old = this.#one('SELECT * FROM inputs WHERE session_id=? AND seq=?', id, i.seq);
        if (old) { if (old.tick !== i.tick || old.action !== i.action) fail('INPUT_CONFLICT'); continue; }
        this.#live(s, now, generation);
        if (i.seq !== seq + 1 || i.tick < tick || i.tick <= s.ack_tick) fail('INPUT_ORDER');
        this.#run('INSERT INTO inputs VALUES (?,?,?,?)', id, i.seq, i.tick, i.action);
        seq = i.seq; tick = i.tick;
      }
      this.#run('UPDATE sessions SET last_seq=?,last_input_tick=?,updated_at=? WHERE id=?', seq, tick, now, id);
      return { lastSeq: seq, ackSeq: s.ack_seq, ackTick: s.ack_tick };
    });
  }
  checkpoint(id, requestId, { generation, tick, seq, checkpoint }) {
    int(tick); int(seq); int(generation,1); canonicalJSON(checkpoint);
    return this.#op(id, requestId, 'checkpoint', { generation, tick, seq, checkpoint }, (s, now) => {
      this.#live(s, now, generation);
      if (tick < s.ack_tick || seq < s.ack_seq || seq > s.last_seq) fail('ACK_ORDER');
      const applied = seq ? this.#one('SELECT tick FROM inputs WHERE session_id=? AND seq=?', id, seq) : null;
      const next = this.#one('SELECT tick FROM inputs WHERE session_id=? AND seq=?', id, seq + 1);
      if ((applied && applied.tick > tick) || (next && next.tick <= tick)) fail('ACK_ORDER');
      const encoded = canonicalJSON(checkpoint);
      if (tick === s.ack_tick && (seq !== s.ack_seq || encoded !== s.checkpoint)) fail('CHECKPOINT_CONFLICT');
      this.#run('UPDATE sessions SET ack_tick=?,ack_seq=?,checkpoint=?,lease_until=?,updated_at=? WHERE id=?', tick, seq, encoded, now + this.#policy.leaseMs, now, id);
      return this.#view(this.#session(id));
    });
  }
  disconnect(id, requestId, { generation }) {
    int(generation,1);
    return this.#op(id, requestId, 'disconnect', { generation }, (s, now) => {
      if (s.generation !== generation) fail('STALE_GENERATION');
      if (s.state === 'disconnected') return this.#view(s);
      if (s.state !== 'active') fail('NOT_ACTIVE');
      this.#disconnect(s, Math.min(now, s.lease_until), now);
      this.#expire(this.#session(id), now);
      return this.#view(this.#session(id));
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
      if (s.state === 'active' && now >= s.lease_until) { this.#disconnect(s, s.lease_until, now); s = this.#session(id); }
      this.#expire(s, now); s = this.#session(id);
      // Expiry is a committed terminal response, not a rolled-back exception.
      if (s.state === 'expired') return this.#view(s);
      if (s.state !== 'disconnected') fail('NOT_DISCONNECTED');
      if (s.reconnect_used) fail('RECONNECT_USED');
      this.#run("UPDATE sessions SET state='active',generation=generation+1,reconnect_used=1,lease_until=?,updated_at=? WHERE id=?", now + this.#policy.leaseMs, now, id);
      this.#event(id, s.entry_key, 'reconnected', now, { generation: generation + 1 });
      return this.#view(this.#session(id));
    });
  }
  expireDue() {
    return this.#tx(() => {
      const now = this.#now();
      const due = this.#all("SELECT * FROM sessions WHERE (state='active' AND lease_until<=?) OR (state='disconnected' AND grace_deadline<=?)", now, now);
      for (let s of due) {
        if (s.state === 'active') { this.#disconnect(s, s.lease_until, now); s = this.#session(s.id); }
        this.#expire(s, now);
      }
      return due.map(s => this.#view(this.#session(s.id)));
    });
  }
  #replay(s, state, terminal) {
    const p = this.#one('SELECT * FROM purchases WHERE entry_key=?', s.entry_key);
    return {
      domain: 'PEPE_RUN_PAID_REPLAY_V1', chainId: 1, purchaseContract: p.contract,
      entryKey: s.entry_key, blockHash: p.block_hash, blockNumber: p.block_number,
      sessionId: s.id, wallet: s.wallet, epoch: s.epoch, royal: !!s.royal,
      royalEvidence: JSON.parse(p.royal_evidence), seedCommitment: s.seed_commitment,
      rulesVersion: s.rules_version, initialCheckpoint: JSON.parse(this.#one('SELECT evidence FROM events WHERE session_id=? AND kind=?', s.id, 'claimed').evidence).initialCheckpoint,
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
  finish(id, requestId, { generation, distanceMm, reason, evidence }) {
    int(generation,1); int(distanceMm); str(reason,128); canonicalJSON(evidence);
    return this.#op(id, requestId, 'finish', { generation, distanceMm, reason, evidence }, (s, now) => {
      this.#live(s, now, generation);
      if (s.ack_seq !== s.last_seq) fail('UNACKNOWLEDGED_INPUTS');
      this.#terminal(s, 'finished', { distanceMm, reason, evidence }, now);
      return this.#view(this.#session(id));
    });
  }
  recordAttestation(id, { decision, replayDigest, verifierId, signature, evidence }) {
    if (!['accepted','rejected'].includes(decision)) fail('INVALID_ARGUMENT');
    replayDigest = hex(replayDigest,64); str(verifierId); str(signature,16384);
    const encoded = canonicalJSON(evidence);
    return this.#tx(() => {
      const s = this.#session(id);
      if (s.state !== 'finished' || s.replay_digest !== replayDigest) fail('NOT_ATTESTABLE');
      const p = this.#one('SELECT status FROM purchases WHERE entry_key=?', s.entry_key);
      if (p.status !== 'finalized') fail('REORGED');
      const old = this.#one('SELECT * FROM attestations WHERE session_id=?', id);
      if (old) {
        if (old.decision !== decision || old.replay_digest !== replayDigest || old.verifier_id !== verifierId || old.signature !== signature || old.evidence !== encoded) fail('ATTESTATION_CONFLICT');
        return { ...old };
      }
      const now = this.#now();
      this.#run('INSERT INTO attestations VALUES (?,?,?,?,?,?,?)', id, decision, replayDigest, verifierId, signature, encoded, now);
      this.#run('UPDATE sessions SET attestation_status=?,updated_at=? WHERE id=?', decision, now, id);
      this.#event(id, s.entry_key, 'attested', now, { decision, replayDigest, verifierId });
      return { ...this.#one('SELECT * FROM attestations WHERE session_id=?', id) };
    });
  }
  markReorg(entryKey, evidence) {
    str(entryKey); canonicalJSON(evidence);
    return this.#tx(() => {
      const p = this.#one('SELECT * FROM purchases WHERE entry_key=?', entryKey);
      if (!p) fail('PURCHASE_NOT_FOUND');
      if (p.status === 'reorged') return;
      const now = this.#now();
      this.#run("UPDATE purchases SET status='reorged' WHERE entry_key=?", entryKey);
      const s = this.#one('SELECT * FROM sessions WHERE entry_key=?', entryKey);
      if (s) {
        if (['active','disconnected'].includes(s.state)) this.#terminal(s, 'invalidated', { reason: 'purchase_reorg' }, now);
        this.#run("UPDATE sessions SET attestation_status='revoked',updated_at=? WHERE id=?", now, s.id);
      }
      this.#event(s?.id ?? null, entryKey, 'purchase_reorged', now, evidence);
    });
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
  /** Snapshot export. All evidence is retained; there is deliberately no delete API. */
  exportEvidence(id) {
    return this.#tx(() => {
      const s = this.#session(id);
      return {
        session: this.#view(s), purchase: { ...this.#one('SELECT * FROM purchases WHERE entry_key=?', s.entry_key) },
        replayHeader: s.terminal ? this.#replay(s, s.state, JSON.parse(s.terminal)) : null,
        inputs: this.#all('SELECT seq,tick,action FROM inputs WHERE session_id=? ORDER BY seq', id).map(x => ({ ...x })),
        events: this.#all('SELECT * FROM events WHERE session_id=? OR (entry_key=? AND session_id IS NULL) ORDER BY id', id, s.entry_key).map(x => ({ ...x })),
        attestation: this.#one('SELECT * FROM attestations WHERE session_id=?', id) ?? null,
        disputes: this.#all('SELECT * FROM disputes WHERE session_id=? ORDER BY dispute_id', id).map(x => ({ ...x })),
        operations: this.#all('SELECT * FROM operations WHERE session_id=? ORDER BY request_id', id).map(x => ({ ...x })),
      };
    });
  }
  isEligible(id) {
    return !!this.#one(`SELECT s.id FROM sessions s JOIN purchases p ON p.entry_key=s.entry_key
      WHERE s.id=? AND s.state='finished' AND s.attestation_status='accepted' AND p.status='finalized'
      AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.session_id=s.id)`, str(id));
  }
}
