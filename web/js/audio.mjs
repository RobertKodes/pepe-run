// Opt-in audio. Nothing is fetched or played until the player turns sound on.
// Music uses the existing menu, world, and terminal tracks. SFX uses cues.wav sliced by cues.json
// ({ "name": [startMs, endMs], ... }).

export const AUDIO_MEDIA = {
  music: '../../media/music/run.ogg',
  neonMusic: '../../media/music/neon-rooftops.ogg',
  observatoryMusic: '../../media/music/ruined-observatory.ogg',
  menuMusic: '../../media/music/menu.ogg',
  gameOverMusic: '../../media/music/game-over.ogg',
  jackpotMusic: '../../media/music/jackpot.ogg',
  sfx: '../../media/sfx/cues.wav',
  cues: '../../media/sfx/cues.json',
};
export const MUSIC_TRACKS = Object.freeze({
  run: 'music',
  'neon-rooftops': 'neonMusic',
  'ruined-observatory': 'observatoryMusic',
  menu: 'menuMusic',
  gameOver: 'gameOverMusic',
  jackpot: 'jackpotMusic',
});

const WORLD_TRACKS = new Map([
  ['lily-marsh', 'run'],
  ['neon-rooftops', 'neon-rooftops'],
  ['ruined-observatory', 'ruined-observatory'],
]);

// Every event the session/runtime/UI can emit. check.mjs asserts each resolves to a cue in cues.json.
export const EVENTS = ['menu', 'start', 'jump', 'duck', 'landing', 'milestone', 'revive', 'death', 'best', 'pause', 'resume', 'countdown', 'click', 'purchase', 'royal', 'jackpot'];
const MAX_CUE_LOAD_DELAY_MS = 400;
export const BEST_AFTER_DEATH_MS = 120; // gap between the death cue ending and the best cue

// Event → candidate cue names, first one present in cues.json wins.
export const CUE_ALIASES = {
  start: ['start', 'go', 'ready'],
  jump: ['jump'],
  duck: ['duck', 'slide'],
  landing: ['landing', 'land'],
  revive: ['revive'],
  menu: ['menu'],
  countdown: ['countdown'],
  click: ['click'],
  purchase: ['purchase', 'unlock'],
  royal: ['royal'],
  jackpot: ['jackpot'],
  milestone: ['milestone', 'score', 'checkpoint', 'point'],
  death: ['death', 'die', 'hit', 'crash', 'gameover', 'game_over'],
  best: ['best', 'record', 'highscore', 'win'],
  pause: ['pause'],
  resume: ['resume', 'unpause'],
};

export function resolveCue(cues, event) {
  if (!cues) return null;
  for (const name of CUE_ALIASES[event] || [event]) {
    const r = cues[name];
    if (Array.isArray(r) && r.length >= 2 && r[1] > r[0] && r[0] >= 0) return { name, startMs: r[0], endMs: r[1] };
  }
  return null;
}

export class GameAudio {
  constructor(base, { reducedMotion = false } = {}) {
    this.base = base;
    this.enabled = false; // opt-in: sound off until the player turns it on
    this.muted = false;
    this.ctx = null;
    this.master = null;
    this.buffer = null;
    this.cues = null;
    this.music = null;
    this.track = null;
    this.scene = 'menu';
    this.worldTrack = 'run';
    this.tracks = new Map();
    this.pendingMusic = new Set();
    this.rewindTracks = new Set();
    this.activeMusic = null;
    this.hidden = false;
    this.cueEpoch = 0;
    this.resuming = null;
    this.sources = new Set();
    this.loading = null;
    this.reducedMotion = reducedMotion;
    this.played = []; // recent cue log (names), for diagnostics/tests
  }

  url(k) { return new URL(AUDIO_MEDIA[k], this.base).href; }

  // Create/resume the AudioContext from a user gesture (browsers refuse earlier). Plays nothing.
  async unlock() {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!this.ctx && AC) {
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted || this.hidden ? 0 : 1;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx && (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted')) {
      this.resuming ??= this.ctx.resume().catch(error => this.reportFailure('resuming effects', error)).finally(() => { this.resuming = null; });
      await this.resuming;
    }
    return this.ctx?.state === 'running';
  }

  // First pointer/key/touch gesture unlocks the context (once). Returns a remover.
  attachGestureUnlock(target = globalThis) {
    const types = ['pointerdown', 'keydown', 'touchend'];
    const off = () => types.forEach((t) => target.removeEventListener(t, h, true));
    const h = () => { off(); this.unlock(); };
    types.forEach((t) => target.addEventListener(t, h, true));
    return off;
  }

  enable() {
    this.enabled = true;
    this.unlock();
    // Request HTML media playback in the opt-in gesture, before any async work.
    this.syncMusic();
    if (!this.loading) this.loading = this.loadSfx();
    return this.loading;
  }

  setTrack(name = 'run') {
    if (!Object.hasOwn(MUSIC_TRACKS, name)) name = 'run';
    if (this.track === name) return;
    this.stopMusic();
    this.track = name;
    this.music = this.tracks.get(name) ?? null;
  }

  syncMusic() {
    if (this.hidden || this.scene === 'paused') { this.stopMusic(); return; }
    this.playMusic(this.scene === 'running' ? this.worldTrack : this.scene);
  }

  // The caller supplies the renderer world ID from authoritative distance.
  updateWorld(worldId) {
    const track = WORLD_TRACKS.get(worldId) ?? 'run';
    if (track === this.worldTrack) return;
    this.worldTrack = track;
    if (this.scene === 'running') this.syncMusic();
  }

  async loadSfx() {
    try {
      const [cuesRes, wavRes] = await Promise.all([fetch(this.url('cues')), fetch(this.url('sfx'))]);
      if (!cuesRes.ok || !wavRes.ok) throw new Error('Cue sheet HTTP ' + cuesRes.status + ', effects HTTP ' + wavRes.status);
      this.cues = await cuesRes.json();
      if (this.ctx) this.buffer = await this.ctx.decodeAudioData(await wavRes.arrayBuffer());
    } catch (error) {
      this.reportFailure('loading effects', error);
      this.loading = null;
    }
  }

  setMuted(m) {
    if (this.muted !== !!m) this.cueEpoch++;
    this.muted = !!m;
    if (this.master) this.master.gain.value = this.muted || this.hidden ? 0 : 1;
    if (this.activeMusic) this.activeMusic.muted = this.muted;
  }

  setHidden(hidden) {
    if (this.hidden === !!hidden) return;
    this.hidden = !!hidden;
    this.cueEpoch++;
    if (this.master) this.master.gain.value = this.muted || this.hidden ? 0 : 1;
    this.syncMusic();
  }

  reportFailure(operation, error) {
    console.error('PEPE RUN audio failed while ' + operation, error);
  }

  disable() {
    this.cueEpoch++;
    this.enabled = false;
    this.stopMusic();
    for (const source of this.sources) source.stop();
    this.sources.clear();
  }

  playMusic(track = this.track ?? 'run') {
    if (!this.enabled || this.hidden) return;
    this.setTrack(track);
    if (!this.music) {
      const music = new Audio();
      music.preload = 'auto';
      music.loop = this.track !== 'gameOver' && this.track !== 'jackpot';
      music.volume = 0.45;
      music.src = this.url(MUSIC_TRACKS[this.track]);
      music.addEventListener('error', () => this.reportFailure('loading ' + music.src, music.error?.message || music.error));
      if (this.track === 'jackpot') music.addEventListener('ended', () => {
        if (this.scene === 'jackpot' && this.music === music && this.enabled) {
          this.scene = 'menu';
          this.syncMusic();
        }
      });
      this.tracks.set(this.track, music);
      this.music = music;
    }
    const music = this.music;
    if (this.rewindTracks.delete(this.track) && music.currentTime > 0) music.currentTime = 0;
    if (this.activeMusic === music) return;
    this.activeMusic = music;
    music.muted = this.muted;
    if (this.pendingMusic.has(music)) return;

    this.pendingMusic.add(music);
    const failed = error => {
      this.pendingMusic.delete(music);
      if (this.activeMusic === music) this.activeMusic = null;
      this.reportFailure('playing ' + music.src, error);
    };
    try {
      Promise.resolve(music.play()).then(() => {
        this.pendingMusic.delete(music);
        if (this.activeMusic !== music) music.pause();
      }, failed);
    } catch (error) { failed(error); }
  }

  stopMusic() {
    const music = this.activeMusic;
    if (!music) return;
    this.activeMusic = null;
    // Silence immediately. Let pending startup settle before pausing so a
    // quick scene, visibility or sound toggle can reuse the same media load.
    music.muted = true;
    if (!this.pendingMusic.has(music)) music.pause();
  }

  /**
   * Play a cue by event name. 'best' is always heard after 'death' (death ends, then best), also when
   * a caller only asks for 'best'; pass { solo: true } for the bare cue. Returns the scheduled cue names.
   */
  cue(event, { solo = false } = {}) {
    if (!this.enabled || !this.ctx || this.muted || this.hidden) return [];
    if (!this.buffer) {
      const epoch = this.cueEpoch, requested = performance.now();
      this.loading?.then(() => {
        if (this.buffer && this.cueEpoch === epoch && performance.now() - requested <= MAX_CUE_LOAD_DELAY_MS) {
          this.cue(event, { solo });
        }
      });
      return [];
    }
    const out = [];
    let when = this.ctx.currentTime;
    const seq = event === 'best' && !solo ? ['death', 'best'] : [event];
    for (const ev of seq) {
      const c = resolveCue(this.cues, ev);
      if (!c) continue;
      const src = this.ctx.createBufferSource();
      src.buffer = this.buffer;
      const gain = this.ctx.createGain();
      gain.gain.value = 0.8;
      src.connect(gain).connect(this.master || this.ctx.destination);
      const dur = (c.endMs - c.startMs) / 1000;
      this.sources.add(src);
      src.onended = () => this.sources.delete(src);
      src.start(when, c.startMs / 1000, dur);
      when += dur + BEST_AFTER_DEATH_MS / 1000;
      out.push(c.name);
      this.played.push(c.name);
      if (this.played.length > 64) this.played.shift();
    }
    return out;
  }

  /** Session/runtime event -> music + cues. death then best; landing/revive/menu hooks; reduced motion never silences audio. */
  onGameEvent(type, detail = {}) {
    if (type === 'start') {
      this.scene = 'running';
      this.worldTrack = 'run';
      this.rewindTracks.add('run');
    } else if (type === 'death') {
      if (this.scene === 'gameOver') return [];
      this.scene = 'gameOver';
      this.rewindTracks.add('gameOver');
    } else if (type === 'pause') this.scene = 'paused';
    else if (type === 'resume') this.scene = 'running';
    else if (type === 'menu') this.scene = 'menu';
    else if (type === 'jackpot' && this.scene === 'menu') {
      this.scene = 'jackpot';
      this.rewindTracks.add('jackpot');
    } else return this.cue(type);
    this.cueEpoch++;
    this.syncMusic();
    if (type === 'death' && detail.newBest) return this.cue('best');
    return this.cue(type);
  }
}

/** Events in the list with no usable cue in cues. Empty = full coverage. */
export function cueCoverage(cues, events = EVENTS) {
  return events.filter((e) => !resolveCue(cues, e));
}
