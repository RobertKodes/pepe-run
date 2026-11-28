// SR-02 / SR-03 input-integrity regressions for the authoritative paid runtime input handler.
// FIXTURE evidence only: synthetic wallets, plaintext SQLite, the in-repo DurableWitness and a
// test clock (backend/runtime/test/fixtures.mjs). No fork, no chain, no live service is touched.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as E from '../../game/engine.mjs';
import { eventsToMasks, assertRedacted, keccakText } from '../../backend/protocol/index.mjs';
import { makeEnv, testClock, WALLETS } from '../../backend/runtime/test/fixtures.mjs';
import { DEFAULT_LIMITS } from '../../backend/runtime/index.mjs';

const dirs = [], resources = [];
after(async () => {
  for (const r of resources.reverse()) { try { await r.close?.(); } catch {} }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const envAt = (c = testClock()) => {
  const d = mkdtempSync(join(tmpdir(), 'input-integrity-')); dirs.push(d);
  const env = makeEnv(d, c); resources.push(env.witness, { close: () => env.store.close?.() });
  return { ...env, dir: d, c };
};
const open = async (env, id, { royal = false, limits = {}, extra = {} } = {}) => {
  const b = env.buy(id, { royal }), rt = env.runtime(limits, extra); resources.unshift(rt);
  const o = await rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'start-' + id });
  return { b, rt, o };
};
const code = (fn, expected) => assert.rejects(async () => fn(), e => { assert.equal(e.code, expected, e.stack); return true; });
const tick = async (rt, c, n = 1) => { for (let i = 0; i < n; i++) { c.advance(); await rt.tickAll(); } };
const ev = (seq, action, clientTick) => ({ seq, action, clientTick });
const replay = ex => {
  const seed = ex.replayHeader.seedEvidence.seed, ticks = ex.witness.manifest.finalTick;
  const masks = eventsToMasks(ex.inputs.filter(e => e.tick < ticks), ticks);
  let state = E.createRun(seed, ex.session.royal);
  for (let i = 0; i < ticks && state.alive; i++) state = E.stepRun(state, masks[i]);
  return state;
};
const L = DEFAULT_LIMITS;
const VERIFIER = 'verifier-fixture-credential';

test('timing boundaries: ahead window is exact, late window clamps forward, earlier/backdated client ticks reject', async () => {
  const env = envAt(), { rt, o } = await open(env, 11); await tick(rt, env.c, 30);
  const T = rt.snapshot(o.sessionId, o.token).tick; assert.equal(T, 30);
  await code(() => rt.input(o.sessionId, o.token, [ev(1, 'jump_start', T + L.aheadWindowTicks + 1)]), 'INPUT_TOO_EARLY');
  await code(() => rt.input(o.sessionId, o.token, [ev(1, 'jump_start', T - L.lateWindowTicks - 1)]), 'INPUT_LATE');
  assert.equal(env.store.getSession(o.sessionId).last_seq, 0, 'rejected boundary inputs never commit');
  // Oldest admissible client tick is clamped to the authoritative tick, never applied in the past.
  assert.deepEqual(await rt.input(o.sessionId, o.token, [ev(1, 'jump_start', T - L.lateWindowTicks)]), [{ seq: 1, tick: T }]);
  // Newest admissible client tick is honoured exactly, plus the one-tick release separation.
  assert.deepEqual(await rt.input(o.sessionId, o.token, [ev(2, 'jump_end', T + L.aheadWindowTicks)]), [{ seq: 2, tick: T + L.aheadWindowTicks }]);
  // A client tick may not move backwards relative to the last accepted one.
  await code(() => rt.input(o.sessionId, o.token, [ev(3, 'duck_start', T + L.aheadWindowTicks - 1)]), 'INPUT_LATE');
  const inspect = rt.inspect(o.sessionId).anomalies;
  assert.equal(inspect.early, 1); assert.equal(inspect.late, 2); assert.equal(inspect.accepted, 2);
});

test('future/preloaded input: press/release pairs cannot ratchet assigned ticks past the view-ahead window', async () => {
  const env = envAt(), { rt, o } = await open(env, 12); await tick(rt, env.c, 20);
  const T = rt.snapshot(o.sessionId, o.token).tick, A = T + L.aheadWindowTicks;
  const burst = []; for (let i = 0; i < 8; i++) burst.push(ev(2 * i + 1, 'jump_start', A), ev(2 * i + 2, 'jump_end', A));
  // Pre-fix this batch was accepted with ticks up to T+14: preloaded input 8 ticks beyond the window.
  await code(() => rt.input(o.sessionId, o.token, burst), 'INPUT_TOO_EARLY');
  assert.equal(env.store.getSession(o.sessionId).last_seq, 0, 'atomic: no prefix of the preloaded batch was committed');
  assert.equal(env.store.exportEvidence(o.sessionId).witness.receipts.length, 0);
  // One legitimate same-frame tap at the window edge is preserved.
  assert.deepEqual(await rt.input(o.sessionId, o.token, burst.slice(0, 2)), [{ seq: 1, tick: A }, { seq: 2, tick: A + 1 }]);
  // ...but a following message cannot continue the ratchet beyond window + 1.
  await code(() => rt.input(o.sessionId, o.token, [ev(3, 'jump_start', A), ev(4, 'jump_end', A)]), 'INPUT_TOO_EARLY');
  await tick(rt, env.c, 2);
  assert.deepEqual(await rt.input(o.sessionId, o.token, [ev(3, 'jump_start', A), ev(4, 'jump_end', A)]), [{ seq: 3, tick: A + 1 }, { seq: 4, tick: A + 2 }]);
  for (const e of env.store.exportEvidence(o.sessionId).inputs) assert.ok(e.tick <= T + 2 + L.aheadWindowTicks + 1);
});

test('duplicated and conflicting input: exact retries are idempotent, conflicts and in-batch repeats reject atomically', async () => {
  const env = envAt(), { rt, o } = await open(env, 13); await tick(rt, env.c, 10);
  const first = await rt.input(o.sessionId, o.token, [ev(1, 'duck_start', 10), ev(2, 'duck_end', 10)]);
  assert.deepEqual(first, [{ seq: 1, tick: 10 }, { seq: 2, tick: 11 }]);
  const receipts = () => env.store.exportEvidence(o.sessionId).witness.receipts.length;
  assert.equal(receipts(), 1);
  // Exact retry (advisory clientTick may differ): original assignment, no new witness record.
  assert.deepEqual(await rt.input(o.sessionId, o.token, [ev(1, 'duck_start', 0), ev(2, 'duck_end', 99)]),
    [{ seq: 1, tick: 10, duplicate: true }, { seq: 2, tick: 11, duplicate: true }]);
  assert.equal(receipts(), 1);
  await code(() => rt.input(o.sessionId, o.token, [ev(1, 'jump_start', 10)]), 'INPUT_CONFLICT');
  await code(() => rt.input(o.sessionId, o.token, [ev(3, 'jump_start', 10), ev(3, 'jump_start', 10)]), 'INPUT_CONFLICT');
  await code(() => rt.input(o.sessionId, o.token, [ev(4, 'jump_start', 10)]), 'INPUT_ORDER');
  await code(() => rt.input(o.sessionId, o.token, [ev(0, 'jump_start', 10)]), 'INVALID_ARGUMENT');
  await code(() => rt.input(o.sessionId, o.token, [ev(3, 'jump_end', 10)]), 'INPUT_STATE');
  await code(() => rt.input(o.sessionId, o.token, [ev(3, 'jump_start', 10), ev(4, 'jump_start', 10)]), 'INPUT_STATE');
  await code(() => rt.input(o.sessionId, o.token, [{ ...ev(3, 'jump_start', 10), tick: 1 }]), 'INVALID_ARGUMENT');
  assert.equal(env.store.getSession(o.sessionId).last_seq, 2); assert.equal(receipts(), 1);
});

test('a trailing duplicate cannot move the client-tick high-water mark (pre-fix regression)', async () => {
  const env = envAt(), { rt, o } = await open(env, 14); await tick(rt, env.c, 20);
  await rt.input(o.sessionId, o.token, [ev(1, 'jump_start', 15)]);
  // New event at 20 followed by an exact retry of seq 1 carrying an arbitrary advisory tick.
  assert.deepEqual(await rt.input(o.sessionId, o.token, [ev(2, 'jump_end', 20), ev(1, 'jump_start', 0)]),
    [{ seq: 2, tick: 21 }, { seq: 1, tick: 20, duplicate: true }]);
  // Backdating below the accepted client-tick high-water mark (20) is still rejected.
  await code(() => rt.input(o.sessionId, o.token, [ev(3, 'duck_start', 19)]), 'INPUT_LATE');
  assert.deepEqual(await rt.input(o.sessionId, o.token, [ev(3, 'duck_start', 20)]), [{ seq: 3, tick: 21 }]);
  // A trailing duplicate claiming a huge tick does not lock out the player's own later input.
  await rt.input(o.sessionId, o.token, [ev(4, 'duck_end', 21), ev(3, 'duck_start', E.MAX_RUN_TICKS - 1)]);
  assert.deepEqual(await rt.input(o.sessionId, o.token, [ev(5, 'jump_start', 21)]), [{ seq: 5, tick: 22 }]);
});

test('single-use entry: one claim, one live bearer, no simultaneous sessions across requests, wallets or workers', async () => {
  const env = envAt(), b = env.buy(15), rt = env.runtime(); resources.unshift(rt);
  const args = { credential: b.credential, entryId: b.entryId };
  const raced = await Promise.allSettled([rt.start({ ...args, requestId: 'a' }), rt.start({ ...args, requestId: 'b' })]);
  assert.deepEqual(raced.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  const won = raced.find(r => r.status === 'fulfilled').value, lost = raced.find(r => r.status === 'rejected').reason;
  assert.equal(lost.code, 'ENTRY_USED');
  const winner = raced[0].status === 'fulfilled' ? 'a' : 'b';
  await code(() => rt.start({ ...args, credential: 'siwe:' + WALLETS[1], requestId: winner }), 'ENTRY_USED');
  // Same-request retries from two devices: only the newest bearer is live.
  const [d1, d2] = await Promise.all([rt.start({ ...args, requestId: winner }), rt.start({ ...args, requestId: winner })]);
  const live = [won, d1, d2].filter(x => { try { rt.snapshot(x.sessionId, x.token); return true; } catch (e) { assert.equal(e.code, 'STALE_GENERATION'); return false; } });
  assert.equal(live.length, 1);
  await tick(rt, env.c, 5);
  for (const stale of [won, d1, d2].filter(x => x !== live[0])) await code(() => rt.input(stale.sessionId, stale.token, [ev(1, 'jump_start', 5)]), 'STALE_GENERATION');
  assert.deepEqual(await rt.input(live[0].sessionId, live[0].token, [ev(1, 'jump_start', 5)]), [{ seq: 1, tick: 5 }]);
  // A second worker sharing the durable store cannot open a parallel session for the entry.
  const rt2 = env.runtime(); resources.unshift(rt2);
  await assert.rejects(rt2.start({ ...args, requestId: winner }), e => ['ENTRY_USED', 'RECOVERY_REQUIRED', 'LEASE_HELD', 'NOT_ACTIVE'].includes(e.code) || /lease|claim/i.test(e.message));
  await assert.rejects(rt2.start({ ...args, requestId: 'c' }), e => e.code === 'ENTRY_USED');
  assert.equal(env.store.exportEvidence(live[0].sessionId).inputs.length, 1);
  // After terminal, the entry cannot be re-entered on any request id.
  await rt.finish(live[0].sessionId, live[0].token);
  await code(() => rt.start({ ...args, requestId: 'd' }), 'ENTRY_USED');
  await assert.rejects(rt.start({ ...args, requestId: winner }));
});

test('reconnect preserves the canonical sequence; old bearer and pre-disconnect input are fenced', async () => {
  const env = envAt(), { rt, b, o } = await open(env, 16); await tick(rt, env.c, 10);
  await rt.input(o.sessionId, o.token, [ev(1, 'jump_start', 10)]);
  await rt.disconnect(o.sessionId, o.token);
  await code(() => rt.input(o.sessionId, o.token, [ev(2, 'jump_end', 10)]), 'STALE_GENERATION');
  await tick(rt, env.c, 6);
  await code(() => rt.reconnect({ sessionId: o.sessionId, credential: 'siwe:' + WALLETS[1] }), 'UNAUTHENTICATED');
  const r = await rt.reconnect({ sessionId: o.sessionId, credential: b.credential });
  assert.ok(r.generation > o.generation);
  const T = r.snapshot.tick; assert.equal(r.snapshot.lastSeq, 1);
  // Exact retry of the last pre-disconnect edge is idempotent; the sequence continues at 2.
  assert.deepEqual(await rt.input(o.sessionId, r.token, [ev(1, 'jump_start', T), ev(2, 'jump_end', T)]), [{ seq: 1, tick: 10, duplicate: true }, { seq: 2, tick: T }]);
  await code(() => rt.input(o.sessionId, o.token, [ev(3, 'duck_start', T)]), 'STALE_GENERATION');
  await rt.disconnect(o.sessionId, r.token); // second disconnect: no further player reconnect
  await code(() => rt.reconnect({ sessionId: o.sessionId, credential: b.credential }), 'RECOVERY_REQUIRED');
});

// Edge sequences produced by web/tests/session/check.mjs ("keyboard and trusted touch go only to
// createPaidRunClient as ordered edges"): Space down/repeat/up, then pointer duck, then playfield tap.
const KEYBOARD = [['jump_start', 'keydown Space'], ['jump_start', 'keydown Space repeat'], ['jump_end', 'keyup Space']];
const TOUCH = [['duck_start', 'pointerdown btn-duck'], ['duck_end', 'pointerup btn-duck'], ['jump_start', 'pointerdown playfield'], ['jump_end', 'pointerup playfield']];
const SESSION_FIXTURE = [[1, 'jump_start'], [2, 'jump_end'], [3, 'duck_start'], [4, 'duck_end'], [5, 'jump_start'], [6, 'jump_end']];

async function driveSource(env, id, source, { naiveRepeat }) {
  const { rt, o } = await open(env, id); const outcome = [];
  let seq = 0;
  for (let step = 0; step < source.length; step++) {
    await tick(rt, env.c, 3);
    const t = rt.snapshot(o.sessionId, o.token).tick, [action, origin] = source[step];
    // The landed client drops key repeat; a naive client would send it as a new edge.
    if (origin.includes('repeat') && !naiveRepeat) { outcome.push([origin, 'suppressed-client']); continue; }
    try { const [ack] = await rt.input(o.sessionId, o.token, [ev(seq + 1, action, t)]); seq++; outcome.push([origin, 'accepted', ack.tick - t]); }
    catch (e) { outcome.push([origin, e.code]); }
  }
  await rt.finish(o.sessionId, o.token);
  const ex = await rt.revealForVerifier(o.sessionId, VERIFIER);
  assert.equal(keccakText(E.serializeState(replay(ex.evidence))), ex.evidence.witness.manifest.stateHash, 'independent replay matches the sealed state');
  return { outcome, inputs: ex.evidence.inputs.map(e => [e.seq, e.action]) };
}

test('keyboard and touch fixture edges are accepted/rejected identically and replay independently', async (t) => {
  const env = envAt();
  const kb = await driveSource(env, 17, KEYBOARD, { naiveRepeat: false });
  const kbNaive = await driveSource(env, 18, KEYBOARD, { naiveRepeat: true });
  const touch = await driveSource(env, 19, TOUCH, { naiveRepeat: false });
  const combined = await driveSource(env, 20, [...KEYBOARD, ...TOUCH, ['duck_end', 'pointercancel duplicate']], { naiveRepeat: false });
  assert.deepEqual(kb.outcome, [['keydown Space', 'accepted', 0], ['keydown Space repeat', 'suppressed-client'], ['keyup Space', 'accepted', 0]]);
  assert.deepEqual(kbNaive.outcome[1], ['keydown Space repeat', 'INPUT_STATE'], 'repeat start without release rejected by the server too');
  assert.deepEqual(touch.outcome.map(x => x[1]), ['accepted', 'accepted', 'accepted', 'accepted']);
  assert.deepEqual(combined.inputs, SESSION_FIXTURE, 'server transcript equals the landed session fixture edge list');
  assert.equal(combined.outcome.at(-1)[1], 'INPUT_STATE', 'release of an unheld control rejected');
  // Same action schedule => identical server outcome; the runtime cannot tell keyboard from touch.
  const asActions = r => r.outcome.filter(x => x[1] !== 'suppressed-client').map(x => x.slice(1));
  assert.deepEqual(asActions(kb), asActions(touch).slice(2));
  t.diagnostic(JSON.stringify({ evidence: 'fixture', keyboard: kb.outcome, keyboardNaiveRepeat: kbNaive.outcome, touch: touch.outcome }));
});

test('view-ahead redaction and private seeds: nothing player-visible reveals the seed before terminal sealing', async () => {
  const env = envAt(), { rt, b, o } = await open(env, 21, { royal: true });
  const seed = rt.inspect(o.sessionId).state.seed;
  const visible = [JSON.stringify(o)];
  for (let i = 1; i <= 60; i++) {
    await tick(rt, env.c, 2);
    const snap = rt.snapshot(o.sessionId, o.token); assertRedacted(snap);
    assert.ok(snap.obstacles.every(x => x.xMm < E.VIEW_AHEAD_MM && x.xMm + x.widthPx * E.MM_PER_PX > 0));
    visible.push(JSON.stringify(snap));
    if (i % 10 === 0) visible.push(JSON.stringify(await rt.input(o.sessionId, o.token, [ev(i / 10, i % 20 ? 'jump_start' : 'jump_end', snap.tick)])));
  }
  for (const raw of visible) for (const secret of [seed, b.seedSecret, 'seedSecret', 'courseKey', 'rngCounter', 'nextSpawnMm']) assert.ok(!raw.includes(secret));
  await code(() => rt.revealForVerifier(o.sessionId, VERIFIER), 'SESSION_NOT_LIVE');
  env.witness.mode = 'outage';
  await assert.rejects(rt.finish(o.sessionId, o.token));
  await code(() => rt.revealForVerifier(o.sessionId, VERIFIER), 'TERMINAL_UNSEALED');
  assert.ok(!JSON.stringify(rt.result(o.sessionId)).includes(seed));
  env.witness.mode = 'ok'; await rt.tickAll();
  const ex = await rt.revealForVerifier(o.sessionId, VERIFIER);
  assert.equal(ex.seedEvidence.seed, seed);
  assert.equal(keccakText(E.serializeState(replay(ex.evidence))), ex.evidence.witness.manifest.stateHash);
});

// Deterministic human-like play: tap rate, hold time and network jitter drawn from a seeded PRNG.
function prng(seed) { let x = seed >>> 0; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; }; }
async function human(env, id, { hz, jitterTicks, seconds, seed, bothThumbs = false }) {
  const { rt, o } = await open(env, id, { royal: true }); const rnd = prng(seed);
  const res = { hz, jitterTicks, sent: 0, accepted: 0, rejected: {}, ticks: 0, endedEarly: false };
  let accSeq = 0, accHeld = null, seq = 0, view = 0, nextPress = 1 + Math.floor(rnd() * 10), held = null, releaseAt = 0, outbox = [];
  const flush = async (force) => {
    if (!outbox.length || (!force && rnd() < 0.3)) return; // bounded batching/jitter of message delivery
    const batch = outbox; outbox = [];
    try {
      await rt.input(o.sessionId, o.token, batch); res.accepted += batch.length;
      for (const e of batch) { accSeq = e.seq; accHeld = e.action.endsWith('_start') ? e.action.split('_')[0] : null; }
    }
    catch (e) {
      if (['SESSION_NOT_LIVE', 'NOT_FOUND'].includes(e.code)) { res.endedEarly = true; return; }
      res.rejected[e.code] = (res.rejected[e.code] ?? 0) + batch.length;
      // Client resynchronises to the server-accepted prefix and releases what the server holds.
      seq = accSeq; held = accHeld; releaseAt = 0;
    }
  };
  for (let i = 0; i < seconds * E.TICK_RATE && !res.endedEarly; i++) {
    await tick(rt, env.c); res.ticks++;
    let snap; try { snap = rt.snapshot(o.sessionId, o.token); } catch { res.endedEarly = true; break; }
    view = Math.max(view, snap.tick - Math.floor(rnd() * (jitterTicks + 1))); // client sees a delayed, monotone server tick
    if (held && i >= releaseAt) { outbox.push(ev(++seq, held + '_end', view)); res.sent++; held = null; }
    if (!held && i >= nextPress) {
      held = bothThumbs && rnd() < 0.5 ? 'duck' : 'jump';
      outbox.push(ev(++seq, held + '_start', view)); res.sent++;
      releaseAt = i + 2 + Math.floor(rnd() * 5);
      nextPress = i + Math.max(releaseAt - i + 1, Math.round(E.TICK_RATE / hz * (0.8 + 0.4 * rnd())));
    }
    await flush(false);
  }
  await flush(true);
  return res;
}

test('measured false positives for legitimate rapid jump/duck with bounded jitter (fixture simulation)', async (t) => {
  const env = envAt(), rows = []; let id = 100;
  for (const hz of [2, 4, 6, 8, 10, 12]) for (const jitterTicks of [0, 6, 12]) {
    rows.push(await human(env, id++, { hz, jitterTicks, seconds: 3, seed: hz * 97 + jitterTicks, bothThumbs: hz >= 8 }));
  }
  const fp = r => Object.values(r.rejected).reduce((a, b) => a + b, 0);
  const summary = rows.map(r => ({ hz: r.hz, jitterTicks: r.jitterTicks, sent: r.sent, accepted: r.accepted, rejected: r.rejected, ticks: r.ticks }));
  t.diagnostic('MEASUREMENT ' + JSON.stringify({ evidence: 'fixture', summary }));
  // Up to 8 taps/s (16 edges/s) with up to 12 ticks of jitter: zero false positives required.
  for (const r of rows.filter(r => r.hz <= 8)) assert.equal(fp(r), 0, `false positive at ${r.hz} Hz / ${r.jitterTicks} ticks: ${JSON.stringify(r.rejected)}`);
  // Above 10 taps/s the fixed 20 edges/s policy limit applies; only RATE_LIMITED may appear there.
  for (const r of rows) for (const k of Object.keys(r.rejected)) assert.equal(k, 'RATE_LIMITED', JSON.stringify(r));
});
