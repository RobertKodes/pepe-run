#!/usr/bin/env node
// Offline acceptance checks use actual protocol v2, engine v2 and store schema 3.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as E from '../../game/engine.mjs';
import { eventsToMasks, epochWindow, assertRedacted, verifySeedEvidence, keccakText, canonicalJSON } from '../protocol/index.mjs';
import { createRuntimeAdmission } from './index.mjs';
import { makeEnv, testClock, T0, EPOCH, WALLETS, LEASE_MS, GRACE_MS } from './test/fixtures.mjs';

mkdirSync('test/scratch', { recursive: true });
const results = [], dirs = [], resources = [];
const dir = () => { const d = mkdtempSync('test/scratch/runtime-v2-'); dirs.push(d); return d; };
const envAt = (c = testClock(), opts = {}) => { const d = dir(), env = makeEnv(d, c, opts); resources.push(env); return { ...env, dir: d, c }; };
const open = async (env, id = 1, royal = false, limits = {}, extra = {}) => {
  const b = env.buy(id, { royal }), rt = env.runtime(limits, extra); resources.push(rt);
  const o = await rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'start-' + id });
  return { b, rt, o };
};
const code = async (fn, expected) => assert.rejects(async () => typeof fn === 'function' ? fn() : fn, e => { assert.equal(e.code, expected, e.stack); return true; });
const tick = async (rt, c, n = 1, heartbeat) => { for (let i = 0; i < n; i++) { c.advance(); await rt.tickAll(); if (heartbeat && rt.inspect(heartbeat.sessionId)?.status === 'active') rt.snapshot(heartbeat.sessionId, heartbeat.token); } };
const catchup = async (rt, id, max = 2000) => {
  for (let i = 0; i < max; i++) {
    const before = rt.inspect(id)?.state.tick; await rt.tickAll(); const after = rt.inspect(id)?.state.tick;
    if (before === after || after === undefined) return;
  }
  assert.fail('catch-up failed to terminate');
};
const replay = ex => {
  const seed = ex.replayHeader.seedEvidence.seed, royal = ex.session.royal, ticks = ex.witness.manifest.finalTick;
  const masks = eventsToMasks(ex.inputs.filter(e => e.tick < ticks), ticks);
  let state = E.createRun(seed, royal);
  for (let i = 0; i < ticks && state.alive; i++) state = E.stepRun(state, masks[i]);
  return state;
};
async function test(name, fn) {
  const t = performance.now();
  try { const detail = await fn(); results.push({ name, ok: true }); console.log(`ok ${name} (${(performance.now() - t).toFixed(1)} ms)${detail ? ': ' + detail : ''}`); }
  catch (e) { results.push({ name, ok: false }); console.error(`FAIL ${name}\n${e.stack}`); }
}

await test('finalized entryBlock+2, one seed, wallet ownership, redaction and terminal-only authenticated evidence', async () => {
  const env = envAt(), { c } = env, b = env.buy(1, { finalize: false }), rt = env.runtime(); resources.push(rt);
  const args = { credential: b.credential, entryId: b.entryId, requestId: 'start-1' };
  await code(() => rt.start(args), 'SEED_NOT_READY');
  await code(() => rt.start({ ...args, credential: 'bad' }), 'UNAUTHENTICATED');
  await code(() => rt.start({ ...args, credential: 'siwe:' + WALLETS[1] }), 'NOT_ELIGIBLE');
  env.finalized.add(String(b.entryBlock + 2));
  const o = await rt.start(args), state = rt.inspect(o.sessionId).state;
  const again = await rt.start(args); assert.notEqual(o.token, again.token);
  assert.throws(() => rt.snapshot(o.sessionId, o.token), { code: 'STALE_GENERATION' });
  await code(() => rt.start({ ...args, requestId: 'other' }), 'ENTRY_USED');
  env.hashOverride.set(String(b.entryBlock + 2), keccakText('other-finalized-hash'));
  await code(() => rt.start(args), 'SEED_RESELECTION'); env.hashOverride.clear();
  for (let i = 0; i < 100; i++) {
    await tick(rt, c); const snap = rt.snapshot(o.sessionId, again.token); assertRedacted(snap);
    const raw = JSON.stringify(snap);
    for (const secret of [state.seed, b.seedSecret, 'courseKey', 'rngCounter', 'worldMm', 'nextSpawnMm']) assert.ok(!raw.includes(secret));
    assert.ok(snap.obstacles.every(x => x.xMm < E.VIEW_AHEAD_MM && x.xMm + x.widthPx * E.MM_PER_PX > 0));
  }
  await code(() => rt.revealForVerifier(o.sessionId, 'verifier-fixture-credential'), 'SESSION_NOT_LIVE');
  await rt.finish(o.sessionId, again.token);
  assert.equal(rt.activeSessionCount, 0);
  await code(() => rt.revealForVerifier(o.sessionId, 'bad'), 'UNAUTHENTICATED');
  const ex = await rt.revealForVerifier(o.sessionId, 'verifier-fixture-credential'); assert.ok(verifySeedEvidence(ex.seedEvidence));
  assert.equal(ex.seedEvidence.seed, state.seed);
  assert.equal(keccakText(E.serializeState(replay(ex.evidence))), ex.evidence.witness.manifest.stateHash);
  await code(() => rt.terminalIndex('bad'), 'UNAUTHENTICATED');
  const page = await rt.terminalIndex('verifier-fixture-credential'); assert.ok(JSON.stringify(page).includes(o.sessionId));
  const db = new DatabaseSync(`${env.dir}/runtime.sqlite`), row = db.prepare('SELECT * FROM runtime_runs').get();
  assert.equal(row.token_hash, null); assert.ok(!JSON.stringify(row).includes(b.seedSecret)); db.close();
});

await test('bearers are hashed, expiring, wallet/session/generation bound; wallet refresh rotates', async () => {
  const env = envAt(), { rt, b, o } = await open(env, 2, false, {}, { tokenTtlMs: 100 });
  const db = new DatabaseSync(`${env.dir}/runtime.sqlite`), row = db.prepare('SELECT * FROM runtime_runs').get(); db.close();
  assert.equal(row.token_hash.length, 64); assert.notEqual(row.token_hash, o.token);
  for (const name of readdirSync(env.dir).filter(x => x.startsWith('runtime.sqlite'))) {
    const bytes = readFileSync(`${env.dir}/${name}`); assert.ok(!bytes.includes(Buffer.from(o.token))); assert.ok(!bytes.includes(Buffer.from(b.seedSecret)));
  }
  assert.throws(() => rt.snapshot(o.sessionId, 'x'.repeat(100000)), { code: 'STALE_GENERATION' });
  env.c.advance(100); await rt.tickAll();
  assert.throws(() => rt.snapshot(o.sessionId, o.token), { code: 'TOKEN_EXPIRED' });
  await code(() => rt.refresh({ sessionId: o.sessionId, credential: 'siwe:' + WALLETS[1] }), 'UNAUTHENTICATED');
  const newToken = await rt.refresh({ sessionId: o.sessionId, credential: b.credential });
  assert.notEqual(newToken.token, o.token); assert.ok(rt.snapshot(o.sessionId, newToken.token));
  const b2 = env.buy(3); const o2 = await rt.start({ credential: b2.credential, entryId: b2.entryId, requestId: 'b' });
  assert.throws(() => rt.snapshot(o2.sessionId, newToken.token), { code: 'STALE_GENERATION' });
});

await test('exact witnessed tick assignment, atomic invalid batches, bounded/out-of-order/backdated inputs and replay equality', async () => {
  const env = envAt(), { rt, o } = await open(env, 4, true); await tick(rt, env.c, 10);
  await code(() => rt.input(o.sessionId, o.token, 'x'.repeat(2049)), 'PAYLOAD_TOO_LARGE');
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 2, action: 'jump_start', clientTick: 10 }]), 'INPUT_ORDER');
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 17 }]), 'INPUT_TOO_EARLY');
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 10, seed: 'x' }]), 'INVALID_ARGUMENT');
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 10 }, { seq: 2, action: 'jump_start', clientTick: 10 }]), 'INPUT_STATE');
  assert.equal(env.store.getSession(o.sessionId).last_seq, 0);
  const ack = await rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 10 }, { seq: 2, action: 'jump_end', clientTick: 10 }]);
  assert.deepEqual(ack, [{ seq: 1, tick: 10 }, { seq: 2, tick: 11 }]);
  const ex = env.store.exportEvidence(o.sessionId);
  assert.equal(ex.witness.receipts.length, 1); assert.equal(ex.inputs.length, 2);
  assert.deepEqual(await rt.input(o.sessionId, o.token, [{ seq: 2, action: 'jump_end', clientTick: 10 }]), [{ seq: 2, tick: 11, duplicate: true }]);
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 2, action: 'duck_end', clientTick: 10 }]), 'INPUT_CONFLICT');
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 3, action: 'duck_start', clientTick: 9 }]), 'INPUT_LATE');
  await tick(rt, env.c, 80); await rt.finish(o.sessionId, o.token);
  const terminal = env.store.exportEvidence(o.sessionId), state = replay(terminal);
  assert.equal(E.serializeState(state), E.serializeState(terminal.session.checkpoint.engine));
  assert.equal(terminal.witness.manifest.stateHash, keccakText(E.serializeState(state)));
  assert.equal(terminal.session.terminal.evidence.finalTick, state.tick);
});

await test('ACK ordering: staged SQLite -> independent durable witness -> local receipt -> client', async () => {
  const env = envAt(), { rt, o } = await open(env, 5); await tick(rt, env.c, 5);
  let unblock, witnessed = false, returned = false;
  env.witness.beforeAppend = async request => {
    assert.equal(env.store.inputProgress(o.sessionId).staged.root, request.root);
    assert.equal(env.store.getSession(o.sessionId).last_seq, 0);
    witnessed = true; await new Promise(r => { unblock = r; });
  };
  const p = rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 5 }]).then(x => { returned = true; return x; });
  while (!witnessed) await new Promise(r => setImmediate(r));
  assert.equal(returned, false); assert.equal(env.store.getSession(o.sessionId).last_seq, 0);
  unblock(); await p;
  assert.equal(env.witness.db.prepare('SELECT seq FROM cursors WHERE id=?').get(o.sessionId).seq, 1);
  assert.ok(env.store.readInputReceipt(o.sessionId, 1));
});

await test('witness outage/disagreement/timeout: no ACK, halt admission, retry exact staged root', async () => {
  for (const mode of ['outage', 'disagree', 'hang']) {
    const env = envAt(), { rt, o } = await open(env, 6, false, {}, { witnessTimeoutMs: 20 });
    await tick(rt, env.c, 4); env.witness.mode = mode;
    const p = rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 4 }]);
    if (mode === 'disagree') await code(p, 'WITNESS_CONFLICT');
    else await assert.rejects(p);
    assert.equal(env.store.getSession(o.sessionId).last_seq, 0);
    assert.ok(env.store.inputProgress(o.sessionId).staged); assert.equal(rt.admissionReady, false);
    const b = env.buy(7);
    if (mode === 'outage') await assert.rejects(rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'b' }));
    env.witness.mode = 'ok'; env.witness.beforeAppend = undefined;
    await rt.probeWitness(); await rt.tickAll();
    const ack = await rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 4 }]);
    assert.deepEqual(ack, [{ seq: 1, tick: 4, duplicate: true }]);
    assert.equal(env.store.getSession(o.sessionId).last_seq, 1);
  }
});

await test('disconnect simulation advances; one player reconnect; expiry never silently qualifies', async () => {
  const env = envAt(), { rt, b, o } = await open(env, 8, true);
  await tick(rt, env.c, 50); const before = rt.inspect(o.sessionId).state;
  const disconnected = await rt.disconnect(o.sessionId, o.token); assert.equal(disconnected.status, 'disconnected');
  await tick(rt, env.c, 60); const during = rt.inspect(o.sessionId).state;
  assert.ok(during.tick > before.tick); assert.ok(during.distanceMm > before.distanceMm);
  await code(() => rt.reconnect({ sessionId: o.sessionId, credential: 'siwe:' + WALLETS[1] }), 'UNAUTHENTICATED');
  const o2 = await rt.reconnect({ sessionId: o.sessionId, credential: b.credential }); assert.equal(o2.generation, 2);
  assert.throws(() => rt.snapshot(o.sessionId, o.token), { code: 'STALE_GENERATION' });
  await code(() => Promise.resolve(env.store.stageInputs(o.sessionId, 1, [{ seq: 1, tick: 111, action: 'jump_start' }])), 'STALE_GENERATION');
  await rt.finish(o.sessionId, o2.token);
  const ex = env.store.exportEvidence(o.sessionId), history = ex.session.terminal.evidence.transportHistory;
  assert.ok(history.some(e => e.kind === 'transport_disconnected')); assert.ok(history.some(e => e.kind === 'player_reconnected'));
  assert.equal(E.serializeState(replay(ex)), E.serializeState(ex.session.checkpoint.engine));

  const next = await open(env, 9, true); await tick(next.rt, env.c, 10); await next.rt.disconnect(next.o.sessionId, next.o.token);
  // Keep runtime lease renewed while the player is absent; death during grace is still deterministic.
  await tick(next.rt, env.c, 20); const resumed = await next.rt.reconnect({ sessionId: next.o.sessionId, credential: next.b.credential });
  await next.rt.disconnect(next.o.sessionId, resumed.token);
  assert.equal(next.rt.activeSessionCount, 0); assert.equal(env.store.getSession(next.o.sessionId).state, 'expired');
  assert.equal(env.store.isEligible(next.o.sessionId), false);
});

await test('independent infrastructure recovery after player reconnect: no extra Royal life, no time rewind', async () => {
  const env = envAt(), { rt, b, o } = await open(env, 10, true);
  for (let i = 0; i < 800 && rt.inspect(o.sessionId)?.state.savedAtTick < 0; i++) await tick(rt, env.c, 1, o);
  assert.equal(rt.inspect(o.sessionId).state.livesLeft, 0);
  await rt.disconnect(o.sessionId, o.token); await tick(rt, env.c, 2);
  const o2 = await rt.reconnect({ sessionId: o.sessionId, credential: b.credential });
  const before = rt.inspect(o.sessionId).state; await rt.close();
  env.c.advance(LEASE_MS + 1);
  const recovered = env.runtime(); resources.push(recovered); await recovered.recover(); await catchup(recovered, o.sessionId);
  // The second collision may already have ended this run during outage catch-up.
  const state = recovered.inspect(o.sessionId)?.state ?? env.store.getSession(o.sessionId).checkpoint.engine;
  assert.ok(state.tick >= before.tick); assert.equal(state.livesLeft, 0); assert.equal(state.savedAtTick, before.savedAtTick);
  assert.equal(env.store.getSession(o.sessionId).reconnect_used, true);
  assert.throws(() => recovered.snapshot(o.sessionId, o2.token), e => ['STALE_GENERATION', 'NOT_FOUND'].includes(e.code));
  if (recovered.inspect(o.sessionId)) {
    const refreshed = await recovered.refresh({ sessionId: o.sessionId, credential: b.credential });
    await recovered.finish(o.sessionId, refreshed.token);
  }
  const ex = env.store.exportEvidence(o.sessionId); assert.equal(E.serializeState(replay(ex)), E.serializeState(ex.session.checkpoint.engine));
});

await test('recovery clock proof required, lease fences, and stale generations cannot write', async () => {
  const env = envAt(), { rt, o } = await open(env, 11); await tick(rt, env.c, 35); await rt.close();
  const r = env.runtime(); resources.push(r);
  await code(() => r.recover(), 'LEASE_ACTIVE');
  env.c.advance(LEASE_MS + 1);
  const invalid = env.runtime({}, { recoveryAuthority: { async authorize() { return { nowMs: T0 - 1, elapsedMs: 0 }; } } }); resources.push(invalid);
  await code(() => invalid.recover(), 'RECOVERY_TIME_INVALID');
  await r.recover(); assert.equal(env.store.getSession(o.sessionId).generation, 2);
  const malicious = env.runtime({}, { recoveryAuthority: undefined }); resources.push(malicious);
  await code(() => malicious.recover(), 'RECOVERY_AUTHORITY_REQUIRED');
});

await test('monotonic tick timing survives wall clock steps; unsafe clocks halt admission and qualification', async () => {
  const env = envAt(), { rt, o } = await open(env, 12);
  await tick(rt, env.c, 30); const startTick = rt.inspect(o.sessionId).state.tick;
  env.c.now -= 3600000; env.c.mono += 1000; env.c.trustedNow += 1000;
  for (let i = 0; i < 5; i++) await rt.tickAll();
  assert.equal(rt.inspect(o.sessionId).state.tick, startTick + 60); assert.equal(rt.admissionReady, false);
  env.c.now += 7200000; await rt.tickAll(); assert.equal(rt.inspect(o.sessionId).state.tick, startTick + 60);
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: startTick + 60 }]), 'CLOCK_FAULT');
  await rt.finish(o.sessionId, o.token); const ex = env.store.exportEvidence(o.sessionId);
  assert.equal(ex.session.terminal.evidence.timingQualified, false); assert.ok(ex.disputes.length > 0); assert.equal(env.store.isEligible(o.sessionId), false);
});

await test('timer and SQLite errors are caught, loops do not overlap, staged input survives transient commit fault', async () => {
  const env = envAt(); let failCommit = true, failSweep = true;
  const store = env.store, originalCommit = store.commitInputs.bind(store), originalSweep = store.expireDue.bind(store);
  store.commitInputs = (...args) => { if (failCommit) throw Object.assign(new Error('simulated SQLite I/O fault'), { code: 'SQLITE_IOERR' }); return originalCommit(...args); };
  store.expireDue = (...args) => { if (failSweep) throw new Error('simulated SQLite busy'); return originalSweep(...args); };
  const { rt, o } = await open(env, 13, false, {}, { store, witnessTimeoutMs: 20 }); await tick(rt, env.c, 4);
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 4 }]), 'SQLITE_IOERR');
  assert.equal(env.store.getSession(o.sessionId).last_seq, 0); assert.ok(env.store.inputProgress(o.sessionId).staged);
  failCommit = false; failSweep = false; await rt.probeWitness(); await rt.tickAll();
  assert.equal(env.store.getSession(o.sessionId).last_seq, 1);
  const original = rt.tickAll.bind(rt); let calls = 0;
  rt.tickAll = async () => { calls++; if (calls === 1) throw new Error('simulated scheduler failure'); return original(); };
  const stop = rt.run(1); await new Promise(r => setTimeout(r, 25)); stop();
  assert.ok(calls > 1); assert.equal(rt.metrics.timerFaults, 1); assert.ok(rt.metrics.faults >= 2);
});

await test('weekly cutoff catches up to exact tick; late recovered/relayed runs held, never silently promoted', async () => {
  const cutoff = epochWindow(EPOCH).finalCheckpoint * 1000;
  const env = envAt(testClock(cutoff - 1000)), { rt, o } = await open(env, 14, true);
  env.c.advance(1000); await catchup(rt, o.sessionId);
  const ex = env.store.exportEvidence(o.sessionId); assert.equal(ex.witness.manifest.finalTick, 60);
  assert.equal(ex.witness.manifest.reason, 'cutoff'); assert.equal(ex.session.terminal.evidence.remainingRelayMs, 300000);
  assert.equal(rt.activeSessionCount, 0);
  const b = env.buy(15); await code(() => rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'after-cut' }), 'ENTRY_CLOSED');
  const late = envAt(testClock(cutoff - 1000)), x = await open(late, 16, true);
  late.c.advance(1001); await catchup(x.rt, x.o.sessionId);
  const held = late.store.exportEvidence(x.o.sessionId); assert.equal(held.witness.manifest.finalTick, 60);
  assert.equal(held.session.terminal.evidence.timingQualified, false); assert.equal(held.disputes.length, 1);
});

await test('unsealed terminal never reveals secrets; exact terminal manifest recovers after witness outage', async () => {
  const env = envAt(), { rt, o } = await open(env, 17); await tick(rt, env.c, 40);
  env.witness.mode = 'outage'; await assert.rejects(rt.finish(o.sessionId, o.token));
  assert.equal(rt.activeSessionCount, 0); assert.equal(rt.pendingSealCount, 1); assert.equal(rt.inspect(o.sessionId), undefined);
  await code(() => rt.revealForVerifier(o.sessionId, 'verifier-fixture-credential'), 'TERMINAL_UNSEALED');
  const root = env.store.exportEvidence(o.sessionId).witness.terminalRoot;
  await rt.close(); env.witness.mode = 'ok';
  const r = env.runtime(); resources.push(r); await r.recover();
  const ex = await r.revealForVerifier(o.sessionId, 'verifier-fixture-credential'); assert.equal(ex.evidence.witness.terminalRoot, root);
  assert.equal(r.activeSessionCount, 0);
});

await test('storage protection, legacy quarantine and configured capacity fail closed', async () => {
  const env = envAt(), b = env.buy(18), rt = env.runtime({}, { storageProtection: undefined }); resources.push(rt);
  await code(() => rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'start' }), 'STORAGE_PROTECTION_REQUIRED');
  const d = dir(), db = new DatabaseSync(`${d}/runtime.sqlite`); db.exec('CREATE TABLE seeds(x)'); db.close();
  assert.throws(() => env.runtime({}, { runtimeDbPath: `${d}/runtime.sqlite` }), { code: 'LEGACY_RUNTIME_QUARANTINE_REQUIRED' });
  const cap = await open(env, 19, false, {}, { maxSessions: 1 });
  const next = env.buy(20); await code(() => cap.rt.start({ credential: next.credential, entryId: next.entryId, requestId: 'cap' }), 'CAPACITY');
});

await test('SIGKILL after a durable witnessed input; new worker independently recovers exact transcript', async () => {
  const d = dir();
  const child = spawnSync(process.execPath, ['backend/runtime/test/crash-child.mjs', d], { encoding: 'utf8', timeout: 20000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const data = JSON.parse(child.stdout.trim()), c = testClock(); c.advance(data.elapsed + LEASE_MS + 1);
  const env = makeEnv(d, c); resources.push(env); env.buy(21, { royal: true });
  const rt = env.runtime(); resources.push(rt); await rt.recover(); await catchup(rt, data.sessionId);
  const ex = env.store.exportEvidence(data.sessionId); assert.equal(ex.inputs[0].seq, 1);
  if (rt.inspect(data.sessionId)) {
    const o = await rt.refresh({ sessionId: data.sessionId, credential: 'siwe:' + WALLETS[0] }); await rt.finish(data.sessionId, o.token);
  }
  const end = env.store.exportEvidence(data.sessionId);
  assert.equal(E.serializeState(replay(end)), E.serializeState(end.session.checkpoint.engine));
});

await test('late witness completion cannot commit after timeout releases the session lock', async () => {
  const env = envAt(), { rt, o } = await open(env, 22, false, {}, { witnessTimeoutMs: 15 }); await tick(rt, env.c, 4);
  let release, entered = false;
  env.witness.beforeAppend = () => { entered = true; return new Promise(r => { release = r; }); };
  const pending = rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 4 }]);
  while (!entered) await new Promise(r => setImmediate(r));
  await code(pending, 'WITNESS_UNAVAILABLE');
  release(); await new Promise(r => setTimeout(r, 10));
  assert.equal(env.witness.db.prepare('SELECT seq FROM cursors WHERE id=?').get(o.sessionId).seq, 1);
  assert.equal(env.store.getSession(o.sessionId).last_seq, 0, 'late operation cannot commit outside lock');
  env.witness.beforeAppend = undefined; await rt.probeWitness(); await rt.tickAll();
  assert.equal(env.store.getSession(o.sessionId).last_seq, 1);
});

await test('ambiguous committed input/checkpoint/finish responses reconcile without transcript forks', async () => {
  const env = envAt(), { rt, o } = await open(env, 23); await tick(rt, env.c, 4);
  const original = env.store.commitInputs.bind(env.store); let first = true;
  env.store.commitInputs = (...args) => { const r = original(...args); if (first) { first = false; throw new Error('response lost after COMMIT'); } return r; };
  await assert.rejects(rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 4 }]));
  assert.equal(env.store.getSession(o.sessionId).last_seq, 1); await rt.probeWitness(); await rt.tickAll();
  assert.deepEqual(await rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 4 }]), [{ seq: 1, tick: 4, duplicate: true }]);
  await tick(rt, env.c, 4);
  const finish = env.store.finish.bind(env.store); let finishFirst = true;
  env.store.finish = (...args) => { const r = finish(...args); if (finishFirst) { finishFirst = false; throw new Error('finish committed, response lost'); } return r; };
  await assert.rejects(rt.finish(o.sessionId, o.token));
  const root = env.store.exportEvidence(o.sessionId).witness.terminalRoot;
  env.c.advance(); await rt.tickAll();
  assert.equal(rt.activeSessionCount, 0);
  assert.equal(env.store.exportEvidence(o.sessionId).witness.terminalRoot, root);
});

await test('conflicting witness roots latch admission until exact reconciliation, not a health response', async () => {
  const env = envAt(), { rt, o } = await open(env, 24); await tick(rt, env.c, 4); env.witness.mode = 'disagree';
  await code(() => rt.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 4 }]), 'WITNESS_CONFLICT');
  await rt.probeWitness(); assert.equal(rt.admissionReady, false);
  const b = env.buy(25); await code(() => rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'conflict' }), 'WITNESS_CONFLICT');
  env.witness.mode = 'ok'; await rt.tickAll(); assert.equal(rt.admissionReady, true);
});

await test('SIGKILL during reconnect, staged input, and terminal prepare: durable recovery is generation/life safe', async () => {
  for (const mode of ['reconnect-disconnected', 'reconnect-committed', 'reconnect-acked', 'input-staged', 'terminal-prepared']) {
    const d = dir(), child = spawnSync(process.execPath, ['backend/runtime/test/crash-child.mjs', d, mode], { encoding: 'utf8', timeout: 20000 });
    assert.equal(child.signal, 'SIGKILL', mode + ': ' + child.stderr);
    const data = JSON.parse(child.stdout.trim()), c = testClock(); c.advance(data.elapsed + LEASE_MS + 1);
    const env = makeEnv(d, c); resources.push(env); env.buy(21, { royal: true });
    const rt = env.runtime(); resources.push(rt); await rt.recover(); await catchup(rt, data.sessionId);
    const sess = env.store.getSession(data.sessionId);
    assert.ok(sess.checkpoint.engine.tick >= data.tick, mode + ' tick rewind');
    assert.ok(sess.checkpoint.engine.livesLeft <= data.livesLeft, mode + ' extra life');
    if (data.savedAtTick >= 0) assert.equal(sess.checkpoint.engine.savedAtTick, data.savedAtTick, mode + ' Royal save moved');
    if (mode.startsWith('reconnect')) assert.equal(sess.reconnect_used, true, mode + ' reconnect allowance reset');
    if (rt.inspect(data.sessionId)) {
      const fresh = await rt.refresh({ sessionId: data.sessionId, credential: 'siwe:' + WALLETS[0] }); await rt.finish(data.sessionId, fresh.token);
    }
    const ex = env.store.exportEvidence(data.sessionId);
    assert.equal(E.serializeState(replay(ex)), E.serializeState(ex.session.checkpoint.engine), mode + ' replay mismatch');
  }
});

await test('backward monotonic clock is caught; expired transport cannot finish as a paid winner', async () => {
  const env = envAt(), { rt, o } = await open(env, 26, true); await tick(rt, env.c, 5);
  env.c.mono -= 1; await rt.tickAll(); assert.ok(rt.metrics.faults > 0);
  assert.throws(() => rt.snapshot(o.sessionId, o.token), { code: 'CLOCK_FAULT' }); assert.equal(rt.admissionReady, false);
  env.c.mono += 1;
  const e = envAt(), x = await open(e, 27, true); await tick(x.rt, e.c, 5); await x.rt.disconnect(x.o.sessionId, x.o.token);
  e.c.advance(GRACE_MS + 1); // Simulate a stalled worker whose transport deadline elapsed.
  // Its lease also expired; infrastructure takeover can preserve evidence, but cannot renew the player deadline.
  await x.rt.close(); const recovered = e.runtime(); resources.push(recovered); await recovered.recover();
  assert.equal(recovered.activeSessionCount, 0);
  assert.equal(e.store.getSession(x.o.sessionId).state, 'disconnected');
  e.c.advance(GRACE_MS + 1); recovered.sweep(); assert.equal(e.store.getSession(x.o.sessionId).state, 'expired');
  assert.equal(e.store.isEligible(x.o.sessionId), false);
});

await test('landed admission adapter binds custody to finalized indexed facts and current readiness', async () => {
  const env = envAt(), b = env.buy(28); let opened = 0, allowed = true, corrupt = false;
  const entry = await env.admission.resolveEntry({ wallet: b.wallet, entryId: b.entryId });
  const indexed = { ...entry, chainId: 1, finalized: true, canonical: true, admissionDigest: keccakText('issued-test-admission'), rulesHash: (await import('../protocol/rules.mjs')).RULES_HASH };
  const admission = {
    authenticateSession(credential) { assert.equal(credential, b.credential); return { wallet: b.wallet, chainId: 1, action: 1, sku: 0 }; },
    async openUsedGameSeed({ digest }) { assert.equal(digest, indexed.admissionDigest); opened++; return {
      admission: { wallet: corrupt ? WALLETS[1] : b.wallet, action: 1, sku: 0, epoch: indexed.epoch,
        nonce: indexed.nonce, rulesHash: indexed.rulesHash, seedCommitment: indexed.seedCommitment }, seedSecret: b.seedSecret }; }
  };
  const adapter = createRuntimeAdmission({ admission, chain: env.chain, finalizedEntries: { async resolve() { return indexed; } },
    readiness: { async assertAllowed() { return allowed; } } });
  assert.equal((await adapter.authenticate(b.credential)).wallet, b.wallet);
  allowed = false; await code(() => adapter.authenticate(b.credential), 'NOT_ELIGIBLE'); allowed = true;
  env.finalized.clear(); await code(() => adapter.resolveEntry({ wallet: b.wallet, entryId: b.entryId }), 'SEED_NOT_READY'); assert.equal(opened, 0);
  env.finalized.add(String(b.entryBlock + 2));
  assert.equal((await adapter.resolveEntry({ wallet: b.wallet, entryId: b.entryId })).seedSecret, b.seedSecret);
  corrupt = true; await code(() => adapter.resolveEntry({ wallet: b.wallet, entryId: b.entryId }), 'ADMISSION_MISMATCH');
});

await test('concurrent workers claim one entry once; per-session pending request queues are bounded', async () => {
  const env = envAt(), b = env.buy(29), r1 = env.runtime(), r2 = env.runtime(); resources.push(r1, r2);
  const settled = await Promise.allSettled([r1.start({ credential: b.credential, entryId: b.entryId, requestId: 'one' }),
    r2.start({ credential: b.credential, entryId: b.entryId, requestId: 'two' })]);
  assert.equal(settled.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(settled.find(x => x.status === 'rejected').reason.code, 'ENTRY_USED');
  const winner = settled[0].status === 'fulfilled' ? r1 : r2, o = settled.find(x => x.status === 'fulfilled').value;
  await tick(winner, env.c, 5);
  let release, entered = false;
  env.witness.beforeAppend = () => { entered = true; return new Promise(r => { release = r; }); };
  const first = winner.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 5 }]);
  while (!entered) await new Promise(r => setImmediate(r));
  const queue = Array.from({ length: 20 }, () => winner.input(o.sessionId, o.token, [{ seq: 1, action: 'jump_start', clientTick: 5 }]));
  const gathered = Promise.allSettled(queue); release(); await first; const replies = await gathered;
  assert.ok(replies.some(x => x.status === 'rejected' && x.reason.code === 'RATE_LIMITED'));
  assert.equal(env.store.getSession(o.sessionId).last_seq, 1);
});

await test('clock drift before the first session prevents entry consumption', async () => {
  const env = envAt(), b = env.buy(30), rt = env.runtime(); resources.push(rt);
  env.c.now += 3600000;
  await code(() => rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'bad-clock' }), 'CLOCK_FAULT');
  assert.throws(() => env.store.getSession(b.sessionId), { code: 'NOT_FOUND' });
});

await test('real measured throughput: witnessed SQLite FULL inputs/checkpoints and a short live scheduler', async () => {
  const timings = [];
  for (const N of [10, 50]) {
    const env = envAt(), rt = env.runtime({}, { maxSessions: N }); resources.push(rt); const sessions = [];
    for (let i = 0; i < N; i++) { const b = env.buy(1000 + i); sessions.push(await rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'bench' + i })); }
    const times = [], inputTimes = [];
    for (let i = 0; i < 120; i++) {
      if (i === 10) for (const s of sessions) { const t = performance.now(); await rt.input(s.sessionId, s.token, [{ seq: 1, action: 'jump_start', clientTick: 10 }]); inputTimes.push(performance.now() - t); }
      env.c.advance(); const t = performance.now(); await rt.tickAll(); times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b); inputTimes.sort((a, b) => a - b);
    const r = { sessions: N, loops: times.length, loopP50Ms: +times[60].toFixed(3), loopP99Ms: +times[118].toFixed(3),
      maxLoopMs: +times.at(-1).toFixed(3), inputAckP99Ms: +inputTimes.at(-1).toFixed(3),
      simulatedTicks: rt.metrics.steppedTicks, maxBacklogTicks: rt.metrics.maxBacklogTicks };
    console.log('BENCHMARK ' + JSON.stringify(r)); timings.push(r);
  }
  const env = envAt(), rt = env.runtime(); resources.push(rt); const live = [];
  for (let i = 0; i < 50; i++) { const b = env.buy(2000 + i); live.push(await rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'live' + i })); }
  const start = performance.now(), stop = rt.run();
  const updateClock = () => { const ms = performance.now() - start; env.c.mono = ms; env.c.now = T0 + Math.floor(ms); env.c.trustedNow = env.c.now; };
  const driver = setInterval(updateClock, 2);
  await new Promise(r => setTimeout(r, 2000)); clearInterval(driver); stop(); updateClock(); await rt.tickAll();
  const ticks = live.map(o => rt.inspect(o.sessionId).state.tick), expected = Math.floor(env.c.mono * E.TICK_RATE / 1000);
  assert.ok(Math.min(...ticks) >= expected - 12 && Math.max(...ticks) <= expected + 1, `live ticks ${Math.min(...ticks)}..${Math.max(...ticks)}, expected ${expected}`);
  console.log('BENCHMARK ' + JSON.stringify({ realtimeMs: +(performance.now() - start).toFixed(2), sessions: 50,
    minTicks: Math.min(...ticks), maxTicks: Math.max(...ticks), loops: rt.metrics.loops,
    maxLoopMs: +rt.metrics.maxLoopMs.toFixed(3), maxBacklogTicks: rt.metrics.maxBacklogTicks }));
  assert.ok(timings.every(x => x.maxBacklogTicks === 0));
});

for (const resource of resources.reverse()) {
  try { if (resource.witness) { resource.witness.close(); resource.store.close(); } else await resource.close(); } catch {}
}
for (const d of dirs) rmSync(d, { recursive: true, force: true });
const failed = results.filter(x => !x.ok);
console.log(`runtime check: ${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
