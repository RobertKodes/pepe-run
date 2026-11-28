// Run from the repository root:  node --test web/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ControlState, bindControls, maskForKey, BTN_JUMP, BTN_DUCK } from '../js/controls.mjs';
import { hudState, formatMeters, formatSpeed, formatTime, metersFromMm } from '../js/hud.mjs';
import { PracticeRecords, STORAGE_KEY, RANK_SIZE } from '../js/storage.mjs';
import { PracticeSession, interpolate, snapshot, TICK_MS, MAX_TICKS_PER_FRAME, RESUME_COUNTDOWN_MS, REPLAY_GRACE_MS } from '../js/session.mjs';
import { characterFrame, worldIndex } from '../js/render.mjs';
import { resolveCue } from '../js/audio.mjs';
import { FrameMeter } from '../js/perf.mjs';
import * as fake from './fake-engine.mjs';

function mem() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

function newSession(engine = fake, opts = {}) {
  const controls = new ControlState();
  const records = new PracticeRecords(mem());
  const events = [];
  let n = 0;
  const session = new PracticeSession({ engine, controls, records, seedFn: () => 1000 + n++, onEvent: (t, d) => events.push([t, d]), ...opts });
  return { session, controls, records, events };
}

// ---------------- controls ----------------
test('key map: Space/ArrowUp/W jump (1), ArrowDown/S duck (2)', () => {
  assert.equal(maskForKey('Space'), BTN_JUMP);
  assert.equal(maskForKey('ArrowUp'), 1);
  assert.equal(maskForKey('KeyW'), 1);
  assert.equal(maskForKey('ArrowDown'), BTN_DUCK);
  assert.equal(maskForKey('KeyS'), 2);
  assert.equal(maskForKey('KeyX'), 0);
});

test('a tap between two ticks still reaches exactly one tick', () => {
  const c = new ControlState();
  c.press('k', 1);
  c.release('k');
  assert.equal(c.consume(), 1);
  assert.equal(c.consume(), 0);
});

test('held duck stays on every tick until released; jump+duck combine', () => {
  const c = new ControlState();
  c.press('d', 2);
  assert.equal(c.consume(), 2);
  assert.equal(c.consume(), 2);
  c.press('j', 1);
  assert.equal(c.consume(), 3);
  c.release('j');
  c.release('d');
  assert.equal(c.consume(), 0);
});

test('key repeat does not re-latch, releaseAll clears everything', () => {
  const c = new ControlState();
  c.press('k', 1);
  c.consume();
  c.press('k', 1); // repeat while held
  assert.equal(c.latched, 0);
  c.releaseAll();
  assert.equal(c.consume(), 0);
});

class FakeEl extends EventTarget {
  constructor() { super(); this.attrs = {}; }
  setAttribute(k, v) { this.attrs[k] = v; }
  setPointerCapture() {}
}
const ev = (type, props) => Object.assign(new Event(type, { cancelable: true }), props);

test('bindControls: keyboard and touch pads drive the mask; start press is not sent as a jump', () => {
  const target = new FakeEl();
  const jumpEl = new FakeEl();
  const duckEl = new FakeEl();
  const c = new ControlState();
  const actions = [];
  let starts = true;
  const off = bindControls({ target, controls: c, jumpEl, duckEl, onAction: (a, b) => { actions.push([a, b]); return a === 'input' ? starts : undefined; } });

  // first press starts the run and is swallowed
  target.dispatchEvent(ev('keydown', { code: 'Space', repeat: false }));
  assert.deepEqual(actions[0], ['input', 1]);
  assert.equal(c.consume(), 0, 'start press must not jump');
  target.dispatchEvent(ev('keydown', { code: 'Space', repeat: true }));
  assert.equal(c.consume(), 0, 'auto-repeat of the start key must not jump');
  target.dispatchEvent(ev('keyup', { code: 'Space' }));

  starts = false;
  const kd = ev('keydown', { code: 'ArrowUp', repeat: false });
  target.dispatchEvent(kd);
  assert.equal(kd.defaultPrevented, true);
  assert.equal(c.consume(), 1);
  target.dispatchEvent(ev('keyup', { code: 'ArrowUp' }));
  assert.equal(c.consume(), 0);

  duckEl.dispatchEvent(ev('pointerdown', { pointerId: 7 }));
  assert.equal(duckEl.attrs['aria-pressed'], 'true');
  assert.equal(c.consume(), 2);
  jumpEl.dispatchEvent(ev('pointerdown', { pointerId: 8 }));
  assert.equal(c.consume(), 3, 'two fingers: duck held + jump');
  duckEl.dispatchEvent(ev('pointercancel', { pointerId: 7 }));
  jumpEl.dispatchEvent(ev('pointerup', { pointerId: 8 }));
  assert.equal(duckEl.attrs['aria-pressed'], 'false');
  assert.equal(c.consume(), 0);

  target.dispatchEvent(ev('keydown', { code: 'KeyP' }));
  target.dispatchEvent(ev('keydown', { code: 'KeyM' }));
  target.dispatchEvent(ev('keydown', { code: 'Enter' }));
  assert.deepEqual(actions.slice(-3).map((a) => a[0]), ['pause', 'mute', 'start']);

  target.dispatchEvent(ev('keydown', { code: 'KeyS', repeat: false }));
  target.dispatchEvent(new Event('blur'));
  assert.equal(c.consume(), 0, 'window blur releases held keys');
  off();
  target.dispatchEvent(ev('keydown', { code: 'KeyW', repeat: false }));
  assert.equal(c.consume(), 0, 'unbind removes listeners');
});

// ---------------- HUD ----------------
test('HUD formats meters, m/s and time', () => {
  assert.equal(metersFromMm(12999), 12);
  assert.equal(formatMeters(1234567), '1,234 m');
  assert.equal(formatSpeed(12345), '12.3 m/s');
  assert.equal(formatSpeed(-5), '0.0 m/s');
  assert.equal(formatTime(60 * 75), '1:15');
});

test('HUD state per phase', () => {
  const run = { tick: 120, distanceMm: 45600, speedMmPerSec: 9100, heightPx: 3, ducking: false, alive: true };
  const ready = hudState({ phase: 'ready', run: null, best: 0 });
  assert.equal(ready.overlay.action, 'Play practice');
  assert.equal(ready.distance, '0 m');
  const running = hudState({ phase: 'running', run, best: 100000 });
  assert.equal(running.overlay, null);
  assert.equal(running.distance, '45 m');
  assert.equal(running.speed, '9.1 m/s');
  assert.equal(running.best, '100 m');
  assert.equal(running.airborne, true);
  const paused = hudState({ phase: 'paused', run });
  assert.equal(paused.overlay.action, 'Resume');
  assert.match(paused.status, /Paused at 45 m/);
  assert.equal(hudState({ phase: 'countdown', run, countdown: 2 }).overlay.title, '2');
  const dead = hudState({ phase: 'dead', run: { ...run, alive: false }, best: 45600, newBest: true, rankOfLast: 1 });
  assert.equal(dead.overlay.title, '45 m');
  assert.equal(dead.overlay.action, 'Run again');
  assert.match(dead.status, /New personal best!.*rank #1/);
  assert.equal(dead.alive, false);
});

// ---------------- records ----------------
test('personal best and top-10 practice ranking persist', () => {
  const store = mem();
  const r = new PracticeRecords(store);
  assert.deepEqual(r.record({ distanceMm: 5000, tick: 10, seed: 1, at: 1 }), { newBest: true, rank: 1 });
  assert.deepEqual(r.record({ distanceMm: 3000, tick: 10, seed: 2, at: 2 }), { newBest: false, rank: 2 });
  assert.deepEqual(r.record({ distanceMm: 5000, tick: 10, seed: 3, at: 3 }), { newBest: false, rank: 2 }, 'tie: earlier run ranks higher');
  for (let i = 0; i < RANK_SIZE; i++) r.record({ distanceMm: 9000 + i, tick: 1, seed: i, at: 10 + i });
  assert.equal(r.ranking.length, RANK_SIZE);
  assert.equal(r.record({ distanceMm: 1, tick: 1, seed: 'x', at: 99 }).rank, 0);
  const again = new PracticeRecords(store);
  assert.equal(again.best, 9000 + RANK_SIZE - 1);
  assert.equal(again.plays, 3 + RANK_SIZE + 1);
  store.setItem(STORAGE_KEY, '{broken');
  assert.equal(new PracticeRecords(store).best, 0, 'corrupt storage resets instead of throwing');
});

// ---------------- session ----------------
test('start calls createRun(seed, royal=false) and runs 60 ticks per second', () => {
  fake.calls.create.length = 0;
  const { session } = newSession();
  session.start(0);
  assert.deepEqual(fake.calls.create[0], { seed: 1000, royal: false });
  let ticks = 0;
  for (let t = 16; t <= 496; t += 16) ticks += session.frame(t);
  assert.equal(ticks, Math.floor(496 / TICK_MS));
  assert.equal(session.cur.tick, ticks);
});

test('fixed step: long stalls are capped, never more than MAX_TICKS_PER_FRAME per frame', () => {
  const { session } = newSession();
  session.start(0);
  assert.equal(session.frame(5000), MAX_TICKS_PER_FRAME);
  assert.ok(session.droppedMs > 4000);
});

test('render interpolation blends height and obstacle x by id', () => {
  const a = snapshot({ tick: 1, distanceMm: 0, speedMmPerSec: 1, heightPx: 0, ducking: false, alive: true, obstacles: [{ id: 1, kind: 'a', xPx: 100, widthPx: 10, bottomPx: 0, heightPx: 10 }] });
  const b = snapshot({ tick: 2, distanceMm: 100, speedMmPerSec: 1, heightPx: 10, ducking: false, alive: true, obstacles: [{ id: 1, kind: 'a', xPx: 90, widthPx: 10, bottomPx: 0, heightPx: 10 }, { id: 2, kind: 'b', xPx: 400, widthPx: 10, bottomPx: 40, heightPx: 10 }] });
  const v = interpolate(a, b, 0.5);
  assert.equal(v.heightPx, 5);
  assert.equal(v.obstacles[0].xPx, 95);
  assert.equal(v.obstacles[1].xPx, 400);
  assert.equal(interpolate(a, { ...b, alive: false }, 0.5).heightPx, 10, 'dead frame is not interpolated');
});

test('buttons reach stepRun: jump then held duck', () => {
  fake.calls.step.length = 0;
  const { session, controls, events } = newSession();
  session.start(0);
  controls.press('j', 1); controls.release('j');
  session.frame(17);
  assert.equal(fake.calls.step[0], 1);
  assert.ok(session.cur.heightPx > 0);
  assert.ok(events.some((e) => e[0] === 'jump'));
  for (let t = 34; t < 34 + 40 * 17; t += 17) session.frame(t); // land
  controls.press('d', 2);
  session.frame(34 + 41 * 17);
  assert.equal(session.cur.ducking, true);
  assert.ok(events.some((e) => e[0] === 'duck'));
});

test('visibility pause freezes the run; resume has a countdown before ticks', () => {
  const { session, controls } = newSession();
  session.start(0);
  session.frame(100);
  const tick = session.cur.tick;
  controls.press('d', 2);
  assert.equal(session.pause('hidden'), true);
  assert.equal(controls.consume(), 0, 'held input dropped on pause');
  assert.equal(session.frame(60000), 0);
  assert.equal(session.cur.tick, tick, 'no ticks while hidden');
  session.resume(60000);
  assert.equal(session.phase, 'countdown');
  assert.equal(session.countdownSeconds, 3);
  session.frame(60000 + RESUME_COUNTDOWN_MS - 10);
  assert.equal(session.cur.tick, tick);
  session.frame(60000 + RESUME_COUNTDOWN_MS + 1);
  assert.equal(session.phase, 'running');
  session.frame(60000 + RESUME_COUNTDOWN_MS + 1 + 17);
  assert.equal(session.cur.tick, tick + 1, 'resume does not fast-forward hidden time');
});

test('death records score + personal best; one-tap replay after grace with a fresh seed', () => {
  const { session, records, events } = newSession();
  session.start(0);
  let t = 0;
  while (session.phase === 'running' && t < 10000) session.frame((t += 16));
  assert.equal(session.phase, 'dead');
  assert.equal(session.cur.alive, false);
  const death = events.find((e) => e[0] === 'death')[1];
  assert.equal(death.newBest, true);
  assert.equal(death.rank, 1);
  assert.equal(records.best, Math.floor(session.cur.distanceMm));
  const h = hudState({ phase: session.phase, run: session.cur, best: records.best, newBest: true, rankOfLast: 1 });
  assert.equal(h.overlay.action, 'Run again');
  assert.equal(session.input(t + 10), false, 'held jump at death does not instantly restart');
  assert.equal(session.input(t + REPLAY_GRACE_MS), true);
  assert.equal(session.phase, 'running');
  assert.equal(session.seed, 1001);
  assert.equal(session.cur.tick, 0);
});

test('engine that mutates state in place still interpolates correctly', () => {
  const mutating = {
    createRun: (seed) => ({ tick: 0, distanceMm: 0, speedMmPerSec: 6000, heightPx: 0, ducking: false, alive: true, obstacles: [{ id: 'o', kind: 'k', xPx: 200, widthPx: 8, bottomPx: 0, heightPx: 8 }] }),
    stepRun: (s) => { s.tick++; s.distanceMm += 100; s.obstacles[0].xPx -= 5; },
  };
  const { session } = newSession(mutating);
  session.start(0);
  session.frame(17);
  session.frame(25);
  assert.ok(session.prev.obstacles[0].xPx !== session.cur.obstacles[0].xPx);
  const v = session.view();
  assert.ok(v.obstacles[0].xPx < session.prev.obstacles[0].xPx && v.obstacles[0].xPx > session.cur.obstacles[0].xPx);
  assert.ok(Math.abs(session.pxPerMm - 0.05) < 1e-9, 'parallax scale learned from obstacle motion');
});

// ---------------- render / audio / perf helpers ----------------
test('character frames: 4 run, 2 duck, rise, fall', () => {
  const f = (o) => characterFrame({ heightPx: 0, ducking: false, vy: 0, tick: 0, speedMmPerSec: 0, ...o });
  const runFrames = new Set(Array.from({ length: 60 }, (_, i) => f({ tick: i })));
  assert.deepEqual([...runFrames].sort(), [0, 1, 2, 3]);
  const duck = new Set(Array.from({ length: 60 }, (_, i) => f({ tick: i, ducking: true })));
  assert.deepEqual([...duck].sort(), [4, 5]);
  assert.equal(f({ heightPx: 10, vy: 1 }), 6);
  assert.equal(f({ heightPx: 10, vy: -1 }), 7);
});

test('worlds evolve every 500 m and wrap', () => {
  assert.equal(worldIndex(0, 4), 0);
  assert.equal(worldIndex(500000, 4), 1);
  assert.equal(worldIndex(2100000, 4), 0);
});

test('cue lookup uses cues.json [startMs,endMs] with aliases', () => {
  const cues = { jump: [0, 120], hit: [200, 600], bad: [5, 1] };
  assert.deepEqual(resolveCue(cues, 'jump'), { name: 'jump', startMs: 0, endMs: 120 });
  assert.equal(resolveCue(cues, 'death').name, 'hit');
  assert.equal(resolveCue({ duck: [5, 1] }, 'duck'), null);
  assert.equal(resolveCue(null, 'jump'), null);
});

test('frame meter reports fps and long frames', () => {
  const m = new FrameMeter(100);
  let t = 0;
  m.sample(t);
  for (let i = 0; i < 99; i++) m.sample((t += i === 50 ? 50 : 1000 / 60), 1);
  const s = m.stats();
  assert.equal(s.frames, 99);
  assert.equal(s.longFrames, 1);
  assert.ok(s.fps > 55 && s.fps < 61);
});

// ---------------- page ----------------
const here = fileURLToPath(new URL('.', import.meta.url));
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('index.html: headline, slogan, Play practice and playfield come first', () => {
  assert.match(html, /<h1>PEPE RUN<\/h1>/);
  assert.match(html, /RUN\. SURVIVE\. WIN\./);
  const iPlay = html.indexOf('>Play practice<');
  const iCanvas = html.indexOf('<canvas id="playfield"');
  const iRank = html.indexOf('id="ranking"');
  assert.ok(iPlay > 0 && iCanvas > 0 && iPlay < iRank && iCanvas < iRank);
  assert.match(html, /<script type="module" src="js\/main.mjs">/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /aria-label="Touch controls"/);
  assert.ok(!/onclick=|onerror=|<script>(?!<)/.test(html), 'no inline handlers');
});

test('main.mjs resolves engine and media relative to the page as ../game and ../media', () => {
  const base = pathToFileURL(here + '../js/main.mjs');
  const main = readFileSync(new URL('../js/main.mjs', import.meta.url), 'utf8');
  assert.match(main, /'\.\.\/\.\.\/game\/engine\.mjs'/);
  assert.equal(new URL('../../game/engine.mjs', base).href, new URL('../../game/engine.mjs', pathToFileURL(here)).href);
  const render = readFileSync(new URL('../js/render.mjs', import.meta.url), 'utf8');
  for (const p of ['media/characters/characters.png', 'media/obstacles/obstacles.png', 'media/backgrounds/backgrounds.png', 'media/logo/logo.png']) assert.ok(render.includes('../../' + p), p);
  const audio = readFileSync(new URL('../js/audio.mjs', import.meta.url), 'utf8');
  for (const p of ['media/music/run.ogg', 'media/sfx/cues.wav', 'media/sfx/cues.json']) assert.ok(audio.includes('../../' + p), p);
});

// ---------------- merged tree ----------------
const realEngine = new URL('../../game/engine.mjs', import.meta.url);
test('merged tree: real game/engine.mjs drives a practice session', { skip: !existsSync(realEngine) && 'game/engine.mjs not in this checkout' }, async () => {
  const engine = await import(realEngine.href);
  const { session, controls } = newSession(engine);
  session.start(0);
  const s0 = session.cur;
  for (const k of ['tick', 'distanceMm', 'speedMmPerSec', 'heightPx', 'ducking', 'alive', 'obstacles']) assert.ok(k in s0, 'state.' + k);
  let t = 0;
  controls.press('j', 1); controls.release('j');
  while (session.phase === 'running' && t < 120000) session.frame((t += 1000 / 60));
  assert.ok(session.cur.tick > 0);
  for (const o of session.cur.obstacles) for (const k of ['id', 'kind', 'xPx', 'widthPx', 'bottomPx', 'heightPx']) assert.ok(k in o, 'obstacle.' + k);
});
