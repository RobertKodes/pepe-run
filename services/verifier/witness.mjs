// Independent live witness. It is operated by the replay verifier, not by the runtime: the runtime sends
// every ordered input batch here and may ACK its client only after this service has durably stored it.
// The witness keeps its OWN arrival clock and refuses streams that run ahead of real time (accelerated),
// arrive later than the live window (backdated) or fork the hash chain. It never holds a signing key.
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, fail, initialInputCursor, advanceInputChain, terminalInputRoot, validateWitnessHeader, TICK_MS } from './util.mjs';
import { MAX_RUN_TICKS } from '../../game/replay-codec.mjs';

export const WITNESS_VERSION = 'peperun-witness/1';
export const DEFAULT_TIMING = Object.freeze({
  aheadToleranceMs: 350,          // runtime accepts clientTick <= tick+6 (100 ms) plus transport jitter
  lateToleranceMs: 2500,          // runtime late window 12 ticks (200 ms) plus its 2000 ms witness timeout
  maxUnanchoredLeadTicks: 3600,   // first input without open(): at most 60 s after an unobserved start
  maxEventsPerSecond: 20,         // runtime client limit
  burstEvents: 32,
});

const SCHEMA = `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS witness_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS witness_sessions(id TEXT PRIMARY KEY, header TEXT NOT NULL, anchor_kind TEXT NOT NULL,
  anchor_ms INTEGER NOT NULL, anchor_tick INTEGER NOT NULL, seq INTEGER NOT NULL, tick INTEGER NOT NULL, root TEXT NOT NULL,
  first_ms INTEGER, last_ms INTEGER, terminal TEXT, terminal_root TEXT, seal_ms INTEGER, rejected TEXT);
CREATE TABLE IF NOT EXISTS witness_appends(id TEXT NOT NULL REFERENCES witness_sessions(id), to_seq INTEGER NOT NULL,
  request TEXT NOT NULL, ack TEXT NOT NULL, arrival_ms INTEGER NOT NULL, PRIMARY KEY(id, to_seq));
CREATE TABLE IF NOT EXISTS witness_events(id TEXT NOT NULL REFERENCES witness_sessions(id), seq INTEGER NOT NULL,
  tick INTEGER NOT NULL, action TEXT NOT NULL, arrival_ms INTEGER NOT NULL, PRIMARY KEY(id, seq));`;

export class LiveWitness {
  #db; #clock; #timing;
  constructor(path, { clock = Date.now, timing = {} } = {}) {
    if (typeof path !== 'string' || !path || path === ':memory:') fail('DURABLE_WITNESS_REQUIRED');
    this.#db = new DatabaseSync(path);
    this.#db.exec(SCHEMA);
    this.#db.prepare('INSERT OR IGNORE INTO witness_meta VALUES (?,?)').run('version', WITNESS_VERSION);
    this.#clock = clock; this.#timing = Object.freeze({ ...DEFAULT_TIMING, ...timing });
  }
  get timing() { return this.#timing; }
  close() { this.#db.close(); }
  #now() { const t = this.#clock(); if (!Number.isSafeInteger(t) || t <= 0) fail('WITNESS_CLOCK'); return t; }
  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.#db.exec('COMMIT'); return r; } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }
  #row(id) { return this.#db.prepare('SELECT * FROM witness_sessions WHERE id=?').get(id); }
  async health() { this.#db.prepare('SELECT 1').get(); return true; }

  /** Optional strong anchor: the runtime calls this when the run starts (tick 0 at this arrival time). */
  async open({ header }) {
    validateWitnessHeader(header);
    const now = this.#now(), h = canonicalJSON(header);
    return this.#tx(() => {
      const old = this.#row(header.sessionId);
      if (old) { if (old.header !== h) fail('WITNESS_CONFLICT'); return { sessionId: header.sessionId, anchorMs: old.anchor_ms, anchorKind: old.anchor_kind }; }
      const c = initialInputCursor(header);
      this.#db.prepare('INSERT INTO witness_sessions(id,header,anchor_kind,anchor_ms,anchor_tick,seq,tick,root) VALUES (?,?,?,?,?,?,?,?)')
        .run(header.sessionId, h, 'open', now, 0, 0, 0, c.root);
      return { sessionId: header.sessionId, anchorMs: now, anchorKind: 'open' };
    });
  }

  /** witness.append(request) of backend/protocol/witness.mjs. Returns only after a FULL-synchronous commit. */
  async append(request) {
    const { header, previousRoot, previousSeq, events, seq, tick, root } = request ?? {};
    validateWitnessHeader(header);
    const now = this.#now(), h = canonicalJSON(header), id = header.sessionId, req = canonicalJSON(request, 8192);
    return this.#tx(() => {
      let s = this.#row(id);
      if (s && s.header !== h) fail('WITNESS_CONFLICT');
      if (s && seq <= s.seq) { // exact retry only
        const old = this.#db.prepare('SELECT * FROM witness_appends WHERE id=? AND to_seq=?').get(id, seq);
        if (!old || old.request !== req) fail('WITNESS_CONFLICT');
        return JSON.parse(old.ack);
      }
      if (s?.terminal_root) fail('WITNESS_SEALED');
      const cursor = s ? { seq: s.seq, tick: s.tick, root: s.root } : initialInputCursor(header);
      if (previousRoot !== cursor.root || previousSeq !== cursor.seq) fail('WITNESS_CONFLICT');
      const next = advanceInputChain(cursor, events);
      if (next.seq !== seq || next.tick !== tick || next.root !== root) fail('WITNESS_CONFLICT');
      if (!s) {
        const lead = events[0].tick;
        if (lead > this.#timing.maxUnanchoredLeadTicks) fail('WITNESS_TIMING', 'first input too far from an unobserved start');
        this.#db.prepare('INSERT INTO witness_sessions(id,header,anchor_kind,anchor_ms,anchor_tick,seq,tick,root) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, h, 'first-input', now, lead, 0, 0, cursor.root);
        s = this.#row(id);
      }
      this.#timingCheck(s, events, now);
      const ack = { sessionId: id, ...next };
      this.#db.prepare('UPDATE witness_sessions SET seq=?,tick=?,root=?,first_ms=COALESCE(first_ms,?),last_ms=? WHERE id=?').run(next.seq, next.tick, next.root, now, now, id);
      const ins = this.#db.prepare('INSERT INTO witness_events VALUES (?,?,?,?,?)');
      for (const e of events) ins.run(id, e.seq, e.tick, e.action, now);
      this.#db.prepare('INSERT INTO witness_appends VALUES (?,?,?,?,?)').run(id, next.seq, req, canonicalJSON(ack), now);
      return ack;
    });
  }
  #expectedMs(s, tick) { return s.anchor_ms + Math.round((tick - s.anchor_tick) * TICK_MS); }
  #timingCheck(s, events, now) {
    const t = this.#timing, maxTick = events[events.length - 1].tick, minTick = events[0].tick;
    if (now < this.#expectedMs(s, maxTick) - t.aheadToleranceMs) fail('WITNESS_TIMING', 'inputs run ahead of real time');
    if (now > this.#expectedMs(s, minTick) + t.lateToleranceMs) fail('WITNESS_TIMING', 'input arrived after the live window');
    const since = now - 1000;
    const recent = this.#db.prepare('SELECT COUNT(*) AS n FROM witness_events WHERE id=? AND arrival_ms>?').get(s.id, since).n;
    if (recent + events.length > t.maxEventsPerSecond + t.burstEvents) fail('WITNESS_TIMING', 'input rate');
  }

  /** witness.seal(request): terminal root over the stream THIS witness stored, never over a runtime export. */
  async seal(request) {
    const { header, terminal, terminalRoot } = request ?? {};
    validateWitnessHeader(header);
    const now = this.#now(), id = header.sessionId;
    const root = terminalInputRoot(header, terminal);
    if (root !== terminalRoot) fail('WITNESS_CONFLICT');
    return this.#tx(() => {
      let s = this.#row(id);
      if (s && s.header !== canonicalJSON(header)) fail('WITNESS_CONFLICT');
      if (s?.terminal_root) { if (s.terminal_root !== root) fail('WITNESS_CONFLICT'); return { sessionId: id, terminalRoot: root }; }
      if (!s) { // a run with no inputs: anchor at seal and bound it by the unanchored lead
        if (terminal.lastSeq !== 0 || terminal.finalTick > this.#timing.maxUnanchoredLeadTicks) fail('WITNESS_INCOMPLETE');
        const c = initialInputCursor(header);
        this.#db.prepare('INSERT INTO witness_sessions(id,header,anchor_kind,anchor_ms,anchor_tick,seq,tick,root) VALUES (?,?,?,?,?,?,?,?)')
          .run(id, canonicalJSON(header), 'seal-only', now - Math.round(terminal.finalTick * TICK_MS), 0, 0, 0, c.root);
        s = this.#row(id);
      }
      if (terminal.inputRoot !== s.root || terminal.lastSeq !== s.seq || terminal.lastTick !== s.tick) fail('WITNESS_CONFLICT', 'terminal does not match witnessed stream');
      if (terminal.finalTick > MAX_RUN_TICKS || terminal.appliedSeq > s.seq) fail('WITNESS_CONFLICT');
      if (now < this.#expectedMs(s, terminal.finalTick) - this.#timing.aheadToleranceMs) fail('WITNESS_TIMING', 'terminal tick ahead of real time');
      this.#db.prepare('UPDATE witness_sessions SET terminal=?,terminal_root=?,seal_ms=? WHERE id=?').run(canonicalJSON(terminal), root, now, id);
      return { sessionId: id, terminalRoot: root };
    });
  }

  /** Read this witness's own record. Inputs are public once sealed; nothing secret is stored here. */
  record(sessionId) {
    const s = this.#row(sessionId);
    if (!s) return null;
    const events = this.#db.prepare('SELECT seq,tick,action,arrival_ms FROM witness_events WHERE id=? ORDER BY seq').all(sessionId)
      .map(e => ({ seq: e.seq, tick: e.tick, action: e.action, arrivalMs: e.arrival_ms }));
    return {
      version: WITNESS_VERSION, sessionId, header: JSON.parse(s.header), anchor: { kind: s.anchor_kind, ms: s.anchor_ms, tick: s.anchor_tick },
      cursor: { seq: s.seq, tick: s.tick, root: s.root }, firstMs: s.first_ms, lastMs: s.last_ms,
      terminal: s.terminal ? JSON.parse(s.terminal) : null, terminalRoot: s.terminal_root, sealMs: s.seal_ms, events,
    };
  }
}
