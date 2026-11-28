// Trusted service module. Browser callers receive only the explicit redacted views below.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as E from '../../game/engine.mjs';
import { buildSeedEvidence, verifySeedEvidence, assertRedacted, sessionIdOf, epochWindow,
  keccakText, isHex, CHAIN_ID, SEED_BLOCK_OFFSET, witnessBeforeClientAck, witnessTerminal,
  validate, CLIENT_EVENT_SCHEMA, RULES_HASH, ACTION } from '../protocol/index.mjs';
import { canonicalJSON, SessionStore } from '../store/index.mjs';

export const RUNTIME_VERSION = 'peperun-runtime/2';
export const INIT_CHECKPOINT_KIND = RUNTIME_VERSION;
export const CLIENT_ACTIONS = Object.freeze(['jump_start', 'jump_end', 'duck_start', 'duck_end']);
export const DEFAULT_LIMITS = Object.freeze({ maxCatchUpTicks: 12, checkpointEveryTicks: 30,
  lateWindowTicks: 12, aheadWindowTicks: 6, maxEventsPerMessage: 16, maxMessageBytes: 2048,
  maxEventsPerSecond: 20, idleDisconnectMs: 3000, maxRunTicks: E.MAX_RUN_TICKS,
  maxImpossibleInputs: 8, expirySweepMs: 1000, maxCheckpointsPerLoop: 8 });
export class RuntimeError extends Error {
  constructor(code, message = code) { super(message); this.name = 'RuntimeError'; this.code = code; }
}
const fail = (code, message) => { throw new RuntimeError(code, message); };
const int = (v, min = 0) => { if (!Number.isSafeInteger(v) || v < min) fail('INVALID_ARGUMENT'); return v; };
const uint = v => { if (!/^(0|[1-9][0-9]{0,77})$/.test(String(v)) || BigInt(v) >= 2n ** 256n) fail('INVALID_ARGUMENT'); return String(v); };
const digest = (token, wallet, id, generation) => createHash('sha256').update(`${wallet}:${id}:${generation}:${token}`).digest('hex');
const bit = action => action.startsWith('jump_') ? E.BUTTON_JUMP : E.BUTTON_DUCK;
const apply = (held, action) => action.endsWith('_start') ? held | bit(action) : held & ~bit(action);
const fenced = new Set(['STALE_GENERATION', 'NOT_ACTIVE', 'LEASE_EXPIRED', 'REORGED']);
const anomalies = () => ({ accepted: 0, malformed: 0, oversize: 0, rateLimited: 0, late: 0, early: 0, duplicates: 0, impossible: 0 });

/** One stable UNIX clock shared by the runtime and every store lease/deadline write.
 * Bootstrap initialUnixMs from independent infrastructure time; never rebase it on wall clock steps.
 */
export function createRuntimeClock({ initialUnixMs, wallClock = Date.now, monotonicClock = () => performance.now() }) {
  int(initialUnixMs); const origin = monotonicClock();
  if (!Number.isFinite(origin) || origin < 0) fail('CLOCK_FAULT');
  let high = origin;
  const stores = new WeakSet();
  const monotonic = () => {
    const t = monotonicClock();
    if (!Number.isFinite(t) || t < high) fail('CLOCK_FAULT'); high = t; return t;
  };
  const now = () => Math.floor(initialUnixMs + monotonic() - origin);
  return Object.freeze({ now, monotonic, observedWall: wallClock,
    openStore(path, options) { const store = new SessionStore(path, { ...options, clock: now }); stores.add(store); return store; },
    owns(store) { return stores.has(store); }
  });
}

/** Adapter for the landed AdmissionService and an authenticated finalized-entry index.
 * Finality and readiness transports are real deployment dependencies, with no permissive defaults.
 */
export function createRuntimeAdmission({ admission, finalizedEntries, chain, readiness }) {
  if (typeof admission?.authenticateSession !== 'function' || typeof admission?.openUsedGameSeed !== 'function' ||
    typeof finalizedEntries?.resolve !== 'function' || typeof chain?.finalizedBlock !== 'function' ||
    typeof readiness?.assertAllowed !== 'function') fail('INVALID_ARGUMENT');
  return Object.freeze({
    async authenticate(credential) {
      const session = admission.authenticateSession(credential);
      if (session.chainId !== CHAIN_ID || session.action !== ACTION.GAME_ENTRY || session.sku !== 0 ||
        await readiness.assertAllowed(session) !== true) fail('NOT_ELIGIBLE');
      return session;
    },
    async resolveEntry({ wallet, entryId }) {
      const entry = await finalizedEntries.resolve({ wallet, entryId });
      if (!entry || entry.chainId !== CHAIN_ID || entry.finalized !== true || entry.canonical !== true ||
        entry.wallet !== wallet || String(entry.entryId) !== entryId || entry.rulesHash !== RULES_HASH ||
        typeof entry.royal !== 'boolean' || !isHex(entry.admissionDigest, 32)) fail('NOT_ELIGIBLE');
      const number = BigInt(entry.entryBlock) + BigInt(SEED_BLOCK_OFFSET), block = await chain.finalizedBlock(number);
      if (block?.finalized !== true || BigInt(block.number) !== number || !isHex(block.hash, 32)) fail('SEED_NOT_READY');
      const opened = await admission.openUsedGameSeed({ digest: entry.admissionDigest });
      const a = opened.admission;
      if (a.wallet !== wallet || String(a.nonce) !== String(entry.nonce) || String(a.epoch) !== String(entry.epoch) ||
        a.rulesHash !== RULES_HASH || a.seedCommitment !== entry.seedCommitment ||
        a.action !== ACTION.GAME_ENTRY || a.sku !== 0) fail('ADMISSION_MISMATCH');
      return { ...entry, seedSecret: opened.seedSecret };
    }
  });
}

export class PaidRuntime {
  #store; #db; #adm; #chain; #ver; #witness; #recovery; #storage; #ledger;
  #wall; #observedWall; #timeSource; #mono; #limits; #sessions = new Map(); #seals = new Map(); #locks = new Map(); #queuedOperations = new Map(); #timer; #closed = false; #starting = 0;
  #witnessOK = false; #witnessConflict = false; #clockOK = true; #timeout; #tokenTTL; #grace; #maxSessions;
  metrics = { loops: 0, steppedTicks: 0, maxBacklogTicks: 0, flushTx: 0, checkpointTx: 0,
    faults: 0, timerFaults: 0, lastLoopMs: 0, maxLoopMs: 0, witnessMs: 0, maxWitnessMs: 0 };

  constructor({ store, runtimeDbPath, purchaseContract, admission, chain, verifierAuth, witness,
    recoveryAuthority, storageProtection, timeSource, clock = Date.now, monotonicClock = () => performance.now(),
    limits = {}, witnessTimeoutMs = 2000, tokenTtlMs = 300000, disconnectGraceMs = 15000, maxSessions = 50 }) {
    if (!store || !admission || !chain || !verifierAuth || !isHex(purchaseContract, 20) || BigInt(purchaseContract) === 0n) fail('INVALID_ARGUMENT');
    if (!runtimeDbPath || runtimeDbPath === ':memory:') fail('DURABLE_PATH_REQUIRED');
    this.#store = store; this.#adm = admission; this.#chain = chain; this.#ver = verifierAuth;
    this.#witness = witness; this.#recovery = recoveryAuthority; this.#storage = storageProtection;
    this.#ledger = purchaseContract.toLowerCase(); this.#timeSource = timeSource;
    this.#wall = timeSource?.now ?? clock; this.#mono = timeSource?.monotonic ?? monotonicClock;
    this.#observedWall = timeSource?.observedWall ?? clock;
    this.#timeout = int(witnessTimeoutMs, 1); this.#tokenTTL = int(tokenTtlMs, 1);
    this.#grace = int(disconnectGraceMs, 1); this.#maxSessions = int(maxSessions, 1);
    if (this.#maxSessions > 50 || this.#grace > 120000 || this.#tokenTTL > 3600000 || this.#timeout > 10000) fail('INVALID_ARGUMENT');
    this.#limits = Object.freeze({ ...DEFAULT_LIMITS, ...limits });
    if (this.#limits.maxRunTicks !== E.MAX_RUN_TICKS) fail('RULES_MISMATCH');
    for (const [k, v] of Object.entries(this.#limits)) {
      if (!(k in DEFAULT_LIMITS)) fail('INVALID_ARGUMENT'); int(v, k === 'maxImpossibleInputs' || k === 'lateWindowTicks' || k === 'aheadWindowTicks' ? 0 : 1);
      if ((k === 'idleDisconnectMs' && v > 60000) || (k === 'maxCheckpointsPerLoop' && v > 1024)) fail('INVALID_ARGUMENT');
      if (v > DEFAULT_LIMITS[k] && !['idleDisconnectMs', 'maxCheckpointsPerLoop'].includes(k)) fail('INVALID_ARGUMENT');
    }
    this.#db = new DatabaseSync(runtimeDbPath);
    // Do not migrate experimental v1 plaintext databases or promote their runs to paid evidence.
    if (this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='seeds'").get()) {
      this.#db.close(); fail('LEGACY_RUNTIME_QUARANTINE_REQUIRED');
    }
    this.#db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS runtime_runs (
        session_id TEXT PRIMARY KEY, entry_id TEXT NOT NULL UNIQUE, entry_key TEXT NOT NULL UNIQUE,
        wallet TEXT NOT NULL, epoch TEXT NOT NULL, start_request TEXT NOT NULL,
        seed_hash TEXT NOT NULL, started_ms INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL DEFAULT 0,
        wall_high_ms INTEGER NOT NULL, generation INTEGER NOT NULL,
        token_hash TEXT, token_expiry_ms INTEGER, disconnected_ms INTEGER,
        reconnect_used INTEGER NOT NULL DEFAULT 0, terminal INTEGER NOT NULL DEFAULT 0,
        reconnect_intent INTEGER NOT NULL DEFAULT 0,
        finish_request TEXT, finish_reason TEXT, finish_evidence TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS runtime_events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL, at_ms INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL, details TEXT NOT NULL) STRICT;`);
  }
  get limits() { return this.#limits; }
  get admissionReady() { return this.#witnessOK && !this.#witnessConflict && this.#clockOK && !this.#closed; }
  get activeSessionCount() { return this.#sessions.size; }
  get pendingSealCount() { return this.#seals.size; }
  #now() {
    try {
      const now = int(this.#wall()), observed = this.#observedWall();
      if (!Number.isSafeInteger(observed)) fail('CLOCK_FAULT');
      if (Math.abs(now - observed) > 1000) this.#clockOK = false;
      return now;
    } catch (e) { this.#clockOK = false; throw e; }
  }
  #monotonic() { try { const v = this.#mono(); if (!Number.isFinite(v) || v < 0) fail('CLOCK_FAULT'); return v; } catch (e) { this.#clockOK = false; throw e; } }
  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.#db.exec('COMMIT'); return r; }
    catch (e) { try { this.#db.exec('ROLLBACK'); } catch {} throw e; }
  }
  #row(id) { return this.#db.prepare('SELECT * FROM runtime_runs WHERE session_id=?').get(id); }
  #serial(id, fn) {
    const queued = this.#queuedOperations.get(id) ?? 0;
    if (queued >= 16) return Promise.reject(new RuntimeError('RATE_LIMITED'));
    this.#queuedOperations.set(id, queued + 1);
    const prior = this.#locks.get(id) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(() => { if (this.#closed) fail('CLOSED'); return fn(); });
    this.#locks.set(id, next);
    next.finally(() => {
      const remaining = (this.#queuedOperations.get(id) ?? 1) - 1;
      if (remaining) this.#queuedOperations.set(id, remaining); else this.#queuedOperations.delete(id);
      if (this.#locks.get(id) === next) this.#locks.delete(id); }).catch(() => {});
    return next;
  }
  async #bounded(fn) {
    let timer;
    try { return await Promise.race([Promise.resolve().then(fn), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RuntimeError('WITNESS_UNAVAILABLE')), this.#timeout);
    })]); } finally { clearTimeout(timer); }
  }
  async probeWitness() {
    try {
      if (typeof this.#witness?.health !== 'function' || await this.#bounded(() => this.#witness.health()) !== true) fail('WITNESS_UNAVAILABLE');
      this.#witnessOK = true; return true;
    } catch (e) { this.#witnessOK = false; throw e; }
  }
  async #protected() {
    // Store schema 3 requires the full engine and seed evidence. It MUST run on externally
    // encrypted durable storage (including WAL, backups, swap and crash dumps). No self-attestation default.
    if (!this.#timeSource?.owns(this.#store)) fail('TIME_SOURCE_REQUIRED');
    if (typeof this.#storage?.assertProtected !== 'function' || await this.#storage.assertProtected() !== true) fail('STORAGE_PROTECTION_REQUIRED');
  }
  async #wallet(credential) {
    let a; try { a = await this.#adm.authenticate(credential); } catch { fail('UNAUTHENTICATED'); }
    if (!isHex(a?.wallet, 20)) fail('UNAUTHENTICATED'); return a.wallet.toLowerCase();
  }
  #issue(s) {
    if (s.status !== 'active' || !s.state.alive) fail('SESSION_NOT_LIVE');
    if (this.#target(s) - s.state.tick > 1) fail('RUNTIME_BEHIND');
    if (!this.#clockOK) fail('CLOCK_FAULT');
    const token = randomBytes(32).toString('base64url'), now = this.#effective(s);
    s.tokenHash = digest(token, s.wallet, s.id, s.generation); s.tokenExpiry = now + this.#tokenTTL;
    this.#db.prepare('UPDATE runtime_runs SET token_hash=?,token_expiry_ms=?,generation=? WHERE session_id=?')
      .run(s.tokenHash, Math.ceil(s.tokenExpiry), s.generation, s.id);
    return { sessionId: s.id, token, generation: s.generation, royal: s.state.royal, epoch: s.epoch,
      tickRate: E.TICK_RATE, cutoffAtMs: s.cutoffMs, limits: this.#limits, snapshot: this.#snap(s) };
  }
  #live(id, token) {
    const s = this.#sessions.get(id);
    if (!s) fail('NOT_FOUND');
    const hash = typeof token === 'string' && token.length <= 128 ? digest(token, s.wallet, id, s.generation) : '';
    if (!s.tokenHash || hash.length !== 64 || !timingSafeEqual(Buffer.from(hash), Buffer.from(s.tokenHash))) fail('STALE_GENERATION');
    if (this.#effective(s) >= s.tokenExpiry) fail('TOKEN_EXPIRED');
    if (s.status !== 'active' || !s.state.alive || s.disconnectedMs !== null) fail('SESSION_NOT_LIVE');
    return s;
  }
  #effective(s) {
    const mono = this.#monotonic();
    if (mono < s.lastMono) { this.#clockOK = false; fail('CLOCK_FAULT'); }
    s.lastMono = mono;
    const elapsed = s.elapsedBase + (mono - s.monoBase);
    s.elapsed = Math.max(s.elapsed, elapsed);
    const effective = s.wallBase + (mono - s.monoBase);
    const observed = this.#observedWall();
    if (!Number.isSafeInteger(observed)) { this.#clockOK = false; fail('CLOCK_FAULT'); }
    if (Math.abs(observed - effective) > 1000) this.#clockOK = false;
    s.wallHigh = Math.max(s.wallHigh, effective);
    return s.wallHigh;
  }
  #target(s) {
    this.#effective(s);
    return Math.min(this.#limits.maxRunTicks, Math.floor(Math.min(s.elapsed, s.cutoffMs - s.startedMs) * E.TICK_RATE / 1000));
  }
  #build(row, sess, evidence, { elapsedMs, nowMs }) {
    verifySeedEvidence(evidence);
    if (keccakText(canonicalJSON(evidence)) !== row.seed_hash) fail('SEED_MISMATCH');
    const cp = sess.checkpoint;
    const state = E.deserializeState(canonicalJSON(cp.engine ?? cp));
    const mono = this.#monotonic();
    const s = { id: row.session_id, entryId: row.entry_id, wallet: row.wallet, epoch: row.epoch,
      seedHash: row.seed_hash, seedCommitment: evidence.seedCommitment, seedBlockHash: evidence.seedBlockHash,
      state, held: cp.held ?? 0, generation: sess.generation, status: sess.state,
      startedMs: row.started_ms, elapsed: elapsedMs, elapsedBase: elapsedMs, monoBase: mono, lastMono: mono,
      wallBase: nowMs, wallHigh: Math.max(nowMs, row.wall_high_ms), cutoffMs: epochWindow(Number(row.epoch)).finalCheckpoint * 1000,
      disconnectedMs: row.disconnected_ms, reconnectUsed: !!row.reconnect_used,
      tokenHash: null, tokenExpiry: 0, lastSeenMs: nowMs, rate: [], anomalies: { ...anomalies(), ...cp.anomalies },
      lastSeq: sess.last_seq, lastInputTick: sess.last_input_tick, appliedSeq: sess.ack_seq,
      lastClientTick: cp.lastClientTick ?? 0, ackTick: sess.ack_tick, queue: [], log: new Map(), starts: { 1: -1, 2: -1 } };
    const ex = this.#store.exportEvidence(s.id);
    s.hasStaged = !!ex.witness.staged;
    for (const event of ex.inputs) {
      s.log.set(event.seq, { seq: event.seq, tick: event.tick, action: event.action });
      if (event.seq > sess.ack_seq) s.queue.push(event);
      if (event.action.endsWith('_start')) s.starts[bit(event.action)] = event.tick;
    }
    s.assignedHeld = s.queue.reduce((held, q) => apply(held, q.action), s.held);
    s.lastClientTick = Math.max(s.lastClientTick, sess.last_input_tick);
    this.#sessions.set(s.id, s); return s;
  }

  async start({ credential, entryId, requestId }) {
    const wallet = await this.#wallet(credential), id = uint(entryId), sid = sessionIdOf(id);
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) fail('INVALID_ARGUMENT');
    return this.#serial(sid, async () => {
      const reserve = !this.#sessions.has(sid);
      if (reserve && this.#sessions.size + this.#seals.size + this.#starting >= this.#maxSessions) fail('CAPACITY');
      if (reserve) this.#starting++;
      try {
        await this.#protected();
        this.#now();
        if (!this.#clockOK) fail('CLOCK_FAULT');
        // Every admission checks the actual independent transport, including after an earlier outage.
        await this.probeWitness();
        if (this.#witnessConflict) fail('WITNESS_CONFLICT');
        const prior = this.#row(sid);
        if (prior && (prior.start_request !== requestId || prior.wallet !== wallet)) fail('ENTRY_USED');
        const entry = await this.#adm.resolveEntry({ wallet, entryId: id });
        if (!entry || uint(entry.entryId) !== id || String(entry.wallet).toLowerCase() !== wallet || String(entry.ledger).toLowerCase() !== this.#ledger || typeof entry.royal !== 'boolean') fail('NOT_ELIGIBLE');
        let now = this.#now(); const win = epochWindow(Number(entry.epoch));
        if (now < win.start * 1000 || now >= win.finalCheckpoint * 1000) fail('ENTRY_CLOSED');
        const number = BigInt(entry.entryBlock) + BigInt(SEED_BLOCK_OFFSET);
        const block = await this.#chain.finalizedBlock(number);
        if (block?.finalized !== true || BigInt(block.number) !== number || !isHex(block.hash, 32)) fail('SEED_NOT_READY');
        const evidence = buildSeedEvidence({ chainId: CHAIN_ID, ledger: this.#ledger, entryId: id, wallet,
          nonce: String(entry.nonce), entryBlock: String(entry.entryBlock), seedBlockNumber: String(number),
          seedBlockHash: block.hash, seedCommitment: entry.seedCommitment, seedSecret: entry.seedSecret, finalized: true,
          finality: { tag: 'finalized', blockNumber: String(number), blockHash: block.hash.toLowerCase() } });
        now = this.#now(); // finality I/O must not move the start anchor into the past
        if (!this.#clockOK) fail('CLOCK_FAULT');
        if (now >= win.finalCheckpoint * 1000) fail('ENTRY_CLOSED');
        const hash = keccakText(canonicalJSON(evidence));
        if (prior && prior.seed_hash !== hash) fail('SEED_RESELECTION');
        if (!prior) {
          const inserted = this.#db.prepare(`INSERT OR IGNORE INTO runtime_runs(session_id,entry_id,entry_key,wallet,epoch,start_request,seed_hash,started_ms,wall_high_ms,generation)
          VALUES (?,?,?,?,?,?,?,?,?,1)`).run(sid, id, entry.entryKey, wallet, String(entry.epoch), requestId, hash, now, now);
          if (!inserted.changes) fail('ENTRY_USED'); // another worker won the durable claim race
        }
        const row = this.#row(sid);
        // Always use the exact same initial payload on claim retries.
        const initialCheckpoint = { engine: E.createRun(evidence.seed, entry.royal), held: 0 };
        const sess = this.#store.claim({ entryKey: entry.entryKey, sessionId: sid, wallet, epoch: String(entry.epoch),
          seedCommitment: evidence.seedCommitment, rulesVersion: E.RULES_VERSION, seedEvidence: evidence, initialCheckpoint });
        let s = this.#sessions.get(sid);
        if (!s) {
          if (prior || sess.generation !== 1 || sess.ack_tick !== 0) fail('RECOVERY_REQUIRED');
          s = this.#build(row, sess, evidence, { elapsedMs: this.#now() - row.started_ms, nowMs: this.#now() });
        }
        if (s.status !== 'active' || s.disconnectedMs !== null) fail('SESSION_NOT_LIVE');
        return this.#issue(s); // retry rotates, never stores a recoverable bearer
      } finally { if (reserve) this.#starting--; }
    });
  }

  async #witnessInputs(s, events, staged = false) {
    const t0 = performance.now(); let liveAttempt = true;
    try {
      const progress = this.#store.inputProgress(s.id);
      if (!staged) this.#store.stageInputs(s.id, s.generation, events);
      s.hasStaged = true;
      const response = await this.#bounded(() => witnessBeforeClientAck({ header: progress.header, cursor: progress.cursor,
        events, witness: this.#witness, commit: record => {
          // A timed-out remote operation may still complete. It must not mutate local state
          // after releasing the session's serialization lock; the next attempt reconciles it.
          if (!liveAttempt || this.#closed) fail('WITNESS_UNAVAILABLE');
          return this.#store.commitInputs(s.id, s.generation, record);
        } }));
      s.hasStaged = false;
      this.metrics.flushTx++;
      const ms = performance.now() - t0; this.metrics.witnessMs = ms; this.metrics.maxWitnessMs = Math.max(ms, this.metrics.maxWitnessMs);
      for (const ev of events) { s.log.set(ev.seq, ev); s.queue.push(ev); if (ev.action.endsWith('_start')) s.starts[bit(ev.action)] = ev.tick; }
      s.lastSeq = response.cursor.seq; s.lastInputTick = response.cursor.tick;
      s.assignedHeld = s.queue.reduce((held, q) => apply(held, q.action), s.held);
      // A successful retry of the exact conflicting request reconciles that session.
      s.witnessConflict = false;
      this.#witnessConflict = [...this.#sessions.values(), ...this.#seals.values()].some(x => x.witnessConflict);
      return response.acks;
    } catch (e) {
      this.#witnessOK = false;
      if (e?.code === 'WITNESS_CONFLICT') { s.witnessConflict = true; this.#witnessConflict = true; }
      this.#fault(s, e); throw e;
    } finally { liveAttempt = false; }
  }
  input(id, token, message) {
    // Bound raw transport buffers before retaining a request in a session queue.
    if ((typeof message === 'string' && Buffer.byteLength(message) > this.#limits.maxMessageBytes) ||
      (Array.isArray(message) && message.length > this.#limits.maxEventsPerMessage)) return Promise.reject(new RuntimeError('PAYLOAD_TOO_LARGE'));
    return this.#serial(id, async () => {
      const s = this.#live(id, token), L = this.#limits;
      const now = this.#effective(s); s.lastSeenMs = now;
      if (!this.#clockOK) fail('CLOCK_FAULT');
      if (!this.#witnessOK) fail('WITNESS_UNAVAILABLE');
      // Reconcile an ambiguous witness/local commit before admitting any new controls.
      await this.#reconcile(s);
      if (this.#target(s) - s.state.tick > 1) fail('RUNTIME_BEHIND');
      if (now >= s.cutoffMs) fail('DEADLINE_PASSED');
      let events;
      try {
        const raw = typeof message === 'string' ? message : JSON.stringify(message);
        if (typeof raw !== 'string' || Buffer.byteLength(raw) > L.maxMessageBytes) { s.anomalies.oversize++; fail('PAYLOAD_TOO_LARGE'); }
        events = JSON.parse(raw);
      } catch (e) { if (e instanceof RuntimeError) throw e; s.anomalies.malformed++; fail('INVALID_ARGUMENT'); }
      if (!Array.isArray(events) || !events.length || events.length > L.maxEventsPerMessage) fail('PAYLOAD_TOO_LARGE');
      let seq = s.lastSeq, lastTick = s.lastInputTick, held = s.assignedHeld, lastClientTick = s.lastClientTick;
      const starts = { ...s.starts }, assigned = [], replies = [];
      const rate = s.rate.filter(t => now - t < 1000);
      for (const ev of events) {
        try { validate(CLIENT_EVENT_SCHEMA, ev); } catch { s.anomalies.malformed++; fail('INVALID_ARGUMENT'); }
        if (ev.seq <= seq) {
          const old = s.log.get(ev.seq);
          // Client tick is advisory; exact action/sequence retries return the original assignment.
          if (old && old.action === ev.action) { replies.push({ seq: old.seq, tick: old.tick, duplicate: true }); s.anomalies.duplicates++; continue; }
          fail('INPUT_CONFLICT');
        }
        if (ev.seq !== seq + 1) fail('INPUT_ORDER');
        if (ev.clientTick < s.state.tick - L.lateWindowTicks || ev.clientTick < lastClientTick) { s.anomalies.late++; fail('INPUT_LATE'); }
        if (ev.clientTick > s.state.tick + L.aheadWindowTicks) { s.anomalies.early++; fail('INPUT_TOO_EARLY'); }
        let tick = Math.max(1, ev.clientTick, s.state.tick, lastTick);
        const b = bit(ev.action), start = ev.action.endsWith('_start');
        if (!!(held & b) === start) { s.anomalies.impossible++; fail('INPUT_STATE'); }
        if (!start && starts[b] === tick) tick++;
        // SR-02: the one-tick press/release separation may never ratchet a batch (or a
        // sequence of messages) past the view-ahead window into pre-scheduled future input.
        if (tick > s.state.tick + L.aheadWindowTicks + 1) { s.anomalies.early++; fail('INPUT_TOO_EARLY'); }
        if (tick >= L.maxRunTicks) fail('DEADLINE_PASSED');
        if (start) starts[b] = tick;
        held = apply(held, ev.action);
        const event = { seq: ev.seq, tick, action: ev.action }; assigned.push(event); replies.push(event);
        seq = ev.seq; lastTick = tick; lastClientTick = ev.clientTick;
      }
      if (rate.length + assigned.length > L.maxEventsPerSecond) { s.anomalies.rateLimited++; fail('RATE_LIMITED'); }
      if (assigned.length) {
        await this.#witnessInputs(s, assigned);
        s.starts = starts; s.lastClientTick = lastClientTick; // never from a trailing, unchecked duplicate
        s.rate = [...rate, ...assigned.map(() => now)]; s.anomalies.accepted += assigned.length;
      }
      return replies.map(({ seq, tick, duplicate }) => duplicate ? { seq, tick, duplicate } : { seq, tick });
    });
  }
  async #reconcile(s) {
    if (!s.hasStaged) return;
    const progress = this.#store.inputProgress(s.id);
    if (progress.staged) await this.#witnessInputs(s, progress.staged.events, true);
    else {
      // SQLite may have committed before its adapter threw/lost the response. Reconcile
      // the durable committed prefix, rather than treating that ambiguous write as lost.
      if (progress.cursor.seq > s.lastSeq) {
        const ex = this.#store.exportEvidence(s.id);
        for (const event of ex.inputs.filter(e => e.seq > s.lastSeq)) {
          s.log.set(event.seq, event); s.queue.push(event);
          if (event.action.endsWith('_start')) s.starts[bit(event.action)] = event.tick;
        }
        s.lastSeq = progress.cursor.seq; s.lastInputTick = progress.cursor.tick;
        s.lastClientTick = Math.max(s.lastClientTick, progress.cursor.tick);
        s.assignedHeld = s.queue.reduce((held, q) => apply(held, q.action), s.held);
      }
      s.hasStaged = false;
    }
  }
  #cp(s) { return { engine: s.state, held: s.held, anomalies: s.anomalies, lastClientTick: s.lastClientTick ?? 0 }; }
  #persistTime(s) {
    this.#db.prepare('UPDATE runtime_runs SET elapsed_ms=max(elapsed_ms,?),wall_high_ms=max(wall_high_ms,?) WHERE session_id=?')
      .run(Math.floor(s.elapsed), Math.ceil(s.wallHigh), s.id);
  }
  #checkpoint(s) {
    if (s.state.tick === s.ackTick) return;
    this.#store.checkpoint(s.id, `cp:${s.generation}:${s.state.tick}`, { generation: s.generation,
      tick: s.state.tick, seq: s.appliedSeq, checkpoint: this.#cp(s) });
    s.ackTick = s.state.tick; this.#persistTime(s); this.metrics.checkpointTx++;
  }
  #step(s) {
    const target = this.#target(s); let n = 0;
    while (s.state.alive && s.state.tick < target && n < this.#limits.maxCatchUpTicks) {
      while (s.queue.length && s.queue[0].tick <= s.state.tick) {
        const event = s.queue.shift(); s.held = apply(s.held, event.action); s.appliedSeq = event.seq;
      }
      s.state = E.stepRun(s.state, s.held); n++;
    }
    this.metrics.steppedTicks += n;
    this.metrics.maxBacklogTicks = Math.max(this.metrics.maxBacklogTicks, target - s.state.tick);
    return { n, target };
  }
  async #advance(s, checkpointBudget) {
    const journal = this.#row(s.id);
    if (journal.finish_request && s.status !== 'sealing') { await this.#prepareFromJournal(s, journal); return; }
    if (s.status === 'sealing') { await this.#seal(s); return; }
    if (s.status !== 'active') return;
    const persisted = this.#store.getSession(s.id);
    if (persisted.generation !== s.generation) fail('STALE_GENERATION');
    if (persisted.state !== 'active') fail('NOT_ACTIVE');
    await this.#reconcile(s);
    const { target } = this.#step(s), now = this.#effective(s);
    // Do not truncate the earned replay merely because a bounded catch-up loop reached cutoff.
    if (s.disconnectedMs !== null && now >= s.disconnectedMs + this.#grace) this.#expireTransport(s);
    else if (!s.state.alive) await this.#finalize(s, 'death');
    else if (s.state.tick >= target && now >= s.cutoffMs) await this.#finalize(s, 'cutoff');
    else if (s.state.tick >= this.#limits.maxRunTicks) await this.#finalize(s, 'max_ticks');
    else {
      if (s.disconnectedMs === null && now - s.lastSeenMs >= this.#limits.idleDisconnectMs) this.#disconnect(s, 'idle');
      if (s.state.tick - s.ackTick >= this.#limits.checkpointEveryTicks && (!checkpointBudget || checkpointBudget.left > 0)) {
        this.#checkpoint(s); if (checkpointBudget) checkpointBudget.left--;
      }
    }
  }
  #fault(s, e) {
    this.metrics.faults++; if (e?.code === 'CLOCK_FAULT') this.#clockOK = false; if (s) s.lastFault = String(e?.code ?? e?.message ?? 'INTERNAL').slice(0, 160);
    if (fenced.has(e?.code) && s) { s.status = 'fenced'; this.#sessions.delete(s.id); }
  }
  async tickAll() {
    const t0 = performance.now();
    const budget = { left: this.#limits.maxCheckpointsPerLoop };
    const sealJobs = [...this.#seals];
    const ordered = [...this.#sessions.values()].sort((a, b) => a.ackTick - b.ackTick).map(s => s.id);
    for (const id of ordered) {
      try { await this.#serial(id, async () => { const s = this.#sessions.get(id); if (s) await this.#advance(s, budget); }); }
      catch (e) { this.#fault(this.#sessions.get(id), e); }
    }
    for (const [id, job] of sealJobs) {
      if (this.#seals.get(id) !== job) continue;
      try { await this.#serial(id, () => this.#seal(job)); } catch (e) { this.#fault(job, e); }
    }
    try { this.sweep(); } catch (e) { this.#fault(null, e); }
    const ms = performance.now() - t0; this.metrics.loops++; this.metrics.lastLoopMs = ms;
    this.metrics.maxLoopMs = Math.max(this.metrics.maxLoopMs, ms);
    return { ms, maxBacklog: this.metrics.maxBacklogTicks, stepped: this.metrics.steppedTicks };
  }
  run(intervalMs = 1000 / E.TICK_RATE) {
    if (this.#timer) fail('ALREADY_RUNNING');
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) fail('INVALID_ARGUMENT');
    let busy = false;
    this.#timer = setInterval(() => {
      if (busy || this.#closed) return; busy = true;
      Promise.resolve().then(() => this.tickAll()).catch(e => { this.metrics.timerFaults++; this.#fault(null, e); }).finally(() => { busy = false; });
    }, intervalMs);
    return () => { clearInterval(this.#timer); this.#timer = null; };
  }
  async close() {
    clearInterval(this.#timer); this.#timer = null;
    this.#closed = true;
    await Promise.allSettled([...this.#locks.values()]); this.#sessions.clear(); this.#seals.clear(); this.#db.close();
  }
  #disconnect(s, why) {
    const now = this.#effective(s); this.#checkpoint(s);
    if (s.reconnectUsed) { this.#expireTransport(s); return { status: 'disconnected', expired: true }; }
    this.#tx(() => {
      this.#db.prepare('UPDATE runtime_runs SET disconnected_ms=?,token_hash=NULL,token_expiry_ms=NULL WHERE session_id=?').run(Math.ceil(now), s.id);
      this.#event(s, 'transport_disconnected', { reason: why });
      this.#persistTime(s);
    });
    s.disconnectedMs = now; s.tokenHash = null;
    s.anomalies.disconnects = (s.anomalies.disconnects ?? 0) + 1;
    s.anomalies.lastDisconnectReason = why;
    return { status: 'disconnected', graceDeadlineMs: now + this.#grace };
  }
  #expireTransport(s) {
    this.#checkpoint(s);
    // No finished-run promotion: the store's expiry path retains the checkpoint and cannot attest it.
    this.#event(s, 'transport_expired');
    const expired = this.#store.disconnect(s.id, `expire:${s.generation}`, { generation: s.generation });
    if (expired.state === 'expired') this.#db.prepare('UPDATE runtime_runs SET terminal=1 WHERE session_id=?').run(s.id);
    this.#db.prepare('UPDATE runtime_runs SET token_hash=NULL,token_expiry_ms=NULL WHERE session_id=?').run(s.id);
    s.status = 'disconnected'; s.tokenHash = null; this.#sessions.delete(s.id);
  }
  disconnect(id, token) { return this.#serial(id, async () => { const s = this.#live(id, token); await this.#advance(s); if (s.status !== 'active') return this.result(id); return this.#disconnect(s, 'client'); }); }
  async reconnect({ sessionId: id, credential }) {
    const wallet = await this.#wallet(credential);
    return this.#serial(id, async () => {
      await this.#protected();
      const row = this.#row(id); if (!row) fail('NOT_FOUND'); if (row.wallet !== wallet) fail('UNAUTHENTICATED');
      const s = this.#sessions.get(id); if (!s) fail('RECOVERY_REQUIRED');
      if (s.disconnectedMs === null || s.status !== 'active') fail('SESSION_NOT_LIVE');
      await this.#advance(s);
      if (!this.#sessions.has(id) || s.status !== 'active') return { status: this.result(id).state, result: this.result(id) };
      if (s.state.tick < this.#target(s) && s.state.alive) fail('RUNTIME_BEHIND');
      this.#checkpoint(s);
      this.#db.prepare('UPDATE runtime_runs SET reconnect_intent=1 WHERE session_id=?').run(id);
      this.#event(s, 'player_reconnect_intent');
      this.#store.disconnect(id, `player-dc:${s.generation}`, { generation: s.generation });
      const r = this.#store.reconnect(id, `player-rc:${s.generation}`, { wallet, generation: s.generation });
      if (r.state !== 'active') { this.#sessions.delete(id); return this.result(id); }
      s.generation = r.generation; s.disconnectedMs = null; s.reconnectUsed = true; s.lastSeenMs = this.#effective(s);
      this.#db.prepare('UPDATE runtime_runs SET disconnected_ms=NULL,reconnect_intent=0,reconnect_used=1,generation=? WHERE session_id=?').run(s.generation, id);
      this.#event(s, 'player_reconnected');
      return this.#issue(s);
    });
  }
  async refresh({ sessionId: id, credential }) {
    const wallet = await this.#wallet(credential);
    return this.#serial(id, () => {
      const s = this.#sessions.get(id); if (!s || s.wallet !== wallet) fail('UNAUTHENTICATED');
      if (s.status !== 'active' || s.disconnectedMs !== null) fail('SESSION_NOT_LIVE'); return this.#issue(s);
    });
  }
  snapshot(id, token) { const s = this.#live(id, token); if (this.#target(s) - s.state.tick > 1) fail('RUNTIME_BEHIND'); s.lastSeenMs = this.#effective(s); return this.#snap(s); }
  #snap(s) {
    const st = s.state;
    const snap = { sessionId: s.id, seedCommitment: s.seedCommitment, seedBlockHash: s.seedBlockHash,
      generation: s.generation, status: s.disconnectedMs !== null ? 'disconnected' : s.status,
      tick: st.tick, distanceMm: st.distanceMm, distanceM: Math.floor(st.distanceMm / 1000), speedMmPerSec: st.speedMmPerSec,
      heightPx: st.heightPx, ducking: st.ducking, alive: st.alive, royal: st.royal, livesLeft: st.livesLeft,
      royalUsed: st.savedAtTick >= 0, held: s.held, lastSeq: s.lastSeq, cutoffAtMs: s.cutoffMs,
      obstacles: st.obstacles.filter(o => o.xMm < E.VIEW_AHEAD_MM && o.xMm + o.widthPx * E.MM_PER_PX > 0)
        .map(({ id, kind, xMm, xPx, widthPx, bottomPx, heightPx }) => ({ id, kind, xMm, xPx, widthPx, bottomPx, heightPx })) };
    assertRedacted(snap); return snap;
  }
  async #finalize(s, reason) {
    this.#checkpoint(s); this.#persistTime(s);
    const now = this.#effective(s), win = epochWindow(Number(s.epoch));
    const evidence = { runtimeVersion: RUNTIME_VERSION, finalTick: s.state.tick,
      stateHash: keccakText(E.serializeState(s.state)), seedEvidenceHash: s.seedHash, anomalies: s.anomalies,
      elapsedMs: Math.floor(s.elapsed), completedAtMs: Math.ceil(now), cutoffAtMs: s.cutoffMs,
      remainingRelayMs: Math.floor(win.scoreReceiptDeadline * 1000 - now), clockHealthy: this.#clockOK,
      timingQualified: this.#clockOK && now <= s.cutoffMs && now < win.scoreReceiptDeadline * 1000,
      disconnectedAtMs: s.disconnectedMs, transportHistory: this.#history(s.id) };
    const request = `finish:${s.generation}:${s.state.tick}:${reason}`;
    // Persist the exact operation before a separate store DB can freeze it; recovery retries it byte for byte.
    this.#db.prepare('UPDATE runtime_runs SET finish_request=?,finish_reason=?,finish_evidence=? WHERE session_id=?')
      .run(request, reason, canonicalJSON(evidence), s.id);
    await this.#prepareFromJournal(s, this.#row(s.id));
  }
  async #prepareFromJournal(s, row) {
    const evidence = JSON.parse(row.finish_evidence);
    if (!evidence.timingQualified) this.#store.openDispute(s.id, 'runtime-timing', { reason: 'unqualified_timing', evidence });
    const manifest = this.#store.finish(s.id, row.finish_request, { generation: s.generation,
      reason: row.finish_reason, evidence });
    await this.#queueSeal(s, manifest);
  }
  async #queueSeal(s, manifest) {
    s.status = 'sealing'; s.tokenHash = null;
    this.#sessions.delete(s.id);
    // Retry jobs contain only immutable manifest and timing metadata: no engine, seed,
    // held controls, input log, wallet bearer or course state survives terminal eviction.
    const job = Object.fromEntries(['id', 'generation', 'epoch', 'elapsed', 'elapsedBase', 'monoBase',
      'lastMono', 'wallBase', 'wallHigh', 'startedMs'].map(k => [k, s[k]]));
    job.manifest = manifest; job.status = 'sealing';
    this.#seals.set(job.id, job); await this.#seal(job);
  }
  async #seal(s) {
    let liveAttempt = true;
    try {
      const t0 = performance.now();
      await this.#bounded(() => witnessTerminal({ ...s.manifest, witness: this.#witness,
        commit: record => { if (!liveAttempt || this.#closed) fail('WITNESS_UNAVAILABLE'); return this.#store.commitTerminal(s.id, s.generation, record); } }));
      const ackAt = this.#effective(s), win = epochWindow(Number(s.epoch));
      if (ackAt >= win.scoreReceiptDeadline * 1000 || !this.#clockOK) this.#store.openDispute(s.id, 'runtime-relay', {
        reason: 'late_or_untrusted_seal', ackAtMs: Math.ceil(ackAt), sealDurationMs: Math.ceil(performance.now() - t0) });
      this.#event(s, 'terminal_sealed', { ackAtMs: Math.ceil(ackAt), sealDurationMs: Math.ceil(performance.now() - t0), remainingRelayMs: Math.floor(win.scoreReceiptDeadline * 1000 - ackAt) });
      this.#db.prepare('UPDATE runtime_runs SET terminal=1,token_hash=NULL,token_expiry_ms=NULL WHERE session_id=?').run(s.id);
      this.#sessions.delete(s.id); this.#seals.delete(s.id);
      this.#witnessConflict = [...this.#sessions.values(), ...this.#seals.values()].some(x => x.witnessConflict);
    } catch (e) {
      this.#witnessOK = false;
      if (e?.code === 'WITNESS_CONFLICT') { s.witnessConflict = true; this.#witnessConflict = true; }
      if (fenced.has(e?.code)) this.#seals.delete(s.id);
      throw e;
    } finally { liveAttempt = false; }
  }
  finish(id, token) { return this.#serial(id, async () => {
    const s = this.#live(id, token); await this.#advance(s);
    if (this.#sessions.has(id) && s.status === 'active') {
      if (s.state.tick < this.#target(s)) fail('RUNTIME_BEHIND'); await this.#finalize(s, 'forfeit');
    }
    return this.result(id);
  }); }
  result(id) {
    const sess = this.#store.getSession(id), cp = sess.checkpoint.engine ?? sess.checkpoint;
    return { state: sess.state, reason: sess.terminal?.reason, distanceMm: cp.distanceMm,
      distanceM: Math.floor(cp.distanceMm / 1000), royalUsed: cp.savedAtTick >= 0, replayDigest: sess.replay_digest };
  }
  sweep() {
    const expired = this.#store.expireDue();
    for (const sess of expired) {
      if (['expired', 'invalidated', 'finished'].includes(sess.state)) {
        this.#db.prepare('UPDATE runtime_runs SET terminal=1,token_hash=NULL,token_expiry_ms=NULL WHERE session_id=?').run(sess.id);
        this.#sessions.delete(sess.id);
      }
    }
    return expired.length;
  }
  async #verifier(credential) {
    let v; try { v = await this.#ver.authenticate(credential); } catch { fail('UNAUTHENTICATED'); }
    if (!v?.verifierId) fail('UNAUTHENTICATED'); return v;
  }
  async terminalIndex(credential, page = {}) {
    await this.#verifier(credential); return this.#store.listTerminalRuns(page);
  }
  async revealForVerifier(id, credential) {
    const v = await this.#verifier(credential), sess = this.#store.getSession(id);
    if (['active', 'disconnected'].includes(sess.state)) fail('SESSION_NOT_LIVE');
    const evidence = this.#store.exportEvidence(id);
    if (sess.state === 'finished' && !evidence.witness?.terminalReceipt) fail('TERMINAL_UNSEALED');
    const seedEvidence = this.#seedOf(evidence);
    verifySeedEvidence(seedEvidence);
    return { verifierId: v.verifierId, seedEvidence, seedEvidenceHash: keccakText(canonicalJSON(seedEvidence)), evidence, runtimeEvents: this.#history(id) };
  }

  #seedOf(ex) {
    const seed = ex.replayHeader?.seedEvidence ?? JSON.parse(ex.events.find(e => e.kind === 'claimed')?.evidence ?? '{}').seedEvidence;
    verifySeedEvidence(seed); return seed;
  }
  #event(s, kind, details = {}) {
    this.#db.prepare('INSERT INTO runtime_events(session_id,generation,kind,at_ms,elapsed_ms,details) VALUES (?,?,?,?,?,?)')
      .run(s.id, s.generation, kind, Math.ceil(this.#effective(s)), Math.floor(s.elapsed), canonicalJSON(details));
  }
  #history(id) {
    return this.#db.prepare('SELECT generation,kind,at_ms,elapsed_ms,details FROM runtime_events WHERE session_id=? ORDER BY id').all(id)
      .map(e => ({ ...e, details: JSON.parse(e.details) }));
  }
  async recover() {
    await this.#protected();
    if (typeof this.#recovery?.authorize !== 'function') fail('RECOVERY_AUTHORITY_REQUIRED');
    const out = [];
    for (const row of this.#db.prepare('SELECT * FROM runtime_runs WHERE terminal=0').all()) {
      await this.#serial(row.session_id, async () => {
        let sess = this.#store.getSession(row.session_id);
        const time = await this.#recovery.authorize({ session: sess, run: { ...row } });
        // Independent infrastructure monotonic elapsed/time, never Date.now() minus a local timestamp.
        if (!time || !Number.isSafeInteger(time.elapsedMs) || time.elapsedMs < row.elapsed_ms ||
          !Number.isSafeInteger(time.nowMs) || Math.abs(time.nowMs - this.#now()) > 1000 || time.nowMs < row.wall_high_ms || Math.abs(time.nowMs - row.started_ms - time.elapsedMs) > 1000 || time.elapsedMs < Math.floor(sess.ack_tick * 1000 / E.TICK_RATE)) fail('RECOVERY_TIME_INVALID');
        if (sess.state === 'active') {
          this.#store.recover(sess.id, `infra:${sess.generation}`, { generation: sess.generation });
          sess = this.#store.getSession(sess.id);
        } else if (sess.state === 'disconnected') {
          // A worker may have died between the two player reconnect operations. Only that
          // already-authenticated, durably journaled reconnect may complete here.
          if (!row.reconnect_intent || row.disconnected_ms === null || time.nowMs >= row.disconnected_ms + this.#grace || row.reconnect_used) {
            out.push({ sessionId: sess.id, status: sess.state }); return;
          }
          this.#store.reconnect(sess.id, `player-rc:${sess.generation}`, { wallet: row.wallet, generation: sess.generation });
          sess = this.#store.getSession(sess.id);
        }
        if (!['active', 'finished'].includes(sess.state)) {
          this.#db.prepare('UPDATE runtime_runs SET terminal=1,token_hash=NULL WHERE session_id=?').run(sess.id);
          out.push({ sessionId: sess.id, status: sess.state }); return;
        }
        const ex = this.#store.exportEvidence(sess.id), evidence = this.#seedOf(ex);
        const s = this.#build(row, sess, evidence, time);
        s.reconnectUsed = !!sess.reconnect_used || row.reconnect_used === 1;
        if (row.reconnect_intent && sess.reconnect_used) {
          s.disconnectedMs = null;
          this.#db.prepare('UPDATE runtime_runs SET disconnected_ms=NULL,reconnect_intent=0,reconnect_used=1 WHERE session_id=?').run(sess.id);
        }
        this.#event(s, 'infrastructure_recovered', { generation: sess.generation });
        // Infrastructure recovery does not consume a player reconnect, grant a Royal life,
        // reset the simulation anchor, or re-enable any pre-crash bearer.
        this.#db.prepare('UPDATE runtime_runs SET generation=?,token_hash=NULL,token_expiry_ms=NULL,reconnect_used=? WHERE session_id=?')
          .run(sess.generation, +s.reconnectUsed, sess.id);
        if (sess.state === 'finished') {
          if (!row.finish_request) fail('CORRUPT_RUNTIME_JOURNAL');
          const manifest = this.#store.finish(sess.id, row.finish_request, { generation: sess.generation,
            reason: row.finish_reason, evidence: JSON.parse(row.finish_evidence) });
          await this.#queueSeal(s, manifest);
        } else {
          await this.#reconcile(s);
          await this.#advance(s);
        }
        out.push({ sessionId: sess.id, status: s.status, tick: s.state.tick, livesLeft: s.state.livesLeft });
      });
    }
    this.sweep(); return out;
  }
  /** Private operator diagnostics only. Never attach this method to a public route. */
  inspect(id) { const s = this.#sessions.get(id); return s && { state: structuredClone(s.state), held: s.held,
    generation: s.generation, status: s.status, disconnectedMs: s.disconnectedMs,
    anomalies: { ...s.anomalies }, queued: s.queue.length, ackTick: s.ackTick, lastFault: s.lastFault }; }
}
