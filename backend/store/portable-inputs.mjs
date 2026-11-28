// Durable player-side record of the timed transcript (codec: backend/protocol/portable-inputs.mjs,
// contract: src/replay/LiveInputs.sol). One SQLite file (node:sqlite, the same engine as backend/store/index.mjs).
//
// What it keeps per paid entry: the chain/ledger/journal domain, the purchased entry (payment log, SKU, price),
// the replay limits, every wallet-signed window with the numbered prefix it extends, the wallet-signed seal and
// the terminal prefix, and - only after the terminal seal and only when the seed custodian releases it - the seed
// opening (nonce + seedSecret) that anyone can check against the on-chain seedCommitment.
//
// Every accepted window returns a receipt that the player keeps during play. After the seal, exportRecord() gives
// a bounded, self-verifying document; verifyExport() checks it with no signer, no RPC and no score service.
// Protections:
//  - the opening is refused until the entry is sealed: the live course seed is never derivable mid-run;
//  - receipts are only returned to the entry's own wallet; exports are only built for sealed entries;
//  - a released opening must match the commitment, and an opening for another entry/wallet is refused;
//  - nothing private (custody refs, cipher texts, peer secrets, other sessions) is stored in this file.
import { DatabaseSync } from 'node:sqlite';
import { abiEncode, keccak256, keccakText, seedCommitment, sessionIdOf, isHex } from '../protocol/hashing.mjs';
import { PRICE_IMD } from '../protocol/schedule.mjs';
import { recoverAddress } from '../admission/secp256k1.mjs';
import {
  RULES_HASH, MAX_WINDOWS, MAX_WINDOW_TICKS, EARLY_SECONDS, LATE_SECONDS, initialPrefix, windowDigest, sealDigest,
  windowPrefix, terminalPrefix, recoverJournal, unpackMasks,
} from '../protocol/portable-inputs.mjs';
import { MAX_RUN_TICKS } from '../../game/replay-codec.mjs';
import { RULES_VERSION, TICK_RATE } from '../../game/engine.mjs';

export const EXPORT_VERSION = 'peperun-portable-inputs/1';
export const STORE_VERSION = 1;
export const MAX_RECEIPT_PAGE = 64;
/** Hard ceiling of one export: 1024 windows of at most 900 packed bytes, their signatures and the envelope. */
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024;
export const LIMITS = Object.freeze({ maxWindows: MAX_WINDOWS, maxWindowTicks: MAX_WINDOW_TICKS, maxRunTicks: MAX_RUN_TICKS,
  earlySeconds: EARLY_SECONDS, lateSeconds: LATE_SECONDS, tickRate: TICK_RATE, maxExportBytes: MAX_EXPORT_BYTES });
const RECEIPT_TAG = keccakText('PEPE_RUN_PLAYER_RECEIPT_V1');
const SKUS = Object.freeze({ game: false, royal: true }); // value: Royal extra life applies to the run

export class PortableStoreError extends Error {
  constructor(code, message = code) { super(message); this.name = 'PortableStoreError'; this.code = code; }
}
const fail = (code, message) => { throw new PortableStoreError(code, message); };
const nat = (v, max = Number.MAX_SAFE_INTEGER) => { if (!Number.isSafeInteger(v) || v < 0 || v > max) fail('INVALID_ARGUMENT'); return v; };
const hx = (v, bytes) => { if (!isHex(v, bytes)) fail('INVALID_ARGUMENT'); return v.toLowerCase(); };
const addr = v => { const a = hx(v, 20); if (BigInt(a) === 0n) fail('INVALID_ARGUMENT'); return a; };
const sig = v => { const s = hx(v, 65); if (![27, 28].includes(parseInt(s.slice(-2), 16))) fail('INVALID_SIGNATURE'); return s; };
const idOf = v => { if (!/^[1-9][0-9]{0,77}$/.test(String(v))) fail('INVALID_ARGUMENT'); return String(v); };
const codec = fn => { try { return fn(); } catch (e) { if (e instanceof PortableStoreError) throw e; fail(e?.code ?? 'INVALID_ARGUMENT'); } };
const recovers = (digest, signature) => { try { return recoverAddress(digest, signature); } catch { fail('INVALID_SIGNATURE'); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
/** Canonical (sorted-key) JSON text of an export; hashing it gives exportHash. */
export const exportText = doc => JSON.stringify(sorted(doc));

/** Receipt the player keeps for window `number` (or the seal, number = -1 encoded as 2**32-1). */
export function receiptHash({ chainId, journal, entryId, number, prefix, previousPrefix, signature }) {
  return keccak256(abiEncode(['bytes32', 'uint256', 'address', 'uint256', 'uint32', 'bytes32', 'bytes32', 'bytes32'],
    [RECEIPT_TAG, chainId, journal, idOf(entryId), number, previousPrefix, prefix, keccak256(signature)]));
}
const SEAL_NUMBER = 2 ** 32 - 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pi_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pi_entries (
  entry_id TEXT PRIMARY KEY, wallet TEXT NOT NULL, seed_commitment TEXT NOT NULL, rules_hash TEXT NOT NULL,
  start_time INTEGER NOT NULL, start_block INTEGER NOT NULL, initial_prefix TEXT NOT NULL, purchase TEXT NOT NULL,
  limits TEXT NOT NULL, created_ms INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pi_windows (
  entry_id TEXT NOT NULL REFERENCES pi_entries(entry_id), number INTEGER NOT NULL, from_tick INTEGER NOT NULL,
  ticks INTEGER NOT NULL, packed_masks TEXT NOT NULL, previous_prefix TEXT NOT NULL, deadline INTEGER NOT NULL,
  signature TEXT NOT NULL, observed_at INTEGER NOT NULL, observed_block INTEGER NOT NULL, prefix TEXT NOT NULL,
  receipt TEXT NOT NULL, PRIMARY KEY (entry_id, number)) STRICT;
CREATE TABLE IF NOT EXISTS pi_seals (
  entry_id TEXT PRIMARY KEY REFERENCES pi_entries(entry_id), final_tick INTEGER NOT NULL, previous_prefix TEXT NOT NULL,
  deadline INTEGER NOT NULL, signature TEXT NOT NULL, observed_at INTEGER NOT NULL, observed_block INTEGER NOT NULL,
  terminal_prefix TEXT NOT NULL, receipt TEXT NOT NULL, sealed_ms INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pi_openings (
  entry_id TEXT PRIMARY KEY REFERENCES pi_seals(entry_id), nonce TEXT NOT NULL, seed_secret TEXT NOT NULL,
  released_ms INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pi_delivery (
  entry_id TEXT PRIMARY KEY REFERENCES pi_entries(entry_id), acked INTEGER NOT NULL) STRICT;
`;

/** Trusted server object. Callers pass the wallet already authenticated by services/api/sessions.mjs. */
export class PortableInputStore {
  #db; #domain; #clock; #closed = false;
  constructor(path, { chainId = 1, journal, ledger, clock = Date.now } = {}) {
    if (typeof path !== 'string' || !path || path === ':memory:') fail('DURABLE_PATH_REQUIRED');
    if (chainId !== 1) fail('WRONG_CHAIN');
    if (typeof clock !== 'function') fail('INVALID_ARGUMENT');
    this.#domain = Object.freeze({ chainId, journal: addr(journal), ledger: addr(ledger) });
    this.#clock = clock;
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.#tx(() => {
        this.#db.exec(SCHEMA);
        const row = this.#db.prepare("SELECT value FROM pi_meta WHERE key='domain'").get();
        const text = JSON.stringify({ ...this.#domain, version: STORE_VERSION });
        if (!row) this.#db.prepare("INSERT INTO pi_meta VALUES ('domain', ?)").run(text);
        else if (row.value !== text) fail('DOMAIN_MISMATCH'); // one file never mixes chains, journals or ledgers
      });
    } catch (e) { this.#db.close(); throw e; }
  }
  get domain() { return this.#domain; }
  // Own flag rather than DatabaseSync#isOpen, which only exists from Node 22.15/23.11 (engines allow 22.13).
  close() { if (!this.#closed) { this.#closed = true; this.#db.close(); } }
  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.#db.exec('COMMIT'); return r; } catch (e) { try { this.#db.exec('ROLLBACK'); } catch {} throw e; }
  }
  #entry(entryId) { const e = this.#db.prepare('SELECT * FROM pi_entries WHERE entry_id=?').get(idOf(entryId)); if (!e) fail('NOT_FOUND'); return e; }
  #owned(entryId, wallet) { const e = this.#entry(entryId); if (addr(wallet) !== e.wallet) fail('NOT_FOUND'); return e; } // never reveal other sessions

  /** Record the journal's Begun data and the purchase that paid for it. Idempotent; a different body conflicts. */
  begin({ entryId, wallet, seedCommitment: commitment, startTime, startBlock, purchase }) {
    const id = idOf(entryId), w = addr(wallet), c = hx(commitment, 32);
    nat(startTime); nat(startBlock);
    if (!purchase || typeof purchase !== 'object' || !Object.hasOwn(SKUS, purchase.sku)) fail('INVALID_PURCHASE');
    const p = { chainId: 1, ledger: this.#domain.ledger, txHash: hx(purchase.txHash, 32), logIndex: nat(purchase.logIndex),
      blockNumber: nat(purchase.blockNumber), sku: purchase.sku, priceImd: PRICE_IMD[purchase.sku].toString(), royal: SKUS[purchase.sku] };
    if (purchase.priceImd !== undefined && String(purchase.priceImd) !== p.priceImd) fail('INVALID_PURCHASE'); // prices are fixed
    const root = codec(() => initialPrefix({ ...this.#domain, entryId: id, wallet: w, seedCommitment: c, rulesHash: RULES_HASH, startTime, startBlock }));
    const row = { entry_id: id, wallet: w, seed_commitment: c, rules_hash: RULES_HASH, start_time: startTime, start_block: startBlock,
      initial_prefix: root, purchase: JSON.stringify(p), limits: JSON.stringify(LIMITS) };
    return this.#tx(() => {
      const old = this.#db.prepare('SELECT * FROM pi_entries WHERE entry_id=?').get(id);
      if (old) {
        for (const k of Object.keys(row)) if (old[k] !== row[k]) fail('JOURNAL_CONFLICT');
        return { entryId: id, initialPrefix: root, created: false };
      }
      this.#db.prepare('INSERT INTO pi_entries VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, w, c, RULES_HASH, startTime, startBlock, root,
        row.purchase, row.limits, this.#clock());
      this.#db.prepare('INSERT INTO pi_delivery VALUES (?, -1)').run(id);
      return { entryId: id, initialPrefix: root, created: true };
    });
  }

  /** Accept the next wallet-signed window as the journal observed it. Returns the player's receipt. Idempotent. */
  appendWindow({ entryId, number, fromTick, ticks, packedMasks, deadline, signature, observedAt, observedBlock }) {
    const id = idOf(entryId), s = sig(signature);
    nat(number, MAX_WINDOWS - 1); nat(fromTick, MAX_RUN_TICKS); nat(ticks, MAX_WINDOW_TICKS); nat(deadline); nat(observedAt); nat(observedBlock);
    const masks = typeof packedMasks === 'string' ? packedMasks.toLowerCase() : fail('INVALID_MASKS');
    return this.#tx(() => {
      const e = this.#entry(id);
      if (this.#db.prepare('SELECT 1 FROM pi_seals WHERE entry_id=?').get(id)) {
        const old = this.#db.prepare('SELECT * FROM pi_windows WHERE entry_id=? AND number=?').get(id, number);
        if (old && old.signature === s && old.packed_masks === masks && old.observed_at === observedAt) return this.#receipt(id, old);
        fail('ENTRY_SEALED');
      }
      const old = this.#db.prepare('SELECT * FROM pi_windows WHERE entry_id=? AND number=?').get(id, number);
      if (old) {
        if (old.from_tick === fromTick && old.ticks === ticks && old.packed_masks === masks && old.deadline === deadline &&
            old.signature === s && old.observed_at === observedAt && old.observed_block === observedBlock) return this.#receipt(id, old);
        fail('JOURNAL_CONFLICT');
      }
      const last = this.#db.prepare('SELECT * FROM pi_windows WHERE entry_id=? ORDER BY number DESC LIMIT 1').get(id);
      const expectNumber = last ? last.number + 1 : 0, expectTick = last ? last.from_tick + last.ticks : 0;
      const previous = last ? last.prefix : e.initial_prefix;
      if (number !== expectNumber || fromTick !== expectTick) fail('WINDOW_ORDER');
      if (ticks < 1 || fromTick + ticks > MAX_RUN_TICKS) fail('WINDOW_BOUNDS');
      const endTime = e.start_time + Math.ceil((fromTick + ticks) / TICK_RATE);
      if (observedAt + EARLY_SECONDS < endTime || observedAt > endTime + LATE_SECONDS || observedAt > deadline) fail('WINDOW_TIMING');
      const args = { ...this.#domain, entryId: id, number, fromTick, ticks, packedMasks: masks, previousPrefix: previous, deadline };
      const d = codec(() => windowDigest(args));
      if (recovers(d, s) !== e.wallet) fail('INVALID_SIGNATURE');
      const prefix = codec(() => windowPrefix({ ...args, observedAt, observedBlock }));
      const receipt = receiptHash({ ...this.#domain, entryId: id, number, prefix, previousPrefix: previous, signature: s });
      this.#db.prepare('INSERT INTO pi_windows VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, number, fromTick, ticks, masks, previous,
        deadline, s, observedAt, observedBlock, prefix, receipt);
      return this.#receipt(id, this.#db.prepare('SELECT * FROM pi_windows WHERE entry_id=? AND number=?').get(id, number));
    });
  }
  #receipt(id, w) {
    return Object.freeze({ entryId: id, number: w.number, fromTick: w.from_tick, ticks: w.ticks, previousPrefix: w.previous_prefix,
      prefix: w.prefix, observedAt: w.observed_at, observedBlock: w.observed_block, receipt: w.receipt });
  }

  /** Accept the wallet-signed seal. Afterwards no window is accepted and the export becomes available. */
  seal({ entryId, finalTick, deadline, signature, observedAt, observedBlock }) {
    const id = idOf(entryId), s = sig(signature);
    nat(finalTick, MAX_RUN_TICKS); nat(deadline); nat(observedAt); nat(observedBlock);
    return this.#tx(() => {
      const e = this.#entry(id);
      const old = this.#db.prepare('SELECT * FROM pi_seals WHERE entry_id=?').get(id);
      if (old) {
        if (old.final_tick === finalTick && old.signature === s && old.deadline === deadline && old.observed_at === observedAt && old.observed_block === observedBlock) return this.#sealReceipt(id, old);
        fail('JOURNAL_CONFLICT');
      }
      const last = this.#db.prepare('SELECT * FROM pi_windows WHERE entry_id=? ORDER BY number DESC LIMIT 1').get(id);
      if (!last) fail('JOURNAL_INCOMPLETE');
      if (finalTick !== last.from_tick + last.ticks) fail('JOURNAL_INCOMPLETE');
      const endTime = e.start_time + Math.ceil(finalTick / TICK_RATE);
      if (observedAt < endTime || observedAt > endTime + LATE_SECONDS || observedAt > deadline) fail('WINDOW_TIMING');
      const args = { ...this.#domain, entryId: id, finalTick, previousPrefix: last.prefix, deadline };
      if (recovers(codec(() => sealDigest(args)), s) !== e.wallet) fail('INVALID_SIGNATURE');
      const terminal = codec(() => terminalPrefix({ ...args, observedAt, observedBlock }));
      const receipt = receiptHash({ ...this.#domain, entryId: id, number: SEAL_NUMBER, prefix: terminal, previousPrefix: last.prefix, signature: s });
      this.#db.prepare('INSERT INTO pi_seals VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, finalTick, last.prefix, deadline, s, observedAt,
        observedBlock, terminal, receipt, this.#clock());
      return this.#sealReceipt(id, this.#db.prepare('SELECT * FROM pi_seals WHERE entry_id=?').get(id));
    });
  }
  #sealReceipt(id, r) {
    return Object.freeze({ entryId: id, sealed: true, finalTick: r.final_tick, previousPrefix: r.previous_prefix,
      terminalPrefix: r.terminal_prefix, observedAt: r.observed_at, observedBlock: r.observed_block, receipt: r.receipt });
  }

  /**
   * Receipts the player has not acknowledged, oldest first, at most MAX_RECEIPT_PAGE per call. `after` is the last
   * window number the client holds (-1 for none). Resuming with the same `after` returns the same receipts.
   */
  receipts(entryId, wallet, after = -1, limit = MAX_RECEIPT_PAGE) {
    const e = this.#owned(entryId, wallet);
    if (!Number.isSafeInteger(after) || after < -1 || after >= MAX_WINDOWS) fail('INVALID_ARGUMENT');
    nat(limit, MAX_RECEIPT_PAGE); if (limit < 1) fail('INVALID_ARGUMENT');
    const rows = this.#db.prepare('SELECT * FROM pi_windows WHERE entry_id=? AND number>? ORDER BY number LIMIT ?').all(e.entry_id, after, limit + 1);
    const items = rows.slice(0, limit).map(r => this.#receipt(e.entry_id, r));
    const sealRow = this.#db.prepare('SELECT * FROM pi_seals WHERE entry_id=?').get(e.entry_id);
    const more = rows.length > limit;
    return Object.freeze({ entryId: e.entry_id, initialPrefix: e.initial_prefix, items, more,
      seal: !more && sealRow ? this.#sealReceipt(e.entry_id, sealRow) : null });
  }
  /** Player acknowledgement; monotonic so a replayed or stale ack never rewinds delivery. */
  acknowledge(entryId, wallet, number) {
    const e = this.#owned(entryId, wallet);
    return this.#tx(() => {
      const top = this.#db.prepare('SELECT MAX(number) AS n FROM pi_windows WHERE entry_id=?').get(e.entry_id).n ?? -1;
      if (!Number.isSafeInteger(number) || number < -1 || number > top) fail('INVALID_ARGUMENT');
      this.#db.prepare('UPDATE pi_delivery SET acked=MAX(acked, ?) WHERE entry_id=?').run(number, e.entry_id);
      return this.#db.prepare('SELECT acked FROM pi_delivery WHERE entry_id=?').get(e.entry_id).acked;
    });
  }
  delivery(entryId, wallet) { const e = this.#owned(entryId, wallet); return this.#db.prepare('SELECT acked FROM pi_delivery WHERE entry_id=?').get(e.entry_id).acked; }

  /**
   * Seed custodian (admission authority) releases the opening. Refused before the terminal seal so the live
   * course seed cannot be derived during play. Must open the entry's own commitment. Idempotent.
   */
  releaseOpening({ entryId, nonce, seedSecret }) {
    const id = idOf(entryId), secret = hx(seedSecret, 32);
    if (!/^(0|[1-9][0-9]{0,77})$/.test(String(nonce))) fail('INVALID_ARGUMENT');
    return this.#tx(() => {
      const e = this.#entry(id);
      if (!this.#db.prepare('SELECT 1 FROM pi_seals WHERE entry_id=?').get(id)) fail('NOT_SEALED');
      if (codec(() => seedCommitment({ chainId: 1, ledger: this.#domain.ledger, wallet: e.wallet, nonce: String(nonce), seedSecret: secret })) !== e.seed_commitment) fail('COMMITMENT_MISMATCH');
      const old = this.#db.prepare('SELECT * FROM pi_openings WHERE entry_id=?').get(id);
      if (old) return { released: true, at: old.released_ms };
      const at = this.#clock();
      this.#db.prepare('INSERT INTO pi_openings VALUES (?,?,?,?)').run(id, String(nonce), secret, at);
      return { released: true, at };
    });
  }
  /** Change stamp for the evidence pager: the export changes exactly once, when the opening is released. */
  version(entryId) {
    const id = idOf(entryId);
    return (this.#db.prepare('SELECT 1 FROM pi_seals WHERE entry_id=?').get(id) ? 1 : 0) + (this.#db.prepare('SELECT 1 FROM pi_openings WHERE entry_id=?').get(id) ? 1 : 0);
  }

  /** Bounded, self-verifying export of a SEALED entry. Public data only: everything here is on-chain or released. */
  exportRecord(entryId) {
    const e = this.#entry(entryId);
    const s = this.#db.prepare('SELECT * FROM pi_seals WHERE entry_id=?').get(e.entry_id);
    if (!s) fail('NOT_SEALED');
    const windows = this.#db.prepare('SELECT * FROM pi_windows WHERE entry_id=? ORDER BY number').all(e.entry_id).map(w => ({
      number: w.number, fromTick: w.from_tick, ticks: w.ticks, packedMasks: w.packed_masks, previousPrefix: w.previous_prefix,
      deadline: w.deadline, signature: w.signature, observedAt: w.observed_at, observedBlock: w.observed_block, prefix: w.prefix, receipt: w.receipt }));
    const o = this.#db.prepare('SELECT * FROM pi_openings WHERE entry_id=?').get(e.entry_id);
    const doc = {
      version: EXPORT_VERSION,
      chain: { chainId: this.#domain.chainId, ledger: this.#domain.ledger, journal: this.#domain.journal },
      entry: { entryId: e.entry_id, sessionId: sessionIdOf(e.entry_id), wallet: e.wallet, seedCommitment: e.seed_commitment,
        rulesHash: e.rules_hash, rulesVersion: RULES_VERSION, startTime: e.start_time, startBlock: e.start_block,
        initialPrefix: e.initial_prefix, purchase: JSON.parse(e.purchase) },
      limits: JSON.parse(e.limits),
      prefix: { windows },
      terminal: { finalTick: s.final_tick, previousPrefix: s.previous_prefix, deadline: s.deadline, signature: s.signature,
        observedAt: s.observed_at, observedBlock: s.observed_block, terminalPrefix: s.terminal_prefix, receipt: s.receipt },
      opening: o ? { nonce: o.nonce, seedSecret: o.seed_secret } : null,
      dependencies: OPERATOR_DEPENDENCIES,
    };
    const text = exportText(doc);
    if (Buffer.byteLength(text) > MAX_EXPORT_BYTES) fail('EVIDENCE_TOO_LARGE');
    return { ...doc, exportHash: keccak256(new TextEncoder().encode(text)) };
  }
}

/** What the export cannot provide without an operator. Copied into every export. */
export const OPERATOR_DEPENDENCIES = Object.freeze([
  'seed opening: only the admission seed custodian holds seedSecret and must call releaseOpening after the seal; until then opening is null and the course cannot be replayed',
  'seed block hash: deriving the engine seed also needs the finalized hash of block entryBlock+2 from any Ethereum RPC (not this store)',
  'journal observation: observedAt/observedBlock come from LiveInputs logs; a relayer must have submitted each signed window on-chain',
]);

/**
 * Independent check of an export: no store, signer, RPC or score service. Recomputes the receipt and prefix chain,
 * recovers the wallet from every window and the seal, replays the journal recovery and checks a released opening
 * against the commitment. Returns the recovered held-button masks for physics/2 replay.
 */
export function verifyExport(doc, { chainId = 1, ledger, journal } = {}) {
  if (!doc || doc.version !== EXPORT_VERSION) fail('EXPORT_INVALID');
  const { exportHash, ...body } = doc;
  const text = exportText(body);
  if (Buffer.byteLength(text) > MAX_EXPORT_BYTES) fail('EVIDENCE_TOO_LARGE');
  if (keccak256(new TextEncoder().encode(text)) !== exportHash) fail('EXPORT_HASH_MISMATCH');
  const c = body.chain;
  if (c?.chainId !== chainId || (ledger && c.ledger !== ledger.toLowerCase()) || (journal && c.journal !== journal.toLowerCase())) fail('EVIDENCE_DOMAIN_MISMATCH');
  if (!same(body.limits, LIMITS)) fail('EXPORT_INVALID');
  const e = body.entry, d = { chainId: c.chainId, journal: c.journal };
  if (e.rulesHash !== RULES_HASH || e.rulesVersion !== RULES_VERSION || e.sessionId !== sessionIdOf(e.entryId)) fail('EXPORT_INVALID');
  const p = e.purchase;
  if (!p || !Object.hasOwn(SKUS, p.sku) || p.priceImd !== PRICE_IMD[p.sku].toString() || p.royal !== SKUS[p.sku] || p.chainId !== 1 || p.ledger !== c.ledger) fail('INVALID_PURCHASE');
  const windows = body.prefix?.windows;
  if (!Array.isArray(windows) || windows.length < 1 || windows.length > MAX_WINDOWS) fail('JOURNAL_INCOMPLETE');
  const begun = { kind: 'Begun', entryId: e.entryId, wallet: e.wallet, seedCommitment: e.seedCommitment, rulesHash: e.rulesHash,
    startTime: e.startTime, startBlock: e.startBlock, prefix: e.initialPrefix };
  const events = [begun];
  for (const w of windows) {
    const args = { ...d, entryId: e.entryId, number: w.number, fromTick: w.fromTick, ticks: w.ticks, packedMasks: w.packedMasks, previousPrefix: w.previousPrefix, deadline: w.deadline };
    if (recovers(codec(() => windowDigest(args)), w.signature) !== e.wallet) fail('INVALID_SIGNATURE');
    if (w.observedAt > w.deadline) fail('WINDOW_TIMING');
    if (receiptHash({ ...d, entryId: e.entryId, number: w.number, prefix: w.prefix, previousPrefix: w.previousPrefix, signature: w.signature }) !== w.receipt) fail('RECEIPT_MISMATCH');
    events.push({ kind: 'WindowCommitted', entryId: e.entryId, number: w.number, fromTick: w.fromTick, ticks: w.ticks, packedMasks: w.packedMasks,
      previousPrefix: w.previousPrefix, prefix: w.prefix, observedAt: w.observedAt, observedBlock: w.observedBlock });
  }
  const t = body.terminal;
  if (recovers(codec(() => sealDigest({ ...d, entryId: e.entryId, finalTick: t.finalTick, previousPrefix: t.previousPrefix, deadline: t.deadline })), t.signature) !== e.wallet) fail('INVALID_SIGNATURE');
  if (t.observedAt > t.deadline) fail('WINDOW_TIMING');
  if (receiptHash({ ...d, entryId: e.entryId, number: SEAL_NUMBER, prefix: t.terminalPrefix, previousPrefix: t.previousPrefix, signature: t.signature }) !== t.receipt) fail('RECEIPT_MISMATCH');
  events.push({ kind: 'Sealed', entryId: e.entryId, finalTick: t.finalTick, previousPrefix: t.previousPrefix, terminalPrefix: t.terminalPrefix, observedAt: t.observedAt, observedBlock: t.observedBlock });
  const recovered = codec(() => recoverJournal({ ...d, ledger: c.ledger, entryId: e.entryId, events }));
  let opening = 'withheld';
  if (body.opening !== null) {
    const o = body.opening;
    if (codec(() => seedCommitment({ chainId: 1, ledger: c.ledger, wallet: e.wallet, nonce: o?.nonce, seedSecret: o?.seedSecret })) !== e.seedCommitment) fail('COMMITMENT_MISMATCH');
    opening = 'verified';
  }
  return Object.freeze({ entryId: e.entryId, wallet: e.wallet, finalTick: recovered.finalTick, windows: recovered.windows,
    terminalPrefix: recovered.terminalPrefix, masks: recovered.masks, opening, royal: p.royal });
}
export { unpackMasks };
