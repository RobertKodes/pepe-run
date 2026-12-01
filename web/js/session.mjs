// PEPE RUN practice session: fixed 60 Hz simulation driven by requestAnimationFrame,
// with render interpolation between the last two engine states.
//
// The engine (../game/engine.mjs) is injected so this module is testable in Node:
//   createRun(seed, royal=false) -> state
//   stepRun(state, buttons)      -> next state (one 60 Hz tick)
// state: { tick, distanceMm, speedMmPerSec, heightPx, ducking, alive,
//          obstacles: [{ id, kind, xPx, widthPx, bottomPx, heightPx }] }
// Practice always runs with royal=false: no paid advantage exists in free play.

export const TICK_HZ = 60;
export const TICK_MS = 1000 / TICK_HZ;
export const MAX_TICKS_PER_FRAME = 8; // beyond this, slow down rather than teleport
export const RESUME_COUNTDOWN_MS = 3000;
export const REPLAY_GRACE_MS = 450; // a held jump at death does not instantly restart

// hit (160 ms) + death (580 ms) in the character effects atlas.
export const TERMINAL_EFFECT_MS = 740;

function terminalAgeMs(nowMs, deadAt) {
  const elapsed = nowMs - deadAt;
  return Number.isFinite(elapsed) ? Math.min(TERMINAL_EFFECT_MS, Math.max(0, elapsed)) : 0;
}

export function randomSeed() {
  const c = globalThis.crypto;
  if (c && c.getRandomValues) {
    const a = new Uint32Array(1);
    c.getRandomValues(a);
    return a[0] >>> 0;
  }
  return (Math.random() * 0x100000000) >>> 0;
}

const num = (x, d = 0) => (Number.isFinite(Number(x)) ? Number(x) : d);

/**
 * Whitelisted render snapshot of an engine state. Used for practice AND paid-runtime states:
 * only display fields are copied, so seeds, RNG state, replay data and inputs can never reach the renderer.
 */
export function snapshot(run, { skinId = 0 } = {}) {
  if (!run) return null;
  return {
    tick: run.tick | 0,
    distanceMm: num(run.distanceMm),
    speedMmPerSec: num(run.speedMmPerSec),
    heightPx: num(run.heightPx),
    vyQ8: Number.isFinite(run.vyQ8) ? run.vyQ8 : null,
    airborne: run.airborne === true,
    ducking: !!run.ducking,
    alive: !!run.alive,
    royal: run.royal === true,
    livesLeft: num(run.livesLeft),
    savedAtTick: run.savedAtTick == null ? -1 : num(run.savedAtTick, -1),
    deathTick: run.deathTick == null ? -1 : num(run.deathTick, -1),
    skinId: Number.isInteger(skinId) && skinId >= 0 && skinId <= 20 ? skinId : 0,
    obstacles: (run.obstacles || []).map((o) => ({
      id: o.id, kind: String(o.kind).slice(0, 32), xPx: +o.xPx, widthPx: +o.widthPx, bottomPx: +o.bottomPx, heightPx: +o.heightPx,
    })),
  };
}

/** Feed for a paid runtime: push engine snapshots as they arrive, read an interpolated view. */
export class RuntimeViewFeed {
  constructor({ skinId = 0 } = {}) {
    this.skinId = skinId;
    this.prev = null;
    this.cur = null;
    this.deadAt = null;
  }

  push(state, nowMs = performance.now()) {
    this.prev = this.cur;
    this.cur = snapshot(state, { skinId: this.skinId });
    if (this.cur?.alive !== false) this.deadAt = null;
    else if (this.deadAt === null || this.prev?.tick !== this.cur.tick) this.deadAt = nowMs;
    return this.cur;
  }

  view(alpha = 1, nowMs = performance.now()) {
    const view = interpolate(this.prev, this.cur, alpha);
    if (view?.alive === false) view.terminalAgeMs = terminalAgeMs(nowMs, this.deadAt);
    return view;
  }
}

const lerp = (a, b, t) => a + (b - a) * t;

// Blend two snapshots; obstacles are matched by id. New obstacles appear at their
// current position, removed ones vanish (they are off-screen or passed).
export function interpolate(prev, cur, alpha) {
  if (!cur) return null;
  if (!prev || !cur.alive) return { ...cur, alpha: 1 };
  const t = Math.min(1, Math.max(0, alpha));
  const before = new Map(prev.obstacles.map((o) => [o.id, o]));
  return {
    ...cur,
    alpha: t,
    distanceMm: lerp(prev.distanceMm, cur.distanceMm, t),
    heightPx: lerp(prev.heightPx, cur.heightPx, t),
    obstacles: cur.obstacles.map((o) => {
      const p = before.get(o.id);
      return p ? { ...o, xPx: lerp(p.xPx, o.xPx, t), bottomPx: lerp(p.bottomPx, o.bottomPx, t) } : o;
    }),
  };
}

export class PracticeSession {
  constructor({ engine, controls, records, seedFn = randomSeed, onEvent = () => {}, skinId = 0 }) {
    this.skinId = skinId;
    this.engine = engine;
    this.controls = controls;
    this.records = records;
    this.seedFn = seedFn;
    this.onEvent = onEvent;
    this.phase = 'ready';
    this.run = null;
    this.prev = null;
    this.cur = null;
    this.seed = null;
    this.acc = 0;
    this.lastNow = null;
    this.countdownLeft = 0;
    this.deadAt = 0;
    this.result = null; // { newBest, rank, distanceMm }
    this.droppedMs = 0;
    this.pxPerMm = 0; // world px per mm of distance, learned from obstacle motion
    this.masks = [];
  }

  emit(type, detail) { this.onEvent(type, detail || {}); }

  start(nowMs = 0) {
    this.seed = this.seedFn();
    this.run = this.engine.createRun(this.seed, false);
    this.cur = snapshot(this.run, { skinId: this.skinId });
    this.prev = this.cur;
    this.acc = 0;
    this.lastNow = nowMs;
    this.result = null;
    this.masks = [];
    this.controls.releaseAll();
    this.phase = 'running';
    this.emit('start', { seed: this.seed });
  }

  // Meta input from a jump/duck press. One-tap start and replay.
  input(nowMs = 0) {
    if (this.phase === 'ready') { this.start(nowMs); return true; }
    if (this.phase === 'dead' && nowMs - this.deadAt >= REPLAY_GRACE_MS) { this.start(nowMs); return true; }
    if (this.phase === 'paused') { this.resume(nowMs); return true; }
    return false;
  }

  primary(nowMs = 0) {
    if (this.phase === 'ready' || this.phase === 'dead') this.start(nowMs);
    else if (this.phase === 'paused') this.resume(nowMs);
  }

  pause(reason = 'user') {
    if (this.phase !== 'running' && this.phase !== 'countdown') return false;
    this.phase = 'paused';
    this.acc = 0;
    this.controls.releaseAll();
    this.emit('pause', { reason });
    return true;
  }

  togglePause(nowMs = 0) {
    if (this.phase === 'running' || this.phase === 'countdown') this.pause('user');
    else if (this.phase === 'paused') this.resume(nowMs);
  }

  resume(nowMs = 0) {
    if (this.phase !== 'paused') return false;
    this.phase = 'countdown';
    this.countdownLeft = RESUME_COUNTDOWN_MS;
    this.lastNow = nowMs;
    this.controls.releaseAll();
    this.emit('countdown', {});
    return true;
  }

  get countdownSeconds() { return Math.ceil(this.countdownLeft / 1000); }

  // Advance by wall-clock time. Returns the number of engine ticks executed.
  frame(nowMs) {
    if (this.lastNow == null) this.lastNow = nowMs;
    let dt = nowMs - this.lastNow;
    this.lastNow = nowMs;
    if (!(dt > 0)) dt = 0;

    if (this.phase === 'countdown') {
      this.countdownLeft -= dt;
      if (this.countdownLeft <= 0) {
        this.phase = 'running';
        this.acc = 0;
        this.emit('resume', {});
      }
      return 0;
    }
    if (this.phase !== 'running') return 0;

    this.acc += dt;
    const maxAcc = TICK_MS * MAX_TICKS_PER_FRAME;
    if (this.acc > maxAcc) { this.droppedMs += this.acc - maxAcc; this.acc = maxAcc; }

    let ticks = 0;
    while (this.acc >= TICK_MS - 1e-6 && this.phase === 'running') {
      this.acc = Math.max(0, this.acc - TICK_MS);
      this.tick(nowMs);
      ticks++;
    }
    return ticks;
  }

  tick(nowMs = 0) {
    if (this.phase !== 'running') return;
    const buttons = this.controls.consume();
    this.masks.push(buttons); // exact per-tick inputs: the run can be replayed and verified from these
    const before = this.cur;
    const next = this.engine.stepRun(this.run, buttons);
    if (next) this.run = next;
    this.prev = before;
    this.cur = snapshot(this.run, { skinId: this.skinId });
    const c = this.cur;
    this.learnScale(before, c);
    if (before.heightPx <= 0 && c.heightPx > 0) this.emit('jump', {});
    if (before.heightPx > 0 && c.heightPx <= 0 && c.alive) this.emit('landing', {});
    if (!before.ducking && c.ducking) this.emit('duck', {});
    if (c.alive && (c.livesLeft < before.livesLeft || c.savedAtTick > before.savedAtTick)) this.emit('revive', { livesLeft: c.livesLeft });
    const mBefore = Math.floor(before.distanceMm / 100000);
    const mNow = Math.floor(c.distanceMm / 100000);
    if (mNow > mBefore) this.emit('milestone', { meters: mNow * 100 });
    if (!c.alive) this.die(nowMs);
  }

  learnScale(a, b) {
    const dd = b.distanceMm - a.distanceMm;
    if (!(dd > 0)) return;
    const prevX = new Map(a.obstacles.map((o) => [o.id, o.xPx]));
    for (const o of b.obstacles) {
      if (!prevX.has(o.id)) continue;
      const est = (prevX.get(o.id) - o.xPx) / dd;
      if (est > 0 && est < 1) this.pxPerMm = this.pxPerMm ? this.pxPerMm * 0.9 + est * 0.1 : est;
      return;
    }
  }

  die(nowMs) {
    this.phase = 'dead';
    this.deadAt = nowMs;
    this.acc = 0;
    this.controls.releaseAll();
    const r = this.records.record({ distanceMm: this.cur.distanceMm, tick: this.cur.tick, seed: this.seed });
    this.result = { ...r, distanceMm: this.cur.distanceMm };
    this.emit('death', this.result);
  }

  alpha() {
    return this.phase === 'running' ? this.acc / TICK_MS : 1;
  }

  view() {
    const view = interpolate(this.prev, this.cur, this.alpha());
    if (this.phase === 'dead') view.terminalAgeMs = terminalAgeMs(this.lastNow, this.deadAt);
    return view;
  }
}

/**
 * A paid weekly-jackpot run. Same simulation and same fixed 60 Hz loop as practice, played locally at
 * full frame rate with the server-issued course seed. It cannot be paused; the recorded inputs are sent
 * to the server, which replays them with the same engine before any score is signed.
 */
export class PaidSession extends PracticeSession {
  constructor({ engine, controls, onEvent, onFinish }) {
    super({ engine, controls, records: null, onEvent });
    this.onFinish = onFinish;
    this.royal = false;
    this.active = false;
  }

  begin(nowMs, { seed, royal, skinId = 0 }) {
    this.seed = seed;
    this.royal = royal === true;
    this.skinId = skinId;
    this.run = this.engine.createPaidRun(seed, this.royal);
    this.cur = snapshot(this.run, { skinId });
    this.prev = this.cur;
    this.acc = 0;
    this.lastNow = nowMs;
    this.result = null;
    this.masks = [];
    this.controls.releaseAll();
    this.active = true;
    this.phase = 'countdown';
    this.countdownLeft = RESUME_COUNTDOWN_MS;
    this.emit('countdown', {});
  }

  start() {}
  input() { return false; }
  primary() {}
  pause() { return false; }
  togglePause() {}
  resume() { return false; }

  die(nowMs) {
    this.phase = 'dead';
    this.deadAt = nowMs;
    this.acc = 0;
    this.active = false;
    this.controls.releaseAll();
    this.result = { distanceMm: this.cur.distanceMm, tick: this.cur.tick, royalUsed: this.cur.savedAtTick >= 0 };
    this.emit('death', { newBest: false });
    this.onFinish?.({ masks: this.masks.slice(), ...this.result });
  }
}
