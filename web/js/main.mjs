// PEPE RUN browser entry point (loaded by web/index.html).
//
// One stage, two owners:
//  - free practice: PracticeSession, local records, optional global practice ranking;
//  - jackpot run:   PaidSession, the same engine at the same 60 Hz with the server-issued course seed.
// Both run locally at full frame rate. A jackpot score only counts after the server has replayed the
// recorded inputs with the same engine (see server/arcade.mjs).
import { ControlState, bindControls } from './controls.mjs';
import { formatMeters, formatSpeed } from './hud.mjs';
import { PracticeRecords } from './storage.mjs';
import { PracticeSession, PaidSession } from './session.mjs';
import { Renderer, loadSprites, worldIdAt } from './render.mjs';
import { GameAudio } from './audio.mjs';
import { FrameMeter } from './perf.mjs';
import { mountArcade } from './arcade/app.mjs';

export const ENGINE_URL = new URL('../../game/engine.mjs', import.meta.url).href;

export async function boot(env = {}) {
  const doc = env.doc || globalThis.document;
  const win = env.win || globalThis.window;
  const raf = env.raf || ((f) => globalThis.requestAnimationFrame(f));
  const mono = env.now || (() => globalThis.performance.now());
  const $ = (id) => doc.getElementById(id);
  const el = {
    stage: $('stage'), canvas: $('playfield'), overlay: $('overlay'), ovTitle: $('ov-title'), ovBody: $('ov-body'),
    primary: $('primary'), secondary: $('secondary'), pause: $('pause'), jump: $('btn-jump'), duck: $('btn-duck'), sound: $('sound'),
    distance: $('hud-distance'), speed: $('hud-speed'), best: $('hud-best'), lives: $('hud-lives'), mode: $('hud-mode'),
    status: $('status'), error: $('engine-error'), perf: $('perf'),
  };

  let engine = env.engine;
  try {
    if (!engine) engine = await import(ENGINE_URL);
    if (typeof engine.createRun !== 'function' || typeof engine.stepRun !== 'function') throw new Error('engine exports missing');
  } catch (err) {
    el.error.hidden = false;
    el.error.textContent = 'The game could not load. Reload the page. (' + err.message + ')';
    return null;
  }

  const controls = new ControlState();
  const records = env.records || new PracticeRecords();
  const audio = env.audio || new GameAudio(import.meta.url);
  const meter = new FrameMeter();
  const showPerf = new URLSearchParams(win.location?.search || '').has('perf');
  el.perf.hidden = !showPerf;

  let mode = 'practice';          // 'practice' | 'paid'
  let message = null;             // overlay set by the arcade layer: { title, body, primary, secondary, busy }
  let paidDone = null;            // resolver of the current paid run
  let practiceSkin = 0;
  let arcade = null;
  let hudKey = '';

  const sprites = await (env.loadSprites || loadSprites)(import.meta.url);
  const renderer = new (env.Renderer || Renderer)(el.canvas, sprites);
  const backgrounds = sprites?.meta?.backgrounds || null;

  const onEvent = (owner) => (type, d) => {
    if (owner !== mode) return;
    if (type === 'start') meter.reset();
    if (type === 'death' && owner === 'practice') arcade?.onPracticeDeath({ seed: practice.seed, masks: practice.masks.slice(), distanceMm: practice.cur.distanceMm, tick: practice.cur.tick, ...d });
    if (type === 'death' && globalThis.navigator?.vibrate) try { globalThis.navigator.vibrate(60); } catch { /* ignore */ }
    audio.onGameEvent(type, type === 'death' ? { newBest: !!d.newBest } : d);
    hudKey = '';
  };
  const practice = new PracticeSession({ engine, controls, records, seedFn: env.seedFn, onEvent: onEvent('practice') });
  const paid = new PaidSession({
    engine, controls, onEvent: onEvent('paid'),
    onFinish(result) { const done = paidDone; paidDone = null; done?.(result); },
  });
  const active = () => (mode === 'paid' ? paid : practice);

  // ---------------------------------------------------------------- overlay + HUD
  function overlayFor() {
    if (message) return message;
    if (mode === 'paid') {
      if (paid.phase === 'countdown') return { title: String(Math.max(1, paid.countdownSeconds)), body: 'Jackpot run. No pauses. Good luck.' };
      return null;
    }
    const best = records.best;
    switch (practice.phase) {
      case 'ready': return { title: 'PEPE RUN', body: 'Jump the ground obstacles, duck under the flying ones.', primary: 'Play free', hint: true };
      case 'paused': return { title: 'PAUSED', body: 'Practice is frozen.', primary: 'Resume' };
      case 'countdown': return { title: String(Math.max(1, practice.countdownSeconds)), body: 'Get ready' };
      case 'dead': {
        const r = practice.result || {};
        return { title: formatMeters(r.distanceMm ?? 0), body: (r.newBest ? 'New personal best!' : 'Personal best ' + formatMeters(best) + '.') + (arcade?.practiceNote() || ''),
          primary: 'Run again', secondary: arcade?.paidLabel() || null };
      }
      default: return null;
    }
  }
  function updateHud() {
    const s = active();
    const cur = s.cur;
    const ov = overlayFor();
    const lives = mode === 'paid' && cur ? (cur.royal ? (cur.livesLeft > 0 ? 'ROYAL +1 LIFE' : 'ROYAL life used') : '') : '';
    const key = [mode, s.phase, cur ? Math.floor(cur.distanceMm / 1000) : 0, cur ? Math.round(cur.speedMmPerSec / 100) : 0, records.best, lives,
      ov && ov.title, ov && ov.body, ov && ov.primary, ov && ov.secondary, ov && ov.busy].join('|');
    if (key === hudKey) return;
    hudKey = key;
    el.distance.textContent = formatMeters(cur ? cur.distanceMm : 0);
    el.speed.textContent = formatSpeed(cur ? cur.speedMmPerSec : 0);
    el.best.textContent = formatMeters(records.best);
    el.lives.textContent = lives;
    el.lives.hidden = !lives;
    el.mode.textContent = mode === 'paid' ? 'JACKPOT RUN' : 'FREE PRACTICE';
    el.stage.dataset.owner = mode;
    el.stage.dataset.phase = s.phase;
    el.pause.hidden = !(mode === 'practice' && practice.phase === 'running');
    el.overlay.hidden = !ov;
    if (ov) {
      el.ovTitle.textContent = ov.title || '';
      el.ovBody.textContent = ov.body || '';
      el.primary.hidden = !ov.primary;
      el.primary.textContent = ov.primary || '';
      el.primary.disabled = !!ov.busy;
      el.secondary.hidden = !ov.secondary;
      el.secondary.textContent = ov.secondary || '';
      el.overlay.dataset.busy = String(!!ov.busy);
      el.overlay.dataset.hint = String(!!ov.hint);
    }
    el.status.textContent = ov ? [ov.title, ov.body].filter(Boolean).join('. ') : '';
  }

  // ---------------------------------------------------------------- input
  const press = (action, nowMs) => {
    if (message) return true; // result and progress overlays are answered with their buttons, never by a game key
    if (mode === 'paid') return false; // every press is game input during a jackpot run
    if (action === 'input') return practice.input(nowMs);
    if (action === 'start') return practice.primary(nowMs);
    if (action === 'pause') return practice.togglePause(nowMs);
    return undefined;
  };
  const unbind = bindControls({
    target: win, controls, jumpEl: el.jump, duckEl: el.duck,
    isTyping: (e) => e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName),
    onGesture: () => { if (audio.enabled) audio.unlock(); },
    onOrientation() { controls.releaseAll(); },
    onAction(action, bit) {
      if (action === 'mute') return void toggleSound();
      if (doc.querySelector('dialog[open]')) return true;
      return press(action, mono(), bit);
    },
  });
  el.primary.addEventListener('click', () => {
    if (message) return void (!message.busy && message.onPrimary?.());
    if (mode === 'practice') practice.primary(mono());
  });
  el.secondary.addEventListener('click', () => {
    if (message) return void message.onSecondary?.();
    arcade?.playPaid();
  });
  el.pause.addEventListener('click', () => { if (mode === 'practice') practice.pause('user'); });
  el.canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    if (message) return;
    if (mode === 'practice' && practice.input(mono())) return;
    controls.press('canvas:' + e.pointerId, 1);
    controls.release('canvas:' + e.pointerId);
  });

  function toggleSound() {
    if (audio.enabled) audio.disable();
    else audio.enable()?.catch?.(() => {});
    el.sound.setAttribute('aria-pressed', String(audio.enabled));
    el.sound.textContent = audio.enabled ? 'Sound on' : 'Sound off';
  }
  el.sound.addEventListener('click', toggleSound);

  function visibility(hidden) {
    audio.setHidden?.(hidden);
    if (hidden && mode === 'practice') practice.pause('hidden');
    // A jackpot run keeps its real-time clock while the tab is hidden: the frame loop simply resumes.
  }
  doc.addEventListener('visibilitychange', () => visibility(!!doc.hidden));
  win.addEventListener('blur', () => { if (mode === 'practice') practice.pause('blur'); controls.releaseAll(); });

  const RO = env.ResizeObserver === undefined ? globalThis.ResizeObserver : env.ResizeObserver;
  if (RO) new RO(() => renderer.resize()).observe(el.canvas);
  renderer.resize();

  // ---------------------------------------------------------------- loop
  let running = true;
  function frame(t) {
    if (!running) return;
    const s = active();
    const ticks = s.frame(t);
    if (mode === 'practice') paid.lastNow = t; else practice.lastNow = t;
    const view = s.cur ? s.view() : null;
    if (view && mode === 'practice') view.skinId = practiceSkin;
    if (view && audio.enabled && backgrounds) { const w = worldIdAt(backgrounds, view.distanceMm); if (w != null) try { audio.updateWorld(w); } catch { /* audio is optional */ } }
    renderer.draw(view, { phase: s.phase });
    updateHud();
    if (s.phase === 'running') meter.sample(t, ticks); else meter.last = null;
    if (showPerf && (s.cur ? s.cur.tick : 0) % 30 === 0) {
      const st = meter.stats();
      el.perf.textContent = `fps ${st.fps}  avg ${st.avgMs}ms  p95 ${st.p95Ms}ms  long ${st.longFrames}/${st.frames}`;
    }
    raf(frame);
  }

  /** Interface the arcade layer (wallet, shop, jackpot flow) drives the stage through. */
  const game = Object.freeze({
    records,
    get mode() { return mode; },
    get busy() { return mode === 'paid' || !!message; },
    /** Show or clear a blocking overlay: { title, body, primary, secondary, onPrimary, onSecondary, busy }. */
    setMessage(m) { message = m; hudKey = ''; },
    setPracticeSkin(id) { practiceSkin = Number.isInteger(id) ? id : 0; hudKey = ''; },
    cue(name) { try { audio.onGameEvent(name, {}); } catch { /* audio is optional */ } },
    /** Play one jackpot run with the server seed. Resolves with { masks, distanceMm, tick, royalUsed } at death. */
    startPaid({ seed, royal, skinId }) {
      return new Promise((resolve) => {
        try { practice.pause('paid'); } catch { /* not running */ }
        if (practice.phase !== 'ready') { practice.phase = 'ready'; practice.cur = null; practice.prev = null; practice.result = null; }
        message = null;
        mode = 'paid';
        paidDone = (result) => resolve(result);
        paid.begin(mono(), { seed, royal, skinId });
        el.stage.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        hudKey = '';
      });
    },
    /** Return the stage to practice after a jackpot run. */
    endPaid() { mode = 'practice'; paid.cur = null; paid.prev = null; paid.phase = 'ready'; controls.releaseAll(); audio.onGameEvent('menu', {}); hudKey = ''; },
  });

  updateHud();
  audio.onGameEvent('menu', {});
  try { arcade = mountArcade({ doc, win, game, sprites, storage: env.storage, fetch: env.fetch, services: env.services }); }
  catch (err) { console.error('arcade panels failed', err); }
  raf(frame);

  globalThis.peperunPerf = { stats: () => meter.stats(), reset: () => meter.reset() };
  return { practice, paid, controls, game, arcade, audio, renderer, records, stop() { running = false; unbind(); arcade?.close(); } };
}

if (globalThis.document && !globalThis.__PEPERUN_NO_AUTOBOOT__) boot();
