import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, fail, isHex, sessionIdOf } from '../../backend/protocol/hashing.mjs';
import { epochWindow } from '../../backend/protocol/schedule.mjs';
import { recoverAddress } from '../../backend/admission/secp256k1.mjs';
import { verifyTerminal } from '../verifier/replay.mjs';
import { decodeSingle } from '../indexer/abi.mjs';
import { encodeClaim, encodeScore, SETTLE, signTransaction } from './codec.mjs';
import { checkRecovery } from '../../backend/store/canonical.mjs';
export { SettlementChain } from './chain.mjs';

const MAX_ATTEMPTS = 128;
const safeReason = e => /^[A-Z_]{1,64}$/.test(e?.code ?? '') ? e.code : 'UNAVAILABLE';
const clock = () => Math.floor(Date.now() / 1000);
const idValid = id => typeof id === 'string' && /^0x[0-9a-f]{64}$/.test(id) && BigInt(id) !== 0n;

export class Settlement {
  #db; #chain; #sources; #signer; #limits; #now; #bump; #approve; #mode;
  #keeperStart; #settleWeeks;
  #running = false;
  #recovering = false;
  #discovery = false;
  #validating = new Set();

  constructor({ path, chain, sources, signer, limits, approveBroadcast, broadcast = false,
    allowMainnet = false, now = clock, replacementSeconds = 24, keeperStart, settleWeeks = true }) {
    if (!path || path === ':memory:' || path.startsWith('file:') || !chain ||
        (keeperStart === undefined && ![[sources?.runtime, 'reveal'], [sources?.runtime, 'index'], [sources?.witness, 'record'],
          [sources?.authority, 'get'], [sources?.replay, 'get'], [sources?.eligibility, 'check']]
          .every(([object, method]) => typeof object?.[method] === 'function')) ||
        (keeperStart !== undefined && (!Number.isSafeInteger(keeperStart) || keeperStart < 0 || sources || !settleWeeks)) ||
        !isHex(signer?.address, 20) || !BigInt(signer.address) || typeof signer.signDigest !== 'function' ||
        typeof approveBroadcast !== 'function' || !Number.isSafeInteger(replacementSeconds) || replacementSeconds < 1 ||
        (broadcast && chain.chainId === 1 && !allowMainnet)) fail('SETTLEMENT_CONFIG');
    this.#limits = { gas: BigInt(limits.gas), fee: BigInt(limits.fee) };
    if (this.#limits.gas <= 0n || this.#limits.fee <= 0n) fail('SETTLEMENT_CONFIG');
    this.#chain = chain;
    this.#sources = sources;
    this.#keeperStart = keeperStart;
    this.#settleWeeks = settleWeeks;
    this.#signer = { address: signer.address.toLowerCase(), signDigest: d => signer.signDigest(d) };
    this.#now = now;
    this.#bump = replacementSeconds;
    this.#approve = approveBroadcast;
    this.#mode = broadcast;
    this.#db = new DatabaseSync(path);
    this.#db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, epoch TEXT NOT NULL, deadline INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT
      );
      CREATE TABLE IF NOT EXISTS run_history (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL REFERENCES runs(id), at INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT
      );
      CREATE INDEX IF NOT EXISTS run_history_id ON run_history(id, seq);
      CREATE TRIGGER IF NOT EXISTS log_observation AFTER INSERT ON runs BEGIN
        INSERT INTO run_history(id,at,status,reason) VALUES (NEW.id,unixepoch(),NEW.status,NEW.reason);
      END;
      CREATE TRIGGER IF NOT EXISTS log_status AFTER UPDATE ON runs
        WHEN NEW.status != OLD.status OR NEW.reason IS NOT OLD.reason BEGIN
          INSERT INTO run_history(id,at,status,reason) VALUES (NEW.id,unixepoch(),NEW.status,NEW.reason);
      END;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, epoch TEXT NOT NULL, deadline INTEGER NOT NULL,
        payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', nonce INTEGER UNIQUE, outcome TEXT
      );
      CREATE TABLE IF NOT EXISTS attempts (
        hash TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs(id), nonce INTEGER NOT NULL,
        at INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attempts_job ON attempts(job, nonce);
      CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(status, deadline);
      CREATE INDEX IF NOT EXISTS runs_queue ON runs(status, deadline);
      CREATE TABLE IF NOT EXISTS canonical_recoveries(id TEXT PRIMARY KEY,payload TEXT NOT NULL,complete INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS orphaned_jobs(recovery_id TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(recovery_id,id));
      CREATE TABLE IF NOT EXISTS replay_quarantines(id TEXT PRIMARY KEY,recovery_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS claim_retries (id TEXT PRIMARY KEY, failures INTEGER NOT NULL);
      PRAGMA foreign_keys=ON;`);
    const identity = JSON.stringify([chain.chainId, chain.arcade, chain.verifier,
      chain.arcadeCodeHash, chain.verifierCodeHash, this.#signer.address]);
    const purpose = keeperStart === undefined ? 'relay' : 'keeper:' + keeperStart;
    this.#db.prepare("INSERT OR IGNORE INTO meta VALUES ('identity', ?)").run(identity);
    this.#db.prepare("INSERT OR IGNORE INTO meta VALUES ('purpose', ?)").run(purpose);
    if (this.#meta('identity') !== identity || this.#meta('purpose') !== purpose) {
      this.#db.close();
      fail('OUTBOX_IDENTITY');
    }
  }

  close() {
    if (this.#running || this.#recovering || this.#discovery || this.#validating.size) fail('OUTBOX_BUSY');
    this.#db.close();
  }

  #meta(key) { return this.#db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value; }
  #set(key, value) { this.#db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key, value); }
  #atomic(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.#db.exec('COMMIT'); return r; }
    catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }

  /** Private indexer adapter. Verify its common ancestor against this service's own quorum.
   * Signed attempts and outcomes remain in the historical journal; no winner is accepted here. */
  async reconcileCanonicalRecovery(recovery) {
    const encoded = checkRecovery(recovery);
    if (recovery.chainId !== this.#chain.chainId || recovery.ledger !== this.#chain.arcade) fail('RECOVERY_DOMAIN');
    const old = this.#db.prepare('SELECT payload FROM canonical_recoveries WHERE id=?').get(recovery.id);
    if (old) { if (old.payload !== encoded) fail('RECOVERY_CONFLICT'); return { reconciled: true }; }
    if (this.#running || this.#recovering || this.#discovery || this.#validating.size) fail('OUTBOX_BUSY');
    this.#recovering = true;
    try {
      const heads = await this.#chain.heads();
      if ((await this.#chain.quorum.blockByNumber(recovery.fork.number)).hash !== recovery.fork.hash ||
          heads.finalized.number < recovery.fork.number) fail('RECOVERY_ANCESTOR');
      const jobs = this.#db.prepare('SELECT * FROM jobs').all();
      const invalid = new Set();
      // Also check outcomes beyond the indexer's previous cursor, and old journals without heights.
      for (const job of jobs) {
        if (!job.outcome) continue;
        const outcome = JSON.parse(job.outcome);
        if (outcome.checkedThrough) { invalid.add(job.id); continue; }
        let number = outcome.blockNumber;
        if (outcome.blockHash && !Number.isSafeInteger(number)) {
          if (!outcome.hash) fail('RECOVERY_OUTCOME_UNLOCATED');
          const raw = await Promise.all(this.#chain.providers.map(p => p.request('eth_getTransactionReceipt', [outcome.hash])));
          if (raw.every(r => r === null)) { invalid.add(job.id); continue; }
          if (raw.some(r => r === null)) fail('RPC_DISAGREEMENT');
          const receipt = await this.#chain.quorum.receipt(outcome.hash);
          number = receipt.blockNumber;
          if (receipt.blockHash !== outcome.blockHash) { invalid.add(job.id); continue; }
        }
        if (outcome.blockHash && (number > heads.finalized.number ||
            (await this.#chain.quorum.blockByNumber(number)).hash !== outcome.blockHash)) invalid.add(job.id);
      }
      if ((await this.#chain.quorum.blockByNumber(heads.finalized.number)).hash !== heads.finalized.hash) fail('FINALITY_CHANGED');
      this.#atomic(() => {
        this.#db.prepare('INSERT INTO canonical_recoveries(id,payload) VALUES (?,?)').run(recovery.id, encoded);
        const affected = new Set(recovery.entries.map(e => sessionIdOf(e.entryId)));
        const weeks = new Set(recovery.settlements.map(s => 'week:' + s.epoch));
        for (const e of recovery.entries) if (e.seedReleased) this.#db.prepare('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?)').run(sessionIdOf(e.entryId), recovery.id);
        for (const job of jobs) {
          const outcome = job.outcome && JSON.parse(job.outcome);
          const orphaned = invalid.has(job.id) || affected.has(job.id) || weeks.has(job.id) ||
            (outcome?.blockNumber > recovery.fork.number) ||
            recovery.settlements.some(s => s.evidence.blockHash === outcome?.blockHash) ||
            recovery.orphanedBlocks?.includes(outcome?.blockHash);
          if (!orphaned) continue;
          this.#db.prepare('INSERT INTO orphaned_jobs VALUES (?,?,?)').run(recovery.id, job.id, JSON.stringify(job));
          if (job.kind === 'score' && affected.has(job.id)) {
            this.#db.prepare('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?)').run(job.id, recovery.id);
            // Nonces are kept until cancellation/finalized receipt reconciliation can retire them.
            this.#db.prepare("UPDATE jobs SET status='orphaned',outcome=NULL WHERE id=?").run(job.id);
            this.#db.prepare("UPDATE runs SET status='orphaned',reason='CANONICAL_REORG' WHERE id=?").run(job.id);
          } else {
            this.#db.prepare("UPDATE jobs SET status='queued',outcome=NULL WHERE id=?").run(job.id);
            this.#db.prepare("UPDATE runs SET status='queued',reason='CANONICAL_REORG' WHERE id=?").run(job.id);
          }
        }
        this.#set('finalized', JSON.stringify(heads.finalized));
        if (this.#keeperStart !== undefined) this.#set('payoutCursor', String(this.#keeperStart));
      });
      return { reconciled: true };
    } finally { this.#recovering = false; }
  }

  completeCanonicalRecovery(recovery) {
    checkRecovery(recovery);
    if (!this.#db.prepare('UPDATE canonical_recoveries SET complete=1 WHERE id=?').run(recovery.id).changes) fail('RECOVERY_UNKNOWN');
    return { complete: true };
  }
  #canonicalReady() {
    if (this.#recovering || this.#db.prepare('SELECT 1 FROM canonical_recoveries WHERE complete=0').get()) fail('CANONICAL_RECOVERY_PENDING');
  }

  async #heads() {
    this.#canonicalReady();
    const heads = await this.#chain.heads();
    const stored = this.#meta('finalized');
    if (stored) {
      const prior = JSON.parse(stored);
      if (heads.finalized.number < prior.number) fail('FINALITY_REGRESSED');
      if ((await this.#chain.quorum.blockByNumber(prior.number)).hash !== prior.hash) fail('FINALIZED_REORG');
    }
    this.#atomic(() => {
      if (stored !== this.#meta('finalized')) fail('FINALITY_CHANGED');
      this.#set('finalized', JSON.stringify(heads.finalized));
    });
    return heads;
  }

  async #roles(head) {
    const roles = await this.#chain.identity(head);
    if (Object.values(roles).includes(this.#signer.address)) fail('TRANSACTION_SIGNER_ROLE_CONFLICT');
    return roles;
  }

  #observe(id, epoch, deadline) {
    this.#db.prepare("INSERT OR IGNORE INTO runs VALUES (?, ?, ?, 'unsubmitted', NULL)").run(id, epoch, deadline);
    const row = this.#db.prepare('SELECT epoch, deadline FROM runs WHERE id=?').get(id);
    if (row.epoch !== epoch || row.deadline !== deadline) fail('RUN_EPOCH_CONFLICT');
  }

  async #validate(id, heads, roles, publications) {
    const c = this.#chain;
    const s = this.#sources;
    const [authority, replay] = await Promise.all([
      publications?.authority ?? s.authority.get(id), publications?.replay ?? s.replay.get(id),
    ]);
    for (const [p, role, address] of [[authority, 'score-authority', roles.authority], [replay, 'replay-verifier', roles.replay]]) {
      if (p?.status !== 'verified') fail('ATTESTATION_UNAVAILABLE');
      if (p.role !== role || p.sessionId !== id || p.signer !== address || recoverAddress(p.digest, p.signature) !== address)
        fail('ATTESTATION_MISMATCH');
    }
    if (authority.digest !== replay.digest) fail('ATTESTATION_MISMATCH');
    const [runtime, witness] = await Promise.all([s.runtime.reveal(id), s.witness.record(id)]);
    const v = await verifyTerminal({ sessionId: id, runtime, witness, chain: c.evidence,
      config: { ledger: c.arcade, chainId: c.chainId } });
    const score = v.score;
    for (const p of [authority, replay]) {
      if (p.domainSeparator !== v.domainSeparator || p.terminalRoot !== v.terminalRoot ||
          p.digest !== v.digest || canonicalJSON(p.score) !== canonicalJSON(score)) fail('ATTESTATION_MISMATCH');
    }
    const [end, canonical, eligible] = await Promise.all([
      c.end(score.epoch, heads.latest), c.entry(BigInt(id), heads.finalized),
      this.#eligibility(id, score, v.terminalRoot),
    ]);
    if (eligible !== true || canonical.wallet !== score.wallet || canonical.epoch !== score.epoch ||
        canonical.royal !== score.royal || canonical.seedCommitment !== score.seedCommitment ||
        canonical.rulesHash !== score.rulesHash) fail('ENTRY_INELIGIBLE');
    if (v.seedBlock.number > heads.finalized.number ||
        (await c.quorum.blockByNumber(heads.finalized.number)).hash !== heads.finalized.hash) fail('FINALITY_CHANGED');
    if (end !== epochWindow(Number(score.epoch)).end || end !== Number(score.expiry) + 1) fail('DEADLINE_MISMATCH');
    return { end, canonical, score, terminalRoot: v.terminalRoot, digest: v.digest,
      data: encodeScore(score, authority.signature, replay.signature) };
  }

  /** Public relay by session ID. Optional supplied attestations are checked against canonical evidence. */
  async relay(id, publications) {
    if (this.#keeperStart !== undefined) fail('KEEPER_ONLY');
    if (!idValid(id)) fail('SESSION_ID');
    if (this.#db.prepare('SELECT 1 FROM replay_quarantines WHERE id=?').get(id)) fail('ORPHANED_SESSION');
    if (this.#validating.has(id)) fail('VALIDATION_IN_PROGRESS');
    if (this.#validating.size >= 4) fail('VALIDATION_BUSY');
    this.#validating.add(id);
    try {
      const heads = await this.#heads();
      const roles = await this.#roles(heads.finalized);
      const v = await this.#validate(id, heads, roles, publications);
      this.#canonicalReady();
      if (this.#db.prepare('SELECT 1 FROM replay_quarantines WHERE id=?').get(id)) fail('ORPHANED_SESSION');
      const outcome = v.canonical.scored ? await this.#chain.scoreOutcome(v.score, heads.finalized) : null;
      const closed = Math.max(this.#now(), heads.latest.timestamp) >= v.end;
      this.#atomic(() => {
        this.#observe(id, v.score.epoch, v.end);
        const existing = this.#db.prepare('SELECT payload,nonce FROM jobs WHERE id=?').get(id);
        if (existing && JSON.parse(existing.payload).digest !== v.digest) fail('OUTBOX_SCORE_CONFLICT');
        this.#db.prepare('INSERT OR IGNORE INTO jobs (id,kind,epoch,deadline,payload) VALUES (?,?,?,?,?)')
          .run(id, 'score', v.score.epoch, v.end, JSON.stringify({ score: v.score, data: v.data, digest: v.digest, terminalRoot: v.terminalRoot }));
        if (outcome && existing?.nonce == null) {
          this.#record(id, 'recorded', outcome);
        } else if (!existing && closed) {
          this.#record(id, 'late');
        } else if (!existing) {
          this.#db.prepare("UPDATE runs SET status='queued',reason=NULL WHERE id=?").run(id);
        }
      });
      return this.status(id);
    } finally { this.#validating.delete(id); }
  }

  /** Full cursor sweep catches evidence published late and inserts observations independently of attestation availability. */
  async discover({ limit = 32, pages = 1 } = {}) {
    if (this.#keeperStart !== undefined) return;
    if (!Number.isSafeInteger(pages) || pages < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('DISCOVERY_PAGE');
    if (this.#discovery) return;
    this.#discovery = true;
    try {
      let after = JSON.parse(this.#meta('cursor') ?? '{"at":0,"id":""}');
      for (let i = 0; i < pages; i++) {
        const rows = await this.#sources.runtime.index({ state: 'finished', after, limit });
        if (!Array.isArray(rows) || rows.length > limit) fail('TERMINAL_INDEX');
        for (const row of rows) {
          const { terminal_at: at, id } = row;
          if (!idValid(id) || !Number.isSafeInteger(at) || at < after.at || (at === after.at && id <= after.id))
            fail('TERMINAL_INDEX');
          const epoch = String(row.epoch);
          const window = epochWindow(Number(epoch));
          if (String(window.epoch) !== epoch || !Number.isSafeInteger(window.end)) fail('TERMINAL_INDEX');
          this.#observe(id, epoch, window.end);
          const status = this.status(id);
          if (['unsubmitted', 'censored'].includes(status.status)) {
            if (row.sealed && row.purchase_status === 'finalized') {
              try { await this.relay(id); }
              catch (e) {
                const reason = safeReason(e);
                this.#db.prepare("UPDATE runs SET reason=? WHERE id=? AND status IN ('unsubmitted','censored')")
                  .run(reason, id);
              }
            } else {
              this.#db.prepare("UPDATE runs SET reason=? WHERE id=? AND status IN ('unsubmitted','censored')")
                .run(row.sealed ? 'PURCHASE_NOT_CANONICAL' : 'WITNESS_UNSEALED', id);
            }
          }
          after = { at, id };
          this.#set('cursor', JSON.stringify(after));
        }
        if (rows.length < limit) { this.#set('cursor', '{"at":0,"id":""}'); break; }
      }
    } finally { this.#discovery = false; }
  }

  #public(row) {
    if (!row) return null;
    const outcome = row.outcome ? JSON.parse(row.outcome) : null;
    const payload = row.payload ? JSON.parse(row.payload) : null;
    const attempts = this.#db.prepare('SELECT hash,nonce,at FROM attempts WHERE job=? ORDER BY rowid').all(row.id);
    return { id: row.id, epoch: row.epoch, deadline: row.deadline, status: row.status, reason: row.reason,
      digest: payload?.digest, terminalRoot: payload?.terminalRoot,
      calldata: this.#db.prepare('SELECT 1 FROM replay_quarantines WHERE id=?').get(row.id) ? undefined : payload?.data, outcome, attempts };
  }

  status(id) {
    return this.#public(this.#db.prepare('SELECT r.*,j.outcome,j.payload FROM runs r LEFT JOIN jobs j USING(id) WHERE r.id=?').get(id));
  }

  history(id, { after = 0, limit = 100 } = {}) {
    if (!idValid(id) || !Number.isSafeInteger(after) || after < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('PUBLIC_PAGE');
    return this.#db.prepare('SELECT seq,at,status,reason FROM run_history WHERE id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(id, after, limit);
  }

  publicPage({ after = '', limit = 100 } = {}) {
    if ((after && !idValid(after)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('PUBLIC_PAGE');
    return this.#db.prepare('SELECT r.*,j.outcome,j.payload FROM runs r LEFT JOIN jobs j USING(id) WHERE r.id>? ORDER BY r.id LIMIT ?')
      .all(after, limit).map(r => this.#public(r));
  }

  settlementStatus(epoch) {
    const row = this.#db.prepare('SELECT id,epoch,deadline,status,outcome FROM jobs WHERE id=?').get('week:' + BigInt(epoch));
    return this.#public(row);
  }

  #record(id, status, outcome = null) {
    if (this.#db.prepare('SELECT 1 FROM replay_quarantines WHERE id=?').get(id)) status = 'orphaned';
    this.#db.prepare('UPDATE jobs SET status=?,nonce=NULL,outcome=? WHERE id=?').run(status, outcome && JSON.stringify(outcome), id);
    this.#db.prepare('UPDATE runs SET status=?,reason=NULL WHERE id=?').run(status, id);
  }

  async #eligibility(sessionId, score, terminalRoot) {
    return this.#sources.eligibility.check({ chainId: this.#chain.chainId, ledger: this.#chain.arcade,
      sessionId, score, terminalRoot });
  }

  #finishClaim(id, status, outcome = null) {
    this.#record(id, status, outcome);
    this.#db.prepare('UPDATE jobs SET deadline=0 WHERE id=?').run(id);
    this.#db.prepare('DELETE FROM claim_retries WHERE id=?').run(id);
  }

  #deferClaimRetry(id) {
    const retry = this.#db.prepare(`INSERT INTO claim_retries VALUES (?,1)
      ON CONFLICT(id) DO UPDATE SET failures=MIN(failures+1,8) RETURNING failures`).get(id);
    const delay = Math.min(3600, 30 * 2 ** (retry.failures - 1));
    this.#db.prepare('UPDATE jobs SET deadline=? WHERE id=?').run(this.#now() + delay, id);
  }

  async #scanDeferrals(finalized) {
    const from = Number(this.#meta('payoutCursor') ?? this.#keeperStart);
    const to = Math.min(from + 4999, finalized.number);
    if (to < from) return;
    const winners = new Set();
    for await (const winner of this.#chain.deferredWinners(from, to)) winners.add(winner);
    this.#atomic(() => {
      if (Number(this.#meta('payoutCursor') ?? this.#keeperStart) !== from) fail('OUTBOX_CHANGED');
      const queue = this.#db.prepare(`INSERT INTO jobs (id,kind,epoch,deadline,payload)
        VALUES (?,'claim','0',0,?) ON CONFLICT(id) DO UPDATE SET status='queued',outcome=NULL
        WHERE jobs.status='claimed'`);
      for (const winner of winners) {
        queue.run('claim:' + winner, JSON.stringify({ winner, data: encodeClaim(winner) }));
      }
      this.#set('payoutCursor', String(to + 1));
    });
  }

  async #dispatchClaim(heads, nonce) {
    await this.#scanDeferrals(heads.finalized);
    const jobs = this.#db.prepare(`SELECT * FROM jobs WHERE kind='claim' AND status='queued'
      AND deadline<=? ORDER BY deadline,rowid LIMIT 32`).all(this.#now());
    for (const job of jobs) {
      const { winner } = JSON.parse(job.payload);
      if (await this.#chain.unpaid(winner, heads.finalized) === '0') {
        this.#atomic(() => this.#finishClaim(job.id, 'claimed', {
          blockHash: heads.finalized.hash, blockNumber: heads.finalized.number,
        }));
        continue;
      }
      if (await this.#chain.unpaid(winner, heads.latest) === '0') continue;
      try { await this.#dispatch(job, heads.latest, nonce); return; }
      catch (error) {
        if (error.code !== 'SIMULATION_REJECTED') throw error;
        this.#atomic(() => this.#deferClaimRetry(job.id));
      }
    }
  }

  async #reconcile(job, heads, finalNonce) {
    const attempts = this.#db.prepare('SELECT body FROM attempts WHERE job=? AND nonce=? ORDER BY rowid DESC').all(job.id, job.nonce);
    for (const row of attempts) {
      const attempt = JSON.parse(row.body);
      const receipt = await this.#chain.receipt(attempt, heads);
      if (!receipt) continue;
      if (!receipt.finalized) return true;
      const payload = JSON.parse(job.payload);
      if (job.kind === 'claim') {
        const verified = receipt.status && !attempt.cancel
          ? await this.#chain.verifyOutcome({ ...job, ...payload }, receipt) : null;
        const outcome = { ...verified, hash: attempt.hash, blockHash: receipt.blockHash, blockNumber: receipt.blockNumber };
        const paid = await this.#chain.unpaid(payload.winner, heads.finalized) === '0';
        this.#atomic(() => {
          if (paid || verified) this.#finishClaim(job.id, paid ? 'claimed' : 'queued', outcome);
          else {
            this.#record(job.id, 'queued', outcome);
            this.#deferClaimRetry(job.id);
          }
        });
        return true;
      }
      if (receipt.status && !attempt.cancel) {
        const verified = await this.#chain.verifyOutcome({ ...job, ...payload }, receipt);
        const outcome = { ...verified, hash: attempt.hash, blockHash: receipt.blockHash, blockNumber: receipt.blockNumber };
        this.#atomic(() => {
          if (job.kind === 'score') {
            this.#record(job.id, 'recorded', outcome);
            return;
          }
          const actualEpoch = verified.epoch ?? verified.fromEpoch;
          if (actualEpoch === job.epoch) {
            this.#record(job.id, 'settled', outcome);
            return;
          }
          // A permissionless settle ahead of ours can advance the cursor between simulation and inclusion.
          const id = 'week:' + actualEpoch;
          this.#db.prepare('INSERT OR IGNORE INTO jobs (id,kind,epoch,deadline,payload) VALUES (?,?,?,?,?)')
            .run(id, 'settle', actualEpoch, epochWindow(Number(actualEpoch)).end, job.payload);
          this.#record(job.id, 'advanced', outcome);
          this.#record(id, 'settled', outcome);
        });
      } else {
        const score = job.kind === 'score';
        const outcome = score ? await this.#chain.scoreOutcome(payload.score, heads.finalized) : null;
        const advanced = !score && BigInt(await this.#chain.next(heads.finalized)) > BigInt(job.epoch);
        const status = outcome ? 'recorded' : advanced ? 'advanced' :
          score && heads.finalized.timestamp >= job.deadline ? 'late' : 'queued';
        this.#atomic(() => this.#record(job.id, status, outcome ?? {
          hash: receipt.transactionHash, blockHash: receipt.blockHash, blockNumber: receipt.blockNumber, cancelled: attempt.cancel, reverted: receipt.status === 0,
        }));
      }
      return true;
    }
    if (finalNonce > BigInt(job.nonce)) fail('UNKNOWN_NONCE_CONSUMPTION');
    return false;
  }

  async #dispatch(job, head, nonce) {
    this.#canonicalReady();
    const c = this.#chain;
    const from = this.#signer.address;
    const previousRow = this.#db.prepare('SELECT at,body FROM attempts WHERE job=? AND nonce=? ORDER BY rowid DESC LIMIT 1')
      .get(job.id, Number(nonce));
    const previous = previousRow && JSON.parse(previousRow.body);
    const payload = JSON.parse(job.payload);
    let cancel;
    if (job.kind === 'score') {
      cancel = !!this.#db.prepare('SELECT 1 FROM replay_quarantines WHERE id=?').get(job.id) ||
        Math.max(this.#now(), head.timestamp) >= job.deadline || (await c.entry(BigInt(job.id), head)).scored;
      if (!cancel && await this.#eligibility(job.id, payload.score, payload.terminalRoot) !== true) {
        if (!previous) fail('ELIGIBILITY_UNAVAILABLE');
        cancel = true;
      }
    } else if (job.kind === 'claim') {
      cancel = await c.unpaid(payload.winner, head) === '0';
    } else {
      cancel = await c.next(head) !== job.epoch;
    }
    if (cancel && !previous) return;
    if (!this.#mode || await this.#approve({ chainId: c.chainId, ledger: c.arcade, signer: from }) !== true) return;
    if (await c.signerCode(from, head) !== '0x') fail('TRANSACTION_SIGNER_NOT_EOA');
    if (previous && this.#now() - previousRow.at < this.#bump && previous.cancel === cancel) {
      if (BigInt(previous.fee) > this.#limits.fee) fail('FUNDING_OR_FEE_CAP');
      if (cancel || job.kind !== 'score' || this.#now() < job.deadline) await c.send(previous);
      return;
    }
    if (previous && this.#db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE job=? AND nonce=?')
        .get(job.id, Number(nonce)).n >= MAX_ATTEMPTS) fail('REPLACEMENT_LIMIT');
    const data = cancel ? '0x' : payload.data;
    const to = cancel ? from : c.arcade;
    if (!cancel) {
      let result;
      try { result = await c.simulate(data, from, head); }
      catch (e) { if (e.code === 'RPC_ERROR') fail('SIMULATION_REJECTED'); throw e; }
      const valid = job.kind === 'settle' ? decodeSingle('uint256', result) === job.epoch :
        job.kind === 'claim' ? BigInt(decodeSingle('uint256', result)) > 0n : result === '0x';
      if (!valid) fail('SIMULATION_RESULT');
    }
    const { gas, tip, fee } = await c.pricing(from, to, data, head, previous, this.#limits);
    const signed = await signTransaction({ chainId: c.chainId, nonce, tip, fee, gas, to, data }, this.#signer);
    if (!cancel && job.kind === 'score' && this.#now() >= job.deadline) return;
    const attempt = { ...signed, tip: String(tip), fee: String(fee), to, from, data, cancel };
    this.#atomic(() => {
      const live = this.#db.prepare('SELECT nonce,status FROM jobs WHERE id=?').get(job.id);
      const last = this.#db.prepare('SELECT body FROM attempts WHERE job=? AND nonce=? ORDER BY rowid DESC LIMIT 1')
        .get(job.id, Number(nonce));
      if (live.nonce !== job.nonce || live.status !== job.status || last?.body !== previousRow?.body) fail('OUTBOX_CHANGED');
      this.#db.prepare("UPDATE jobs SET nonce=?, status='broadcast' WHERE id=?").run(Number(nonce), job.id);
      this.#db.prepare("UPDATE runs SET status='broadcast',reason=NULL WHERE id=?").run(job.id);
      this.#db.prepare('INSERT INTO attempts VALUES (?,?,?,?,?)').run(attempt.hash, job.id, Number(nonce), this.#now(), JSON.stringify(attempt));
    });
    if (await this.#approve({ chainId: c.chainId, ledger: c.arcade, signer: from }) === true &&
        (cancel || job.kind !== 'score' || this.#now() < job.deadline)) await c.send(attempt);
  }

  async tick() {
    if (this.#running) fail('OUTBOX_BUSY');
    this.#running = true;
    try {
      const c = this.#chain;
      const heads = await this.#heads();
      const { latest, finalized } = heads;
      if (this.#keeperStart === undefined) await this.#roles(finalized);
      else await c.contractIdentity(finalized);
      this.#db.prepare("UPDATE runs SET status='censored' WHERE status='unsubmitted' AND deadline<=?").run(finalized.timestamp);
      const from = this.#signer.address;
      const [nonce, finalNonce] = await Promise.all([c.nonce(from, latest), c.nonce(from, finalized)]);
      if (nonce < finalNonce || nonce > BigInt(Number.MAX_SAFE_INTEGER)) fail('NONCE_RANGE');
      const outstanding = this.#db.prepare('SELECT * FROM jobs WHERE nonce IS NOT NULL ORDER BY nonce').all();
      const occupied = new Set();
      for (const job of outstanding) {
        if (await this.#reconcile(job, heads, finalNonce)) occupied.add(job.nonce);
      }
      const pending = this.#db.prepare('SELECT * FROM jobs WHERE nonce=?').get(Number(nonce));
      if (pending) {
        if (occupied.has(pending.nonce) || (pending.kind === 'claim' && pending.deadline > this.#now())) return;
        try { await this.#dispatch(pending, latest, nonce); }
        catch (error) {
          if (pending.kind !== 'claim' || error.code !== 'SIMULATION_REJECTED') throw error;
          this.#atomic(() => this.#deferClaimRetry(pending.id));
        }
        return;
      }
      if (this.#mode && await c.hasUnknownPending(from, nonce)) fail('UNKNOWN_PENDING_NONCE');
      if (this.#settleWeeks) {
        const epoch = await c.next(latest);
        const deadline = await c.end(epoch, latest);
        if (deadline !== epochWindow(Number(epoch)).end) fail('DEADLINE_MISMATCH');
        if (latest.timestamp >= deadline && epoch === await c.next(finalized)) {
          const id = 'week:' + epoch;
          this.#db.prepare('INSERT OR IGNORE INTO jobs (id,kind,epoch,deadline,payload) VALUES (?,?,?,?,?)')
            .run(id, 'settle', epoch, deadline, JSON.stringify({ data: SETTLE }));
          const settlement = this.#db.prepare("SELECT * FROM jobs WHERE id=? AND status='queued'").get(id);
          if (settlement) { await this.#dispatch(settlement, latest, nonce); return; }
        }
      }
      if (this.#keeperStart !== undefined) {
        await this.#dispatchClaim(heads, nonce);
        return;
      }
      const scores = this.#db.prepare(`SELECT * FROM jobs WHERE kind='score'
        AND (status='queued' OR (status='late' AND outcome IS NULL)) ORDER BY deadline,rowid`).iterate();
      for (const job of scores) {
        const { score } = JSON.parse(job.payload);
        const outcome = await c.scoreOutcome(score, finalized);
        if (outcome) { this.#atomic(() => this.#record(job.id, 'recorded', outcome)); continue; }
        if (finalized.timestamp >= job.deadline) {
          this.#atomic(() => this.#record(job.id, 'late', { checkedThrough: finalized.hash }));
          continue;
        }
        if (Math.max(this.#now(), latest.timestamp) >= job.deadline || (await c.entry(BigInt(job.id), latest)).scored) continue;
        try { await this.#dispatch(job, latest, nonce); return; }
        catch (e) {
          if (!['SIMULATION_REJECTED', 'ELIGIBILITY_UNAVAILABLE'].includes(e.code)) throw e;
          this.#db.prepare("UPDATE runs SET reason=? WHERE id=? AND status='queued'").run(e.code, job.id);
        }
      }
    } finally { this.#running = false; }
  }

  /** Integration runner; callers own cancellation and publish publicPage on the API. */
  async run({ signal, intervalMs, onError }) {
    if (!signal || !Number.isSafeInteger(intervalMs) || intervalMs < 1 || typeof onError !== 'function') fail('RUN_CONFIG');
    const loop = async operation => {
      while (!signal.aborted) {
        try { await operation(); } catch (e) { onError(safeReason(e)); }
        if (signal.aborted) return;
        await new Promise(resolve => {
          const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
          const timer = setTimeout(finish, intervalMs);
          signal.addEventListener('abort', finish, { once: true });
          if (signal.aborted) finish();
        });
      }
    };
    await Promise.all([loop(() => this.tick()),
      ...(this.#keeperStart === undefined ? [loop(() => this.discover())] : [])]);
  }
}
