import test from 'node:test';
import assert from 'node:assert/strict';
import { assertRedacted } from '../../../backend/protocol/evidence.mjs';
import { epochWindow } from '../../../backend/protocol/schedule.mjs';
import { fixture, EPOCH, alice } from './fixture.mjs';
import { terminalFixture } from './terminal-fixture.mjs';

test('independent terminal replay, dual signatures, pending/finalized labels and achievement idempotency', async t => {
  let source;
  const f = await fixture(t, { terminalSource: { verify: id => source.verify(id) } }), p = f.projections;
  const run = await terminalFixture(f); source = run.source;
  assert.equal(run.verified.royalUsed, true);
  assert.equal(p.achievements(alice).data.items.some(x => x.unlocked), false, 'purchase alone awards nothing');
  const accepted = await p.refreshTerminal('1'); assert.equal(accepted.status, 'ok');
  const pending = p.leaderboard(String(EPOCH), { finality: 'pending' });
  assert.equal(pending.data.items[0].distanceMeters, Number(run.verified.distanceMeters));
  assert.equal(pending.data.items[0].label, 'Paid · Royal'); assert.equal(pending.data.items[0].finality, 'pending');
  assert.equal(p.leaderboard(String(EPOCH)).data.items.length, 0, 'pending attestations are not canonical scores');
  const awards = p.achievements(alice);
  assert.equal(awards.data.items.find(x => x.id === 'royal-revive').finality, 'pending');
  assertRedacted(p.entry('1')); assertRedacted(awards); assertRedacted(pending);
  await p.refreshTerminal('1');
  assert.deepEqual(p.achievements(alice), awards, 'same evidence retry changes neither awards nor pagination revision');
  f.chain.score({ entryId: 1, wallet: alice, epoch: EPOCH, distanceMeters: run.verified.distanceMeters, replayHash: run.verified.replayHash });
  f.chain.mine(); await f.sync();
  assert.equal(p.leaderboard(String(EPOCH), { finality: 'pending' }).data.items.length, 0);
  assert.equal(p.leaderboard(String(EPOCH)).data.items[0].finality, 'finalized');
  assert.equal(p.achievements(alice).data.items.find(x => x.id === 'royal-revive').finality, 'finalized');
  assert.equal(p.entry('1').data.scoreStatus, 'finalized');
  f.restart(); f.drain();
  assert.equal(f.projections.achievements(alice).data.items.find(x => x.id === 'royal-revive').unlocked, true);
});

test('unsigned public metadata, forged signature, missing peer and substituted runtime evidence cannot earn awards', async t => {
  let source;
  const f = await fixture(t, { terminalSource: { verify: id => source.verify(id) } }), p = f.projections;
  const run = await terminalFixture(f); source = run.source;
  run.r.royalUsed = false;
  await assert.rejects(() => p.refreshTerminal('1'), { code: 'TERMINAL_METADATA_MISMATCH' });
  run.r.royalUsed = true;
  const signature = run.a.signature; run.a.signature = run.r.signature;
  await assert.rejects(() => p.refreshTerminal('1'), { code: 'ATTESTATION_MISMATCH' }); run.a.signature = signature;
  run.r.status = 'incomplete'; await assert.rejects(() => p.refreshTerminal('1'), { code: 'ATTESTATIONS_PENDING' }); run.r.status = 'verified';
  run.runtime.evidence.replayHeader.terminal.distanceMm++;
  await assert.rejects(() => p.refreshTerminal('1'), { code: 'DISTANCE_MISMATCH' });
  assert.equal(p.achievements(alice).data.items.some(x => x.unlocked), false);
  assert.equal(p.leaderboard(String(EPOCH), { finality: 'pending' }).data.items.length, 0);
});

test('seed-only reorg withdraws paid awards even when the canonical purchase survives', async t => {
  let source;
  const f = await fixture(t, { terminalSource: { verify: id => source.verify(id) } });
  const run = await terminalFixture(f); source = run.source;
  await f.projections.refreshTerminal('1');
  assert.equal(f.projections.achievements(alice).data.items.find(x => x.id === 'royal-revive').unlocked, true);
  f.chain.fork(run.seedBlock.number); await f.syncIndexer();
  assert.equal(f.projections.achievements(alice).data, null, 'never serve orphaned awards before cache sync');
  f.drain();
  assert.ok(f.projections.entry('1').data, 'purchase remains');
  assert.equal(f.projections.entry('1').data.terminal.status, 'unavailable');
  assert.equal(f.projections.achievements(alice).data.items.some(x => x.unlocked), false);
  await assert.rejects(() => f.projections.refreshTerminal('1'), { code: 'SEED_REORGED' });
});

test('conflicting canonical score cannot promote a pending terminal achievement', async t => {
  let source;
  const f = await fixture(t, { terminalSource: { verify: id => source.verify(id) } });
  const run = await terminalFixture(f); source = run.source;
  await f.projections.refreshTerminal('1');
  f.chain.score({ entryId: 1, wallet: alice, epoch: EPOCH, distanceMeters: 0 }); f.chain.mine(); await f.sync();
  assert.equal(f.projections.leaderboard(String(EPOCH)).data.items[0].distanceMeters, 0, 'canonical fact is retained');
  assert.equal(f.projections.achievements(alice).data.items.some(x => x.unlocked), false);
  assert.equal(f.projections.entry('1').data.terminal.status, 'unavailable');
  await assert.rejects(() => f.projections.refreshTerminal('1'), { code: 'TERMINAL_SCORE_MISMATCH' });
});

test('bounded terminal discovery keeps incomplete evidence in a durable retry queue', async t => {
  let source, run, indexCalls = 0;
  const f = await fixture(t, { terminalSource: {
    verify: id => source.verify(id),
    index: async ({ after, limit }) => {
      indexCalls++; assert.ok(limit <= 20);
      return after.id ? [] : [{ id: run.sessionId, terminal_at: f.chain.nowMs(), purchase_status: 'finalized', sealed: true }];
    },
  } });
  run = await terminalFixture(f); source = run.source;
  run.a.status = 'incomplete';
  const first = await f.projections.refreshTerminals({ limit: 1 });
  assert.equal(first.discovered, 1); assert.equal(first.verified, 0); assert.equal(first.queued, 1);
  assert.equal(first.reason, 'TERMINAL_EVIDENCE_PENDING');
  f.restart(); f.drain(); run.a.status = 'verified'; f.time(f.chain.nowMs() + 2000);
  const second = await f.projections.refreshTerminals({ limit: 1 });
  assert.equal(second.discovered, 0); assert.equal(second.verified, 1); assert.equal(second.queued, 0);
  assert.equal(indexCalls, 2);
  const third = await f.projections.refreshTerminals({ limit: 1 }); assert.equal(third.attempted, 0);
  assert.equal(f.projections.achievements(alice).data.items.find(x => x.id === 'royal-revive').unlocked, true);
  f.time(epochWindow(EPOCH).end * 1000);
  assert.equal(f.projections.entry('1').data.scoreReceiptState, 'closed');
  assert.equal(f.projections.leaderboard(String(EPOCH), { finality: 'pending' }).data.items[0].scoreReceiptState, 'closed');
  await assert.rejects(() => f.projections.refreshTerminals({ limit: 21 }), { code: 'INVALID_ARGUMENT' });
});
