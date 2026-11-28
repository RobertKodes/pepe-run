// Projection read models for RunArcade's launch-safety events: RolesConfigured, PurchasesPausedSet,
// PayoutDeferred and PayoutClaimed. See services/projections/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, game, EPOCH, alice, testAddress, UNIT } from './fixture.mjs';

const admissionAuthority = testAddress('projections-launch-admission'),
  scoreAuthority = testAddress('projections-launch-score'), replayVerifier = testAddress('projections-launch-replay');

/** A real won settlement for alice (entry 1, best score), then her payout is deferred and later claimed. */
async function scenario(t) {
  const { chain } = t;
  chain.mine();
  const roles = chain.configureRoles({ admissionAuthority, scoreAuthority, replayVerifier });
  chain.setPurchasesPaused({ paused: true });
  chain.mine();
  chain.setPurchasesPaused({ paused: false });
  chain.mine();
  game(chain, { entryId: 1, wallet: alice, epoch: EPOCH, nonce: 1 });
  chain.mine();
  const amount = UNIT / 2n; // 50% jackpot share of one 1-IMD game entry
  chain.score({ entryId: 1, wallet: alice, epoch: EPOCH, distanceMeters: 500 });
  chain.mine();
  chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: alice, amount });
  const deferAtBlock = chain.mine().number;
  chain.deferPayout({ epoch: EPOCH, winner: alice, amount });
  const deferredBlock = chain.mine().number; // block containing the PayoutDeferred log
  chain.claimPayout({ winner: alice, amount });
  chain.mine(); chain.mineN(3);
  await t.sync();
  return { roles, amount, deferAtBlock, deferredBlock };
}

test('launchStatus and unpaid reflect RolesConfigured, PurchasesPausedSet, PayoutDeferred and PayoutClaimed', async (t) => {
  const f = await fixture(t);
  const s = await scenario(f);

  const status = f.projections.launchStatus();
  assert.equal(status.status, 'ok');
  assert.deepEqual({ rolesConfigured: status.data.rolesConfigured, admissionAuthority: status.data.admissionAuthority,
    scoreAuthority: status.data.scoreAuthority, replayVerifier: status.data.replayVerifier, purchasesPaused: status.data.purchasesPaused },
  { rolesConfigured: true, admissionAuthority, scoreAuthority, replayVerifier, purchasesPaused: false });
  assert.equal(status.data.sinkTotal, (UNIT / 4n).toString(), 'burn tracker: sum of Distributed.burned');

  const unpaid = f.projections.unpaid(alice);
  assert.equal(unpaid.status, 'ok');
  assert.deepEqual(unpaid.data, { wallet: alice, unpaid: '0', deferred: s.amount.toString(), claimed: s.amount.toString() });

  const week = f.projections.week(String(EPOCH));
  assert.equal(week.data.settlement.payoutStatus, 'claimed');
  assert.equal(week.data.settlement.winner, alice);
  assert.equal(week.data.settlement.amount, s.amount.toString());
});

test('a reorg that removes the PayoutClaimed restores the unpaid balance and the deferred payout status', async (t) => {
  const f = await fixture(t);
  const s = await scenario(f);
  assert.equal(f.projections.unpaid(alice).data.unpaid, '0');

  f.chain.fork(s.deferredBlock + 1); // the claim block and everything after it is gone
  f.chain.mineN(5);
  await f.sync();

  const unpaid = f.projections.unpaid(alice);
  assert.deepEqual(unpaid.data, { wallet: alice, unpaid: s.amount.toString(), deferred: s.amount.toString(), claimed: '0' });
  assert.equal(f.projections.week(String(EPOCH)).data.settlement.payoutStatus, 'deferred');
  assert.equal(f.projections.launchStatus().data.rolesConfigured, true, 'roles configured before the fork point survive');

  // Re-mine the claim on the new canonical branch; projections replay it the same way.
  f.chain.claimPayout({ winner: alice, amount: s.amount });
  f.chain.mine(); f.chain.mineN(3);
  await f.sync();
  assert.equal(f.projections.unpaid(alice).data.unpaid, '0');
  assert.equal(f.projections.week(String(EPOCH)).data.settlement.payoutStatus, 'claimed');
});

test('restart replays the launch-event journal from the persisted cursor without duplicating totals', async (t) => {
  const f = await fixture(t);
  const s = await scenario(f);
  assert.deepEqual(f.projections.unpaid(alice).data, { wallet: alice, unpaid: '0', deferred: s.amount.toString(), claimed: s.amount.toString() });

  f.restart();
  await f.sync();
  assert.deepEqual(f.projections.unpaid(alice).data, { wallet: alice, unpaid: '0', deferred: s.amount.toString(), claimed: s.amount.toString() },
    'restart did not double-count the deferred/claimed totals');
  assert.equal(f.projections.launchStatus().data.sinkTotal, (UNIT / 4n).toString());
});
