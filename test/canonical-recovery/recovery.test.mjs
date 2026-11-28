import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, one, all, readDB, label, UNIT, EPOCH, sessionIdOf } from './fixture.mjs';
import { createRuntimeEntryResolver } from '../../services/indexer/index.mjs';
import { canonicalJSON, admissionDigest } from '../../backend/protocol/hashing.mjs';
import { EVENTS, SELECTORS, encodeWord } from '../../services/indexer/abi.mjs';
import { SessionStore } from '../../backend/store/index.mjs';

const seed = (f, id = '1') => createRuntimeEntryResolver({ indexer: f.indexer, admission: f.admission })
  .resolveEntry({ wallet: f.wallet, entryId: id });
const recovery = f => JSON.parse(one(f.paths.indexer, 'SELECT payload FROM recoveries ORDER BY generation DESC LIMIT 1').payload);
const activeUse = f => one(f.paths.admission, 'SELECT * FROM admission_uses ORDER BY used_at DESC LIMIT 1');

test('same transaction/log and admission re-mined: revoke, lose ACK, restart, redeliver once', async t => {
  const f = await fixture(t);
  const p = await f.buy();
  const old = f.store.canonicalPurchase('1');
  const oldUse = activeUse(f);
  f.chain.fork(p.block.number, { keepTxs: true });
  // Reproduce the real legacy admission refusal before recovery (the old mock called it USE_CONFLICT).
  const newEvidence = { ...JSON.parse(oldUse.evidence), blockHash: f.chain.blocks[p.block.number].hash };
  assert.throws(() => f.admission.recordAdmissionUse({ digest: p.quote.digest, useEvidence: canonicalJSON(newEvidence) }), { code: 'ADMISSION_USED' });
  f.gates['admission.reconcileCanonicalRecovery'] = true;
  f.lostAck['store.reconcileCanonicalRecovery'] = true;
  const interrupted = await f.sync();
  assert.equal(interrupted.canonicalReady, false);
  assert.equal(f.indexer.canonicalStatus().pending, 1);
  assert.throws(() => f.store.registerPurchase(old), { code: 'REORGED' }, 'legacy registration quarantines reused log IDs');
  assert.throws(() => f.store.listArchiveCandidates(String(EPOCH)), { code: 'RETENTION_HOLD' });
  assert.equal((await f.indexer.getFinalizedHead()).status, 'unavailable');
  assert.equal(activeUse(f).use_hash, oldUse.use_hash, 'redelivery waits for all revocations');
  await f.restart();
  delete f.gates['admission.reconcileCanonicalRecovery'];
  await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true);
  assert.equal(f.indexer.status().failingDeliveries.length, 0);
  const canonical = f.store.canonicalPurchase('1');
  assert.equal(canonical.txHash, old.txHash);
  assert.equal(canonical.logIndex, old.logIndex);
  assert.notEqual(canonical.blockHash, old.blockHash);
  assert.equal(canonical.replayEligible, true);
  assert.notEqual(activeUse(f).use_hash, oldUse.use_hash);
  assert.equal(one(f.paths.admission, 'SELECT COUNT(*) AS n FROM admission_use_history WHERE revoked=1').n, 1);
  assert.equal(one(f.paths.store, 'SELECT COUNT(*) AS n FROM purchase_history').n, 2);
  const r = recovery(f);
  // Duplicate private delivery after completion cannot revoke the replacement occurrence.
  for (const sink of [f.store, f.admission, f.projections, f.settlement]) {
    await sink.reconcileCanonicalRecovery(r);
    await sink.completeCanonicalRecovery(r);
  }
  assert.equal(f.store.canonicalPurchase('1').blockHash, canonical.blockHash);
  assert.equal((await seed(f)).seedCommitment, p.admission.seedCommitment);
  assert.equal(f.projections.week(String(EPOCH)).data.purchases, 1);
  await f.sync();
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM logs').n, 3);
});

test('signed orphan session, released seed, relay payload and achievements stay quarantined on re-mining', async t => {
  const f = await fixture(t);
  const p = await f.buy();
  await f.signRun(p);
  assert.equal(f.store.isEligible(p.id), true);
  assert.ok(f.settlement.status(p.id).calldata);
  const proof = f.store.exportEvidence(p.id);
  f.chain.fork(p.block.number, { keepTxs: true });
  await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true, 'quarantined replay does not wedge canonical delivery');
  assert.equal(f.store.canonicalPurchase('1').replayEligible, false);
  assert.equal(f.store.isEligible(p.id), false);
  assert.equal(f.store.readAttestations(p.id).scores.length, 2);
  assert.deepEqual(f.store.exportEvidence(p.id).scores, proof.scores);
  assert.equal(f.store.exportEvidence(p.id).purchase.block_hash, p.block.hash, 'historical proof is not rebound to new block');
  assert.equal(f.settlement.status(p.id).status, 'orphaned');
  assert.equal(f.settlement.status(p.id).calldata, undefined);
  await assert.rejects(() => f.settlement.relay(p.id), { code: 'ORPHANED_SESSION' });
  await assert.rejects(() => seed(f), { code: 'REORGED' });
  await assert.rejects(() => f.admission.openUsedGameSeed({ digest: p.quote.digest }), { code: 'FINALIZED_GAME_USE_REQUIRED' });
  await assert.rejects(() => f.projections.refreshTerminal('1'), { code: 'SEED_REORGED' });
  assert.equal(f.projections.entry('1').data.terminal.status, 'unavailable');
  assert.equal(one(f.paths.projection, 'SELECT COUNT(*) AS n FROM orphaned_terminals').n, 1);
  assert.equal(one(f.paths.settlement, 'SELECT COUNT(*) AS n FROM orphaned_jobs').n, 1);
  await f.restart(); await f.sync();
  await assert.rejects(() => seed(f), { code: 'REORGED' });
  assert.equal(f.store.isEligible(p.id), false);
});

test('reused entry ID with different transaction stays ineligible; a fresh unexposed ID can play', async t => {
  const f = await fixture(t);
  const first = await f.buy();
  await f.claim(first);
  f.chain.fork(first.block.number); await f.sync();
  const replacement = await f.buy();
  assert.notEqual(replacement.hash, first.hash);
  assert.notEqual(replacement.quote.digest, first.quote.digest);
  assert.equal(f.store.canonicalPurchase('1').replayEligible, false);
  await assert.rejects(() => seed(f), { code: 'REORGED' });
  const fresh = await f.buy({ entryId: 2 });
  await f.claim(fresh);
  assert.equal(f.store.getSession(fresh.id).state, 'active');
  assert.equal(f.store.getSession(first.id).state, 'invalidated');
});

test('seed-only reorg preserves canonical purchase, revokes seed without reopening it, waits for every completion ACK', async t => {
  const f = await fixture(t);
  const p = await f.buy();
  await seed(f); // seed exposed, no session claimed
  f.gates['settlement.completeCanonicalRecovery'] = true;
  f.chain.fork(p.block.number + 2);
  await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, false);
  assert.equal(f.store.canonicalPurchase('1').blockHash, p.block.hash);
  assert.equal(f.store.canonicalPurchase('1').replayEligible, false);
  assert.equal(activeUse(f).canonical, 1, 'purchase/use survives but exposure does not');
  await assert.rejects(() => seed(f), { code: 'CANONICAL_RECOVERY_PENDING' });
  await f.restart();
  delete f.gates['settlement.completeCanonicalRecovery']; await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true);
  await assert.rejects(() => seed(f), { code: 'REORGED' });
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM seed_releases').n, 1);
});

test('custody exposure before indexer confirmation is also permanently revoked', async t => {
  const f = await fixture(t);
  const p = await f.buy();
  await f.admission.openUsedGameSeed({ digest: p.quote.digest });
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM seed_releases').n, 0);
  f.chain.fork(p.block.number, { keepTxs: true }); await f.sync();
  await assert.rejects(() => seed(f), { code: 'REORGED' });
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM replay_quarantines').n, 1);
});

test('orphaned settlement cannot authorize archival; historical outcome survives restart and new settlement reconciles', async t => {
  const f = await fixture(t);
  const p = await f.buy();
  const verified = await f.signRun(p);
  f.chain.score({ entryId: 1, wallet: f.wallet, epoch: EPOCH, distanceMeters: 0, replayHash: verified.replayHash });
  f.chain.mine();
  f.chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: f.wallet, amount: UNIT / 2n });
  const settled = f.chain.mine(); await f.sync();
  const archive = f.store.prepareArchive(p.id);
  const unbound = new SessionStore(f.paths.store, { purchaseContract: f.chain.arcade });
  try { assert.throws(() => unbound.prepareArchive(p.id), { code: 'RETENTION_HOLD' }); }
  finally { unbound.close(); }
  const oldEvidence = one(f.paths.store, 'SELECT evidence FROM settled_epochs').evidence;
  // Synthetic durable prior broadcast observation; recovery uses the real settlement adapter below.
  readDB(f.paths.settlement, db => db.prepare('INSERT INTO jobs(id,kind,epoch,deadline,payload,status,outcome) VALUES (?,?,?,?,?,?,?)')
    .run('week:' + EPOCH, 'settle', String(EPOCH), settled.timestamp, JSON.stringify({ data: '0x' }), 'settled',
      JSON.stringify({ blockHash: settled.hash, blockNumber: settled.number, amount: String(UNIT / 2n) })));
  f.gates['projections.reconcileCanonicalRecovery'] = true;
  f.chain.fork(settled.number); await f.sync();
  assert.equal(one(f.paths.store, 'SELECT COUNT(*) AS n FROM settled_epochs').n, 0);
  assert.throws(() => f.store.pruneArchivedOperations(p.id, archive.digest), { code: 'RETENTION_HOLD' });
  assert.equal(f.settlement.settlementStatus(String(EPOCH)).status, 'queued');
  const archivedJob = JSON.parse(one(f.paths.settlement, "SELECT body FROM orphaned_jobs WHERE id=?", 'week:' + EPOCH).body);
  assert.equal(JSON.parse(archivedJob.outcome).blockHash, settled.hash);
  await f.restart(); delete f.gates['projections.reconcileCanonicalRecovery']; await f.sync();
  assert.throws(() => f.store.prepareArchive(p.id), { code: 'RETENTION_HOLD' });
  assert.throws(() => f.store.recordSettledEpoch(String(EPOCH), JSON.parse(oldEvidence)), { code: 'SETTLEMENT_REVOKED' });
  assert.equal(f.projections.week(String(EPOCH)).data.settlement, null);
  f.chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: f.wallet, amount: UNIT / 2n });
  f.chain.mine(); await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true);
  assert.notEqual(one(f.paths.store, 'SELECT evidence FROM settled_epochs').evidence, oldEvidence);
  assert.equal(f.projections.week(String(EPOCH)).data.settlement.winner, f.wallet);
  assert.ok(f.store.prepareArchive(p.id).digest);
  assert.ok(all(f.paths.store, 'SELECT * FROM settlement_history WHERE revoked=1').length >= 1);
});

for (const action of [2, 3]) test(`both providers omit entire ${action === 2 ? 'skin' : 'Royal'} transaction: complete receipts detect it`, async t => {
  const f = await fixture(t);
  const q = await f.quote({ action, sku: action === 2 ? 7 : 21 });
  const purchase = f.chain.purchase(q.admission); f.chain.mine();
  const omit = (method, params, result) => method === 'eth_getLogs' ? result.filter(l => l.transactionHash !== purchase.hash) : result;
  f.tamper.alpha = omit; f.tamper.beta = omit;
  await assert.rejects(() => f.sync(), { code: 'MISSED_LOGS' });
  assert.equal(f.indexer.canonicalStatus().ready, false);
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM admissions').n, 0);
  delete f.tamper.alpha; delete f.tamper.beta; await f.sync();
  const inventory = f.projections.inventory(f.wallet).data;
  assert.equal(action === 2 ? inventory.skins.includes(7) : inventory.royal.active, true);
});

test('omitted distribution, receipt, manifest disagreement and consistent receipt truncation fail closed', async t => {
  const f = await fixture(t);
  const q = await f.quote({ action: 2, sku: 4 });
  const p = f.chain.purchase(q.admission); f.chain.mine();
  const cases = [
    [(m, p, r) => m === 'eth_getLogs' ? r.filter(l => l.topics[0] !== EVENTS.Distributed.topic0) : r, 'MISSED_LOGS'],
    [(m, p, r) => m === 'eth_getTransactionReceipt' ? null : r, 'RPC_BAD_RESPONSE'],
    [(m, p, r) => m === 'eth_getTransactionReceipt' ? { ...r, transactionIndex: '0x1' } : r, 'RPC_BAD_RESPONSE'],
    [(m, p, r) => m === 'eth_getTransactionReceipt' ? { ...r, logs: r.logs.slice(1) } : r, 'RPC_BAD_RESPONSE'],
  ];
  for (const [tamper, code] of cases) {
    f.tamper.alpha = tamper; f.tamper.beta = tamper;
    await assert.rejects(() => f.sync(), { code });
  }
  f.tamper.alpha = (m, p, r) => m === 'eth_getBlockByNumber' && r?.transactions.length ? { ...r, transactions: [] } : r;
  delete f.tamper.beta;
  await assert.rejects(() => f.sync(), { code: 'RPC_DISAGREEMENT' });
  delete f.tamper.alpha; await f.sync();
  assert.equal(f.projections.inventory(f.wallet).data.skins.includes(4), true);
});

test('finalized views catch common manifest/log omission and fabricated skin/Royal inventory', async t => {
  const f = await fixture(t);
  const q = await f.quote({ action: 2, sku: 4 });
  f.chain.purchase(q.admission); f.chain.mine();
  const hide = (m, p, r) => m === 'eth_getBlockByNumber' ? { ...r, transactions: [] } : m === 'eth_getLogs' ? [] : r;
  f.tamper.alpha = hide; f.tamper.beta = hide;
  await assert.rejects(() => f.sync(), { code: 'CONTRACT_VIEW_MISMATCH' }, 'global liabilities catch an unknown wallet omitted from both manifests');
  delete f.tamper.alpha; delete f.tamper.beta; await f.sync();
  for (const selector of [SELECTORS.skinMask, SELECTORS.royalEpochPlusOne, SELECTORS.liabilities]) {
    const tamper = (m, p, r) => m === 'eth_call' && p[0].data.startsWith(selector) ? '0x' + encodeWord('uint256', 999) : r;
    f.tamper.alpha = tamper; f.tamper.beta = tamper;
    await assert.rejects(() => f.sync(), { code: 'CONTRACT_VIEW_MISMATCH' });
  }
});

test('deep reorg has no reset or guessed ancestor; closure persists across restart', async t => {
  const f = await fixture(t);
  await f.buy();
  f.chain.fork(0); // includes the stored pre-deployment anchor
  await assert.rejects(() => f.sync(), { code: 'REORG_TOO_DEEP' });
  assert.equal(f.indexer.canonicalStatus().ready, false);
  assert.equal((await f.indexer.getFinalizedHead()).status, 'unavailable');
  assert.throws(() => f.store.listArchiveCandidates(String(EPOCH)), { code: 'RETENTION_HOLD' });
  await f.restart();
  await assert.rejects(() => f.sync(), { code: 'REORG_TOO_DEEP' });
  await assert.rejects(() => seed(f), { code: 'REORG_TOO_DEEP' });
});

test('legacy committed cursor is audited from complete receipts before readiness', async t => {
  const f = await fixture(t, { pageBlocks: 2 });
  await f.buy();
  readDB(f.paths.indexer, db => {
    db.prepare("DELETE FROM meta WHERE key='receipt_audit_block'").run();
    db.prepare('DELETE FROM blocks WHERE number>? AND number<?').run(f.chain.deployBlock - 1, f.chain.head);
  });
  await f.restart();
  assert.equal(f.indexer.canonicalStatus().auditPending, true);
  await f.indexer.syncOnce({ maxPages: 1 });
  assert.equal(f.indexer.canonicalStatus().ready, false);
  await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true);
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM blocks').n, f.chain.head - f.chain.deployBlock + 2);
  readDB(f.paths.indexer, db => {
    db.prepare("DELETE FROM meta WHERE key='receipt_audit_block'").run();
    db.prepare("DELETE FROM logs WHERE name='Distributed'").run();
  });
  await f.restart();
  await assert.rejects(() => f.sync(), { code: 'MISSED_LOGS' });
});

test('a second rollback of a quarantined re-mined log preserves every occurrence without a delivery conflict', async t => {
  const f = await fixture(t);
  const p = await f.buy(); await f.claim(p);
  for (let branch = 0; branch < 3; branch++) {
    f.chain.fork(p.block.number, { keepTxs: true });
    await f.sync();
    assert.equal(f.indexer.canonicalStatus().ready, true);
    assert.equal(f.store.canonicalPurchase('1').blockHash, f.chain.blocks[p.block.number].hash);
    assert.equal(f.store.canonicalPurchase('1').replayEligible, false);
    await assert.rejects(() => seed(f), { code: 'REORGED' });
    await f.restart(); await f.sync();
  }
  assert.equal(one(f.paths.store, 'SELECT COUNT(*) AS n FROM purchase_history').n, 4);
  assert.equal(one(f.paths.store, 'SELECT COUNT(*) AS n FROM purchase_history WHERE revoked=1').n, 3);
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM recoveries').n, 3);
});

test('seed exposure is reserved before custody opens, including a reorg during decryption', async t => {
  const f = await fixture(t);
  const p = await f.buy();
  f.onOpen = async () => {
    delete f.onOpen;
    assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM seed_releases').n, 1);
    f.chain.fork(p.block.number + 2); await f.sync();
  };
  await assert.rejects(() => seed(f), { code: 'FINALIZED_GAME_USE_REQUIRED' });
  await f.restart(); await f.sync();
  await assert.rejects(() => seed(f), { code: 'REORGED' });
});

test('unreleased seed-only reorg permits one fresh canonical seed', async t => {
  const f = await fixture(t);
  const p = await f.buy();
  f.chain.fork(p.block.number + 2); await f.sync();
  assert.equal(f.store.canonicalPurchase('1').replayEligible, true);
  assert.equal((await seed(f)).entryId, '1');
  assert.equal(one(f.paths.indexer, 'SELECT block_hash FROM seed_releases').block_hash, f.chain.blocks[p.block.number + 2].hash);
});

test('a failed purchase delivery cannot let a later settlement seal its epoch', async t => {
  const f = await fixture(t);
  const q = await f.quote(); f.chain.purchase({ ...q.admission, entryId: 1 }); f.chain.mine();
  f.chain.settle({ epoch: EPOCH, amount: UNIT / 2n }); f.chain.mine();
  f.gates['store.reconcilePurchase'] = true;
  await f.sync();
  assert.equal(one(f.paths.store, 'SELECT COUNT(*) AS n FROM settled_epochs').n, 0);
  await f.restart(); delete f.gates['store.reconcilePurchase']; await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true);
  assert.ok(f.store.canonicalPurchase('1'));
  assert.equal(one(f.paths.store, 'SELECT COUNT(*) AS n FROM settled_epochs').n, 1);
});

test('missing recovery adapter and bad recovery content cannot reopen paid readiness', async t => {
  const f = await fixture(t); const p = await f.buy();
  f.indexer.attachRecoverySinks({ settlement: {} });
  f.chain.fork(p.block.number); await f.sync();
  assert.equal(f.indexer.canonicalStatus().pending, 1);
  assert.equal(f.indexer.status().outbox.pending > 0, true);
  const r = recovery(f), tampered = { ...r, fork: { ...r.fork, number: r.fork.number - 1 } };
  for (const sink of [f.store, f.admission, f.projections, f.settlement]) {
    await assert.rejects(async () => sink.reconcileCanonicalRecovery(tampered), { code: 'RECOVERY_INVALID' });
  }
  const unauthorized = new SessionStore(f.paths.store, { purchaseContract: f.chain.arcade, authorize: () => false });
  try {
    assert.throws(() => unauthorized.reconcileCanonicalRecovery(r), { code: 'PROOF_REQUIRED' });
    assert.throws(() => unauthorized.completeCanonicalRecovery(r), { code: 'PROOF_REQUIRED' });
  } finally { unauthorized.close(); }
  f.indexer.attachRecoverySinks({ settlement: f.settlement }); await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true);
});

for (const legacy of [false, true]) test(`settlement rechecks an orphaned outcome beyond the indexer cursor (${legacy ? 'legacy hash only' : 'stored height'})`, async t => {
  const f = await fixture(t);
  const p = await f.buy(); const verified = await f.signRun(p);
  f.chain.mineN(2); await f.sync();
  const indexedThrough = f.indexer.status().cursor.number;
  const tx = f.chain.score({ entryId: 1, wallet: f.wallet, epoch: EPOCH, distanceMeters: 0, replayHash: verified.replayHash });
  const scored = f.chain.mine(); f.chain.finalize();
  assert.ok(scored.number > indexedThrough);
  // The settlement observer can run ahead of the indexer. Seed a historical observation at that head.
  const outcome = { hash: tx, blockHash: scored.hash, ...(legacy ? {} : { blockNumber: scored.number }) };
  readDB(f.paths.settlement, db => {
    db.prepare("UPDATE jobs SET status='recorded',outcome=? WHERE id=?").run(JSON.stringify(outcome), p.id);
    db.prepare("UPDATE runs SET status='recorded' WHERE id=?").run(p.id);
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('finalized',?)").run(JSON.stringify({ number: scored.number, hash: scored.hash, timestamp: scored.timestamp }));
  });
  f.chain.fork(indexedThrough); await f.sync(); // purchase and seed both survive
  assert.equal(f.indexer.canonicalStatus().ready, true);
  assert.equal(f.settlement.status(p.id).status, 'queued');
  assert.equal(f.settlement.status(p.id).outcome, null);
  assert.equal(f.store.isEligible(p.id), true, 'canonical signed session is not an orphaned session');
  assert.equal(one(f.paths.settlement, 'SELECT COUNT(*) AS n FROM orphaned_jobs WHERE id=?', p.id).n, 1);
  assert.equal((await f.settlement.relay(p.id)).status, 'queued');
});

test('an unrelated new entry can use a replacement seed at a previously exposed block height', async t => {
  const f = await fixture(t);
  const old = await f.buy(); await seed(f);
  const height = old.block.number;
  f.chain.fork(height); await f.sync();
  const replacement = await f.buy(); // entry 1 remains permanently quarantined
  const replacementTx = f.chain.blocks[replacement.block.number].txs[0];
  const fresh = await f.quote(); f.chain.purchase({ ...fresh.admission, entryId: 2 });
  const freshTx = f.chain.pending.splice(0)[0];
  const head = f.chain.head;
  f.chain.blocks.splice(height); f.chain.salt++;
  f.chain.mine([replacementTx, freshTx]);
  f.chain.mineN(head - f.chain.head); await f.sync();
  assert.equal((await seed(f, '2')).entryBlock, height);
  await assert.rejects(() => seed(f, '1'), { code: 'REORGED' });
  const releases = all(f.paths.indexer, 'SELECT block_hash FROM seed_releases WHERE block_number=?', height + 2);
  assert.equal(new Set(releases.map(r => r.block_hash)).size, 2, 'historical seed proof retained alongside unrelated canonical seed');
});
