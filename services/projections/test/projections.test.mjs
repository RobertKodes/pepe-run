import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { epochWindow } from '../../../backend/protocol/schedule.mjs';
import { Projections, createIndexerSource } from '../index.mjs';
import { fixture, game, EPOCH, alice, bob, UNIT, scratch } from './fixture.mjs';

test('absent services, initial sync, catch-up and stale indexer are explicit; no fictitious balances', async t => {
  const absent = new Projections({ databasePath: scratch() + '/no-source.sqlite' });
  t.after(() => absent.close());
  assert.equal(absent.jackpot().status, 'unavailable'); assert.equal(absent.profile(alice).data, null);
  const f = await fixture(t), p = f.projections;
  assert.equal(p.inventory(alice).data, null);
  game(f.chain); f.chain.mine(); await f.syncIndexer();
  assert.equal(p.sync({ limit: 1 }).caughtUp, false);
  assert.equal(p.week(String(EPOCH)).data, null, 'no partial transaction is published');
  f.drain(1);
  assert.equal(p.week(String(EPOCH)).data.pot, String(UNIT / 2n));
  f.chain.overrides.imd = bob; // a fresh provider failure must mark all derived reads stale
  f.a.request = async () => { throw Object.assign(new Error('fixture provider outage'), { code: 'RPC_ERROR' }); };
  await assert.rejects(() => f.indexer.syncOnce());
  assert.equal(p.jackpot().status, 'stale'); assert.equal(p.jackpot().reason, 'INDEXER_STALE');
  assert.equal(p.jackpot().data.currentWeek.pot, String(UNIT / 2n));
});

test('tied and zero scores rank by numeric entry ID; pages distinguish pending and finalized', async t => {
  const f = await fixture(t), p = f.projections;
  for (let i = 1; i <= 12; i++) game(f.chain, { entryId: i, wallet: i % 2 ? alice : bob });
  f.chain.mine();
  for (let i = 12; i >= 1; i--) f.chain.score({ entryId: i, wallet: i % 2 ? alice : bob, epoch: EPOCH, distanceMeters: i <= 3 ? 0 : 500 });
  f.chain.mine(); await f.sync();
  const all = []; let after, snapshot;
  do {
    const page = p.leaderboard(String(EPOCH), { limit: 3, ...(after ? { after, snapshot } : {}) });
    assert.equal(page.status, 'ok'); all.push(...page.data.items.map(i => i.entryId));
    after = page.data.next; snapshot = page.snapshot;
  } while (after);
  assert.deepEqual(all, ['4','5','6','7','8','9','10','11','12','1','2','3']);
  assert.equal(p.leaderboard(String(EPOCH), { finality: 'pending' }).reason, 'TERMINAL_SOURCE_UNAVAILABLE');
  const old = p.leaderboard(String(EPOCH)); f.chain.mine(); await f.sync();
  assert.equal(p.leaderboard(String(EPOCH), { snapshot: old.snapshot }).reason, 'CURSOR_STALE');
  assert.equal(p.leaderboard(String(EPOCH), { snapshot: old.snapshot }).data, null);
  assert.equal(p.profile(alice).data.best.entryId, '5');
  assert.equal(p.entriesByWallet(alice, { limit: 2 }).data.next, 3);
  for (const options of [{ limit: 101 }, { limit: 0 }, { after: { distanceMeters: -1, entryId: '1' } },
    { after: { distanceMeters: 1, entryId: '9007199254740992' } }, { finality: 'practice' }]) {
    assert.throws(() => p.leaderboard(String(EPOCH), options), { code: 'INVALID_ARGUMENT' });
  }
});

test('zero metre score wins full pot; only actual events populate Hall of Fame and rollover history', async t => {
  const f = await fixture(t), p = f.projections;
  game(f.chain, { entryId: 1 }); game(f.chain, { entryId: 2, wallet: bob }); f.chain.mine();
  f.chain.score({ entryId: 2, wallet: bob, epoch: EPOCH, distanceMeters: 0 });
  f.chain.score({ entryId: 1, wallet: alice, epoch: EPOCH, distanceMeters: 0 }); f.chain.mine();
  await f.sync();
  assert.equal(p.week(String(EPOCH)).data.winner, null, 'current leader is not a declared winner');
  assert.equal(p.hallOfFame().data.items.length, 0);
  f.chain.donation({ epoch: EPOCH, amount: 7n }); f.chain.mine();
  f.chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: alice, amount: UNIT + 7n }); f.chain.mine();
  f.chain.donation({ epoch: EPOCH + 1, amount: 11n }); f.chain.mine();
  f.chain.settle({ epoch: EPOCH + 1, amount: 11n }); f.chain.mine();
  f.chain.settle({ epoch: EPOCH + 2, amount: 11n }); f.chain.mine(); await f.sync();
  const first = p.hallOfFame({ limit: 1 });
  assert.equal(first.data.items[0].winner, alice); assert.equal(first.data.items[0].distanceMeters, 0);
  assert.equal(first.data.items[0].amount, String(UNIT + 7n)); assert.equal(first.data.next, EPOCH);
  const rolled = p.history({ after: EPOCH }).data.items;
  assert.equal(rolled.length, 2); assert.ok(rolled.every(x => x.kind === 'rolled' && x.winner === null && x.winnerEntryId === null));
  assert.equal(p.week(String(EPOCH)).data.pot, '0');
  assert.equal(p.week(String(EPOCH + 3)).data.pot, '11');
  assert.equal(p.profile(alice).data.winnings, String(UNIT + 7n));
});

test('Sunday 20:00 UTC windows, Royal expiration and all 20 permanent skins', async t => {
  const f = await fixture(t), p = f.projections;
  for (let sku = 1; sku <= 20; sku++) f.chain.purchase({ wallet: alice, action: 2, sku, epoch: EPOCH, nonce: sku });
  f.chain.purchase({ wallet: alice, action: 3, sku: 21, epoch: EPOCH, nonce: 21 }); f.chain.mine();
  game(f.chain, { royal: true }); f.chain.mine(); await f.sync();
  const w = epochWindow(EPOCH);
  assert.match(p.week(String(EPOCH)).data.window.endUTC, /T20:00:00.000Z$/);
  assert.equal(new Date(w.end * 1000).getUTCDay(), 0);
  f.time((w.entryCutoff - 1) * 1000); assert.equal(p.week(String(EPOCH)).data.entryOpen, true);
  f.time(w.entryCutoff * 1000); assert.equal(p.week(String(EPOCH)).data.entryOpen, false);
  f.time((w.end - 1) * 1000); assert.equal(p.inventory(alice).data.royal.active, true);
  assert.equal(p.entry('1').data.royal, true); assert.equal(p.entry('1').data.label, 'Paid · Royal');
  f.time(w.end * 1000);
  const inventory = p.inventory(alice).data;
  assert.deepEqual(inventory.skins, Array.from({ length: 21 }, (_, i) => i));
  assert.equal(inventory.royal.active, false); assert.equal(inventory.royal.extraLivesPerRun, 0);
  assert.equal(p.entry('1').data.royal, true, 'historical label does not expire');
  assert.equal(p.week(String(EPOCH)).data.phase, 'awaiting-settlement');
  assert.equal(p.jackpot().data.currentWeek.epoch, String(EPOCH + 1));
});

test('arcade-only Distributed accounting is exact, attributed to the payer, duplicate-safe and persistent', async t => {
  const f = await fixture(t), p = f.projections;
  const tx = f.chain.purchase({ wallet: alice, action: 2, sku: 8, epoch: EPOCH, nonce: 1, viaContract: true });
  f.chain.mine(); f.chain.donation({ epoch: EPOCH, amount: 9007199254740993001n }); f.chain.mine();
  await f.sync(); const initial = p.jackpot();
  assert.equal(initial.data.arcade.sinkContribution, String(5n * UNIT / 4n));
  assert.equal(p.profile(alice).data.sinkContribution, String(5n * UNIT / 4n));
  assert.equal(p.week(String(EPOCH)).data.pot, String(5n * UNIT / 2n + 9007199254740993001n));
  assert.ok(p.inventory(alice).data.permanentSkins.some(x => x.txHash === tx.hash));
  await f.sync(); p.sync();
  assert.deepEqual(p.jackpot().data, initial.data);
  const restarted = f.restart(); assert.equal(restarted.jackpot().status, 'unavailable'); f.drain();
  assert.deepEqual(restarted.jackpot().data, initial.data);
  assert.match(initial.data.sinkDisclosure, /totalSupply remains unchanged/);
  assert.equal(initial.data.sinkSource, 'RunArcade.Distributed');
});

test('finalized reorg removes awards, inventory, sink, scores, winners and rolls back across bounded pages', async t => {
  const f = await fixture(t), p = f.projections;
  f.chain.purchase({ wallet: alice, action: 2, sku: 1, epoch: EPOCH, nonce: 1 });
  const forkBlock = f.chain.mine().number;
  game(f.chain); f.chain.mine(); f.chain.score({ entryId: 1, wallet: alice, epoch: EPOCH, distanceMeters: 123 }); f.chain.mine();
  f.chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: alice, amount: 3n * UNIT }); f.chain.mine();
  await f.sync(); assert.equal(p.hallOfFame().data.items[0].winner, alice);
  f.chain.fork(forkBlock); await f.syncIndexer();
  assert.equal(p.hallOfFame().reason, 'REORG_RECONCILIATION'); assert.equal(p.inventory(alice).data, null);
  const step = p.sync({ limit: 1 }); assert.equal(step.undone, 1); assert.equal(step.caughtUp, false);
  assert.equal(p.leaderboard(String(EPOCH)).data, null);
  f.restart(); f.drain(1);
  const clean = f.projections;
  assert.equal(clean.jackpot().data.arcade.sinkContribution, '0');
  assert.deepEqual(clean.inventory(alice).data.skins, [0]);
  assert.equal(clean.hallOfFame().data.items.length, 0); assert.equal(clean.leaderboard(String(EPOCH)).data.items.length, 0);
  assert.equal(clean.entry('1').data, null); assert.equal(clean.profile(alice).data.wins, 0);
  game(f.chain, { wallet: bob }); f.chain.mine(); f.chain.score({ entryId: 1, wallet: bob, epoch: EPOCH, distanceMeters: 0 }); f.chain.mine();
  await f.sync(); assert.equal(clean.leaderboard(String(EPOCH)).data.items[0].wallet, bob);
  assert.equal(clean.jackpot().data.arcade.sinkContribution, String(UNIT / 4n));
});

test('tampered cache pin fails closed', async t => {
  const f = await fixture(t); game(f.chain); f.chain.mine(); await f.sync();
  const cache = new DatabaseSync(f.projectionPath); t.after(() => cache.close());
  const pin = JSON.parse(cache.prepare("SELECT value FROM meta WHERE key='deployment'").get().value);
  cache.prepare("UPDATE meta SET value=? WHERE key='deployment'").run(JSON.stringify({ ...pin, arcade: bob }));
  assert.throws(() => f.projections.sync(), { code: 'DEPLOYMENT_MISMATCH' });
  assert.equal(f.projections.jackpot().data, null);
});

test('identical event redelivery is a no-op; conflicting duplicate rolls back the whole bounded batch', async t => {
  const f = await fixture(t); game(f.chain); f.chain.mine(); await f.syncIndexer();
  const base = createIndexerSource({ indexer: f.indexer }); t.after(() => base.close());
  let conflict = false;
  const source = { ...base,
    snapshot: fn => base.snapshot(() => fn(source)),
    logsAfter(after, limit) {
      const rows = base.logsAfter(after, Math.max(1, Math.floor(limit / 2)));
      return rows.flatMap(event => [event, conflict && event.name === 'Distributed' ? { ...event, args: { ...event.args, burned: '1' } } : event]).slice(0, limit);
    },
  };
  const p = new Projections({ source, databasePath: scratch() + '/duplicates.sqlite' }); t.after(() => p.close());
  assert.equal(p.sync().caughtUp, true);
  assert.equal(p.jackpot().data.arcade.purchases, 1); assert.equal(p.profile(alice).data.entries, 1);
  assert.equal(p.jackpot().data.arcade.sinkContribution, String(UNIT / 4n));
  conflict = true;
  const broken = new Projections({ source, databasePath: scratch() + '/conflict.sqlite' }); t.after(() => broken.close());
  assert.throws(() => broken.sync(), { code: 'EVENT_CONFLICT' }); assert.equal(broken.jackpot().data, null);
  conflict = false; assert.equal(broken.sync().caughtUp, true);
  assert.equal(broken.jackpot().data.arcade.purchases, 1, 'failure committed no partial totals');
});
