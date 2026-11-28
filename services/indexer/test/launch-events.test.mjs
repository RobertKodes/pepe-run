// Indexing, reorg rollback and restart replay for RunArcade's launch-safety events: RolesConfigured,
// PurchasesPausedSet, PayoutDeferred and PayoutClaimed. See services/indexer/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { ChainIndexer, ProviderQuorum } from '../index.mjs';
import { FakeChain, testAddress, UNIT } from './fake-chain.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRATCH = join(ROOT, 'test', 'scratch', 'indexer');
mkdirSync(SCRATCH, { recursive: true });
const tmpDb = () => join(mkdtempSync(join(SCRATCH, 'db-')), 'indexer.sqlite');

const EPOCH = 2970;
const alice = testAddress('launch-alice');
const admissionAuthority = testAddress('launch-admission'), scoreAuthority = testAddress('launch-score'), replayVerifier = testAddress('launch-replay');

const passive = () => ({ reconcileCanonicalRecovery: () => ({ reconciled: true }), completeCanonicalRecovery: () => ({ complete: true }) });
function sinks() {
  const store = { registerPurchase: () => {}, markReorg: () => {}, recordSettledEpoch: () => {}, ...passive() };
  const admission = { recordAdmissionUse: () => true, ...passive() };
  return { store, admission, projections: passive(), settlement: passive() };
}
function setup({ chain = new FakeChain(), databasePath = tmpDb(), ...cfg } = {}) {
  const A = chain.provider('alpha'), B = chain.provider('beta');
  const quorum = new ProviderQuorum([A, B], { chainId: chain.chainId });
  const config = { chainId: chain.chainId, providers: [{ name: 'alpha', url: 'https://rpc-a.example.invalid' }, { name: 'beta', url: 'https://rpc-b.example.invalid' }],
    arcade: chain.arcade, verifier: chain.verifier, deploymentBlock: chain.deployBlock, databasePath, ...cfg };
  const indexer = new ChainIndexer({ config, quorum, sinks: sinks(), clock: () => chain.nowMs() });
  return { chain, indexer, databasePath };
}

/** Settle a week for alice, defer her payout, then fully claim it a few blocks later. */
function scenario(chain) {
  chain.mine();
  const roles = chain.configureRoles({ admissionAuthority, scoreAuthority, replayVerifier });
  const pauseOn = chain.setPurchasesPaused({ paused: true });
  chain.mine();
  const pauseOff = chain.setPurchasesPaused({ paused: false });
  chain.mine();
  const amount = UNIT;
  chain.settle({ epoch: EPOCH, winnerEntryId: 0, amount: 0n }); // rollover keeps pot math simple
  chain.mine();
  const defer = chain.deferPayout({ epoch: EPOCH, winner: alice, amount });
  const deferBlock = chain.mine().number; // block containing the PayoutDeferred log
  const claim = chain.claimPayout({ winner: alice, amount });
  chain.mine(); chain.mineN(3); chain.finalize();
  return { roles, pauseOn, pauseOff, defer, claim, deferBlock, amount };
}

test('indexes RolesConfigured, PurchasesPausedSet, PayoutDeferred and PayoutClaimed', async () => {
  const t = setup();
  const s = scenario(t.chain);
  await t.indexer.start();
  const r = await t.indexer.syncOnce();
  assert.equal(r.caughtUp, true);

  const status = t.indexer.readModels.launchStatus();
  assert.equal(status.status, 'ok');
  assert.deepEqual(status.data, { rolesConfigured: true, admissionAuthority, scoreAuthority, replayVerifier, purchasesPaused: false });

  const unpaid = t.indexer.readModels.unpaid(alice);
  assert.equal(unpaid.status, 'ok');
  assert.deepEqual(unpaid.data, { wallet: alice, unpaid: '0', deferred: s.amount.toString(), claimed: s.amount.toString() });
  t.indexer.close();
});

test('a reorg that removes a PayoutClaimed restores the unpaid balance; the event re-indexes on the new branch', async () => {
  const t = setup();
  const s = scenario(t.chain);
  await t.indexer.start();
  await t.indexer.syncOnce();
  assert.equal(t.indexer.readModels.unpaid(alice).data.unpaid, '0');

  // Fork out everything from the claim onward: the claim never happened on the new branch.
  t.chain.fork(s.deferBlock + 1);
  t.chain.mineN(5); t.chain.finalize();
  const reorg = await t.indexer.syncOnce();
  assert.equal(reorg.reorgs.length, 1);
  const afterRollback = t.indexer.readModels.unpaid(alice).data;
  assert.deepEqual(afterRollback, { wallet: alice, unpaid: s.amount.toString(), deferred: s.amount.toString(), claimed: '0' });
  // roles/pause set before the fork point survive the rollback unchanged.
  assert.equal(t.indexer.readModels.launchStatus().data.rolesConfigured, true);

  // Re-mine the claim on the new canonical branch.
  t.chain.claimPayout({ winner: alice, amount: s.amount });
  t.chain.mine(); t.chain.mineN(3); t.chain.finalize();
  await t.indexer.syncOnce();
  assert.equal(t.indexer.readModels.unpaid(alice).data.unpaid, '0');
  t.indexer.close();
});

test('restart replays the launch-event journal from the persisted cursor without duplicating totals', async () => {
  const chain = new FakeChain();
  const s = scenario(chain);
  const databasePath = tmpDb();
  const t1 = setup({ chain, databasePath });
  await t1.indexer.start();
  await t1.indexer.syncOnce();
  assert.deepEqual(t1.indexer.readModels.unpaid(alice).data, { wallet: alice, unpaid: '0', deferred: s.amount.toString(), claimed: s.amount.toString() });
  t1.indexer.close();

  const t2 = setup({ chain, databasePath });
  await t2.indexer.start();
  const r2 = await t2.indexer.syncOnce();
  assert.equal(r2.pages, 0, 'already caught up; nothing to replay');
  assert.deepEqual(t2.indexer.readModels.unpaid(alice).data, { wallet: alice, unpaid: '0', deferred: s.amount.toString(), claimed: s.amount.toString() },
    'restart did not double-count the deferred/claimed totals');
  assert.deepEqual(t2.indexer.readModels.launchStatus().data, { rolesConfigured: true, admissionAuthority, scoreAuthority, replayVerifier, purchasesPaused: false });
  t2.indexer.close();
});

test('a claim above the indexed unpaid balance is rejected', async () => {
  const t = setup();
  t.chain.mine();
  t.chain.deferPayout({ epoch: EPOCH, winner: alice, amount: UNIT });
  t.chain.mine();
  t.chain.claimPayout({ winner: alice, amount: UNIT * 2n });
  t.chain.mine(); t.chain.mineN(3); t.chain.finalize();
  await t.indexer.start();
  await assert.rejects(t.indexer.syncOnce(), { code: 'INVARIANT_VIOLATION' });
  t.indexer.close();
});
