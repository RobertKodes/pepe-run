// Synthetic test identities and trust adapters only. Never production configuration.
import { DatabaseSync } from 'node:sqlite';
import { purchaseKey } from '../../store/index.mjs';
import { PaidRuntime, createRuntimeClock } from '../index.mjs';
import { seedCommitment, keccakText, epochWindow, sessionIdOf, RULES_HASH,
  initialInputCursor, advanceInputChain, terminalInputRoot, canonicalJSON } from '../../protocol/index.mjs';
export const LEDGER = '0x' + '5a'.repeat(20);
export const EPOCH = 2900;
export const WALLETS = ['01', '02', '03'].map(x => '0x' + x.repeat(20));
export const GRACE_MS = 15000, LEASE_MS = 5000;
export const T0 = epochWindow(EPOCH).start * 1000 + 3600000;
export function testClock(start = T0) {
  return { now: start, mono: 0, trustedNow: start, advance(ms = 1000 / 60) {
    this.mono += ms; this.now = Math.round(start + this.mono); this.trustedNow = Math.round(start + this.mono);
  } };
}
export class DurableWitness {
  mode = 'ok'; calls = 0; sealCalls = 0; beforeAppend; beforeSeal;
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cursors(id TEXT PRIMARY KEY, seq INTEGER, tick INTEGER, root TEXT, sealed TEXT);
      CREATE TABLE IF NOT EXISTS receipts(id TEXT, seq INTEGER, request TEXT, ack TEXT, PRIMARY KEY(id,seq));`);
  }
  async health() { if (this.mode === 'outage') throw new Error('independent witness unavailable'); return true; }
  async append(request) {
    this.calls++; await this.beforeAppend?.(request);
    if (this.mode === 'outage') throw new Error('independent witness unavailable');
    if (this.mode === 'hang') return new Promise(() => {});
    const { header } = request, id = header.sessionId;
    const old = this.db.prepare('SELECT * FROM receipts WHERE id=? AND seq=?').get(id, request.seq);
    if (old) { if (old.request !== canonicalJSON(request)) throw new Error('witness fork'); return JSON.parse(old.ack); }
    const stored = this.db.prepare('SELECT * FROM cursors WHERE id=?').get(id);
    if (stored?.sealed) throw new Error('sealed');
    const cursor = stored ? { seq: stored.seq, tick: stored.tick, root: stored.root } : initialInputCursor(header);
    if (cursor.root !== request.previousRoot || cursor.seq !== request.previousSeq) throw new Error('witness fork');
    const next = advanceInputChain(cursor, request.events), ack = { sessionId: id, ...next };
    if (next.root !== request.root || next.seq !== request.seq || next.tick !== request.tick) throw new Error('bad chain');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO cursors VALUES (?,?,?,?,NULL)').run(id, next.seq, next.tick, next.root);
      this.db.prepare('INSERT INTO receipts VALUES (?,?,?,?)').run(id, next.seq, canonicalJSON(request), JSON.stringify(ack));
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.mode === 'disagree' ? { ...ack, root: keccakText('conflicting-witness') } : ack;
  }
  async seal(request) {
    this.sealCalls++; await this.beforeSeal?.(request);
    if (this.mode === 'outage') throw new Error('independent witness unavailable');
    const root = terminalInputRoot(request.header, request.terminal), id = request.header.sessionId;
    if (root !== request.terminalRoot) throw new Error('terminal fork');
    const old = this.db.prepare('SELECT * FROM cursors WHERE id=?').get(id);
    if (old?.sealed && old.sealed !== root) throw new Error('terminal fork');
    if (old && (old.root !== request.terminal.inputRoot || old.seq !== request.terminal.lastSeq)) throw new Error('terminal input fork');
    this.db.prepare('INSERT OR REPLACE INTO cursors VALUES (?,?,?,?,?)').run(id, request.terminal.lastSeq, request.terminal.lastTick, request.terminal.inputRoot, root);
    return { sessionId: id, terminalRoot: root };
  }
  close() { this.db.close(); }
}
export function makeEnv(dir, c, opts = {}) {
  const clock = () => c.now;
  const timeSource = createRuntimeClock({ initialUnixMs: c.trustedNow, wallClock: clock, monotonicClock: () => c.mono });
  const store = timeSource.openStore(`${dir}/store.sqlite`, { purchaseContract: LEDGER, graceMs: GRACE_MS, leaseMs: LEASE_MS,
    clock, authorize: (kind, facts) => opts.authorize ? opts.authorize(kind, facts) : true });
  const entries = new Map(), finalized = new Set(), hashOverride = new Map();
  const blockHash = n => hashOverride.get(String(n)) ?? keccakText('fixture-block-' + n);
  const admission = {
    async authenticate(credential) { const m = /^siwe:(0x[0-9a-f]{40})$/.exec(credential ?? ''); if (!m) throw new Error('bad credential'); return { wallet: m[1] }; },
    async resolveEntry({ wallet, entryId }) { const e = entries.get(String(entryId)); return e?.wallet === wallet ? { ...e } : null; },
  };
  const chain = { async finalizedBlock(n) { return finalized.has(String(n)) ? { number: n, hash: blockHash(n), finalized: true } : null; } };
  const verifierAuth = { async authenticate(credential) { if (credential !== 'verifier-fixture-credential') throw new Error('bad verifier'); return { verifierId: 'independent-test-verifier' }; } };
  const witness = new DurableWitness(`${dir}/witness.sqlite`);
  const recoveryAuthority = { async authorize({ run }) { return { elapsedMs: c.trustedNow - run.started_ms, nowMs: c.trustedNow }; } };
  const storageProtection = { async assertProtected() { return true; } }; // Explicit TEST trust boundary; fixture databases are plaintext.
  function buy(id, { wallet = WALLETS[0], royal = false, finalize = true } = {}) {
    const entryId = String(id), nonce = String(100 + id), seedSecret = keccakText('fixture-secret-' + id), entryBlock = 1000 + id * 10;
    const commitment = seedCommitment({ ledger: LEDGER, wallet, nonce, seedSecret });
    const txHash = keccakText('fixture-tx-' + id), entryKey = purchaseKey({ chainId: 1, txHash, logIndex: 0 });
    store.registerPurchase({ chainId: 1, contract: LEDGER, txHash, logIndex: 0, blockHash: blockHash(entryBlock), blockNumber: entryBlock,
      wallet, epoch: String(EPOCH), entryId, nonce, seedCommitment: commitment, rulesHash: RULES_HASH,
      royal, royalEvidence: { fixture: true, royal }, finality: { tag: 'finalized', blockHash: blockHash(entryBlock + 5), blockNumber: entryBlock + 5 } });
    entries.set(entryId, { entryKey, entryId, epoch: String(EPOCH), ledger: LEDGER, wallet, nonce, entryBlock: String(entryBlock), seedCommitment: commitment, seedSecret, royal });
    if (finalize) finalized.add(String(entryBlock + 2));
    return { entryId, credential: 'siwe:' + wallet, sessionId: sessionIdOf(entryId), seedSecret, nonce, entryBlock, seedCommitment: commitment, wallet };
  }
  const runtime = (limits = {}, extra = {}) => new PaidRuntime({ store, runtimeDbPath: `${dir}/runtime.sqlite`, purchaseContract: LEDGER,
    admission, chain, verifierAuth, witness, recoveryAuthority, storageProtection, timeSource, clock, monotonicClock: () => c.mono,
    limits: { idleDisconnectMs: 60000, ...limits }, ...extra });
  return { store, runtime, buy, finalized, hashOverride, blockHash, admission, chain, witness, verifierAuth, recoveryAuthority, storageProtection };
}
