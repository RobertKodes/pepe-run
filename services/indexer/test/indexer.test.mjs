import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { ChainIndexer, ProviderQuorum, validateConfig, createRuntimeEntryResolver } from '../index.mjs';
import { admissionDigest, seedCommitment } from '../../../backend/protocol/hashing.mjs';
import { RULES_HASH } from '../../../backend/protocol/rules.mjs';
import { FakeChain, testAddress, label, rpcErr, UNIT } from './fake-chain.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRATCH = join(ROOT, 'test', 'scratch', 'indexer');
mkdirSync(SCRATCH, { recursive: true });
const tmpDb = () => join(mkdtempSync(join(SCRATCH, 'db-')), 'indexer.sqlite');

const EPOCH = 2970;
const alice = testAddress('alice'), bob = testAddress('bob');

function sinks() {
  const calls = [];
  const store = {
    failNext: 0, registered: new Map(), reorged: new Map(), settled: new Map(),
    registerPurchase(p) {
      if (this.failNext > 0) { this.failNext--; throw Object.assign(new Error('store down'), { code: 'STORE_DOWN' }); }
      const key = `1:${p.txHash}:${p.logIndex}`;
      if (this.reorged.has(key)) throw Object.assign(new Error('reorged'), { code: 'REORGED' });
      calls.push(['purchase', key]); this.registered.set(key, p); return p;
    },
    markReorg(key, ev) { calls.push(['reorg', key]); this.reorged.set(key, ev); },
    recordSettledEpoch(ep, ev) { calls.push(['settlement', ep]); this.settled.set(ep, ev); },
    reconcileCanonicalRecovery(r) {
      for (const e of r.entries) this.markReorg(e.entryKey, e.evidence);
      for (const s of r.settlements) this.settled.delete(s.epoch);
      return { reconciled: true };
    },
    completeCanonicalRecovery() { return { complete: true }; },
  };
  const admission = {
    uses: new Map(),
    recordAdmissionUse({ digest, useEvidence }) {
      const old = this.uses.get(digest);
      if (old !== undefined && old !== useEvidence) throw Object.assign(new Error('conflict'), { code: 'USE_CONFLICT' });
      calls.push(['use', digest]); this.uses.set(digest, useEvidence); return true;
    },
    reconcileCanonicalRecovery(r) {
      for (const a of r.admissions) if (this.uses.get(a.digest) === a.useEvidence) this.uses.delete(a.digest);
      return { reconciled: true };
    },
    completeCanonicalRecovery() { return { complete: true }; },
  };
  const passive = () => ({ reconcileCanonicalRecovery: () => ({ reconciled: true }), completeCanonicalRecovery: () => ({ complete: true }) });
  return { store, admission, calls, projections: passive(), settlement: passive() };
}

function setup({ chain = new FakeChain(), tamperA, tamperB, sinks: s = sinks(), databasePath = tmpDb(), maxLogs = 2000, chainIdA, chainIdB, ...cfg } = {}) {
  const A = chain.provider('alpha', { tamper: tamperA, chainId: chainIdA }), B = chain.provider('beta', { tamper: tamperB, chainId: chainIdB });
  const quorum = new ProviderQuorum([A, B], { chainId: chain.chainId, maxLogsPerRequest: maxLogs });
  const config = { chainId: chain.chainId, providers: [{ name: 'alpha', url: 'https://rpc-a.example.invalid' }, { name: 'beta', url: 'https://rpc-b.example.invalid' }],
    arcade: chain.arcade, verifier: chain.verifier, deploymentBlock: chain.deployBlock, databasePath, ...cfg };
  const indexer = new ChainIndexer({ config, quorum, sinks: s, clock: () => chain.nowMs() });
  return { chain, indexer, sinks: s, A, B, quorum, databasePath, config };
}

/** Royal, skin, Royal-flagged entry, score and settlement across a few blocks, then finalize. */
function scenario(chain) {
  chain.mine();
  const royal = chain.purchase({ wallet: alice, action: 3, sku: 21, epoch: EPOCH, nonce: 1 });
  const skin = chain.purchase({ wallet: alice, action: 2, sku: 7, epoch: EPOCH, nonce: 2 });
  chain.mine();
  const entry = chain.purchase({ wallet: alice, action: 1, sku: 7, epoch: EPOCH, nonce: 3, entryId: 1, royal: true });
  const entryBlock = chain.mine().number;
  const entry2 = chain.purchase({ wallet: bob, action: 1, sku: 0, epoch: EPOCH, nonce: 9, entryId: 2 });
  chain.mine();
  chain.score({ entryId: 1, wallet: alice, epoch: EPOCH, distanceMeters: 1200 });
  chain.score({ entryId: 2, wallet: bob, epoch: EPOCH, distanceMeters: 1200 });
  chain.donation({ epoch: EPOCH, amount: 3n });
  chain.mine();
  chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: alice, amount: (UNIT * 17n) / 2n + 3n });
  chain.mine(); chain.mineN(3); chain.finalize();
  return { royal, skin, entry, entry2, entryBlock };
}

test('indexes finalized purchases, skins, Royal, scores and settlement; delivers to store and admission', async () => {
  const t = setup();
  const s = scenario(t.chain);
  await t.indexer.start();
  const r = await t.indexer.syncOnce();
  assert.equal(r.caughtUp, true);
  assert.equal(t.sinks.store.registered.size, 2);
  const p = [...t.sinks.store.registered.values()].find(x => x.entryId === '1');
  assert.equal(p.wallet, alice); assert.equal(p.nonce, '3'); assert.equal(p.epoch, String(EPOCH)); assert.equal(p.royal, true);
  assert.equal(p.rulesHash, RULES_HASH); assert.equal(p.contract, t.chain.arcade); assert.equal(p.chainId, 1);
  assert.deepEqual(p.finality, { tag: 'finalized', blockNumber: s.entryBlock, blockHash: t.chain.blocks[s.entryBlock].hash });
  assert.equal(p.royalEvidence.royal, true); assert.ok(p.royalEvidence.royalPurchase);
  // admission digest is recomputed from the real purchase calldata, for all three actions
  for (const x of [s.royal, s.skin, s.entry, s.entry2]) assert.ok(t.sinks.admission.uses.has(admissionDigest({ ledger: t.chain.arcade }, x.admission)));
  assert.equal(t.sinks.store.settled.get(String(EPOCH)).projectionAgrees, true);

  const e = await t.indexer.resolveEntry({ wallet: alice, entryId: 1 });
  assert.equal(e.wallet, alice); assert.equal(e.nonce, '3'); assert.equal(e.epoch, String(EPOCH)); assert.equal(e.royal, true);
  assert.equal(e.rulesHash, RULES_HASH); assert.equal(e.seedCommitment, s.entry.admission.seedCommitment); assert.equal(e.entryBlock, s.entryBlock);
  assert.equal(e.entryKey, `1:${s.entry.hash}:${0}`);
  assert.equal(await t.indexer.resolveEntry({ wallet: bob, entryId: 1 }), null, 'wrong wallet');
  assert.equal(await t.indexer.resolveEntry({ wallet: alice, entryId: 99 }), null, 'unknown entry');
  const seed = await t.indexer.seedBlock({ wallet: alice, entryId: 1 });
  assert.equal(seed.status, 'finalized'); assert.equal(seed.seedBlockHash, t.chain.blocks[s.entryBlock + 2].hash);

  const m = t.indexer.readModels;
  const inv = m.inventory(alice);
  assert.equal(inv.status, 'ok'); assert.deepEqual(inv.data.skins, [0, 7]); assert.deepEqual(inv.data.royalEpochs, [String(EPOCH)]);
  const week = m.week(EPOCH).data;
  assert.equal(week.purchases, 4); assert.equal(week.jackpotContributions, ((UNIT * 17n) / 2n).toString());
  assert.equal(week.sunk, ((UNIT * 17n) / 4n).toString()); assert.equal(week.developer, week.sunk); assert.equal(week.donations, '3');
  assert.deepEqual(week.leader, { entryId: '1', wallet: alice, distanceMeters: 1200 }, 'tie goes to the lower entry id');
  const lb = m.leaderboard(EPOCH, { limit: 1 });
  assert.equal(lb.data[0].entryId, '1');
  assert.equal(m.leaderboard(EPOCH, { after: { distanceMeters: 1200, entryId: 1 }, limit: 5 }).data[0].entryId, '2');
  assert.throws(() => m.leaderboard(EPOCH, { limit: 1000 }), { code: 'INVALID_ARGUMENT' });
  const fh = await t.indexer.getFinalizedHead();
  assert.equal(fh.status, 'agreed'); assert.equal(fh.blockHash, t.chain.blocks[t.chain.finalized].hash); assert.equal(fh.chainId, 1);
  t.indexer.close();
});

test('read models report unavailable (not zero) before a successful sync and stale after an outage', async () => {
  const t = setup(); scenario(t.chain);
  await t.indexer.start();
  const before = t.indexer.readModels.inventory(alice);
  assert.equal(before.status, 'unavailable'); assert.equal(before.data, null);
  await t.indexer.syncOnce();
  t.B.request = async () => { throw rpcErr(-32603, 'down'); };
  await assert.rejects(t.indexer.syncOnce(), { code: 'RPC_ERROR' });
  const after = t.indexer.readModels.inventory(alice);
  assert.equal(after.status, 'stale'); assert.deepEqual(after.data.skins, [0, 7]);
  assert.equal((await t.indexer.getFinalizedHead()).status, 'unavailable');
  t.indexer.close();
});

test('duplicate logs from providers are indexed once and redelivery is idempotent', async () => {
  const dup = (m, p, r) => m === 'eth_getLogs' ? [...r, ...r] : r;
  const t = setup({ tamperA: dup, tamperB: dup });
  scenario(t.chain);
  await t.indexer.start(); await t.indexer.syncOnce(); await t.indexer.syncOnce();
  assert.equal(t.sinks.store.registered.size, 2);
  assert.equal(t.sinks.calls.filter(c => c[0] === 'purchase').length, 2);
  assert.equal(t.indexer.readModels.week(EPOCH).data.purchases, 4);
  t.indexer.close();
  // a provider returning a conflicting copy of the same log identity is rejected
  const bad = (m, p, r) => m === 'eth_getLogs' && r.length ? [...r, { ...r[0], data: r[0].data.replace(/.$/, c => (c === '0' ? '1' : '0')) }] : r;
  const u = setup({ tamperA: bad }); scenario(u.chain);
  await u.indexer.start();
  await assert.rejects(u.indexer.syncOnce(), { code: 'RPC_BAD_RESPONSE' });
  assert.equal(u.indexer.status().cursor.number, u.chain.deployBlock - 1);
  u.indexer.close();
});

test('restart resumes from the persisted cursor and retries failed deliveries exactly once', async () => {
  const chain = new FakeChain(); scenario(chain);
  const s = sinks(); s.store.failNext = 1;
  const databasePath = tmpDb();
  const t1 = setup({ chain, sinks: s, databasePath, pageBlocks: 2 });
  await t1.indexer.start();
  const r1 = await t1.indexer.syncOnce({ maxPages: 3 });
  assert.equal(r1.pages, 3); assert.equal(r1.caughtUp, false);
  const mid = t1.indexer.status().cursor.number;
  assert.equal(mid, chain.deployBlock - 1 + 6);
  t1.indexer.close();
  const t2 = setup({ chain, sinks: s, databasePath, pageBlocks: 2 });
  await t2.indexer.start();
  assert.equal(t2.indexer.status().cursor.number, mid, 'cursor persisted');
  const r2 = await t2.indexer.syncOnce();
  assert.equal(r2.caughtUp, true);
  assert.equal(s.store.registered.size, 2);
  assert.equal(s.calls.filter(c => c[0] === 'purchase').length, 2, 'failed delivery retried once, nothing duplicated');
  await t2.indexer.syncOnce();
  assert.equal(t2.indexer.status().outbox.pending ?? 0, 0);
  t2.indexer.close();
  // a database pinned to another deployment refuses to start
  const other = new FakeChain({ deployBlock: 6 }); other.mineN(2); other.finalize();
  const t3 = setup({ chain: other, databasePath, sinks: sinks() });
  await assert.rejects(t3.indexer.start(), { code: 'CONFIG_MISMATCH' });
  t3.indexer.close();
});

test('canonical mismatch rolls back projections, marks reorg, and rebuilds from the new branch', async () => {
  const t = setup();
  const s = scenario(t.chain);
  await t.indexer.start(); await t.indexer.syncOnce();
  const key = `1:${s.entry.hash}:0`;
  assert.ok(t.sinks.store.registered.has(key));
  // A (pathological) replacement of an already finalized range: entry 1's block is gone.
  t.chain.fork(s.entryBlock); t.chain.mineN(4); t.chain.finalize();
  const r = await t.indexer.syncOnce();
  assert.equal(r.reorgs.length, 1);
  assert.equal(r.reorgs[0].forkBlock, s.entryBlock - 1);
  assert.ok(t.sinks.store.reorged.has(key), 'store quarantined the orphaned purchase');
  assert.equal(t.sinks.store.reorged.get(key).reason, 'canonical-mismatch');
  assert.equal(await t.indexer.resolveEntry({ wallet: alice, entryId: 1 }), null);
  const w = t.indexer.readModels.week(EPOCH).data;
  assert.equal(w.purchases, 2, 'only the Royal and skin purchases before the fork remain'); assert.equal(w.leader, null); assert.equal(w.settlement, null);
  assert.equal(t.indexer.readModels.reorgs().data.length, 1);
  // The entry is re-mined in a new block (new log identity) and indexed again.
  t.chain.purchase({ wallet: alice, action: 1, sku: 7, epoch: EPOCH, nonce: 3, entryId: 1, royal: true });
  t.chain.mine(); t.chain.mineN(3); t.chain.finalize();
  await t.indexer.syncOnce();
  const e = await t.indexer.resolveEntry({ wallet: alice, entryId: 1 });
  assert.notEqual(e.blockHash, s.entryBlock); assert.equal(e.nonce, '3');
  assert.equal(t.sinks.store.registered.size, 3);
  // The old use is revoked before the replacement is delivered.
  const failing = t.indexer.status().failingDeliveries;
  assert.deepEqual(failing, []);
  t.indexer.close();
});

test('resolveEntry detects a replaced entry block itself and quarantines it', async () => {
  const t = setup(); const s = scenario(t.chain);
  await t.indexer.start(); await t.indexer.syncOnce();
  t.chain.fork(s.entryBlock, { keepTxs: false }); t.chain.finalize(t.chain.head);
  await assert.rejects(t.indexer.resolveEntry({ wallet: alice, entryId: 1 }), { code: 'REORGED' });
  assert.ok(t.sinks.store.reorged.has(`1:${s.entry.hash}:0`));
  assert.equal(t.indexer.readModels.entry(1).data, null);
  t.indexer.close();
});

test('missed or truncated pages never advance the cursor; large ranges are split', async () => {
  // provider B silently omits one log
  const drop = (m, p, r) => m === 'eth_getLogs' && r.length ? r.slice(1) : r;
  const t = setup({ tamperB: drop }); scenario(t.chain);
  await t.indexer.start();
  await assert.rejects(t.indexer.syncOnce(), { code: 'RPC_DISAGREEMENT' });
  assert.equal(t.indexer.status().cursor.number, t.chain.deployBlock - 1);
  assert.equal(t.sinks.calls.length, 0);
  t.indexer.close();
  // both providers omit the same log: the receipt cross-check catches it
  const dropAdm = (m, p, r) => m === 'eth_getLogs' ? r.filter((l, i) => !(i === 1)) : r;
  const u = setup({ tamperA: dropAdm, tamperB: dropAdm }); scenario(u.chain);
  await u.indexer.start();
  await assert.rejects(u.indexer.syncOnce(), (e) => ['MISSED_LOGS', 'INVARIANT_VIOLATION'].includes(e.code));
  assert.equal(u.indexer.status().cursor.number, u.chain.deployBlock - 1);
  u.indexer.close();
  // range limits: provider rejects wide ranges, and result-count caps force splitting
  const v = setup({ maxLogs: 7 }); scenario(v.chain); v.chain.overrides.maxRange = 2;
  await v.indexer.start();
  const r = await v.indexer.syncOnce();
  assert.equal(r.caughtUp, true); assert.ok(r.pages > 3);
  assert.equal(v.sinks.store.registered.size, 2);
  v.indexer.close();
});

test('wrong chain is refused at config, startup and finality', async () => {
  const chain = new FakeChain();
  assert.throws(() => validateConfig({ chainId: 5, providers: [{ name: 'a', url: 'https://a.invalid' }, { name: 'b', url: 'https://b.invalid' }], arcade: chain.arcade, verifier: chain.verifier, deploymentBlock: 5, databasePath: ':memory:' }), { code: 'WRONG_CHAIN' });
  const t = setup({ chain, chainIdB: 5 }); scenario(chain);
  await assert.rejects(t.indexer.start(), { code: 'WRONG_CHAIN' });
  assert.equal((await t.indexer.getFinalizedHead()).status, 'wrong-chain');
  await assert.rejects(t.indexer.syncOnce(), { code: 'NOT_STARTED' });
  t.indexer.close();
  // RunArcade bound to a different token than the pinned chain-1 IMD
  const c2 = new FakeChain(); c2.overrides.imd = testAddress('not-imd'); c2.mineN(2); c2.finalize();
  const u = setup({ chain: c2 });
  await assert.rejects(u.indexer.start(), { code: 'DEPLOYMENT_MISMATCH' });
  u.indexer.close();
  // deployment block must be the exact creation block
  const c3 = new FakeChain(); c3.mineN(2); c3.finalize();
  const w = setup({ chain: c3, deploymentBlock: c3.deployBlock + 1 });
  await assert.rejects(w.indexer.start(), { code: 'DEPLOYMENT_MISMATCH' });
  w.indexer.close();
});

test('provider disagreement on finalized hash, eth_call or receipts halts progress', async () => {
  const flipHash = (m, p, r) => m === 'eth_getBlockByNumber' && p[0] === 'finalized' ? { ...r, hash: label('other') } : r;
  const t = setup({ tamperB: flipHash }); scenario(t.chain);
  await assert.rejects(t.indexer.start(), { code: 'RPC_DISAGREEMENT' });
  assert.equal((await t.indexer.getFinalizedHead()).status, 'disagreement');
  t.indexer.close();

  let lie = false;
  const lieEntry = (m, p, r) => lie && m === 'eth_call' && p[0].data.startsWith('0x') && r.length === 2 + 64 * 8 ? r.slice(0, 2 + 64 * 7) + label('x').slice(2) : r;
  const u = setup({ tamperA: lieEntry }); scenario(u.chain);
  await u.indexer.start(); await u.indexer.syncOnce();
  lie = true;
  await assert.rejects(u.indexer.resolveEntry({ wallet: alice, entryId: 1 }), { code: 'RPC_DISAGREEMENT' });
  u.indexer.close();

  // both providers agree, but entryOf disagrees with the logs: never registered
  const c = new FakeChain(); scenario(c);
  c.overrides.entryOf = (e) => ({ ...e, royal: !e.royal });
  const v = setup({ chain: c });
  await v.indexer.start();
  await assert.rejects(v.indexer.syncOnce(), { code: 'INVARIANT_VIOLATION' });
  assert.equal(v.sinks.store.registered.size, 0);
  v.indexer.close();

  // finality more than maxHeadAgeSeconds old is not trusted
  const d = setup(); scenario(d.chain);
  await d.indexer.start();
  const old = d.chain.nowMs; d.chain.nowMs = () => old.call(d.chain) + 3_600_000;
  await assert.rejects(d.indexer.syncOnce(), { code: 'FINALITY_STALE' });
  d.indexer.close();
});

test('distribution, price and pairing invariants are enforced from logs', async () => {
  const c = new FakeChain(); c.mine();
  c.purchase({ wallet: alice, action: 2, sku: 3, epoch: EPOCH, nonce: 1, distribution: { epoch: EPOCH, jackpot: UNIT * 5n / 2n, burned: 0n, developer: UNIT * 5n / 2n } });
  c.mine(); c.mineN(2); c.finalize();
  const t = setup({ chain: c }); await t.indexer.start();
  await assert.rejects(t.indexer.syncOnce(), { code: 'INVARIANT_VIOLATION' });
  t.indexer.close();
  const c2 = new FakeChain(); c2.mine();
  c2.purchase({ wallet: alice, action: 1, sku: 0, epoch: EPOCH, nonce: 1, entryId: 1, price: UNIT * 2n });
  c2.mine(); c2.mineN(2); c2.finalize();
  const u = setup({ chain: c2 }); await u.indexer.start();
  await assert.rejects(u.indexer.syncOnce(), { code: 'INVARIANT_VIOLATION' });
  u.indexer.close();
  // contract-wallet purchase: indexed, but the admission digest stays unlinked rather than guessed
  const c3 = new FakeChain(); c3.mine();
  c3.purchase({ wallet: alice, action: 1, sku: 0, epoch: EPOCH, nonce: 1, entryId: 1, viaContract: true });
  c3.mine(); c3.mineN(2); c3.finalize();
  const w = setup({ chain: c3 }); await w.indexer.start(); await w.indexer.syncOnce();
  const e = await w.indexer.resolveEntry({ wallet: alice, entryId: 1 });
  assert.equal(e.admissionDigest, null); assert.equal(w.sinks.admission.uses.size, 0); assert.equal(w.sinks.store.registered.size, 1);
  w.indexer.close();
});

test('config requires real operator settings and independent providers', () => {
  const base = { providers: [{ name: 'a', url: 'https://a.invalid' }, { name: 'b', url: 'https://b.invalid' }], arcade: testAddress('x'), verifier: testAddress('y'), deploymentBlock: 10, databasePath: ':memory:' };
  assert.throws(() => validateConfig({ ...base, arcade: undefined }), { code: 'CONFIG_MISSING' });
  assert.throws(() => validateConfig({ ...base, deploymentBlock: undefined }), { code: 'CONFIG_MISSING' });
  assert.throws(() => validateConfig({ ...base, providers: [base.providers[0]] }), { code: 'CONFIG_MISSING' });
  assert.throws(() => validateConfig({ ...base, providers: [base.providers[0], { name: 'b', url: 'https://a.invalid/other' }] }), { code: 'CONFIG_INVALID' });
  assert.throws(() => validateConfig({ ...base, arcade: '0x' + '00'.repeat(20) }), { code: 'CONFIG_INVALID' });
  assert.throws(() => validateConfig({ ...base, arcade: '0x000000000000000000000000000000000000dEaD' }), { code: 'CONFIG_INVALID' });
  assert.throws(() => validateConfig({ ...base, imd: testAddress('fake-imd') }), { code: 'CONFIG_INVALID' });
  assert.throws(() => validateConfig({ ...base, chainId: 11155111 }), { code: 'CONFIG_MISSING' });
  assert.equal(validateConfig(base).imd, '0xd34a99bc0f67ae1bbd63c660e6d0b0dd03e263b7');
  assert.equal(validateConfig({ ...base, chainId: 11155111, imd: testAddress('sepolia-token') }).chainId, 11155111);
});


test('runtime waits for finalized seed height and permanently quarantines a released seed across restart', async () => {
  const t = setup();
  const seedSecret = label('custody-secret');
  const commitment = seedCommitment({ ledger: t.chain.arcade, wallet: alice, nonce: 3, seedSecret });
  t.chain.mine();
  const purchase = t.chain.purchase({ wallet: alice, action: 1, epoch: EPOCH, nonce: 3, entryId: 1, seedCommitment: commitment });
  const entryBlock = t.chain.mine().number;
  t.chain.mineN(3);
  t.chain.finalize(entryBlock);
  let opens = 0;
  const custody = {
    async openUsedGameSeed({ digest }) {
      assert.equal(digest, admissionDigest({ ledger: t.chain.arcade }, purchase.admission));
      opens++;
      return { admission: purchase.admission, seedSecret };
    },
  };
  const input = { wallet: alice, entryId: 1 };
  const resolver = createRuntimeEntryResolver({ indexer: t.indexer, admission: custody });
  await t.indexer.start();
  await t.indexer.syncOnce();
  await assert.rejects(resolver.resolveEntry(input), { code: 'SEED_NOT_READY' });
  assert.equal(opens, 0);
  assert.equal(await t.indexer.finalizedBlock(BigInt(entryBlock + 2)), null);

  t.chain.finalize();
  await t.indexer.syncOnce();
  assert.equal((await resolver.resolveEntry(input)).seedSecret, seedSecret);
  assert.deepEqual(await t.indexer.finalizedBlock(BigInt(entryBlock + 2)), {
    number: entryBlock + 2, hash: t.chain.blocks[entryBlock + 2].hash, finalized: true,
  });
  t.indexer.close();

  const restart = setup({ chain: t.chain, databasePath: t.databasePath, sinks: t.sinks });
  await restart.indexer.start();
  t.chain.fork(entryBlock + 2);
  assert.equal((await restart.indexer.getFinalizedHead()).status, 'unavailable');
  const rebuilt = await restart.indexer.syncOnce();
  assert.equal(rebuilt.reorgs.length, 1);
  assert.equal(t.sinks.store.reorged.get(`1:${purchase.hash}:0`).reason, 'seed-block-reorg');
  assert.ok(await restart.indexer.resolveEntry(input), 'the purchase remains canonical');
  assert.equal((await restart.indexer.finalizedBlock(entryBlock + 2)).hash, t.chain.blocks[entryBlock + 2].hash,
    'generic block reads return current canonical truth; replay quarantine is per entry/commitment');
  await assert.rejects(createRuntimeEntryResolver({ indexer: restart.indexer, admission: custody }).resolveEntry(input), { code: 'REORGED' });
  assert.equal(opens, 1);
  restart.indexer.close();
});

test('lastEntryId detects a complete purchase omitted by both providers', async () => {
  const drop = (method, params, result) => method === 'eth_getLogs' ? [] : result;
  const t = setup({ tamperA: drop, tamperB: drop });
  scenario(t.chain);
  await t.indexer.start();
  await assert.rejects(t.indexer.syncOnce(), { code: 'MISSED_LOGS' });
  assert.equal(t.indexer.status().cursor.number, t.chain.deployBlock - 1);
  assert.deepEqual(t.sinks.calls, []);
  t.indexer.close();
});

test('settlement checks the full pot and no-winner rollover even when both providers omit logs', async () => {
  const chain = new FakeChain();
  chain.mine();
  chain.purchase({ wallet: alice, action: 2, sku: 7, epoch: EPOCH, nonce: 1 });
  chain.mine();
  const amount = UNIT * 5n / 2n;
  const first = chain.settle({ epoch: EPOCH, amount });
  chain.mine();
  chain.settle({ epoch: EPOCH + 1, amount });
  chain.mine();
  chain.finalize();
  let omit = true;
  const drop = (method, params, result) => omit && method === 'eth_getLogs'
    ? result.filter(log => log.transactionHash !== first) : result;
  const t = setup({ chain, tamperA: drop, tamperB: drop });
  await t.indexer.start();
  await assert.rejects(t.indexer.syncOnce(), { code: 'MISSED_LOGS' });
  assert.deepEqual(t.sinks.calls, []);
  omit = false;
  await t.indexer.syncOnce();
  assert.equal(t.indexer.readModels.week(EPOCH + 1).data.rolledIn, amount.toString());
  assert.equal(t.indexer.readModels.week(EPOCH + 1).data.settlement.kind, 'rolled');
  t.indexer.close();
});
