// Native browser -> mounted controls -> shipped paid client -> real PaidRuntime.
// Admission, chain finality, wallet and witness transport are explicit fixtures;
// physics, durable runtime/store, replay and browser event dispatch are real.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { makeEnv, testClock } from '../../../backend/runtime/test/fixtures.mjs';
import { wsMessage } from '../../../services/api/schema.mjs';
import { eventsToMasks, keccakText } from '../../../backend/protocol/index.mjs';
import * as E from '../../../game/engine.mjs';

export async function lifecycle(context, base, mode) {
  await mkdir('test/scratch/native-runtime', { recursive: true });
  const dir = await mkdtemp('test/scratch/native-runtime/run-');
  const clock = testClock(), env = makeEnv(dir, clock), buy = env.buy(1, { royal: true }), rt = env.runtime();
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const touchCDP = await context.newCDPSession(page);
  const frames = [], acks = [], native = [], errors = [], observations = [];
  let opened, connection, closeConnection, reconnects = 0;
  await page.addInitScript(() => { globalThis.__PEPERUN_NO_AUTOBOOT__ = true; });
  await page.exposeBinding('nativeEvent', (_, e) => native.push(e));
  page.on('pageerror', e => errors.push(e.message));
  await page.routeWebSocket('**/fixture-runtime', socket => {
    connection = socket;
    socket.onMessage(async raw => {
      let m = JSON.parse(raw.toString());
      try {
        m = wsMessage(raw.toString());
        let data;
        if (m.op === 'auth') data = { wallet: buy.wallet };
        else if (m.op === 'start') data = opened = await rt.start({ ...m.body, credential: buy.credential });
        else if (m.op === 'reconnect') {
          await closeConnection;
          data = opened = await rt.reconnect({ sessionId: m.body.sessionId, credential: buy.credential });
          reconnects++;
        } else if (m.op === 'input') {
          frames.push(...m.body.events);
          data = await rt.input(m.body.sessionId, m.body.token, m.body.events);
          acks.push(...data);
        } else if (m.op === 'snapshot') data = rt.snapshot(m.body.sessionId, m.body.token);
        else if (m.op === 'result') data = rt.result(m.body.sessionId);
        else throw new Error('Unexpected fixture operation: ' + m.op);
        socket.send(JSON.stringify({ id: m.id, ok: true, data }));
      } catch (e) {
        errors.push(m.op + ': ' + (e.code || e.message));
        socket.send(JSON.stringify({ id: m.id, ok: false, error: { code: e.code || 'FIXTURE_ERROR' } }));
      }
    });
  });
  const waitAck = async n => {
    await page.waitForFunction(n => fixture.play.describe().acked === n, n);
    assert.equal(acks.length, n);
  };
  const advance = async n => {
    for (let i = 0; i < n; i++) { clock.advance(); await rt.tickAll(); }
    const state = rt.inspect(opened.sessionId)?.state;
    if (state) await page.waitForFunction(t => fixture.play.describe().tick >= t, state.tick);
    return state;
  };
  const touch = async (type, id = 'btn-duck') => {
    const pad = page.locator('#' + id);
    await pad.scrollIntoViewIfNeeded();
    const b = await pad.boundingBox();
    await touchCDP.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchStart' ? [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }] : [] });
  };
  try {
    await page.goto(base);
    await page.evaluate(async ({ wallet, base, now }) => {
      const { boot } = await import('/web/js/main.mjs');
      const { createPaidRunClient } = await import('/web/js/chain/runtime.mjs');
      globalThis.fixture = await boot({ wall: () => now, seedFn: () => 12345, play: { snapshotMs: 25 } });
      for (const type of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'pointercancel', 'blur', 'orientationchange']) {
        addEventListener(type, e => nativeEvent({ type, trusted: e.isTrusted, code: e.code, pointerType: e.pointerType, target: e.target.id }), true);
      }
      screen.orientation?.addEventListener('change', e => nativeEvent({ type: 'orientation-change', trusted: e.isTrusted }));
      globalThis.fixtureClient = createPaidRunClient({ api: {
        signedInWallet: wallet, csrfToken: 'native-fixture-csrf-token-for-tests-only', assertPaidOpen: async () => {},
        wsUrl: () => base.replace('http:', 'ws:') + '/fixture-runtime',
      } });
    }, { wallet: buy.wallet, base, now: clock.now });
    await page.locator('#sound').click();
    await page.locator('#hud-distance').click();
    await page.keyboard.press('Space');
    await page.waitForFunction(() => fixture.session.cur?.tick > 2);
    // Practice record must remain local and unchanged throughout paid ownership.
    const practice = await page.evaluate(() => ({ tick: fixture.session.cur.tick, plays: fixture.records.plays }));
    await page.evaluate(({ wallet }) => fixture.play.beginPaid({ client: fixtureClient, entryId: '1', requestId: 'native-fixture', wallet }), { wallet: buy.wallet });
    const frozen = await page.evaluate(() => fixture.session.cur.tick);
    assert.ok(frozen >= practice.tick);
    await page.waitForFunction(() => fixture.play.describe().phase === 'running');
    await page.evaluate(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, code: 'Space' }));
      document.querySelector('#btn-duck').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 999 }));
    });
    await page.waitForTimeout(75);
    assert.equal(frames.length, 0, 'synthetic events must not reach paid runtime');
    let seq = 0;
    for (const action of ['jump', 'duck']) {
      const start = seq;
      if (mode === 'keyboard') {
        await page.locator('#hud-distance').click();
        await page.keyboard.down(action === 'jump' ? 'Space' : 'ArrowDown');
      } else await touch('touchStart', 'btn-' + action);
      await waitAck(++seq);
      let state = await advance(4);
      assert.ok(action === 'jump' ? state.heightPx > 0 : state.ducking);
      const held = { tick: state.tick, heightPx: state.heightPx, ducking: state.ducking };
      if (mode === 'keyboard') await page.keyboard.down(action === 'jump' ? 'Space' : 'ArrowDown');
      await advance(3); // native key repeat/hold spans ticks without another edge
      assert.equal(frames.length, seq);
      if (mode === 'keyboard') await page.keyboard.up(action === 'jump' ? 'Space' : 'ArrowDown');
      else await touch(action === 'duck' ? 'touchCancel' : 'touchEnd');
      await waitAck(++seq);
      state = await advance(action === 'jump' ? 32 : 3);
      assert.equal(state.ducking, false);
      assert.equal(state.heightPx, 0);
      observations.push({ action, held, input: frames.slice(start), ack: acks.slice(start) });
    }
    // A held source survives transport rotation; release is delivered on the new generation.
    if (mode === 'keyboard') await page.keyboard.down('ArrowDown');
    else await touch('touchStart');
    await waitAck(++seq); await advance(3);
    closeConnection = rt.disconnect(opened.sessionId, opened.token);
    await closeConnection;
    connection.close({ code: 1011, reason: 'fixture reconnect' });
    await page.waitForFunction(() => fixture.play.describe().generation === 2 && fixture.play.describe().phase === 'running');
    if (mode === 'keyboard') await page.keyboard.up('ArrowDown');
    else await touch('touchEnd');
    await waitAck(++seq); await advance(3);
    assert.equal(reconnects, 1);
    assert.equal(rt.inspect(opened.sessionId).state.ducking, false);
    // Prove new jump/duck edges still work after reconnect, including native blur.
    await page.locator('#hud-distance').click();
    await page.keyboard.down('Space'); await waitAck(++seq);
    await advance(3);
    await page.keyboard.up('Space'); await waitAck(++seq);
    await advance(32);
    await page.keyboard.down('ArrowDown'); await waitAck(++seq); await advance(3);
    const cdp = await context.newCDPSession(page);
    try { await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
      // CDP focus changes are browser-generated events, unlike dispatchEvent.
      await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
      await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    } finally { await cdp.detach(); }
    // Native window blur via moving focus to another page.
    const other = await context.newPage(); await other.bringToFront();
    await page.bringToFront(); await other.close();
    // Headless platforms can retain focus; use a real focusable child frame as fallback.
    if (acks.length === seq) {
      await page.evaluate(() => { const f = document.createElement('iframe'); f.id = 'focus-frame'; document.body.append(f); f.contentWindow.focus(); });
    }
    await waitAck(++seq); await page.keyboard.up('ArrowDown'); await advance(3);
    assert.equal(rt.inspect(opened.sessionId).state.ducking, false);
    if (mode !== 'keyboard') {
      await touch('touchStart'); await waitAck(++seq); await advance(3);
      const before = await page.evaluate(() => {
        globalThis.orientationAudio = [];
        for (const type of ['pause', 'waiting', 'stalled', 'error']) fixture.audio.music.addEventListener(type, () => orientationAudio.push(type));
        return { time: fixture.audio.music.currentTime, paused: fixture.audio.music.paused };
      });
      const cdp = await context.newCDPSession(page);
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 852, height: 393, deviceScaleFactor: 1, mobile: true,
          screenOrientation: { type: 'landscapePrimary', angle: 90 } });
      } finally { await cdp.detach(); }
      await waitAck(++seq);
      // Lift the old contact after rotation; its late release must be harmless.
      await touch('touchEnd');
      await advance(3);
      assert.equal(rt.inspect(opened.sessionId).state.ducking, false);
      await page.waitForFunction(t => fixture.audio.music.currentTime > t + 0.1, before.time);
      const after = await page.evaluate(() => ({ time: fixture.audio.music.currentTime, paused: fixture.audio.music.paused, events: orientationAudio }));
      assert.equal(after.paused, false);
      observations.push({ orientation: { before, after, musicInterrupted: after.events.length > 0 } });
      const start = seq;
      for (const action of ['jump', 'duck']) {
        await touch('touchStart', 'btn-' + action); await waitAck(++seq);
        const st = await advance(3);
        assert.ok(action === 'jump' ? st.heightPx > 0 : st.ducking);
        await touch('touchEnd'); await waitAck(++seq);
        await advance(action === 'jump' ? 32 : 3);
      }
      observations.push({ afterOrientation: frames.slice(start).map(e => e.action) });
    }
    // Finish by natural collisions, never by a test-only death/score setter.
    for (let i = 0; i < 5000 && rt.inspect(opened.sessionId)?.state.alive; i++) {
      await advance(1);
    }
    await page.waitForFunction(() => fixture.play.describe().phase === 'terminal' && fixture.play.describe().result);
    const ex = await rt.revealForVerifier(opened.sessionId, 'verifier-fixture-credential');
    const evidence = ex.evidence, ticks = evidence.witness.manifest.finalTick;
    const masks = eventsToMasks(evidence.inputs.filter(e => e.tick < ticks), ticks);
    let replay = E.createRun(evidence.replayHeader.seedEvidence.seed, true), revives = 0;
    for (const mask of masks) {
      const prev = replay.livesLeft; replay = E.stepRun(replay, mask);
      if (replay.livesLeft < prev) revives++;
    }
    assert.equal(replay.alive, false); assert.equal(revives, 1);
    assert.equal(keccakText(E.serializeState(replay)), evidence.witness.manifest.stateHash);
    const mounted = await page.evaluate(() => ({ description: fixture.play.describe(), tick: fixture.session.cur.tick, plays: fixture.records.plays,
      hud: document.querySelector('#hud-distance').textContent }));
    assert.equal(rt.result(opened.sessionId).distanceMm, replay.distanceMm);
    assert.equal(mounted.description.result.distanceM, Math.floor(replay.distanceMm / 1000));
    assert.equal(mounted.description.livesLeft, 0);
    assert.equal(mounted.hud, Math.floor(replay.distanceMm / 1000) + ' m');
    assert.equal(mounted.tick, frozen); assert.equal(mounted.plays, practice.plays);
    assert.deepEqual(errors.filter(e => e !== 'snapshot: NOT_FOUND'), []);
    assert.ok(native.some(e => e.type === 'blur' && e.trusted));
    if (mode !== 'keyboard') assert.ok(native.some(e => /orientation/.test(e.type) && e.trusted));
    const witness = env.witness.db.prepare('SELECT request, ack FROM receipts WHERE id=? ORDER BY seq').all(opened.sessionId)
      .map(row => ({ request: JSON.parse(row.request), ack: JSON.parse(row.ack) }));
    const terminalRoot = env.witness.db.prepare('SELECT sealed FROM cursors WHERE id=?').get(opened.sessionId).sealed;
    return { mode, fixture: true, syntheticRejected: true, witness, terminalRoot, practice, frozen, observations, native, frames, acks, reconnects,
      replay: { seed: evidence.replayHeader.seedEvidence.seed, inputs: evidence.inputs, ticks },
      result: rt.result(opened.sessionId), mountedResult: mounted.description.result, hud: mounted.hud,
      final: { tick: replay.tick, distanceMm: replay.distanceMm, alive: replay.alive, revives, stateHash: evidence.witness.manifest.stateHash, matchesReplay: true }, errors };
  } finally { await touchCDP.detach(); await page.close(); await rt.close(); env.store.close(); env.witness.close(); }
}
