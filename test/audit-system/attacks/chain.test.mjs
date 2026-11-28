// Chain-side attacks with the real ChainIndexer, Projections, SessionStore, AdmissionService and Settlement wired by the
// canonical-recovery simulator (FakeChain behind two RPC providers). Omitted logs, reorgs, ghosts, archival, outbox restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, one, UNIT, EPOCH } from '../../canonical-recovery/fixture.mjs';
import { EVENTS } from '../../../services/indexer/abi.mjs';
import { createRuntimeEntryResolver } from '../../../services/indexer/index.mjs';

const OUT = {};

test('common-mode omission: both providers hide the ScoreRecorded log; indexer fails closed', async t => {
  const f = await fixture(t); const p = await f.buy(); const v = await f.signRun(p);
  f.chain.score({ entryId: 1, wallet: f.wallet, epoch: EPOCH, distanceMeters: 0, replayHash: v.replayHash }); f.chain.mine();
  const omit = (m, _p, r) => m === 'eth_getLogs' ? r.filter(l => l.topics[0] !== EVENTS.ScoreRecorded.topic0) : r;
  f.tamper.alpha = omit; f.tamper.beta = omit;
  await assert.rejects(() => f.sync(), e => ['MISSED_LOGS', 'CONTRACT_VIEW_MISMATCH'].includes(e.code));
  assert.equal(f.indexer.canonicalStatus().ready, false);
  delete f.tamper.alpha; delete f.tamper.beta; await f.sync();
  assert.equal(f.indexer.canonicalStatus().ready, true);
});

test('colluding providers: score log removed consistently from logs AND receipts; outcome recorded', async t => {
  const f = await fixture(t); const p = await f.buy(); const v = await f.signRun(p);
  const score = f.chain.score({ entryId: 1, wallet: f.wallet, epoch: EPOCH, distanceMeters: 0, replayHash: v.replayHash }); f.chain.mine();
  const drop = l => l.topics?.[0] !== EVENTS.ScoreRecorded.topic0;
  const hide = (m, _p, r) => m === 'eth_getLogs' ? r.filter(drop)
    : m === 'eth_getTransactionReceipt' && r?.logs ? { ...r, logs: r.logs.filter(drop) }
    : m === 'eth_getBlockReceipts' && Array.isArray(r) ? r.map(x => ({ ...x, logs: x.logs.filter(drop) })) : r;
  f.tamper.alpha = hide; f.tamper.beta = hide;
  let code = 'ACCEPTED';
  try { await f.sync(); } catch (e) { code = e.code; }
  OUT.collusionScoreOmission = code;
  // Either the contract-view cross-check catches it, or the indexer accepts a consistent lie (residual provider trust).
  // Measured: the weekOf(bestEntryId,bestMeters) contract view no longer matches the index, so it fails closed.
  // Residual: providers that ALSO forge eth_call views consistently are not detected (provider trust, CR-PROVIDER-TRUST).
  assert.equal(code, 'CONTRACT_VIEW_MISMATCH');
  assert.ok(score);
});

test('purchase reorg: orphaned entry leaves no projection ghost and its seed is never reopened', async t => {
  const f = await fixture(t); const p = await f.buy();
  assert.ok(f.projections.inventory(f.wallet).data);
  f.chain.fork(p.block.number); f.chain.mineN(4); await f.sync();
  const lb = f.projections.leaderboard(String(EPOCH));
  assert.ok(lb.status !== 'ok' || lb.data.items.length === 0, 'no ghost leaderboard row');
  assert.equal(one(f.paths.indexer, 'SELECT COUNT(*) AS n FROM entries').n, 0, 'orphaned entry removed from index');
  let resolved; try { resolved = await createRuntimeEntryResolver({ indexer: f.indexer, admission: f.admission }).resolveEntry({ wallet: f.wallet, entryId: p.entryId }); }
  catch (e) { resolved = e.code; }
  assert.ok(resolved === null || resolved === undefined || /REORG/.test(resolved), 'orphaned entry is not resolvable for play: ' + JSON.stringify(resolved));
});

test('settlement reorg: orphaned JackpotSettled is withdrawn from projections; re-mined settlement reconciles', async t => {
  const f = await fixture(t); const p = await f.buy(); const v = await f.signRun(p);
  f.chain.score({ entryId: 1, wallet: f.wallet, epoch: EPOCH, distanceMeters: 0, replayHash: v.replayHash }); f.chain.mine();
  f.chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: f.wallet, amount: UNIT / 2n }); const s = f.chain.mine(); await f.sync();
  assert.equal(f.projections.week(String(EPOCH)).data.settlement.winner, f.wallet);
  f.chain.fork(s.number); await f.sync();
  assert.equal(one(f.paths.store, 'SELECT COUNT(*) AS n FROM settled_epochs').n, 0);
  const w = f.projections.week(String(EPOCH));
  assert.ok(w.data === null || w.data.settlement === null, 'ghost settlement removed');
  f.chain.settle({ epoch: EPOCH, winnerEntryId: 1, winner: f.wallet, amount: UNIT / 2n }); f.chain.mine(); await f.sync();
  assert.equal(f.projections.week(String(EPOCH)).data.settlement.winner, f.wallet);
});

test('archival safety: a provider that cannot serve historical state stops sync; cursor and readiness do not advance', async t => {
  const f = await fixture(t); await f.buy();
  const before = f.indexer.status().cursor.number;
  f.chain.mine(); f.chain.mineN(2);
  const pruned = (m, _p, r) => { if (['eth_call', 'eth_getLogs', 'eth_getTransactionReceipt'].includes(m)) throw Object.assign(new Error('missing trie node'), { code: -32000 }); return r; };
  f.tamper.beta = pruned;
  await assert.rejects(() => f.sync());
  assert.equal(f.indexer.status().cursor.number, before);
  delete f.tamper.beta; await f.sync(); assert.ok(f.indexer.status().cursor.number > before);
});

test('settlement outbox restart with closed gate: relay job is durable across restart and never broadcast', async t => {
  const f = await fixture(t); const p = await f.buy(); await f.signRun(p);
  const job = () => one(f.paths.settlement, 'SELECT id,status FROM jobs WHERE id=?', p.id);
  const before = job(); assert.ok(before, 'score relay job recorded in outbox');
  await f.restart(); await f.sync();
  const after = job(); assert.equal(after.id, before.id);
  try { await f.settlement.tick?.(); } catch (e) { OUT.tickClosed = e.code; }
  assert.equal(one(f.paths.settlement, 'SELECT COUNT(*) AS n FROM attempts').n, 0, 'no signed transaction attempt while broadcast is not approved');
});
