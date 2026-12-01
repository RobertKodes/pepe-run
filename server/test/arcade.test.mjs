import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from '../../backend/protocol/hashing.mjs';
import { epochEnd, epochOf } from '../chain.mjs';
import { botRun } from '../bot.mjs';
import { world, entryIdOf, hex32, UNIT, SINK, DEV } from './harness.mjs';

async function playEntry(w, wallet, { skin = 0, skill = 0.8, maxTicks = 60 * 600 } = {}) {
  const playKey = hex32();
  const quote = await w.arcade.quote({ wallet: wallet.address, action: 1, sku: skin, playKeyHash: keccak256(playKey) });
  const entryId = entryIdOf(await w.buy(wallet, quote));
  let started = await w.arcade.start({ entryId, playKey });
  for (let i = 0; started.status === 'waiting' && i < 10; i++) { await w.mine(started.blocksLeft); started = await w.arcade.start({ entryId, playKey }); }
  assert.equal(started.status, 'ready');
  const run = botRun(started.seed, started.royal, { skill, maxTicks });
  return { entryId, playKey, started, run };
}

test('full paid lifecycle: split, skins, Royal, verified score, settlement and payout', async () => {
  const w = await world({ players: 3 });
  const [alice, bob, carol] = w.wallets;

  // --- skin purchase: exact 50/25/25 split, ownership recorded on-chain
  const sink0 = await w.balance(SINK), dev0 = await w.balance(DEV);
  await w.buy(alice, await w.arcade.quote({ wallet: alice.address, action: 2, sku: 7 }));
  assert.equal(await w.balance(SINK) - sink0, 125n * UNIT / 100n);
  assert.equal(await w.balance(DEV) - dev0, 125n * UNIT / 100n);
  assert.equal(await w.balance(w.arcadeAddress), 25n * UNIT / 10n);
  assert.equal(await w.chain.bool('ownsSkin(address,uint256)', ['address', 'uint256'], [alice.address, 7]), true);
  assert.equal(await w.chain.bool('ownsSkin(address,uint256)', ['address', 'uint256'], [bob.address, 7]), false);

  // --- Royal: 10 IMD, one extra life this week, cannot be bought twice
  await w.buy(bob, await w.arcade.quote({ wallet: bob.address, action: 3, sku: 21 }));
  assert.equal(await w.chain.bool('royalActive(address)', ['address'], [bob.address]), true);
  await assert.rejects(w.buy(bob, await w.arcade.quote({ wallet: bob.address, action: 3, sku: 21 })));
  assert.equal(await w.balance(w.arcadeAddress), 75n * UNIT / 10n);

  // --- an entry with a skin the wallet does not own is refused by the contract
  await assert.rejects(w.buy(bob, await w.arcade.quote({ wallet: bob.address, action: 1, sku: 7, playKeyHash: hex32() })));

  // --- Alice plays a full run with her skin
  const a = await playEntry(w, alice, { skin: 7 });
  assert.equal(a.started.skin, 7);
  assert.equal(a.started.royal, false);
  assert.equal(a.run.state.alive, false, 'the bot run must end');
  const aliceMeters = Math.floor(a.run.state.distanceMm / 1000);
  assert.ok(aliceMeters >= 30, 'bot passes the first obstacle zone');
  // nobody else can submit her run
  await assert.rejects(w.arcade.submit({ entryId: a.entryId, playKey: hex32(), inputs: a.run.inputs }), { code: 'NOT_YOUR_RUN' });
  // an unfinished run is refused
  await assert.rejects(w.arcade.submit({ entryId: a.entryId, playKey: a.playKey, inputs: '0:10' }), { code: 'RUN_NOT_FINISHED' });
  w.tick(a.run.masks.length / 60 + 5);
  const ra = await w.arcade.submit({ entryId: a.entryId, playKey: a.playKey, inputs: a.run.inputs });
  assert.equal(ra.distanceMeters, aliceMeters);
  assert.match(ra.txHash, /^0x[0-9a-f]{64}$/);
  // resubmitting returns the same signed result, never a second signature for a different score
  const again = await w.arcade.submit({ entryId: a.entryId, playKey: a.playKey, inputs: '0:1' });
  assert.equal(again.distanceMeters, aliceMeters);

  // --- Bob is Royal: his entry carries the extra life and he is revived once
  const b = await playEntry(w, bob, { skill: 0.5 });
  assert.equal(b.started.royal, true);
  assert.ok(b.run.state.savedAtTick >= 0, 'Royal revive was used');
  w.tick(b.run.masks.length / 60 + 5);
  const rb = await w.arcade.submit({ entryId: b.entryId, playKey: b.playKey, inputs: b.run.inputs });
  assert.equal(rb.royalUsed, true);

  // --- Carol takes far longer than real time allows: refused, nothing is signed
  const c = await playEntry(w, carol, { skill: 0 });
  w.tick(c.run.masks.length / 60 + 600);
  await assert.rejects(w.arcade.submit({ entryId: c.entryId, playKey: c.playKey, inputs: c.run.inputs }), { code: 'RUN_TOO_SLOW' });

  // --- read model
  await w.arcade.sync();
  const epoch = epochOf(w.t0);
  const board = w.arcade.leaderboard(epoch);
  assert.equal(board.length, 2);
  assert.ok(board[0].meters >= board[1].meters);
  assert.equal(board.find((r) => r.wallet === bob.address).royal, true);
  assert.equal(board.find((r) => r.wallet === alice.address).skin, 7);
  const st = await w.arcade.state();
  // pot = half of: skin 5 + royal 10 + three entries
  assert.equal(st.jackpot, (9n * UNIT).toString());
  assert.equal(st.bestMeters, board[0].meters);
  const me = w.arcade.player(alice.address, epoch);
  assert.equal(me.games, 1);
  assert.equal(me.weekBestMeters, aliceMeters);
  assert.deepEqual(me.skinsBought, [7]);
  assert.equal(w.arcade.player(carol.address, epoch).openEntries.length, 1);

  // --- week closes: the keeper settles, the winner receives the whole pot
  const winner = board[0].wallet;
  const before = await w.balance(winner);
  assert.equal(await w.arcade.keeper(), null, 'nothing to settle while the week is open');
  await w.evm.advance(epochEnd(epoch) + 5);
  w.tick(6 * 86_400);
  assert.match(await w.arcade.keeper(), /^0x/);
  assert.equal(await w.balance(winner) - before, 9n * UNIT);
  assert.equal(await w.balance(w.arcadeAddress), 0n);
  await w.arcade.sync();
  const [last] = w.arcade.history();
  assert.equal(last.winner, winner);
  assert.equal(last.amount, (9n * UNIT).toString());
  assert.equal(last.meters, board[0].meters);
  assert.equal(w.arcade.player(winner, epoch).totalWon, (9n * UNIT).toString());

  // --- next week has purchases but no score: the pot rolls over instead of being lost
  await w.buy(carol, await w.arcade.quote({ wallet: carol.address, action: 2, sku: 3 }));
  await w.evm.advance(epochEnd(epoch + 1) + 5);
  w.tick(7 * 86_400);
  await w.arcade.keeper();
  await w.arcade.sync();
  assert.equal(w.arcade.history()[0].rolledOver, true);
  assert.equal((await w.arcade.state()).jackpot, (25n * UNIT / 10n).toString());
});

test('practice ranking accepts only runs the engine reproduces', async () => {
  const w = await world({ players: 1 });
  const run = botRun(12345, false, { skill: 0.9 });
  const r = w.arcade.practiceSubmit({ seed: 12345, inputs: run.inputs, name: 'frog' });
  assert.equal(r.rank, 1);
  assert.equal(r.meters, Math.floor(run.state.distanceMm / 1000));
  assert.throws(() => w.arcade.practiceSubmit({ seed: 12345, inputs: '0:5', name: 'frog' }), { code: 'RUN_NOT_FINISHED' });
  assert.throws(() => w.arcade.practiceSubmit({ seed: 12345, inputs: run.inputs, name: '<script>' }), { code: 'INVALID_NAME' });
  assert.equal(w.arcade.practiceBoard().length, 1);
});
