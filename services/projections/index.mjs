import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { canonicalJSON, sessionIdOf } from '../../backend/protocol/hashing.mjs';
import { epochOf, epochWindow } from '../../backend/protocol/schedule.mjs';
import { ACHIEVEMENTS, ACHIEVEMENT_VERSION, awardsForRun } from '../../shared/achievements/index.mjs';
import { createIndexerSource } from './source.mjs';
import { reduceEvent, emptyWeek, emptyProfile, emptyLaunchStatus, emptyUnpaid } from './reducer.mjs';
import { fail, uint, integer, walletOf, hashOf, epochOfInput, pageLimit, keys } from './validation.mjs';
import { checkRecovery } from '../../backend/store/canonical.mjs';

export { createIndexerSource } from './source.mjs';
export { createVerifiedTerminalSource } from './terminal.mjs';
export const PROJECTION_VERSION = 1;
export const SINK_DISCLOSURE = 'Arcade purchases transfer 25% to the irrecoverable sink, removing circulation; totalSupply remains unchanged.';
const label = royal => royal ? 'Paid · Royal' : 'Paid';
const parse = row => row ? JSON.parse(row.body) : null;
const missing = reason => ({ status: 'unavailable', reason, asOf: null, data: null });
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);

/** One writer per cache. Chain updates are synchronous bounded transactions; terminal replay is a
 * separate private worker operation. Public reads never trigger a scan, replay, RPC or mutation.
 */
export class Projections {
  #db; #source; #ownsSource; #clock; #terminal; #started = false; #error = null; #busy = false; #polling = false;
  constructor({ indexer, source, databasePath, terminalSource, clock = Date.now } = {}) {
    if (!databasePath || databasePath === indexer?.config?.databasePath) fail('PROJECTION_DB_REQUIRED');
    this.#source = source ?? (indexer ? createIndexerSource({ indexer }) : null);
    this.#ownsSource = !source && !!indexer; this.#clock = clock; this.#terminal = terminalSource;
    this.#db = new DatabaseSync(databasePath);
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;');
    const version = this.#db.prepare('PRAGMA user_version').get().user_version;
    if (version === 0) this.#transaction(() => this.#db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')));
    else if (version !== PROJECTION_VERSION) { this.close(); fail('SCHEMA_MISMATCH'); }
    this.#db.exec(`CREATE TABLE IF NOT EXISTS canonical_recoveries(id TEXT PRIMARY KEY,payload TEXT NOT NULL,complete INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS orphaned_terminals(recovery_id TEXT NOT NULL,entry_id INTEGER NOT NULL,body TEXT NOT NULL,awards TEXT NOT NULL,PRIMARY KEY(recovery_id,entry_id));
      CREATE TABLE IF NOT EXISTS replay_quarantines(entry_id INTEGER PRIMARY KEY,recovery_id TEXT NOT NULL);`);
  }
  close() { this.#started = false; this.#db.close(); if (this.#ownsSource) this.#source.close(); }
  /** Private indexer sink. Preserve withdrawn proof and prevent reused entry IDs promoting it. */
  reconcileCanonicalRecovery(recovery) {
    const encoded = checkRecovery(recovery);
    return this.#transaction(() => {
      const old = this.#one('SELECT payload FROM canonical_recoveries WHERE id=?', recovery.id);
      if (old) { if (old.payload !== encoded) fail('RECOVERY_CONFLICT'); return { reconciled: true }; }
      this.#run('INSERT INTO canonical_recoveries(id,payload) VALUES (?,?)', recovery.id, encoded);
      for (const e of recovery.entries) {
        const terminal = this.#one('SELECT body FROM terminals WHERE entry_id=?', Number(e.entryId));
        if (terminal) {
          const awards = this.#all('SELECT * FROM awards WHERE entry_id=?', Number(e.entryId));
          this.#run('INSERT INTO orphaned_terminals VALUES (?,?,?,?)', recovery.id, Number(e.entryId), terminal.body, JSON.stringify(awards));
        }
        if (e.seedReleased || terminal) this.#run('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?)', Number(e.entryId), recovery.id);
        this.#run('DELETE FROM awards WHERE entry_id=?', Number(e.entryId));
        this.#run('DELETE FROM terminals WHERE entry_id=?', Number(e.entryId));
        this.#run('DELETE FROM terminal_jobs WHERE entry_id=?', Number(e.entryId));
      }
      return { reconciled: true };
    });
  }
  completeCanonicalRecovery(recovery) {
    checkRecovery(recovery);
    if (!this.#one('SELECT 1 FROM canonical_recoveries WHERE id=?', recovery.id)) fail('RECOVERY_UNKNOWN');
    const result = this.sync({ limit: 500 });
    if (!result.caughtUp) return { complete: false };
    this.#run('UPDATE canonical_recoveries SET complete=1 WHERE id=?', recovery.id);
    return { complete: true };
  }
  #one(sql, ...a) { return this.#db.prepare(sql).get(...a); }
  #all(sql, ...a) { return this.#db.prepare(sql).all(...a); }
  #run(sql, ...a) { return this.#db.prepare(sql).run(...a); }
  #meta(key) { const r = this.#one('SELECT value FROM meta WHERE key=?', key); return r ? JSON.parse(r.value) : null; }
  #save(key, value) { this.#run('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value)); }
  #get(kind, id) { return parse(this.#one('SELECT body FROM records WHERE kind=? AND id=?', kind, String(id))); }
  #put(kind, id, body) {
    if (body === null) this.#run('DELETE FROM records WHERE kind=? AND id=?', kind, id);
    else this.#run('INSERT INTO records(kind,id,body) VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', kind, id, JSON.stringify(body));
  }
  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.#db.exec('COMMIT'); return r; }
    catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }
  #apply(event) {
    const fingerprint = canonicalJSON(event), old = this.#one('SELECT fingerprint FROM events WHERE id=?', event.id);
    if (old) { if (old.fingerprint !== fingerprint) fail('EVENT_CONFLICT'); return; }
    const undo = new Map();
    reduceEvent(event, {
      get: (kind, id) => this.#get(kind, id),
      set: (kind, id, body) => {
        const key = kind + ':' + id;
        if (!undo.has(key)) undo.set(key, { kind, id, body: this.#get(kind, id) });
        this.#put(kind, id, body);
      },
      distributionOwner: e => this.#source.distributionOwner(e),
    });
    this.#run('INSERT INTO events VALUES (?,?,?,?,?)', event.id, event.blockNumber, event.logIndex, fingerprint, JSON.stringify([...undo.values()]));
    if (event.name === 'ScoreRecorded') {
      const terminal = parse(this.#one('SELECT body FROM terminals WHERE entry_id=?', Number(event.args.entryId)));
      if (terminal && (terminal.distanceMeters !== Number(event.args.distanceMeters) || terminal.replayHash !== event.args.replayHash)) {
        // Canonical scores remain visible; mismatching terminal facts cannot become finalized awards.
        this.#run('DELETE FROM awards WHERE entry_id=?', Number(event.args.entryId));
        this.#run('DELETE FROM terminals WHERE entry_id=?', Number(event.args.entryId));
      } else {
        this.#run('UPDATE terminals SET recorded=1 WHERE entry_id=?', Number(event.args.entryId));
        this.#run('UPDATE awards SET recorded=1 WHERE entry_id=?', Number(event.args.entryId));
      }
    }
  }

  /** At most limit logs are applied OR undone, plus one lookahead. Repeat after indexer.syncOnce(). */
  sync({ limit = 500 } = {}) {
    integer(limit, 500, 1);
    if (!this.#source) return missing('INDEXER_UNAVAILABLE');
    try {
      const result = this.#source.snapshot(source => {
        const head = source.status();
        if (head.status === 'unavailable') return missing('INDEXER_UNAVAILABLE');
        return this.#transaction(() => {
          const pin = this.#meta('deployment');
          if (pin && !same(pin, head.pin)) fail('DEPLOYMENT_MISMATCH');
          if (!pin) this.#save('deployment', head.pin);
          const state = this.#meta('state') ?? { generation: head.generation, after: { block: head.pin.deploymentBlock - 1, log: -1 }, complete: null, rollback: null, revision: 0 };
          if (head.generation < state.generation) fail('SOURCE_REGRESSION');
          if (head.generation !== state.generation) {
            const fork = source.forkSince(state.generation);
            if (!Number.isSafeInteger(fork)) fail('SOURCE_REGRESSION');
            state.rollback = Math.min(state.rollback ?? fork, fork); state.generation = head.generation;
            state.complete = null; state.revision++;
          }
          let remaining = limit, undone = 0, applied = 0;
          if (state.rollback !== null) {
            const rows = this.#all('SELECT id,undo FROM events WHERE block_number>? ORDER BY block_number DESC,log_index DESC LIMIT ?', state.rollback, limit + 1);
            for (const row of rows.slice(0, limit)) {
              for (const u of JSON.parse(row.undo).reverse()) this.#put(u.kind, u.id, u.body);
              this.#run('DELETE FROM events WHERE id=?', row.id); undone++; remaining--;
            }
            if (rows.length <= limit) {
              const last = this.#one('SELECT block_number,log_index FROM events ORDER BY block_number DESC,log_index DESC LIMIT 1');
              state.after = last ? { block: last.block_number, log: last.log_index } : { block: head.pin.deploymentBlock - 1, log: -1 };
              state.rollback = null;
            }
          }
          let caughtUp = false;
          if (state.rollback === null && remaining > 0) {
            const events = source.logsAfter(state.after, remaining + 1);
            for (const event of events.slice(0, remaining)) {
              this.#apply(event); state.after = { block: event.blockNumber, log: event.logIndex }; applied++;
            }
            caughtUp = events.length <= remaining;
            if (caughtUp) {
              if (!state.complete || !same(state.complete.cursor, head.cursor)) state.revision++;
              state.complete = { cursor: head.cursor, asOf: head.asOf };
            } else state.complete = null;
          }
          this.#save('state', state);
          return { status: caughtUp ? head.status : 'unavailable', reason: caughtUp ? null : 'PROJECTION_CATCHING_UP', applied, undone, caughtUp };
        });
      });
      this.#started = true; this.#error = null; return result;
    } catch (e) { this.#error = e.code ?? 'PROJECTION_FAILED'; throw e; }
  }

  #view(fn, snapshot) {
    if (!this.#source || !this.#started) return missing('INDEXER_UNAVAILABLE');
    try {
      return this.#source.snapshot(source => {
        const head = source.status(), state = this.#meta('state');
        if (head.status === 'unavailable') return missing('INDEXER_UNAVAILABLE');
        if (!state || state.generation !== head.generation || state.rollback !== null) return missing('REORG_RECONCILIATION');
        if (!state.complete) return missing('PROJECTION_CATCHING_UP');
        if (!same(head.pin, this.#meta('deployment'))) return missing('DEPLOYMENT_MISMATCH');
        const token = `${state.complete.cursor.blockNumber}:${state.complete.cursor.blockHash}:${state.generation}:${state.revision}`;
        if (snapshot !== undefined && snapshot !== token) return { status: 'stale', reason: 'CURSOR_STALE', asOf: state.complete.asOf, snapshot: token, data: null };
        const lagging = !same(state.complete.cursor, head.cursor);
        const stale = head.status !== 'ok' || lagging || this.#error;
        const asOf = lagging ? state.complete.asOf : head.asOf;
        return { version: PROJECTION_VERSION, status: stale ? 'stale' : 'ok', reason: stale ? (this.#error ? 'PROJECTION_FAILED' : lagging ? 'PROJECTION_BEHIND' : 'INDEXER_STALE') : null,
          asOf, snapshot: token, chainId: head.pin.chainId, ledger: head.pin.arcade, token: head.pin.imd, tokenUnit: head.pin.unit,
          data: fn({ state, pin: head.pin, now: Math.floor(this.#clock() / 1000) }) };
      });
    } catch (e) { if (e.code === 'INVALID_ARGUMENT') throw e; return missing('SOURCE_UNAVAILABLE'); }
  }
  #terminalFor(id, generation) { return parse(this.#one('SELECT body FROM terminals WHERE entry_id=? AND generation=?', Number(id), generation)); }
  #runView(entry, generation, now) {
    const score = this.#get('score', entry.entryId), terminal = this.#terminalFor(entry.entryId, generation);
    const deadline = epochWindow(Number(entry.epoch)).scoreReceiptDeadline;
    return { ...entry, mode: 'paid', label: label(entry.royal), purchaseFinality: 'finalized',
      scoreStatus: score ? 'finalized' : terminal ? 'pending' : 'unavailable',
      scoreReceiptState: score ? 'recorded' : now >= deadline ? 'closed' : 'open', scoreReceiptDeadline: deadline,
      distanceMeters: score?.distanceMeters ?? terminal?.distanceMeters ?? null,
      replayHash: score?.replayHash ?? terminal?.replayHash ?? null,
      terminal: terminal ? { status: 'verified', finalTick: terminal.finalTick, reason: terminal.reason, royalUsed: terminal.royalUsed,
        terminalRoot: terminal.terminalRoot, stateHash: terminal.stateHash } : { status: 'unavailable' } };
  }
  entry(entryId) {
    uint(entryId, Number.MAX_SAFE_INTEGER, 1);
    return this.#view(({ state, now }) => { const e = this.#get('entry', entryId); return e ? this.#runView(e, state.generation, now) : null; });
  }
  entriesByWallet(wallet, { after = 0, limit, snapshot } = {}) {
    wallet = walletOf(wallet); integer(after); const n = pageLimit(limit);
    return this.#view(({ state, now }) => {
      const rows = this.#all("SELECT body FROM records WHERE kind='entry' AND wallet=? AND entry_id>? ORDER BY entry_id LIMIT ?", wallet, after, n + 1).map(parse);
      const items = rows.slice(0, n).map(e => this.#runView(e, state.generation, now));
      return { items, next: rows.length > n ? Number(items.at(-1).entryId) : null };
    }, snapshot);
  }
  #inventory(wallet, now) {
    const epoch = String(epochOf(now)), w = epochWindow(Number(epoch));
    const skins = this.#all("SELECT body FROM records WHERE kind='skin' AND wallet=? LIMIT 20", wallet).map(parse).sort((a, b) => a.sku - b.sku);
    const royal = this.#get('royal', wallet + ':' + epoch);
    return { wallet, mode: 'paid', finality: 'finalized', skins: [0, ...skins.map(s => s.sku)], permanentSkins: skins,
      skinMask: skins.reduce((m, s) => m | 1n << BigInt(s.sku), 0n).toString(),
      royal: { sku: 21, active: !!royal, epoch, expiresAt: w.royalExpiry, extraLivesPerRun: royal ? 1 : 0, label: 'Royal · expires weekly', purchase: royal } };
  }
  inventory(wallet) { wallet = walletOf(wallet); return this.#view(({ now }) => this.#inventory(wallet, now)); }
  #week(epoch, now) {
    const w = this.#get('week', epoch) ?? emptyWeek(epoch), window = epochWindow(Number(epoch));
    return { ...w, mode: 'paid', finality: 'finalized', window: { ...window, startUTC: new Date(window.start * 1000).toISOString(), endUTC: new Date(window.end * 1000).toISOString() },
      phase: w.settlement ? 'settled' : now < window.start ? 'future' : now >= window.end ? 'awaiting-settlement' : 'open',
      entryOpen: now >= window.start && now < window.entryCutoff, royalExpiresAt: window.royalExpiry,
      winner: w.settlement?.kind === 'won' ? w.settlement.winner : null, payoutShareBps: 10000,
      order: 'metres-desc-entry-id-asc', noWinner: 'rollover', sinkDisclosure: SINK_DISCLOSURE };
  }
  week(epoch) { epochOfInput(epoch); return this.#view(({ now }) => this.#week(epoch, now)); }
  jackpot() {
    return this.#view(({ now, pin }) => ({ currentWeek: this.#week(String(epochOf(now)), now), tokenUnit: pin.unit,
      arcade: this.#get('total', 'arcade') ?? { purchases: 0, sinkContribution: '0', jackpotContribution: '0', developerContribution: '0' },
      sink: '0x000000000000000000000000000000000000dEaD', sinkSource: 'RunArcade.Distributed', sinkDisclosure: SINK_DISCLOSURE }));
  }
  /** rolesConfigured, purchasesPaused, the three configured role addresses, and the burn-tracker sink total
   * (the running sum of every Distributed log's `burned` field for this deployment). */
  launchStatus() {
    return this.#view(() => ({ ...(this.#get('config', 'launch') ?? emptyLaunchStatus()),
      sinkTotal: (this.#get('total', 'arcade') ?? { sinkContribution: '0' }).sinkContribution,
      sinkSource: 'RunArcade.Distributed', sinkDisclosure: SINK_DISCLOSURE }));
  }
  /** Unpaid balance, lifetime deferred and lifetime claimed amounts for one wallet. */
  unpaid(wallet) {
    wallet = walletOf(wallet);
    return this.#view(() => { const u = this.#get('unpaid', wallet) ?? emptyUnpaid(wallet); return { wallet: u.wallet, unpaid: u.unpaid, deferred: u.deferred, claimed: u.claimed }; });
  }
  leaderboard(epoch, { after = null, limit, snapshot, finality = 'finalized' } = {}) {
    epochOfInput(epoch); const n = pageLimit(limit);
    if (!['finalized', 'pending'].includes(finality)) fail('INVALID_ARGUMENT');
    if (after) { keys(after, ['distanceMeters', 'entryId'], ['distanceMeters', 'entryId']); integer(after.distanceMeters, 129600); uint(after.entryId, Number.MAX_SAFE_INTEGER, 1); }
    if (finality === 'pending' && !this.#terminal) return missing('TERMINAL_SOURCE_UNAVAILABLE');
    return this.#view(({ state, now }) => {
      const clause = after ? ' AND (distance<? OR (distance=? AND entry_id>?))' : '';
      const args = after ? [after.distanceMeters, after.distanceMeters, Number(after.entryId)] : [];
      const rows = (finality === 'finalized'
        ? this.#all(`SELECT body FROM records WHERE kind='score' AND epoch=?${clause} ORDER BY distance DESC,entry_id ASC LIMIT ?`, Number(epoch), ...args, n + 1)
        : this.#all(`SELECT body FROM terminals WHERE generation=? AND recorded=0 AND epoch=?${clause} ORDER BY distance DESC,entry_id ASC LIMIT ?`, state.generation, Number(epoch), ...args, n + 1)).map(parse);
      const deadline = epochWindow(Number(epoch)).scoreReceiptDeadline;
      const items = rows.slice(0, n).map(r => ({ entryId: r.entryId, wallet: r.wallet, epoch, distanceMeters: r.distanceMeters,
        royal: r.royal, label: label(r.royal), mode: 'paid', finality, replayHash: r.replayHash,
        scoreReceiptState: finality === 'finalized' ? 'recorded' : now >= deadline ? 'closed' : 'open', scoreReceiptDeadline: deadline,
        ...(finality === 'finalized' ? { txHash: r.txHash, blockHash: r.blockHash, blockNumber: r.blockNumber, logIndex: r.logIndex } : { terminalRoot: r.terminalRoot }) }));
      const last = items.at(-1);
      return { epoch, mode: 'paid', finality, order: 'metres-desc-entry-id-asc', items,
        next: rows.length > n ? { distanceMeters: last.distanceMeters, entryId: last.entryId } : null };
    }, snapshot);
  }
  history({ after = -1, limit, snapshot } = {}) {
    integer(after, 14000000, -1); const n = pageLimit(limit);
    return this.#view(() => {
      const rows = this.#all("SELECT body FROM records WHERE kind='settlement' AND epoch>? ORDER BY epoch LIMIT ?", after, n + 1).map(parse);
      return { items: rows.slice(0, n).map(r => ({ ...r, mode: 'paid', finality: 'finalized', label: r.kind === 'rolled' ? 'Rollover · no verified score' : label(r.royal) })),
        next: rows.length > n ? Number(rows[n - 1].epoch) : null };
    }, snapshot);
  }
  hallOfFame(options) { return this.history(options); }
  profile(wallet) {
    wallet = walletOf(wallet);
    return this.#view(({ now }) => ({ ...(this.#get('profile', wallet) ?? emptyProfile(wallet)), mode: 'paid', finality: 'finalized',
      inventory: this.#inventory(wallet, now), sinkSource: 'RunArcade.Distributed', sinkDisclosure: SINK_DISCLOSURE,
      practice: { localOnly: true, label: 'Practice · local to this browser' } }));
  }
  achievements(wallet) {
    wallet = walletOf(wallet);
    if (!this.#terminal) return missing('TERMINAL_SOURCE_UNAVAILABLE');
    return this.#view(({ state }) => ({ wallet, mode: 'paid', version: ACHIEVEMENT_VERSION, reward: 'none',
      evidenceSourceConfigured: true,
      items: ACHIEVEMENTS.map(rule => {
        const find = recorded => this.#one(`SELECT t.body FROM awards a JOIN terminals t ON t.entry_id=a.entry_id
          WHERE a.wallet=? AND a.achievement=? AND a.generation=? AND a.recorded=? AND t.generation=? ORDER BY a.entry_id LIMIT 1`,
        wallet, rule.id, state.generation, recorded, state.generation);
        const final = parse(find(1)), pending = final ? null : parse(find(0)), run = final ?? pending;
        return { ...rule, unlocked: !!run, evidenceStatus: run ? 'verified' : 'unavailable', finality: final ? 'finalized' : pending ? 'pending' : null,
          entryId: run?.entryId ?? null, royal: run?.royal ?? null, label: run ? label(run.royal) : 'Paid', terminalRoot: run?.terminalRoot ?? null };
      }), practice: { localOnly: true, label: 'Practice · local to this browser' } }));
  }

  /** Private bounded discovery/retry step for the composition scheduler; no sleeps or public route.
   * Uses PaidRuntime.terminalIndex via the verifier's existing authenticated evidence client.
   * A full queue stops discovery at the saved cursor instead of dropping unseen terminal evidence.
   */
  async refreshTerminals({ limit = 5 } = {}) {
    integer(limit, 20, 1);
    if (!this.#terminal?.index) return missing('TERMINAL_INDEX_UNAVAILABLE');
    if (this.#polling || this.#busy) return missing('TERMINAL_WORKER_BUSY');
    const ready = this.jackpot();
    if (ready.status !== 'ok') return missing('INDEXER_UNAVAILABLE');
    const generation = this.#meta('state').generation;
    this.#polling = true;
    try {
      let scan = this.#meta('terminal-scan');
      if (!scan || scan.generation !== generation) {
        scan = { generation, after: { at: 0, id: '' } };
        this.#transaction(() => { this.#run('DELETE FROM terminal_jobs'); this.#save('terminal-scan', scan); });
      }
      const count = this.#one('SELECT COUNT(*) AS n FROM terminal_jobs').n;
      const room = Math.min(limit, 512 - count), now = integer(Math.floor(this.#clock()));
      let discovered = 0;
      if (room > 0) {
        const rows = await this.#terminal.index({ state: 'finished', after: scan.after, limit: room });
        if (!Array.isArray(rows) || rows.length > room) fail('TERMINAL_INDEX_INVALID');
        if (this.jackpot().snapshot !== ready.snapshot || this.jackpot().status !== 'ok') fail('SOURCE_CHANGED');
        this.#transaction(() => {
          for (const row of rows) {
            hashOf(row.id); integer(row.terminal_at);
            const entryId = uint(BigInt(row.id).toString(), Number.MAX_SAFE_INTEGER, 1);
            if (row.terminal_at < scan.after.at || row.terminal_at === scan.after.at && row.id <= scan.after.id) fail('TERMINAL_INDEX_INVALID');
            if (!this.#terminalFor(entryId, generation) && row.purchase_status !== 'reorged') {
              this.#run('INSERT OR IGNORE INTO terminal_jobs(session_id,entry_id,next_try) VALUES (?,?,?)', row.id, Number(entryId), now); discovered++;
            }
            scan.after = { at: row.terminal_at, id: row.id };
          }
          this.#save('terminal-scan', scan);
        });
      }
      const jobs = this.#all('SELECT * FROM terminal_jobs WHERE next_try<=? ORDER BY next_try,session_id LIMIT ?', now, limit);
      let verified = 0;
      for (const job of jobs) {
        if (this.#meta('state').generation !== generation) fail('SOURCE_CHANGED');
        let error;
        try {
          const result = await this.refreshTerminal(String(job.entry_id));
          if (result.status === 'ok') { this.#run('DELETE FROM terminal_jobs WHERE session_id=?', job.session_id); verified++; continue; }
          error = result.reason;
        } catch (e) { error = e.code; }
        const code = typeof error === 'string' && /^[A-Z_]{1,64}$/.test(error) ? error : 'EVIDENCE_UNAVAILABLE';
        this.#run('UPDATE terminal_jobs SET attempts=attempts+1,next_try=?,last_code=? WHERE session_id=?',
          now + Math.min(60000, 1000 * 2 ** Math.min(job.attempts, 6)), code, job.session_id);
      }
      const queued = this.#one('SELECT COUNT(*) AS n FROM terminal_jobs').n;
      return { status: queued ? 'stale' : 'ok', reason: queued >= 512 ? 'TERMINAL_BACKLOG_FULL' : queued ? 'TERMINAL_EVIDENCE_PENDING' : null,
        discovered, attempted: jobs.length, verified, queued, after: scan.after };
    } finally { this.#polling = false; }
  }

  /** Private composition interface: independently replay ONE terminal and publish only safe facts.
   * This is intentionally not exposed as an HTTP write route. Retries are idempotent.
   */
  async refreshTerminal(entryId) {
    uint(entryId, Number.MAX_SAFE_INTEGER, 1);
    if (this.#one('SELECT 1 FROM replay_quarantines WHERE entry_id=?', Number(entryId))) fail('SEED_REORGED');
    if (!this.#terminal) return missing('TERMINAL_SOURCE_UNAVAILABLE');
    if (this.#busy) return missing('TERMINAL_WORKER_BUSY');
    const before = this.entry(entryId);
    if (before.status !== 'ok' || !before.data) return missing('ENTRY_UNAVAILABLE');
    const expected = before.data;
    this.#busy = true;
    try {
      const fact = await this.#terminal.verify(sessionIdOf(entryId));
      if (this.#one('SELECT 1 FROM replay_quarantines WHERE entry_id=?', Number(entryId))) fail('SEED_REORGED');
      const after = this.entry(entryId);
      if (after.status !== 'ok' || after.snapshot !== before.snapshot || !after.data || after.data.eventId !== expected.eventId) fail('SOURCE_CHANGED');
      if (fact.entryId !== entryId || fact.wallet !== expected.wallet || fact.epoch !== expected.epoch || fact.royal !== expected.royal ||
          fact.entryBlockHash !== expected.blockHash || fact.seedCommitment !== expected.seedCommitment || fact.rulesHash !== expected.rulesHash ||
          fact.ledger !== before.ledger || fact.chainId !== before.chainId) fail('TERMINAL_ENTRY_MISMATCH');
      if (after.data.scoreStatus === 'finalized' && (after.data.distanceMeters !== fact.distanceMeters || after.data.replayHash !== fact.replayHash)) fail('TERMINAL_SCORE_MISMATCH');
      const ids = awardsForRun({ ...fact, mode: 'paid', terminal: true });
      this.#transaction(() => {
        const state = this.#meta('state'), old = this.#terminalFor(entryId, state.generation);
        if (old && !same(old, fact)) fail('TERMINAL_CONFLICT');
        this.#run('INSERT OR REPLACE INTO terminals VALUES (?,?,?,?,?,?,?)', Number(entryId), fact.wallet, Number(fact.epoch), state.generation,
          after.data.scoreStatus === 'finalized' ? 1 : 0, fact.distanceMeters, JSON.stringify(fact));
        for (const id of ids) this.#run('INSERT OR REPLACE INTO awards VALUES (?,?,?,?,?)', fact.wallet, id, Number(entryId), state.generation, after.data.scoreStatus === 'finalized' ? 1 : 0);
        if (!old) { state.revision++; this.#save('state', state); }
      });
      return { status: 'ok', entryId, achievements: ids };
    } finally { this.#busy = false; }
  }
}
