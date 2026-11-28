// PEPE RUN Ethereum chain indexer and finality adapter.
//
// Reads RunArcade logs only below the finalized head that two independent providers agree on, persists
// a log cursor + block hashes + idempotency keys, rolls back projections on any canonical mismatch,
// and delivers finalized purchases / admission uses / reorgs / settlements to the store and admission
// services through a durable outbox. See README.md for the interface.
import {
  ACTION, DEV, SINK, SKU_PERMANENT_LAST, SKU_ROYAL, TOPICS, decodeEntry, decodeLog, decodePurchaseCalldata,
  decodeSingle, decodeWeek, encodeCall,
} from './abi.mjs';
import { JsonRpcClient, ProviderQuorum, RpcError } from './rpc.mjs';
import { openIndexerDb, transaction } from './db.mjs';
import { validateConfig, configFromEnv } from './config.mjs';
import { makeRecovery, recoveryBody, RECOVERY_SINKS } from '../../backend/store/canonical.mjs';
import { epochOf } from '../../backend/protocol/schedule.mjs';
import { admissionDigest, canonicalJSON, seedCommitment, SEED_BLOCK_OFFSET } from '../../backend/protocol/hashing.mjs';

export { JsonRpcClient, ProviderQuorum, RpcError, validateConfig, configFromEnv };
export * as abi from './abi.mjs';

export class IndexerError extends Error {
  constructor(code, message = code, details) { super(message); this.code = code; this.name = 'IndexerError'; this.details = details; }
}
const fail = (code, msg, details) => { throw new IndexerError(code, msg, details); };

/** RunArcade.MAX_SCORE_METERS = 432000 * 18000 / 60 / 1000. */
export const MAX_SCORE_METERS = 129_600;
const MAX_REORG_WALK = 10_000;
const MAX_OUTBOX_BATCH = 500;
const PAGE_LIMIT = 100;
const EVENT_TOPICS = new Set(TOPICS);

const lid = (l) => `${l.blockHash}:${l.logIndex}`;
const entryKeyOf = (chainId, txHash, logIndex) => `${chainId}:${txHash}:${logIndex}`;
const toSafe = (dec, label) => { const n = BigInt(dec); if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail('INVARIANT_VIOLATION', `${label} exceeds safe range`); return Number(n); };
const addrOf = (v) => { if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) fail('INVALID_ARGUMENT', 'wallet'); return v.toLowerCase(); };
const decOf = (v, label = 'value') => {
  const s = typeof v === 'bigint' ? v.toString() : String(v);
  if (!/^(0|[1-9][0-9]{0,77})$/.test(s)) fail('INVALID_ARGUMENT', label);
  return s;
};
const limitOf = (n = 50) => { if (!Number.isSafeInteger(n) || n < 1 || n > PAGE_LIMIT) fail('INVALID_ARGUMENT', `limit must be 1..${PAGE_LIMIT}`); return n; };

export class ChainIndexer {
  #cfg; #q; #db; #sinks; #clock; #unit = null; #lastSync = null; #lastError = null; #started = false; #busy = null; #suspect = false;

  /**
   * @param {object} o
   * @param {object} o.config  validateConfig() output or raw config
   * @param {ProviderQuorum} [o.quorum] defaults to JsonRpcClients built from config.providers
   * @param {{store?, admission?}} [o.sinks] legacy optional store and admission sinks; attach all four recovery sinks before sync.
   * @param {() => number} [o.clock] milliseconds
   */
  constructor({ config, quorum, sinks = {}, clock = Date.now } = {}) {
    this.#cfg = validateConfig(config);
    this.#q = quorum ?? new ProviderQuorum(this.#cfg.providers.map(p => new JsonRpcClient(p)), { chainId: this.#cfg.chainId });
    this.#sinks = sinks; this.#clock = clock;
    this.#db = openIndexerDb(this.#cfg.databasePath);
  }
  get config() { return this.#cfg; }
  /** Assembly binds these after constructing the projection/settlement adapters. Never public HTTP. */
  attachRecoverySinks(sinks) {
    for (const name of RECOVERY_SINKS) if (sinks[name]) this.#sinks[name] = sinks[name];
  }
  canonicalStatus() {
    const pending = this.#get("SELECT COUNT(*) AS n FROM recoveries WHERE status='pending'").n;
    const deliveries = this.#get("SELECT COUNT(*) AS n FROM outbox WHERE status='pending'").n;
    const blocked = this.#meta('recovery_blocked') ?? null;
    const auditPending = Number(this.#meta('receipt_audit_block') ?? this.#cfg.deploymentBlock - 1) < (this.#cursor()?.number ?? this.#cfg.deploymentBlock - 1);
    const ready = this.#started && !this.#suspect && !blocked && !pending && !deliveries && !auditPending && !this.#lastError && this.#freshness().status === 'ok';
    return { ready, pending, deliveries, blocked, auditPending };
  }
  /** Evidence-cache generation, available only while the coordinator is ready. */
  canonicalVersion() {
    return this.canonicalStatus().ready === true
      ? this.#get('SELECT COALESCE(MAX(generation),0) AS n FROM recoveries').n
      : null;
  }
  #requireReconciled() {
    const blocked = this.#meta('recovery_blocked');
    if (blocked) fail(blocked);
    if (this.#get("SELECT 1 FROM recoveries WHERE status='pending'")) fail('CANONICAL_RECOVERY_PENDING');
  }
  close() { this.#db.close(); }

  #get(sql, ...a) { return this.#db.prepare(sql).get(...a); }
  #all(sql, ...a) { return this.#db.prepare(sql).all(...a); }
  #run(sql, ...a) { return this.#db.prepare(sql).run(...a); }
  #meta(key) { return this.#get('SELECT value FROM meta WHERE key=?', key)?.value; }
  #setMeta(key, value) { this.#run('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value)); }
  #cursor() {
    const n = this.#meta('cursor_block');
    return n === undefined ? null : { number: Number(n), hash: this.#meta('cursor_hash') || null };
  }

  /** Single-flight wrapper: sync, resolve and head checks never interleave their DB writes. */
  async #exclusive(fn) {
    while (this.#busy) await this.#busy.catch(() => {});
    const p = fn(); this.#busy = p;
    try { return await p; } finally { if (this.#busy === p) this.#busy = null; }
  }

  // ---------------------------------------------------------------- startup
  /** Verify chain and deployment on both providers at the agreed finalized head, then pin them. */
  async start() {
    return this.#exclusive(async () => {
      const c = this.#cfg;
      await this.#q.verifyChain();
      const head = await this.#q.finalizedHead();
      if (head.number < c.deploymentBlock) fail('DEPLOYMENT_NOT_FINALIZED', `deployment block ${c.deploymentBlock} is above finalized ${head.number}`);
      const at = head.hash;
      if ((await this.#q.code(c.arcade, at)) === '0x') fail('DEPLOYMENT_MISMATCH', 'no RunArcade code at configured address');
      if ((await this.#q.code(c.verifier, at)) === '0x') fail('DEPLOYMENT_MISMATCH', 'no RunVerifier code at configured address');
      const call = async (to, name, type) => decodeSingle(type, await this.#q.call(to, encodeCall(name), at));
      const checks = [
        ['IMD', await call(c.arcade, 'IMD', 'address'), c.imd], ['VERIFIER', await call(c.arcade, 'VERIFIER', 'address'), c.verifier],
        ['RULES_HASH', await call(c.arcade, 'RULES_HASH', 'bytes32'), c.rulesHash], ['verifier.RULES_HASH', await call(c.verifier, 'RULES_HASH', 'bytes32'), c.rulesHash],
        ['SINK', await call(c.arcade, 'SINK', 'address'), SINK], ['DEV', await call(c.arcade, 'DEV', 'address'), DEV],
      ];
      for (const [k, got, want] of checks) if (got !== want) fail('DEPLOYMENT_MISMATCH', `${k} on chain is ${got}, expected ${want}`);
      const unit = BigInt(await call(c.arcade, 'UNIT', 'uint256'));
      if (unit === 0n || unit % 4n !== 0n) fail('DEPLOYMENT_MISMATCH', 'UNIT');
      // The deployment block is exact: code exists there and not one block earlier, so no log is skipped.
      const dep = await this.#q.blockByNumber(c.deploymentBlock), prev = await this.#q.blockByNumber(c.deploymentBlock - 1);
      if ((await this.#q.code(c.arcade, dep.hash)) === '0x' || (await this.#q.code(c.arcade, prev.hash)) !== '0x') fail('DEPLOYMENT_MISMATCH', 'deploymentBlock is not the RunArcade creation block');
      const pin = canonicalJSON({ chainId: c.chainId, arcade: c.arcade, verifier: c.verifier, imd: c.imd, rulesHash: c.rulesHash, deploymentBlock: c.deploymentBlock, unit: unit.toString() });
      transaction(this.#db, () => {
        const old = this.#meta('deployment');
        if (old !== undefined && old !== pin) fail('CONFIG_MISMATCH', 'database is pinned to a different deployment');
        if (old === undefined) {
          this.#setMeta('deployment', pin);
          this.#setMeta('cursor_block', c.deploymentBlock - 1);
          this.#setMeta('cursor_hash', prev.hash);
          this.#run('INSERT OR REPLACE INTO blocks VALUES (?,?,?,?)', prev.number, prev.hash, prev.parentHash, prev.timestamp);
        }
      });
      this.#unit = unit; this.#started = true;
      return { chainId: c.chainId, head, unit: unit.toString() };
    });
  }
  #requireStarted() { if (!this.#started) fail('NOT_STARTED', 'call start() first'); }

  // ---------------------------------------------------------------- finality
  async #agreedHead() {
    await this.#q.verifyChain();
    const head = await this.#q.finalizedHead();
    const ageS = Math.floor(this.#clock() / 1000) - head.timestamp;
    if (ageS < 0) fail('RPC_BAD_RESPONSE', 'finalized head is in the future');
    if (ageS > this.#cfg.maxHeadAgeSeconds) fail('FINALITY_STALE', `finalized head is ${ageS}s old`);
    return head;
  }

  /** admission finalitySource: corroborated finalized head, or a non-agreed status (never a guess). */
  async getFinalizedHead() {
    try {
      const head = await this.#agreedHead();
      const cur = this.#cursor();
      const version = this.canonicalVersion();
      if (cur && head.number < cur.number) {
        this.#suspect = true;
        return { status: 'regressed', chainId: this.#cfg.chainId };
      }
      this.#requireStarted();
      this.#requireReconciled();
      if (version === null) fail('CANONICAL_NOT_READY');
      const canonical = await this.#q.blockByNumber(cur.number);
      if (canonical.hash !== cur.hash || (cur.number === head.number && head.hash !== cur.hash)) {
        if (this.#cursor().hash === cur.hash) this.#suspect = true;
        fail('CANONICAL_MISMATCH', 'sync required before issuing admissions');
      }
      if (cur.number !== head.number || this.canonicalVersion() !== version || this.#cursor().hash !== cur.hash) {
        fail('CANONICAL_NOT_READY');
      }
      return { status: 'agreed', chainId: this.#cfg.chainId, blockNumber: head.number, blockHash: head.hash, timestamp: head.timestamp, observedAt: Math.floor(this.#clock() / 1000) };
    } catch (e) {
      return { status: e.code === 'RPC_DISAGREEMENT' ? 'disagreement' : e.code === 'WRONG_CHAIN' ? 'wrong-chain' : 'unavailable', chainId: this.#cfg.chainId, reason: e.code ?? 'ERROR' };
    }
  }

  async #assertCanonical(block) {
    if ((await this.#q.blockByNumber(block.number)).hash !== block.hash) {
      this.#suspect = true;
      fail('CANONICAL_MISMATCH', 'block changed during read');
    }
  }

  // ---------------------------------------------------------------- sync
  /** Index up to maxPages pages below the agreed finalized head, then deliver the outbox. */
  async syncOnce({ maxPages = this.#cfg.maxPagesPerSync } = {}) {
    this.#requireStarted();
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > this.#cfg.maxPagesPerSync) fail('INVALID_ARGUMENT', 'maxPages');
    return this.#exclusive(async () => {
      try {
        const r = await this.#sync(maxPages);
        this.#lastError = null;
        this.#suspect = false;
        return { ...r, canonicalReady: this.canonicalStatus().ready };
      } catch (e) {
        this.#lastError = { code: e.code ?? 'ERROR', message: String(e.message).slice(0, 300), at: this.#clock() };
        await this.#drain({ reorgOnly: true });
        throw e;
      }
    });
  }

  async #sync(maxPages) {
    if (this.#meta('recovery_blocked')) fail(this.#meta('recovery_blocked'));
    const head = await this.#agreedHead();
    let cur = this.#cursor();
    if (head.number < cur.number) fail('FINALITY_REGRESSION', `agreed finalized ${head.number} is below cursor ${cur.number}`);
    const reorgs = [];
    const canon = await this.#q.blockByNumber(cur.number);
    if (canon.hash !== cur.hash) { reorgs.push(await this.#rollback(cur.number, cur.hash, canon.hash)); cur = this.#cursor(); }
    if (!await this.#auditStored(maxPages)) return { head, cursor: cur, pages: 0, logs: 0, caughtUp: false, reorgs,
      delivery: { delivered: 0, failed: 0, waiting: 0 }, canonicalReady: false, reason: 'RECEIPT_AUDIT_PENDING' };
    let pages = 0, logsIndexed = 0;
    while (cur.number < head.number && pages < maxPages) {
      const from = cur.number + 1;
      let to = Math.min(head.number, cur.number + this.#cfg.pageBlocks);
      let logs, end;
      for (;;) {
        end = await this.#q.blockByNumber(to);
        logs = await this.#q.logs({ address: this.#cfg.arcade, topics: TOPICS, fromBlock: from, toBlock: to });
        if (logs) break;
        to = from + Math.floor((to - from) / 2);
      }
      const blocks = new Map(), receiptLogs = [];
      let parent = cur.hash;
      for (let n = from; n <= to; n++) {
        const { block, logs: allLogs } = await this.#q.completeBlock(n);
        if (block.parentHash !== parent) fail('CANONICAL_MISMATCH', 'page no longer extends cursor');
        parent = block.hash; blocks.set(n, block);
        receiptLogs.push(...allLogs.filter(l => l.address === this.#cfg.arcade && EVENT_TOPICS.has(l.topics[0])));
      }
      if (parent !== end.hash) fail('CANONICAL_MISMATCH', 'page changed during receipt read');
      if (canonicalJSON(logs, 16 << 20) !== canonicalJSON(receiptLogs, 16 << 20)) {
        fail('MISSED_LOGS', 'log query differs from complete block receipts');
      }
      const facts = await this.#gather(logs, head);
      const lastEntry = decodeSingle('uint256', await this.#q.call(this.#cfg.arcade, encodeCall('lastEntryId'), end.hash));
      const views = await this.#contractViews(facts, end);
      await this.#assertCanonical(end);
      await this.#assertCanonical(head);
      transaction(this.#db, () => {
        const stored = this.#cursor();
        if (stored.number !== cur.number || stored.hash !== cur.hash) fail('CURSOR_CHANGED', 'another writer advanced the index');
        for (const b of blocks.values()) this.#run('INSERT OR REPLACE INTO blocks VALUES (?,?,?,?)', b.number, b.hash, b.parentHash, b.timestamp);
        for (const f of facts) this.#apply(f);
        const indexed = this.#get('SELECT MAX(entry_id) AS id FROM entries').id ?? 0;
        if (String(indexed) !== lastEntry) fail('MISSED_LOGS', 'indexed last entry differs from finalized lastEntryId');
        this.#checkViews(views);
        this.#setMeta('cursor_block', to); this.#setMeta('cursor_hash', end.hash);
        this.#setMeta('receipt_audit_block', to);
      });
      cur = { number: to, hash: end.hash }; pages++; logsIndexed += logs.length;
    }
    await this.#assertCanonical(head);
    if (cur.number === head.number) {
      this.#checkViews(await this.#contractViews([], head));
      await this.#assertCanonical(head);
    }
    const delivery = await this.#drain();
    this.#lastSync = { blockNumber: cur.number, blockHash: cur.hash, head: { number: head.number, hash: head.hash }, observedAt: this.#clock() };
    if (this.#get("SELECT 1 FROM recoveries WHERE status='pending'")) this.#suspect = true;
    await this.#completeRecoveries(cur.number === head.number);
    await this.#assertCanonical(head);
    return { head: { number: head.number, hash: head.hash }, cursor: cur, pages, logs: logsIndexed, caughtUp: cur.number === head.number, reorgs, delivery, canonicalReady: this.canonicalStatus().ready };
  }

  /** Upgrades audit the existing journal in bounded pages before any new delivery or readiness. */
  async #auditStored(maxPages) {
    let n = Number(this.#meta('receipt_audit_block') ?? this.#cfg.deploymentBlock - 1);
    const cursor = this.#cursor();
    for (let page = 0; n < cursor.number && page < maxPages; page++) {
      const to = Math.min(cursor.number, n + this.#cfg.pageBlocks);
      const receipts = [], blocks = [];
      let parent = (await this.#q.blockByNumber(n)).hash;
      for (let height = n + 1; height <= to; height++) {
        const { block, logs } = await this.#q.completeBlock(height);
        if (block.parentHash !== parent) fail('CANONICAL_MISMATCH');
        parent = block.hash;
        blocks.push(block);
        receipts.push(...logs.filter(l => l.address === this.#cfg.arcade && EVENT_TOPICS.has(l.topics[0])));
      }
      const stored = this.#all('SELECT * FROM logs WHERE block_number>? AND block_number<=? ORDER BY block_number,log_index', n, to)
        .map(r => ({ ...JSON.parse(r.raw_json), blockHash: r.block_hash, transactionIndex: r.tx_index, logIndex: r.log_index }));
      if (canonicalJSON(receipts, 16 << 20) !== canonicalJSON(stored, 16 << 20)) fail('MISSED_LOGS', 'existing journal fails complete receipt audit');
      await this.#assertCanonical(cursor);
      transaction(this.#db, () => {
        for (const block of blocks) this.#run('INSERT OR REPLACE INTO blocks VALUES (?,?,?,?)', block.number, block.hash, block.parentHash, block.timestamp);
        this.#setMeta('receipt_audit_block', to);
      });
      n = to;
    }
    return n === cursor.number;
  }

  async #contractViews(facts, block) {
    const wallets = new Set(this.#all('SELECT DISTINCT wallet FROM admissions').map(r => r.wallet));
    const epochs = new Set(this.#all(`SELECT epoch FROM distributions UNION SELECT epoch FROM donations
      UNION SELECT epoch FROM settlements UNION SELECT to_epoch FROM settlements WHERE to_epoch IS NOT NULL`).map(r => r.epoch));
    epochs.add(String(epochOf(block.timestamp)));
    for (const f of facts) {
      if (f.args.wallet) wallets.add(f.args.wallet);
      for (const k of ['epoch', 'fromEpoch', 'toEpoch']) if (f.args[k] !== undefined) epochs.add(f.args[k]);
    }
    const inventory = [], weeks = [];
    for (const wallet of wallets) {
      const read = name => this.#q.call(this.#cfg.arcade, encodeCall(name, ['address'], [wallet]), block.hash);
      inventory.push({ wallet, mask: decodeSingle('uint256', await read('skinMask')),
        royal: decodeSingle('uint256', await read('royalEpochPlusOne')) });
    }
    for (const epoch of epochs) weeks.push({ epoch,
      ...decodeWeek(await this.#q.call(this.#cfg.arcade, encodeCall('weekOf', ['uint256'], [epoch]), block.hash)) });
    const liabilities = decodeSingle('uint256', await this.#q.call(this.#cfg.arcade, encodeCall('liabilities'), block.hash));
    return { inventory, weeks, liabilities };
  }

  #checkViews({ inventory, weeks, liabilities }) {
    const totals = this.#all(`SELECT jackpot AS amount FROM distributions UNION ALL SELECT amount FROM donations
      UNION ALL SELECT '-' || amount AS amount FROM settlements WHERE kind='won'`);
    if (String(totals.reduce((sum, r) => sum + BigInt(r.amount), 0n)) !== liabilities) fail('CONTRACT_VIEW_MISMATCH', 'global liabilities differ from finalized contract view');
    for (const { wallet, mask, royal } of inventory) {
      const indexed = this.#all('SELECT sku FROM skins WHERE wallet=?', wallet).reduce((m, r) => m | (1n << BigInt(r.sku)), 0n);
      const last = this.#get('SELECT epoch FROM royals WHERE wallet=? ORDER BY block_number DESC,log_index DESC LIMIT 1', wallet);
      if (String(indexed) !== mask || String(last ? BigInt(last.epoch) + 1n : 0n) !== royal) {
        fail('CONTRACT_VIEW_MISMATCH', 'skin/Royal inventory differs from finalized contract view');
      }
    }
    for (const w of weeks) {
      const settled = !!this.#get('SELECT 1 FROM settlements WHERE epoch=?', w.epoch);
      const leader = this.#get('SELECT entry_id,distance FROM scores WHERE epoch=? ORDER BY distance DESC,entry_id ASC LIMIT 1', w.epoch);
      const contributions = this.#all(`SELECT jackpot AS amount FROM distributions WHERE epoch=?
        UNION ALL SELECT amount FROM donations WHERE epoch=? UNION ALL SELECT amount FROM settlements WHERE to_epoch=?`, w.epoch, w.epoch, w.epoch);
      const pot = settled ? 0n : contributions.reduce((s, r) => s + BigInt(r.amount), 0n);
      if (w.pot !== String(pot) || w.settled !== settled || w.bestEntryId !== String(leader?.entry_id ?? 0) ||
          w.bestMeters !== String(leader?.distance ?? 0)) fail('CONTRACT_VIEW_MISMATCH', 'week pot/leader/settlement differs from finalized contract view');
    }
  }

  /** Decode a page and fetch per-transaction facts (receipt, calldata, entryOf) from both providers. */
  async #gather(logs, head) {
    const byTx = new Map();
    for (const l of logs) {
      const d = decodeLog(l);
      if (!d) fail('DECODE_FAILED', `unknown topic in ${lid(l)}`);
      if (!byTx.has(l.transactionHash)) byTx.set(l.transactionHash, []);
      byTx.get(l.transactionHash).push({ log: l, ev: d });
    }
    const facts = [];
    for (const [txHash, items] of byTx) {
      items.sort((a, b) => a.log.logIndex - b.log.logIndex);
      const { blockHash, blockNumber } = items[0].log;
      const receipt = await this.#q.receipt(txHash);
      if (receipt.status !== 1 || receipt.transactionHash !== txHash ||
          receipt.blockNumber !== blockNumber || receipt.blockHash !== blockHash) {
        fail('INVARIANT_VIOLATION', `receipt ${txHash} is not successful in the canonical block`);
      }
      const inReceipt = receipt.logs.filter(l => l.address === this.#cfg.arcade && EVENT_TOPICS.has(l.topics[0]));
      const inPage = items.map(i => i.log);
      if (canonicalJSON(inReceipt, 16 << 20) !== canonicalJSON(inPage, 16 << 20)) fail('MISSED_LOGS', `logs for ${txHash} differ from its receipt`);
      const purchaseTx = items.some(i => i.ev.name === 'AdmissionConsumed');
      let tx = null;
      if (purchaseTx) {
        tx = await this.#q.transaction(txHash);
        if (tx.hash !== txHash || tx.blockHash !== items[0].log.blockHash) fail('INVARIANT_VIOLATION', `transaction ${txHash} block mismatch`);
      }
      const admissions = items.filter(i => i.ev.name === 'AdmissionConsumed').length;
      const calldata = tx && tx.to === this.#cfg.arcade && admissions === 1 ? decodePurchaseCalldata(tx.input) : null;
      for (let i = 0; i < items.length; i++) {
        const { log, ev } = items[i];
        if (ev.name === 'AdmissionConsumed') {
          const sale = items[i - 1], dist = items[i + 1];
          facts.push(await this.#purchaseFact(log, ev.args, sale, dist, calldata, head));
          i++; // Distributed consumed with this purchase
        } else if (['EntryPurchased', 'SkinPurchased', 'RoyalPurchased'].includes(ev.name)) {
          if (items[i + 1]?.ev.name !== 'AdmissionConsumed') fail('INVARIANT_VIOLATION', `${ev.name} without AdmissionConsumed in ${txHash}`);
        } else if (ev.name === 'Distributed') {
          fail('INVARIANT_VIOLATION', `Distributed without purchase in ${txHash}`);
        } else facts.push({ kind: ev.name, log, args: ev.args });
      }
    }
    return facts;
  }

  async #purchaseFact(log, a, sale, dist, calldata, head) {
    const unit = this.#unit, action = Number(a.action);
    const want = { [ACTION.ENTRY]: 'EntryPurchased', [ACTION.SKIN]: 'SkinPurchased', [ACTION.ROYAL]: 'RoyalPurchased' }[action];
    if (!want || sale?.ev.name !== want || sale.log.logIndex !== log.logIndex - 1) fail('INVARIANT_VIOLATION', `AdmissionConsumed ${lid(log)} not paired with ${want ?? 'a sale'}`);
    // IMD Transfer logs can occupy global log indices between these Arcade events.
    if (dist?.ev.name !== 'Distributed') fail('INVARIANT_VIOLATION', `AdmissionConsumed ${lid(log)} without Distributed`);
    const s = sale.ev.args, d = dist.ev.args;
    const price = BigInt(s.price);
    const expected = unit * ({ 1: 1n, 2: 5n, 3: 10n })[action];
    if (price !== expected) fail('INVARIANT_VIOLATION', `price ${price} != ${expected}`);
    if (BigInt(d.jackpot) !== price / 2n || BigInt(d.burned) !== price / 4n || BigInt(d.developer) !== price / 4n || d.epoch !== a.epoch) fail('INVARIANT_VIOLATION', 'distribution is not 50/25/25 for the purchase epoch');
    if (s.wallet !== undefined && s.wallet !== a.wallet) fail('INVARIANT_VIOLATION', 'sale wallet mismatch');
    if (a.rulesHash !== this.#cfg.rulesHash) fail('INVARIANT_VIOLATION', 'rules hash mismatch');
    if (action === ACTION.ENTRY) { if (s.entryId !== a.entryId || s.epoch !== a.epoch || a.entryId === '0') fail('INVARIANT_VIOLATION', 'entry pairing'); }
    else if (a.entryId !== '0') fail('INVARIANT_VIOLATION', 'non-game admission with entry id');
    if (action === ACTION.SKIN && (s.sku !== a.sku || BigInt(a.sku) < 1n || BigInt(a.sku) > SKU_PERMANENT_LAST)) fail('INVARIANT_VIOLATION', 'skin sku');
    if (action === ACTION.ROYAL && (s.epoch !== a.epoch || BigInt(a.sku) !== SKU_ROYAL)) fail('INVARIANT_VIOLATION', 'royal sku/epoch');
    let digest = null;
    if (calldata) {
      for (const k of ['wallet', 'action', 'sku', 'epoch', 'nonce', 'rulesHash', 'termsHash', 'policyHash', 'seedCommitment']) {
        if (String(calldata[k]) !== String(a[k])) fail('INVARIANT_VIOLATION', `calldata ${k} differs from AdmissionConsumed`);
      }
      digest = admissionDigest({ chainId: this.#cfg.chainId, ledger: this.#cfg.arcade }, calldata);
    }
    let entry = null;
    if (action === ACTION.ENTRY) {
      entry = await this.#entryOf(a.entryId, head.hash);
      if (entry.wallet !== a.wallet || entry.epoch !== a.epoch || entry.royal !== s.royal || entry.entryBlock !== String(log.blockNumber)
        || entry.skin !== a.sku || entry.seedCommitment !== a.seedCommitment || entry.rulesHash !== a.rulesHash) fail('INVARIANT_VIOLATION', `entryOf(${a.entryId}) differs from its logs`);
    }
    return { kind: 'Purchase', action, log, sale: sale.log, dist: dist.log, args: a, saleArgs: s, distArgs: d, digest, entry };
  }

  async #entryOf(entryId, blockHash) {
    return decodeEntry(await this.#q.call(this.#cfg.arcade, encodeCall('entryOf', ['uint256'], [entryId]), blockHash));
  }

  #insertLog(l, name, args) {
    const raw = canonicalJSON({ address: l.address, topics: l.topics, data: l.data, transactionHash: l.transactionHash, blockNumber: l.blockNumber }, 1 << 20);
    const old = this.#get('SELECT raw_json FROM logs WHERE id=?', lid(l));
    if (old) { if (old.raw_json !== raw) fail('INVARIANT_VIOLATION', `conflicting duplicate log ${lid(l)}`); return false; }
    this.#run('INSERT INTO logs VALUES (?,?,?,?,?,?,?,?,?)', lid(l), l.blockNumber, l.blockHash, l.transactionHash, l.transactionIndex, l.logIndex, name, raw, canonicalJSON(args));
    return true;
  }
  #enqueue(key, kind, subject, payload, blockNumber) {
    const json = canonicalJSON(payload);
    const old = this.#get('SELECT payload_json, status FROM outbox WHERE key=?', key);
    if (old) { if (old.payload_json !== json && old.status !== 'cancelled') fail('INVARIANT_VIOLATION', `idempotency key ${key} reused with different payload`); if (old.status !== 'cancelled') return; this.#run('DELETE FROM outbox WHERE key=?', key); }
    this.#run('INSERT INTO outbox (key,kind,subject,payload_json,block_number,status,updated_at) VALUES (?,?,?,?,?,?,?)', key, kind, subject, json, blockNumber, 'pending', this.#clock());
  }
  #coords(l) { return [l.transactionHash, l.logIndex, l.blockNumber, l.blockHash]; }

  #apply(f) {
    const c = this.#cfg;
    if (f.kind === 'Purchase') {
      const fresh = [this.#insertLog(f.sale, f.saleArgs.entryId ? 'EntryPurchased' : f.action === ACTION.SKIN ? 'SkinPurchased' : 'RoyalPurchased', f.saleArgs),
        this.#insertLog(f.log, 'AdmissionConsumed', f.args), this.#insertLog(f.dist, 'Distributed', f.distArgs)];
      if (!fresh.some(Boolean)) return;
      const a = f.args, l = f.log;
      if (this.#get('SELECT id FROM admissions WHERE wallet=? AND nonce=?', a.wallet, a.nonce)) fail('INVARIANT_VIOLATION', `admission nonce reused ${a.wallet}/${a.nonce}`);
      const entrySeq = f.action === ACTION.ENTRY ? toSafe(a.entryId, 'entryId') : 0;
      this.#run('INSERT INTO admissions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', lid(l), a.wallet, a.nonce, f.action, a.sku, a.epoch, entrySeq, f.digest, ...this.#coords(l));
      this.#run('INSERT INTO distributions VALUES (?,?,?,?,?,?,?,?,?)', lid(f.dist), f.distArgs.epoch, f.distArgs.jackpot, f.distArgs.burned, f.distArgs.developer, ...this.#coords(f.dist));
      if (f.action === ACTION.SKIN) this.#run('INSERT INTO skins VALUES (?,?,?,?,?,?,?,?)', lid(f.sale), a.wallet, Number(a.sku), f.saleArgs.price, ...this.#coords(f.sale));
      if (f.action === ACTION.ROYAL) this.#run('INSERT INTO royals VALUES (?,?,?,?,?,?,?,?)', lid(f.sale), a.wallet, a.epoch, f.saleArgs.price, ...this.#coords(f.sale));
      if (f.action === ACTION.ENTRY) {
        const previous = this.#get('SELECT MAX(entry_id) AS id FROM entries').id ?? 0;
        if (entrySeq !== previous + 1) fail('MISSED_LOGS', 'entry IDs are not consecutive');
        const key = entryKeyOf(c.chainId, f.sale.transactionHash, f.sale.logIndex);
        const royalLog = this.#get('SELECT id FROM royals WHERE wallet=? AND epoch=?', a.wallet, a.epoch)?.id ?? null;
        if (f.saleArgs.royal !== (royalLog !== null)) fail('INVARIANT_VIOLATION', `entry ${a.entryId} Royal flag disagrees with indexed RoyalPurchased`);
        this.#run('INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', entrySeq, key, a.wallet, a.epoch, +f.saleArgs.royal, a.sku, a.nonce, a.seedCommitment,
          a.rulesHash, a.termsHash, a.policyHash, f.saleArgs.price, f.digest, l.logIndex, royalLog, ...this.#coords(f.sale));
        const royalEvidence = { source: 'RunArcade.EntryPurchased', royal: f.saleArgs.royal, royalPurchase: royalLog };
        this.#enqueue(`purchase:${lid(f.sale)}`, 'purchase', key, {
          chainId: c.chainId, contract: c.arcade, txHash: f.sale.transactionHash, logIndex: f.sale.logIndex, blockNumber: f.sale.blockNumber,
          blockHash: f.sale.blockHash, wallet: a.wallet, epoch: a.epoch, entryId: a.entryId, royal: f.saleArgs.royal, royalEvidence,
          seedCommitment: a.seedCommitment, nonce: a.nonce, rulesHash: a.rulesHash,
        }, l.blockNumber);
      }
      if (f.digest) {
        this.#enqueue(`admission-use:${lid(l)}`, 'admission-use', f.digest, { digest: f.digest, useEvidence: canonicalJSON({
          chainId: c.chainId, ledger: c.arcade, blockHash: l.blockHash, blockNumber: l.blockNumber, txHash: l.transactionHash, logIndex: l.logIndex,
          action: f.action, entryId: a.entryId }) }, l.blockNumber);
      }
      return;
    }
    const { log: l, args: a } = f;
    if (!this.#insertLog(l, f.kind, a)) return;
    if (f.kind === 'ScoreRecorded') {
      const e = this.#get('SELECT wallet, epoch FROM entries WHERE entry_id=?', toSafe(a.entryId, 'entryId'));
      if (!e || e.wallet !== a.wallet || e.epoch !== a.epoch) fail('INVARIANT_VIOLATION', `score for unindexed or mismatched entry ${a.entryId}`);
      if (BigInt(a.distanceMeters) > BigInt(MAX_SCORE_METERS)) fail('INVARIANT_VIOLATION', 'score above ledger ceiling');
      this.#run('INSERT INTO scores VALUES (?,?,?,?,?,?,?,?,?,?)', lid(l), Number(a.entryId), a.wallet, a.epoch, Number(a.distanceMeters), a.replayHash, ...this.#coords(l));
    } else if (f.kind === 'WeekSettled' || f.kind === 'JackpotRolledOver') {
      const epoch = f.kind === 'WeekSettled' ? a.epoch : a.fromEpoch;
      const best = this.#get('SELECT entry_id, wallet FROM scores WHERE epoch=? ORDER BY distance DESC, entry_id ASC LIMIT 1', epoch);
      const agrees = f.kind === 'WeekSettled'
        ? String(best?.entry_id) === a.winnerEntryId && best.wallet === a.winner
        : !best && BigInt(a.toEpoch) === BigInt(epoch) + 1n;
      const contributions = this.#all(`
        SELECT jackpot AS amount FROM distributions WHERE epoch=?
        UNION ALL SELECT amount FROM donations WHERE epoch=?
        UNION ALL SELECT amount FROM settlements WHERE to_epoch=?
      `, epoch, epoch, epoch);
      const pot = contributions.reduce((sum, row) => sum + BigInt(row.amount), 0n);
      if (!agrees || pot !== BigInt(a.amount)) fail('SETTLEMENT_MISMATCH', 'finalized settlement differs from indexed winner or full pot');
      this.#run('INSERT INTO settlements VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', lid(l), epoch, f.kind === 'WeekSettled' ? 'won' : 'rolled',
        f.kind === 'WeekSettled' ? Number(a.winnerEntryId) : null, a.winner ?? null, a.toEpoch ?? null, a.amount, +agrees, ...this.#coords(l));
      this.#enqueue(`settlement:${lid(l)}`, 'settlement', `epoch:${epoch}`, { epoch, evidence: {
        chainId: c.chainId, ledger: c.arcade, event: f.kind, txHash: l.transactionHash, logIndex: l.logIndex, blockNumber: l.blockNumber, blockHash: l.blockHash,
        amount: a.amount, winnerEntryId: a.winnerEntryId ?? null, winner: a.winner ?? null, toEpoch: a.toEpoch ?? null, projectionAgrees: agrees } }, l.blockNumber);
    } else if (f.kind === 'DonationAbsorbed') {
      this.#run('INSERT INTO donations VALUES (?,?,?,?,?,?,?)', lid(l), a.epoch, a.amount, ...this.#coords(l));
    } else if (f.kind === 'RolesConfigured') {
      if (this.#get('SELECT 1 FROM roles WHERE id=1')) fail('INVARIANT_VIOLATION', 'roles configured more than once');
      this.#run('INSERT INTO roles VALUES (1,?,?,?,?,?,?,?)', a.admissionAuthority, a.scoreAuthority, a.replayVerifier, ...this.#coords(l));
    } else if (f.kind === 'PurchasesPausedSet') {
      this.#run('INSERT INTO pause_events VALUES (?,?,?,?,?,?)', lid(l), +a.paused, ...this.#coords(l));
    } else if (f.kind === 'PayoutDeferred') {
      this.#run('INSERT INTO payout_deferrals VALUES (?,?,?,?,?,?,?,?)', lid(l), a.epoch, a.winner, a.amount, ...this.#coords(l));
    } else if (f.kind === 'PayoutClaimed') {
      const deferred = this.#all('SELECT amount FROM payout_deferrals WHERE winner=?', a.winner).reduce((s, r) => s + BigInt(r.amount), 0n);
      const claimed = this.#all('SELECT amount FROM payout_claims WHERE winner=?', a.winner).reduce((s, r) => s + BigInt(r.amount), 0n);
      if (BigInt(a.amount) > deferred - claimed) fail('INVARIANT_VIOLATION', 'claim exceeds the indexed unpaid balance');
      this.#run('INSERT INTO payout_claims VALUES (?,?,?,?,?,?,?)', lid(l), a.winner, a.amount, ...this.#coords(l));
    } else fail('DECODE_FAILED', f.kind);
  }

  // ---------------------------------------------------------------- reorg
  /** Rollback and its durable recovery journal commit together. No sink can erase historical proof. */
  async #rollback(mismatchBlock, storedHash, canonicalHash) {
    this.#suspect = true;
    const initial = this.#cursor();
    const stored = this.#all('SELECT number, hash FROM blocks WHERE number < ? ORDER BY number DESC LIMIT ?', mismatchBlock, MAX_REORG_WALK);
    let fork = null;
    for (const b of stored) if ((await this.#q.blockByNumber(b.number)).hash === b.hash) { fork = { ...b }; break; }
    if (!fork) {
      this.#setMeta('recovery_blocked', 'REORG_TOO_DEEP');
      fail('REORG_TOO_DEEP', 'no canonical stored ancestor; paid operations and pruning remain closed');
    }
    const now = this.#clock();
    return transaction(this.#db, () => {
      const current = this.#cursor();
      if (current.number !== initial.number || current.hash !== initial.hash) fail('CURSOR_CHANGED');
      const rows = this.#all(`SELECT e.*,s.block_hash AS seed_hash,s.block_number AS seed_number
        FROM entries e LEFT JOIN seed_releases s ON s.entry_key=e.entry_key
        WHERE e.block_number>? OR s.block_number>?`, fork.number, fork.number);
      const generation = this.#get('SELECT COALESCE(MAX(id),0)+1 AS n FROM reorgs').n;
      const entries = rows.map(e => ({ entryKey: e.entry_key, entryId: String(e.entry_id), digest: e.admission_digest,
        seedCommitment: e.seed_commitment, seedReleased: e.seed_hash !== null, blockHash: e.block_hash,
        evidence: { reason: e.block_number > fork.number ? 'canonical-mismatch' : 'seed-block-reorg',
          chainId: this.#cfg.chainId, ledger: this.#cfg.arcade, entryId: String(e.entry_id),
          orphanedBlockHash: e.block_number > fork.number ? e.block_hash : e.seed_hash,
          seedBlockNumber: e.seed_number, txHash: e.tx_hash, logIndex: e.log_index, forkBlock: fork.number, mismatchBlock } }));
      const admissions = this.#all('SELECT * FROM admissions WHERE block_number>?', fork.number).filter(a => a.digest).map(a => ({
        digest: a.digest, useEvidence: canonicalJSON({ chainId: this.#cfg.chainId, ledger: this.#cfg.arcade,
          blockHash: a.block_hash, blockNumber: a.block_number, txHash: a.tx_hash, logIndex: a.log_index,
          action: a.action, entryId: String(a.entry_id) }) }));
      const settlements = this.#all("SELECT payload_json FROM outbox WHERE kind='settlement' AND block_number>? AND status<>'cancelled'", fork.number)
        .map(r => JSON.parse(r.payload_json));
      const recovery = makeRecovery({ generation, chainId: this.#cfg.chainId, ledger: this.#cfg.arcade, fork,
        mismatch: { number: mismatchBlock, storedHash, canonicalHash }, entries, admissions, settlements,
        orphanedBlocks: this.#all('SELECT hash FROM blocks WHERE number>? ORDER BY number', fork.number).map(r => r.hash) });
      this.#run("INSERT INTO recoveries VALUES (?,?,?,'pending',?)", recovery.id, generation, recoveryBody(recovery), now);
      for (const row of this.#all('SELECT * FROM logs WHERE block_number>?', fork.number)) {
        this.#run('INSERT INTO orphaned_logs VALUES (?,?,?)', recovery.id, row.id, recoveryBody({ ...row }));
      }
      for (const e of entries) if (e.seedReleased) this.#run('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?,?,?)',
        Number(e.entryId), e.seedCommitment, e.digest, recovery.id);
      const affected = { entries: entries.map(e => e.entryKey), admissions: admissions.map(a => a.digest),
        settlements: settlements.map(s => s.epoch), logs: this.#get('SELECT COUNT(*) AS n FROM logs WHERE block_number>?', fork.number).n };
      for (const t of ['entries','admissions','skins','royals','distributions','scores','settlements','donations',
        'roles','pause_events','payout_deferrals','payout_claims','logs','blocks']) {
        this.#run(`DELETE FROM ${t} WHERE ${t === 'blocks' ? 'number' : 'block_number'} > ?`, fork.number);
      }
      this.#run("UPDATE outbox SET status='cancelled',updated_at=? WHERE kind<>'reorg' AND block_number>?", now, fork.number);
      this.#setMeta('cursor_block', fork.number); this.#setMeta('cursor_hash', fork.hash);
      this.#setMeta('receipt_audit_block', Math.min(fork.number, Number(this.#meta('receipt_audit_block') ?? this.#cfg.deploymentBlock - 1)));
      this.#run('INSERT INTO reorgs (detected_at,fork_block,mismatch_block,stored_hash,canonical_hash,affected_json) VALUES (?,?,?,?,?,?)',
        now, fork.number, mismatchBlock, storedHash, canonicalHash, canonicalJSON(affected));
      return { recoveryId: recovery.id, forkBlock: fork.number, mismatchBlock, ...affected };
    });
  }

  async #revokeRecoveries() {
    let ready = true;
    for (const row of this.#all("SELECT * FROM recoveries WHERE status='pending' ORDER BY generation")) {
      const recovery = JSON.parse(row.payload);
      for (const name of RECOVERY_SINKS) {
        if (this.#get("SELECT 1 FROM recovery_acks WHERE recovery_id=? AND sink=? AND phase='revoke'", row.id, name)) continue;
        try {
          const sink = this.#sinks[name];
          if (typeof sink?.reconcileCanonicalRecovery !== 'function') { ready = false; continue; }
          const ack = await sink.reconcileCanonicalRecovery(recovery);
          if (ack?.reconciled !== true) { ready = false; continue; }
          transaction(this.#db, () => {
            for (const e of recovery.entries) if (ack.quarantinedEntries?.includes(e.entryId) || ack.quarantinedDigests?.includes(e.digest)) {
              this.#run('INSERT OR IGNORE INTO replay_quarantines VALUES (?,?,?,?)', Number(e.entryId), e.seedCommitment, e.digest, recovery.id);
            }
            this.#run("INSERT OR IGNORE INTO recovery_acks VALUES (?,?,'revoke',?)", row.id, name, this.#clock());
          });
        } catch (e) { ready = false; this.#setMeta('recovery_error', String(e.code ?? 'SINK_UNAVAILABLE')); }
      }
    }
    return ready;
  }

  async #completeRecoveries(caughtUp) {
    if (!caughtUp || this.#get("SELECT 1 FROM outbox WHERE status='pending'")) return;
    if (!await this.#revokeRecoveries()) return;
    for (const row of this.#all("SELECT * FROM recoveries WHERE status='pending' ORDER BY generation")) {
      const recovery = JSON.parse(row.payload);
      // Store retention releases last. Its external canonicalGuard also observes this journal.
      for (const name of ['projections', 'settlement', 'admission', 'store']) {
        if (this.#get("SELECT 1 FROM recovery_acks WHERE recovery_id=? AND sink=? AND phase='complete'", row.id, name)) continue;
        try {
          if ((await this.#sinks[name]?.completeCanonicalRecovery?.(recovery))?.complete !== true) return;
          this.#run("INSERT OR IGNORE INTO recovery_acks VALUES (?,?,'complete',?)", row.id, name, this.#clock());
        } catch (e) { this.#setMeta('recovery_error', String(e.code ?? 'SINK_UNAVAILABLE')); return; }
      }
      this.#run("UPDATE recoveries SET status='done' WHERE id=?", row.id);
    }
  }

  // ---------------------------------------------------------------- delivery
  async #drain({ reorgOnly = false } = {}) {
    if (!await this.#revokeRecoveries()) return { delivered: 0, failed: 0, waiting: this.#get("SELECT COUNT(*) AS n FROM outbox WHERE status='pending'").n };
    const filter = reorgOnly ? "AND kind='reorg'" : '';
    const items = this.#all(`SELECT * FROM outbox WHERE status='pending' ${filter}
      ORDER BY (kind='reorg') DESC, seq LIMIT ?`, MAX_OUTBOX_BATCH);
    let delivered = 0, failed = 0, waiting = 0;
    for (const [position, it] of items.entries()) {
      const p = JSON.parse(it.payload_json);
      const sink = it.kind === 'admission-use' ? this.#sinks.admission : this.#sinks.store;
      if (!sink) { waiting += items.length - position; break; }
      try {
        if (it.kind === 'purchase') {
          const indexed = this.#get('SELECT admission_digest FROM entries WHERE entry_id=?', Number(p.entryId));
          const quarantine = this.#quarantined(p.entryId, p.seedCommitment, indexed?.admission_digest ?? null);
          await (sink.reconcilePurchase ?? sink.registerPurchase).call(sink, { ...p,
            ...(quarantine ? { replayQuarantined: true } : {}), finality: this.#eventFinality(p) });
        }
        else if (it.kind === 'admission-use') await sink.recordAdmissionUse(p);
        else if (it.kind === 'reorg') await sink.markReorg(p.entryKey, p.evidence);
        else if (it.kind === 'settlement') await sink.recordSettledEpoch(p.epoch, { ...p.evidence, finality: this.#eventFinality(p.evidence) });
        else fail('OUTBOX_KIND');
        this.#run("UPDATE outbox SET status='done',attempts=attempts+1,last_error=NULL,updated_at=? WHERE seq=?", this.#clock(), it.seq);
        delivered++;
      } catch (e) {
        this.#run('UPDATE outbox SET attempts=attempts+1,last_error=?,updated_at=? WHERE seq=?', String(e.code ?? 'ERROR').slice(0, 64), this.#clock(), it.seq);
        failed++; waiting += items.length - position - 1;
        break; // Later settlement must not seal an epoch whose purchases are still undelivered.
      }
    }
    return { delivered, failed, waiting };
  }

  #eventFinality(event) {
    return { tag: 'finalized', blockNumber: event.blockNumber, blockHash: event.blockHash };
  }

  // ---------------------------------------------------------------- runtime / admission reads
  /**
   * Resolve a finalized paid entry. Re-reads entryOf at the agreed finalized block on both providers and
   * checks the indexed purchase is still canonical there. Returns null if not indexed (yet).
   */
  async resolveEntry({ wallet, entryId }) {
    this.#requireStarted();
    return this.#exclusive(async () => this.#resolveEntry(addrOf(wallet), decOf(entryId, 'entryId'), await this.#agreedHead()));
  }

  async #resolveEntry(w, id, head) {
    const row = this.#get('SELECT * FROM entries WHERE entry_id=?', toSafe(id, 'entryId'));
    if (!row) return null;
    if (row.block_number > head.number) fail('NOT_FINALIZED', 'entry block above agreed finalized head');
    const b = await this.#q.blockByNumber(row.block_number);
    if (b.hash !== row.block_hash) {
      await this.#rollback(row.block_number, row.block_hash, b.hash);
      await this.#drain({ reorgOnly: true });
      fail('REORGED', `entry ${id} is no longer canonical`);
    }
    const e = await this.#entryOf(id, head.hash);
    if (e.wallet !== row.wallet || e.epoch !== row.epoch || e.royal !== !!row.royal || e.entryBlock !== String(row.block_number)
      || e.skin !== row.skin || e.seedCommitment !== row.seed_commitment || e.rulesHash !== row.rules_hash) fail('INVARIANT_VIOLATION', `entryOf(${id}) differs from indexed purchase`);
    await this.#assertCanonical(head);
    if (e.wallet !== w) return null;
    return Object.freeze({
      entryKey: row.entry_key, entryId: id, ledger: this.#cfg.arcade, chainId: this.#cfg.chainId, wallet: e.wallet, nonce: row.nonce, epoch: e.epoch,
      royal: e.royal, skin: e.skin, scored: e.scored, rulesHash: e.rulesHash, seedCommitment: e.seedCommitment, entryBlock: row.block_number,
      admissionDigest: row.admission_digest, txHash: row.tx_hash, logIndex: row.log_index, blockHash: row.block_hash,
      finality: Object.freeze({ tag: 'finalized', blockNumber: head.number, blockHash: head.hash }),
    });
  }

  /** Runtime chain reader. A null result means the requested block is not finalized yet. */
  async finalizedBlock(blockNumber) {
    this.#requireStarted();
    const n = toSafe(decOf(blockNumber, 'blockNumber'), 'blockNumber');
    return this.#exclusive(async () => {
      this.#requireReconciled();
      const head = await this.#agreedHead();
      if (n > head.number) return null;
      const cursor = this.#cursor();
      if (head.number < cursor.number) fail('FINALITY_REGRESSION');
      const block = await this.#q.blockByNumber(n);
      await this.#assertCanonical(head);
      await this.#assertCanonical(cursor);
      return { number: n, hash: block.hash, finalized: true };
    });
  }

  /** Seed block (entryBlock + SEED_BLOCK_OFFSET) from the same finalized snapshot as the entry. */
  async seedBlock({ wallet, entryId }) {
    this.#requireStarted();
    return this.#exclusive(async () => {
      this.#requireReconciled();
      if (this.canonicalStatus().ready !== true) fail('CANONICAL_NOT_READY');
      const head = await this.#agreedHead();
      const entry = await this.#resolveEntry(addrOf(wallet), decOf(entryId, 'entryId'), head);
      if (!entry) return { status: 'unknown' };
      const n = entry.entryBlock + SEED_BLOCK_OFFSET;
      const cursor = this.#cursor();
      if (head.number < cursor.number) fail('FINALITY_REGRESSION');
      await this.#assertCanonical(cursor);
      if (this.#quarantined(entry.entryId, entry.seedCommitment, entry.admissionDigest)) fail('REORGED');
      if (cursor.number < n) return { status: 'pending', seedBlockNumber: n, finalizedBlockNumber: head.number };
      const b = await this.#q.blockByNumber(n);
      await this.#assertCanonical(head);
      return { status: 'finalized', entry, seedBlockNumber: n, seedBlockHash: b.hash, finality: entry.finality };
    });
  }

  #quarantined(id, commitment, digest) {
    return this.#get('SELECT 1 FROM replay_quarantines WHERE entry_id=? OR seed_commitment=? OR digest=?', Number(id), commitment, digest)
      || this.#get("SELECT 1 FROM outbox WHERE subject IN (SELECT entry_key FROM entries WHERE entry_id=?) AND kind='reorg'", Number(id));
  }

  /** Reserve exposure before opening custody; revalidate immediately before handing the seed out. */
  async confirmSeedRelease({ entry, seedBlockNumber, seedBlockHash }) {
    return this.#exclusive(async () => {
      const head = await this.#agreedHead();
      const cursor = this.#cursor();
      this.#requireReconciled();
      if (head.number < cursor.number || cursor.number < seedBlockNumber) fail('SEED_NOT_READY');
      const row = this.#get('SELECT * FROM entries WHERE entry_key=?', entry.entryKey);
      if (!row || row.block_hash !== entry.blockHash || seedBlockNumber !== row.block_number + SEED_BLOCK_OFFSET ||
          this.#quarantined(entry.entryId, entry.seedCommitment, entry.admissionDigest)) fail('REORGED');
      const delivered = (key) => this.#get('SELECT status FROM outbox WHERE key=?', key)?.status === 'done';
      if (!delivered(`purchase:${row.block_hash}:${row.log_index}`) ||
          !delivered(`admission-use:${row.block_hash}:${row.admission_log_index}`)) fail('DELIVERY_PENDING');
      const block = await this.#q.blockByNumber(seedBlockNumber);
      if (block.hash !== seedBlockHash) fail('CANONICAL_MISMATCH', 'seed block changed during read');
      await this.#assertCanonical(head);
      await this.#assertCanonical(cursor);
      if (this.canonicalStatus().ready !== true) fail('CANONICAL_NOT_READY');
      transaction(this.#db, () => {
        const prior = this.#get('SELECT block_hash FROM seed_releases WHERE entry_key=?', entry.entryKey);
        if (prior && prior.block_hash !== block.hash) fail('REORGED');
        this.#run('INSERT OR IGNORE INTO blocks VALUES (?,?,?,?)', block.number, block.hash, block.parentHash, block.timestamp);
        this.#run('INSERT OR IGNORE INTO seed_releases VALUES (?,?,?,?,?,?)', entry.entryKey, block.number, block.hash, Number(entry.entryId), entry.seedCommitment, entry.admissionDigest);
      });
    });
  }

  // ---------------------------------------------------------------- read models
  #freshness() {
    if (!this.#lastSync) return { status: 'unavailable', asOf: null };
    const age = this.#clock() - this.#lastSync.observedAt;
    const cur = this.#cursor();
    return { status: age <= this.#cfg.staleAfterMs && !this.#lastError && cur.hash === this.#lastSync.head.hash ? 'ok' : 'stale',
      asOf: { blockNumber: cur.number, blockHash: cur.hash, observedAt: this.#lastSync.observedAt, finalizedHead: this.#lastSync.head } };
  }
  #view(fn) { const f = this.#freshness(); return f.status === 'unavailable' ? { ...f, data: null } : { ...f, data: fn() }; }
  #entryView(r) {
    return r && { entryId: String(r.entry_id), entryKey: r.entry_key, wallet: r.wallet, epoch: r.epoch, royal: !!r.royal, skin: r.skin, nonce: r.nonce,
      seedCommitment: r.seed_commitment, rulesHash: r.rules_hash, price: r.price, txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, blockHash: r.block_hash };
  }

  /**
   * Read models for projections/API. Every result is {status:'ok'|'stale'|'unavailable', asOf, data}.
   * data is null while unavailable: an outage is never reported as an empty inventory or zero balance.
   */
  get readModels() {
    const self = this;
    return Object.freeze({
      status: () => self.status(),
      entry: (entryId) => self.#view(() => self.#entryView(self.#get('SELECT * FROM entries WHERE entry_id=?', toSafe(decOf(entryId), 'entryId'))) ?? null),
      entriesByWallet: (wallet, { after = 0, limit } = {}) => self.#view(() => self.#all('SELECT * FROM entries WHERE wallet=? AND entry_id>? ORDER BY entry_id LIMIT ?', addrOf(wallet), after, limitOf(limit)).map(r => self.#entryView(r))),
      entriesByEpoch: (epoch, { after = 0, limit } = {}) => self.#view(() => self.#all('SELECT * FROM entries WHERE epoch=? AND entry_id>? ORDER BY entry_id LIMIT ?', decOf(epoch), after, limitOf(limit)).map(r => self.#entryView(r))),
      inventory: (wallet) => self.#view(() => {
        const w = addrOf(wallet);
        const skins = self.#all('SELECT sku, tx_hash, block_number FROM skins WHERE wallet=? ORDER BY sku', w);
        const royal = self.#all('SELECT epoch, tx_hash, block_number FROM royals WHERE wallet=? ORDER BY CAST(epoch AS INTEGER) DESC LIMIT 10', w);
        return { wallet: w, skins: [0, ...skins.map(s => s.sku)], skinMask: skins.reduce((m, s) => m | (1n << BigInt(s.sku)), 0n).toString(), skinPurchases: skins, royalEpochs: royal.map(r => r.epoch), royalPurchases: royal };
      }),
      week: (epoch) => self.#view(() => {
        const ep = decOf(epoch);
        const sum = (rows, k) => rows.reduce((t, r) => t + BigInt(r[k]), 0n).toString();
        const dist = self.#all('SELECT jackpot, sunk, developer FROM distributions WHERE epoch=?', ep);
        const donations = self.#all('SELECT amount FROM donations WHERE epoch=?', ep);
        const rolledIn = self.#all("SELECT amount FROM settlements WHERE kind='rolled' AND to_epoch=?", ep);
        const settlement = self.#get('SELECT * FROM settlements WHERE epoch=?', ep);
        const best = self.#get('SELECT entry_id, wallet, distance FROM scores WHERE epoch=? ORDER BY distance DESC, entry_id ASC LIMIT 1', ep);
        return { epoch: ep, purchases: dist.length, jackpotContributions: sum(dist, 'jackpot'), sunk: sum(dist, 'sunk'), developer: sum(dist, 'developer'),
          donations: sum(donations, 'amount'), rolledIn: sum(rolledIn, 'amount'),
          leader: best ? { entryId: String(best.entry_id), wallet: best.wallet, distanceMeters: best.distance } : null,
          settlement: settlement ? { kind: settlement.kind, amount: settlement.amount, winnerEntryId: settlement.winner_entry_id === null ? null : String(settlement.winner_entry_id),
            winner: settlement.winner, toEpoch: settlement.to_epoch, projectionAgrees: !!settlement.projection_agrees, txHash: settlement.tx_hash, blockNumber: settlement.block_number } : null };
      }),
      leaderboard: (epoch, { after = null, limit } = {}) => self.#view(() => {
        const ep = decOf(epoch), n = limitOf(limit);
        const rows = after
          ? self.#all('SELECT * FROM scores WHERE epoch=? AND (distance < ? OR (distance = ? AND entry_id > ?)) ORDER BY distance DESC, entry_id ASC LIMIT ?', ep, after.distanceMeters, after.distanceMeters, Number(after.entryId), n)
          : self.#all('SELECT * FROM scores WHERE epoch=? ORDER BY distance DESC, entry_id ASC LIMIT ?', ep, n);
        return rows.map(r => ({ entryId: String(r.entry_id), wallet: r.wallet, distanceMeters: r.distance, replayHash: r.replay_hash, txHash: r.tx_hash, blockNumber: r.block_number }));
      }),
      settlements: ({ after = -1, limit } = {}) => self.#view(() => self.#all('SELECT * FROM settlements WHERE CAST(epoch AS INTEGER) > ? ORDER BY CAST(epoch AS INTEGER) LIMIT ?', after, limitOf(limit))
        .map(s => ({ epoch: s.epoch, kind: s.kind, amount: s.amount, winnerEntryId: s.winner_entry_id === null ? null : String(s.winner_entry_id), winner: s.winner, toEpoch: s.to_epoch, projectionAgrees: !!s.projection_agrees, txHash: s.tx_hash }))),
      reorgs: ({ limit } = {}) => self.#view(() => self.#all('SELECT * FROM reorgs ORDER BY id DESC LIMIT ?', limitOf(limit)).map(r => ({ ...r, affected: JSON.parse(r.affected_json), affected_json: undefined }))),
      /** rolesConfigured/purchasesPaused plus the three role addresses, from the indexed RolesConfigured/PurchasesPausedSet logs. */
      launchStatus: () => self.#view(() => {
        const r = self.#get('SELECT * FROM roles WHERE id=1');
        const p = self.#get('SELECT paused FROM pause_events ORDER BY block_number DESC, log_index DESC LIMIT 1');
        return { rolesConfigured: !!r, admissionAuthority: r?.admission_authority ?? null, scoreAuthority: r?.score_authority ?? null,
          replayVerifier: r?.replay_verifier ?? null, purchasesPaused: !!p?.paused };
      }),
      /** Indexed unpaid balance for a wallet: sum(PayoutDeferred.amount) - sum(PayoutClaimed.amount). */
      unpaid: (wallet) => self.#view(() => {
        const w = addrOf(wallet);
        const deferred = self.#all('SELECT amount FROM payout_deferrals WHERE winner=?', w).reduce((s, r) => s + BigInt(r.amount), 0n);
        const claimed = self.#all('SELECT amount FROM payout_claims WHERE winner=?', w).reduce((s, r) => s + BigInt(r.amount), 0n);
        return { wallet: w, unpaid: (deferred - claimed).toString(), deferred: deferred.toString(), claimed: claimed.toString() };
      }),
    });
  }

  /** On-chain truth at the agreed finalized head (both providers), for settlement/verifier cross-checks. */
  async readWeekOnChain(epoch) {
    this.#requireStarted();
    const head = await this.#agreedHead();
    const w = decodeWeek(await this.#q.call(this.#cfg.arcade, encodeCall('weekOf', ['uint256'], [decOf(epoch)]), head.hash));
    await this.#assertCanonical(head);
    return { ...w, finality: { tag: 'finalized', blockNumber: head.number, blockHash: head.hash } };
  }

  status() {
    const cur = this.#cursor();
    const recovery = this.canonicalStatus();
    const counts = Object.fromEntries(this.#all('SELECT status, COUNT(*) AS n FROM outbox GROUP BY status').map(r => [r.status, r.n]));
    counts.pending = (counts.pending ?? 0) + recovery.pending + (recovery.blocked || recovery.auditPending ? 1 : 0);
    const pending = this.#all("SELECT kind, subject, attempts, last_error FROM outbox WHERE status='pending' AND attempts>0 ORDER BY seq LIMIT 20");
    return { started: this.#started, providers: this.#q.names, chainId: this.#cfg.chainId, arcade: this.#cfg.arcade, cursor: cur, lastSync: this.#lastSync,
      canonical: recovery, recoveryError: this.#meta('recovery_error') ?? null, lastError: this.#lastError, outbox: counts, failingDeliveries: pending, reorgs: this.#get('SELECT COUNT(*) AS n FROM reorgs').n };
  }
}

/**
 * Runtime adapter: backend/runtime expects admission.resolveEntry({wallet, entryId}) to include the private
 * seed secret. Combine the indexer's canonical entry with admission's custody, keyed by the admission digest.
 */
export function createRuntimeEntryResolver({ indexer, admission }) {
  return {
    async resolveEntry({ wallet, entryId }) {
      const seed = await indexer.seedBlock({ wallet, entryId });
      if (seed.status === 'unknown') return null;
      if (seed.status !== 'finalized') throw new IndexerError('SEED_NOT_READY');
      const e = seed.entry;
      if (!e.admissionDigest) throw new IndexerError('ADMISSION_UNLINKED', 'purchase calldata did not identify the admission digest');
      // A crash or branch change during custody.open must never permit a second course selection.
      await indexer.confirmSeedRelease(seed);
      const { admission: a, seedSecret } = await admission.openUsedGameSeed({ digest: e.admissionDigest });
      if (String(a.nonce) !== e.nonce || a.wallet.toLowerCase() !== e.wallet || String(a.epoch) !== e.epoch || a.rulesHash.toLowerCase() !== e.rulesHash || a.seedCommitment.toLowerCase() !== e.seedCommitment) {
        throw new IndexerError('INVARIANT_VIOLATION', 'custody admission differs from indexed entry');
      }
      if (seedCommitment({ ...e, seedSecret }) !== e.seedCommitment) {
        throw new IndexerError('INVARIANT_VIOLATION', 'custody secret does not open the finalized commitment');
      }
      await indexer.confirmSeedRelease(seed);
      return { ...e, seedSecret, seedBlockHash: seed.seedBlockHash };
    },
  };
}
