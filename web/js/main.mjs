// PEPE RUN browser entry point (loaded by web/index.html).
// Engine: ../game/engine.mjs relative to the page (../../game/engine.mjs from this module).
//
// One stage, one owner (app/ui.mjs createPlayController):
//  - free practice: PracticeSession simulates locally, local records only;
//  - paid run: the server runtime is authoritative; keyboard and trusted touch edges go to createPaidRunClient and
//    only whitelisted server snapshots are drawn through RuntimeViewFeed. Practice never ticks or scores meanwhile.
// boot(env) takes injectable browser objects so web/tests/session/check.mjs drives this exact controller.

import { ControlState, bindControls } from './controls.mjs';
import { hudState, formatMeters, formatSpeed, formatTime } from './hud.mjs';
import { PracticeRecords, PracticeAchievements } from './storage.mjs';
import { mountApp, createPlayController } from './app/ui.mjs';
import { practiceTerminal } from '../../shared/achievements/index.mjs';
import { PracticeSession, RuntimeViewFeed } from './session.mjs';
import { Renderer, loadSprites, worldIdAt } from './render.mjs';
import { GameAudio } from './audio.mjs';
import { FrameMeter } from './perf.mjs';

export const ENGINE_URL = new URL('../../game/engine.mjs', import.meta.url).href;

const PAID_OVERLAY = Object.freeze({
  starting: ['PAID RUN', 'Starting on the server…'],
  reconnecting: ['RECONNECTING', 'Connection lost. The server run continues; this is not a pause.'],
  'auth-required': ['SIGN IN', 'Renew sign-in with the same wallet to keep controlling this run.'],
  terminal: ['RUN OVER', 'Server result pending verification.'],
  invalidated: ['WALLET CHANGED', 'This page no longer controls the paid run.'],
  failed: ['NOT STARTED', 'The paid run could not start.'],
});

export async function boot(env = {}) {
  const doc = env.doc || globalThis.document;
  const win = env.win || globalThis.window;
  const raf = env.raf || ((f) => globalThis.requestAnimationFrame(f));
  const mono = env.now || (() => globalThis.performance.now());
  const $ = (id) => doc.getElementById(id);
  const el = {
    stage: $('stage'), canvas: $('playfield'), overlay: $('overlay'), ovTitle: $('ov-title'), ovBody: $('ov-body'),
    primary: $('primary'), pause: $('pause'), jump: $('btn-jump'), duck: $('btn-duck'), sound: $('sound'),
    distance: $('hud-distance'), speed: $('hud-speed'), time: $('hud-time'), best: $('hud-best'),
    status: $('status'), error: $('engine-error'), ranking: $('ranking'), rankEmpty: $('rank-empty'),
    plays: $('plays'), reset: $('reset'), seed: $('seed-label'), perf: $('perf'),
  };
  for (const img of doc.querySelectorAll('img.logo') || []) img.addEventListener('error', () => { img.hidden = true; });

  let engine = env.engine;
  try {
    if (!engine) engine = await import(ENGINE_URL);
    if (typeof engine.createRun !== 'function' || typeof engine.stepRun !== 'function') throw new Error('engine exports missing');
  } catch (err) {
    el.error.hidden = false;
    el.error.textContent = 'Game engine could not load (' + ENGINE_URL + '): ' + err.message;
    el.primary.disabled = true;
    return null;
  }

  const controls = new ControlState();
  const records = env.records || new PracticeRecords();
  const achievements = env.achievements || new PracticeAchievements();
  let app = null;
  const audio = env.audio || new GameAudio(import.meta.url);
  const meter = new FrameMeter();
  const showPerf = new URLSearchParams(win.location?.search || '').has('perf');
  el.perf.hidden = !showPerf;
  let lastHudKey = '';

  const session = new PracticeSession({
    engine, controls, records, seedFn: env.seedFn,
    onEvent(type, d) {
      if (type === 'start') { el.seed.textContent = 'Seed: ' + d.seed; meter.reset(); }
      if (type === 'death') {
        renderRanking(d.rank);
        try { const fresh = achievements.record(practiceTerminal(session.run, 'death')); if (fresh.length) el.status.textContent = 'Achievement unlocked: ' + fresh.join(', '); } catch { /* not terminal */ }
        app?.refresh();
        if (env.vibrate !== false && globalThis.navigator?.vibrate) try { globalThis.navigator.vibrate(60); } catch { /* ignore */ }
      }
      // scene events drive music and cues (web/tests/render/README.md)
      audio.onGameEvent(type, type === 'death' ? { newBest: !!d.newBest } : d);
      lastHudKey = '';
    },
  });
  const sprites = await (env.loadSprites || loadSprites)(import.meta.url);
  const renderer = new (env.Renderer || Renderer)(el.canvas, sprites);
  const backgrounds = sprites?.meta?.backgrounds || null;
  const worldOf = (mm) => (backgrounds ? worldIdAt(backgrounds, mm) : null);

  const play = createPlayController({
    practice: session, controls, audio, worldOf, Feed: RuntimeViewFeed, mono, wall: env.wall || (() => Date.now()),
    setTimer: env.setTimer || globalThis.setTimeout.bind(globalThis), clearTimer: env.clearTimer || globalThis.clearTimeout.bind(globalThis),
    ...(env.play || {}),
    onChange: () => { lastHudKey = ''; app?.renderPaid(); },
  });

  // ---- HUD (only touches the DOM when something visible changed) ----
  function updateHud() {
    if (play.mode === 'paid') return updatePaidHud();
    const s = hudState({
      phase: session.phase, run: session.cur, best: records.best, countdown: session.countdownSeconds,
      rankOfLast: session.result ? session.result.rank : 0, newBest: session.result ? session.result.newBest : false,
    });
    const key = ['practice', s.phase, s.distance, s.speed, s.time, s.best, s.overlay && s.overlay.title].join('|');
    if (key === lastHudKey) return;
    lastHudKey = key;
    el.distance.textContent = s.distance;
    el.speed.textContent = s.speed;
    el.time.textContent = s.time;
    el.best.textContent = s.best;
    el.stage.dataset.phase = s.phase;
    el.stage.dataset.owner = 'practice';
    el.stage.dataset.ducking = String(s.ducking);
    el.overlay.hidden = !s.overlay;
    if (s.overlay) {
      el.ovTitle.textContent = s.overlay.title;
      el.ovBody.textContent = s.overlay.body;
      el.primary.hidden = !s.overlay.action;
      if (s.overlay.action) el.primary.textContent = s.overlay.action;
    }
    if (s.status && el.status.textContent !== s.status) el.status.textContent = s.status;
    if (s.phase === 'dead' || s.phase === 'ready' || s.phase === 'paused') {
      if (doc.activeElement === doc.body || doc.activeElement === el.pause) el.primary.focus({ preventScroll: true });
    }
  }
  // Paid HUD: every figure comes from the last accepted server snapshot; nothing is extrapolated.
  function updatePaidHud() {
    const d = play.describe();
    const key = ['paid', d.phase, d.tick, d.distanceMm, d.livesLeft, d.message, d.result && d.result.state].join('|');
    if (key === lastHudKey) return;
    lastHudKey = key;
    const has = d.distanceMm !== null;
    // A terminal result may arrive after the last live snapshot. Display its
    // authoritative distance instead of leaving the HUD one poll behind.
    const finalMeters = d.phase === 'terminal' ? d.result?.distanceM : null;
    el.distance.textContent = finalMeters != null ? formatMeters(finalMeters * 1000) : has ? formatMeters(d.distanceMm) : '—';
    el.speed.textContent = has ? formatSpeed(d.speedMmPerSec) : '—';
    el.time.textContent = d.tick === null ? '—' : formatTime(d.tick);
    el.best.textContent = '—'; // practice best is not a paid figure
    el.stage.dataset.phase = d.phase === 'terminal' ? 'dead' : d.phase;
    el.stage.dataset.owner = 'paid';
    const ov = PAID_OVERLAY[d.phase];
    el.overlay.hidden = !ov;
    if (ov) {
      el.ovTitle.textContent = ov[0];
      el.ovBody.textContent = d.result ? d.result.text : ov[1];
      const canExit = d.phase === 'terminal' || d.phase === 'invalidated' || d.phase === 'failed';
      el.primary.hidden = !canExit;
      if (canExit) el.primary.textContent = 'Back to practice';
    }
    const status = 'Paid run (server authoritative): ' + (d.message || d.phase);
    if (el.status.textContent !== status) el.status.textContent = status;
  }

  function renderRanking(latestRank = 0) {
    const runs = records.ranking;
    el.ranking.replaceChildren(...runs.map((r, i) => {
      const li = doc.createElement('li');
      li.textContent = formatMeters(r.distanceMm) + ' · ' + formatTime(r.tick) + ' · ' + new Date(r.at).toLocaleDateString();
      if (i + 1 === latestRank) { li.className = 'latest'; li.setAttribute('aria-current', 'true'); }
      return li;
    }));
    el.rankEmpty.hidden = runs.length > 0;
    el.plays.textContent = String(records.plays);
  }

  // ---- input: every source goes through the play controller ----
  const unbind = bindControls({
    target: win, controls: play.controls, jumpEl: el.jump, duckEl: el.duck,
    isTyping: (e) => e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName),
    onGesture: () => { if (audio.enabled) audio.unlock(); },
    onOrientation() {
      // Rotation can discard a pointer without delivering its up/cancel. Use
      // the owner's lifecycle release path, including pending reconnect ends.
      // Keep audio untouched: orientation alone is not document suspension.
      controls.releaseAll();
      play.visibility(true);
      if (!doc.hidden) play.visibility(false);
    },
    onAction(action, bit) {
      if (action === 'mute') return void toggleSound();
      return play.onAction(action, mono(), bit);
    },
  });
  el.primary.addEventListener('click', () => play.primary(mono()));
  el.pause.addEventListener('click', () => play.pauseButton());
  // tapping the playfield jumps: practice starts/replays; paid sends a trusted jump edge and releases on lift
  el.canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    if (play.mode === 'practice') {
      if (session.input(mono())) return;
      play.controls.press('canvas:' + e.pointerId, 1);
      play.controls.release('canvas:' + e.pointerId);
      return;
    }
    if (play.controls.press('canvas:' + e.pointerId, 1, e) === false) return;
    try { el.canvas.setPointerCapture(e.pointerId); } catch { /* pointer already inactive */ }
  });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) el.canvas.addEventListener(t, (e) => { if (play.mode === 'paid') play.controls.release('canvas:' + e.pointerId, e); });
  el.reset.addEventListener('click', () => {
    if (win.confirm('Delete your local practice best and ranking?')) { records.reset(); achievements.reset(); app?.refresh(); session.result = null; renderRanking(); lastHudKey = ''; }
  });

  // Sound: enable()/disable() directly in the activation handler (playback request stays in the gesture)
  function toggleSound() {
    if (audio.enabled) audio.disable();
    else audio.enable()?.catch?.(() => {});
    el.sound.setAttribute('aria-pressed', String(audio.enabled));
    el.sound.textContent = 'Sound: ' + (audio.enabled ? 'on' : 'off');
  }
  el.sound.addEventListener('click', toggleSound);

  // ---- tab suspension: practice pauses fairly; a paid run is never paused (server clock) ----
  function visibility(hidden) {
    audio.setHidden?.(hidden);
    play.visibility(hidden);
  }
  doc.addEventListener('visibilitychange', (e) => { if (e.isTrusted) visibility(!!doc.hidden); });
  win.addEventListener('pagehide', (e) => { if (e.isTrusted) visibility(true); });
  win.addEventListener('pageshow', (e) => { if (e.isTrusted) visibility(!!doc.hidden); });
  win.addEventListener('blur', (e) => { if (e.isTrusted && play.mode === 'practice') session.pause('blur'); });

  // ---- resize ----
  const RO = env.ResizeObserver === undefined ? globalThis.ResizeObserver : env.ResizeObserver;
  if (RO) new RO(() => renderer.resize()).observe(el.canvas);
  renderer.resize();

  // ---- loop ----
  let running = true;
  function frame(t) {
    if (!running) return;
    const out = play.frame(t);
    renderer.draw(out.view, { phase: out.phase, owner: out.owner, pxPerMm: session.pxPerMm });
    updateHud();
    if (out.owner === 'practice' && session.phase === 'running') meter.sample(t, out.ticks); else meter.last = null;
    if (showPerf && (session.cur ? session.cur.tick : 0) % 30 === 0) {
      const s = meter.stats();
      el.perf.textContent = `fps ${s.fps}  avg ${s.avgMs}ms  p95 ${s.p95Ms}ms\nlong ${s.longFrames}/${s.frames}  tpf ${s.ticksPerFrame}  dropped ${Math.round(session.droppedMs)}ms`;
    }
    raf(frame);
  }
  renderRanking();
  updateHud();
  audio.onGameEvent('menu', {});
  try {
    app = mountApp({ doc, win, fetch: env.fetch || globalThis.fetch, nav: env.nav || globalThis.navigator, records, achievements, session, play,
      now: env.wall || (() => Date.now()), WebSocket: env.WebSocket || win.WebSocket, services: env.services || {} });
  } catch (err) { console.error('site panels failed', err); }
  raf(frame);

  globalThis.peperunPerf = {
    stats: () => ({ ...meter.stats(), droppedMs: Math.round(session.droppedMs) }),
    reset: () => { meter.reset(); session.droppedMs = 0; },
  };
  globalThis.peperunPractice = { session, records };
  return { session, controls, play, app, audio, renderer, records, stop() { running = false; unbind(); app?.close(); } };
}

if (globalThis.document && !globalThis.__PEPERUN_NO_AUTOBOOT__) boot();
