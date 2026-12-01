// The browser's own modules (API client, paid session, input recorder) against the real HTTP server and contracts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as engine from '../../game/engine.mjs';
import { keccak256 } from '../../backend/protocol/hashing.mjs';
import { createApi, errorText } from '../../web/js/arcade/api.mjs';
import { ControlState } from '../../web/js/controls.mjs';
import { PaidSession, TICK_MS } from '../../web/js/session.mjs';
import { createHttp } from '../http.mjs';
import { epochOf } from '../chain.mjs';
import { world, entryIdOf, hex32 } from './harness.mjs';

async function serve(w, options = {}) {
  const server = createHttp({ arcade: w.arcade, practice: null, staticHandler: async (req, res) => { res.writeHead(200); res.end('site'); }, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, api: createApi({ base }), close: () => new Promise((r) => server.close(r)) };
}

test('a run played through the browser session verifies over HTTP and lands on the leaderboard', async () => {
  const w = await world({ players: 1 });
  const [player] = w.wallets;
  const s = await serve(w);
  try {
    const state = await s.api.state();
    assert.equal(state.paid, true);
    assert.equal(state.arcade, w.arcadeAddress);
    assert.equal(state.epoch, epochOf(w.t0));

    const playKey = hex32();
    const quote = await s.api.quote({ wallet: player.address, action: 1, sku: 0, playKeyHash: keccak256(playKey) });
    const entryId = entryIdOf(await w.buy(player, quote));
    let run = await s.api.runStart({ entryId, playKey });
    while (run.status === 'waiting') { await w.mine(run.blocksLeft); run = await s.api.runStart({ entryId, playKey }); }
    assert.equal(run.status, 'ready');

    // Drive the same PaidSession the page uses: fixed 60 Hz ticks from frame timestamps, jump on a simple rule.
    const controls = new ControlState();
    let finished = null;
    const session = new PaidSession({ engine, controls, onEvent() {}, onFinish: (r) => { finished = r; } });
    let t = 0;
    session.begin(t, { seed: run.seed, royal: run.royal, skinId: run.skin });
    assert.equal(session.pause(), false, 'a jackpot run cannot be paused');
    for (let frame = 0; !finished && frame < 60 * 600; frame++) {
      t += TICK_MS;
      const next = session.run.obstacles.find((o) => o.xPx > -32);
      if (session.phase === 'running' && next && next.kind !== 'overhead' && next.xPx < 70 && frame % 97 !== 0) { controls.press('k', 1); } else controls.release('k');
      session.frame(t);
    }
    assert.ok(finished, 'the run ended');
    assert.equal(finished.masks.length, finished.tick);

    w.tick(3 + finished.tick / 60 + 2);
    const { encodeInputs } = engine;
    const verdict = await s.api.runSubmit({ entryId, playKey, inputs: encodeInputs(finished.masks) });
    assert.equal(verdict.distanceMeters, Math.floor(finished.distanceMm / 1000), 'server replay equals what the player saw');
    assert.match(verdict.txHash, /^0x[0-9a-f]{64}$/);

    await w.arcade.sync();
    const board = await s.api.leaderboard();
    assert.equal(board.rows[0].wallet, player.address);
    assert.equal(board.rows[0].meters, verdict.distanceMeters);
    assert.equal((await s.api.player(player.address)).weekRank, 1);
    assert.deepEqual((await s.api.history()).weeks, []);
  } finally { await s.close(); }
});

test('HTTP errors are coded, bounded and readable', async () => {
  const w = await world({ players: 1 });
  const s = await serve(w);
  try {
    await assert.rejects(s.api.quote({ wallet: '0x123', action: 1, sku: 0 }), { code: 'INVALID_WALLET' });
    await assert.rejects(s.api.runStart({ entryId: '999', playKey: hex32() }), { code: 'UNKNOWN_ENTRY' });
    await assert.rejects(s.api.runSubmit({ entryId: '1', playKey: hex32(), inputs: '0:1' }), { code: 'RUN_NOT_STARTED' });
    await assert.rejects(s.api.player('nope'), { code: 'INVALID_WALLET' });
    const big = await fetch(s.base + '/v1/practice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inputs: 'x'.repeat(600_000) }) }).catch(() => null);
    assert.ok(big === null || big.status === 413);
    assert.equal((await fetch(s.base + '/v1/nope')).status, 404);
    assert.equal((await fetch(s.base + '/dev/rpc', { method: 'POST', body: '{}' })).status, 404, 'the test-wallet RPC does not exist outside dev mode');
    assert.equal(await (await fetch(s.base + '/')).text(), 'site');
    assert.match(errorText({ code: 'ENTRIES_CLOSED' }), /closed/);
    assert.match(errorText({ code: 'SOMETHING_NEW' }), /SOMETHING_NEW/);
  } finally { await s.close(); }
});

test('without a contract the server offers practice only', async () => {
  const board = [];
  const server = createHttp({ arcade: null, practice: { board: () => board, submit: () => ({ rank: 1, meters: 1 }) }, staticHandler: async (req, res) => res.end('') });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = createApi({ base: 'http://127.0.0.1:' + server.address().port });
  try {
    assert.deepEqual(await api.state(), { paid: false, dev: false });
    assert.deepEqual(await api.practiceBoard(), { rows: [] });
    await assert.rejects(api.quote({}), { code: 'PAID_PLAY_NOT_CONFIGURED' });
  } finally { await new Promise((r) => server.close(r)); }
});
