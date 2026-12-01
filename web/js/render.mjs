// Canvas renderer for PEPE RUN (practice and paid-runtime snapshots). Pixel art, no smoothing, DPR-aware.
// Physics stays authoritative: this module only draws engine snapshots; it never feeds anything back.
//
// Logical space (all drawing happens in these pixels, then one uniform scale + letterbox):
//   LOGICAL_W x LOGICAL_H = (RUNNER_FRONT_X + 800) x 208. The player's leading edge is at RUNNER_FRONT_X,
//   so exactly VIEW_AHEAD_PX = 800 engine pixels of course are visible ahead on EVERY aspect ratio.
//   Portrait/narrow/wide windows are letterboxed (black bars), never cropped or widened.
// Engine obstacle xPx is the obstacle's left edge relative to the player's LEADING edge (1 px = 20 mm);
// bottomPx/heightPx are measured up from the ground line.

export const MM_PER_PX = 20;
export const VIEW_AHEAD_PX = 800;
export const RUNNER_FRONT_X = 112; // player's leading edge in logical px
export const LOGICAL_W = RUNNER_FRONT_X + VIEW_AHEAD_PX; // 912
export const LOGICAL_H = 208;
export const VIEW_W = LOGICAL_W;
export const VIEW_H = LOGICAL_H;
export const GROUND_Y = 184; // ground line (bg horizonY 104 + 80); ground strip 24 px fills to LOGICAL_H
export const PLAYER_WIDTH_PX = 32; // engine collision box: x in [-32, 0) from the leading edge
export const CELL = 64;
export const BG_W = 320;
export const BG_H = 128;
export const BASE_SPEED_MM_S = 7000;
export const TICK_MS = 1000 / 60;
export const WORLD_EVERY_M = 500; // legacy helper only (worldIndex); real worlds come from metadata

export const COLORS = { black: '#050805', green: '#39ff14', dim: '#0f3d0a', gold: '#ffd23f', red: '#ff3355' };

export const MEDIA = {
  characters: '../../media/characters/characters.png',
  effects: '../../media/characters/character-effects.png',
  obstacles: '../../media/obstacles/obstacles-atlas.png',
  backgrounds: '../../media/backgrounds/backgrounds.png',
  logo: '../../media/logo/logo.png',
};
// Legacy v1 sheet (superseded by the engine-matched atlas above; kept for older tooling/tests).
export const LEGACY_OBSTACLE_SHEET = '../../media/obstacles/obstacles.png';
export const MEDIA_META = {
  characters: '../../media/characters/characters.json',
  obstacles: '../../media/obstacles/obstacles.json',
  backgrounds: '../../media/backgrounds/backgrounds.json',
};

export function loadImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null); // renderer falls back to vector pixel blocks
    img.src = url;
  });
}

async function loadJson(url) {
  try { const r = await fetch(url); return r.ok ? await r.json() : null; } catch { return null; }
}

/** { characters, effects, obstacles, backgrounds, logo, meta: { characters, obstacles, backgrounds } } */
export async function loadSprites(base) {
  const abs = (rel) => new URL(rel, base).href;
  const [imgs, metas] = await Promise.all([
    Promise.all(Object.entries(MEDIA).map(async ([k, rel]) => [k, await loadImage(abs(rel))])),
    Promise.all(Object.entries(MEDIA_META).map(async ([k, rel]) => [k, await loadJson(abs(rel))])),
  ]);
  return { ...Object.fromEntries(imgs), meta: Object.fromEntries(metas) };
}

export function prefersReducedMotion() {
  try { return !!globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

// ---------------------------------------------------------------- viewport

/**
 * Uniform scale + centred letterbox of the fixed logical view into a canvas of (canvasW x canvasH)
 * device pixels. Integer scale when >= 1 for crisp pixels. Never changes what is visible: the visible
 * logical rectangle is always LOGICAL_W x LOGICAL_H, i.e. 800 px of look-ahead.
 */
export function computeViewport(canvasW, canvasH) {
  const w = Math.max(1, canvasW), h = Math.max(1, canvasH);
  const raw = Math.min(w / LOGICAL_W, h / LOGICAL_H);
  const scale = raw; // fill the stage; the backing store is device-pixel sized, so art stays sharp
  const px = Math.round(LOGICAL_W * scale), py = Math.round(LOGICAL_H * scale);
  const offX = Math.floor((w - px) / 2), offY = Math.floor((h - py) / 2);
  return { scale, offX, offY, pxW: px, pxH: py, logicalW: LOGICAL_W, logicalH: LOGICAL_H, aheadPx: VIEW_AHEAD_PX };
}

// ---------------------------------------------------------------- worlds

/** Legacy 500 m rotation helper (kept for compatibility; the renderer uses worldAt). */
export function worldIndex(distanceMm, rows) {
  if (!rows) return 0;
  return Math.floor(distanceMm / 1000 / WORLD_EVERY_M) % rows;
}

/** World with the greatest startDistanceMeters <= distance; below 0 / non-finite selects the first. Final world retained. */
export function worldAt(backgrounds, distanceMm) {
  const worlds = backgrounds && backgrounds.worlds;
  if (!worlds || !worlds.length) return null;
  const m = Number.isFinite(distanceMm) ? distanceMm / 1000 : 0;
  let pick = worlds[0];
  for (const w of worlds) if (w.startDistanceMeters <= m && w.startDistanceMeters >= pick.startDistanceMeters) pick = w;
  return pick;
}

export function worldIdAt(backgrounds, distanceMm) {
  const w = worldAt(backgrounds, distanceMm);
  return w ? w.id : null;
}

/** Ground tiles (period 320 px = 6.4 m) visible for a camera at scrollPx: [{ x, rect, kind }]. */
export function groundTiles(backgrounds, scrollPx, width = LOGICAL_W) {
  const out = [];
  if (!backgrounds) return out;
  const period = backgrounds.groundStrip?.periodPx || BG_W;
  const mPerTile = (period * MM_PER_PX) / 1000;
  const first = Math.floor(scrollPx / period);
  const transitions = backgrounds.transitions || [];
  const worlds = [...backgrounds.worlds].sort((x, y) => x.startDistanceMeters - y.startDistanceMeters);
  const thr = (w) => Math.ceil(w.startDistanceMeters / mPerTile - 1e-9);
  for (let k = first; k * period - scrollPx < width; k++) {
    let world = worlds[0], rect = null, kind = 'world';
    for (const w of worlds) if (thr(w) <= k) world = w;
    if (world !== worlds[0] && thr(world) === k) {
      const t = transitions.find((tr) => tr.to === world.id);
      if (t) { rect = t.ground; kind = 'transition'; }
    }
    out.push({ x: Math.round(k * period - scrollPx), rect: rect || world.ground, kind, tile: k, world: world.id });
  }
  return out;
}

/** Parallax layer draws for one world: [{ id, ratio, rect, x0 }]; each wraps every 320 px independently. */
export function layerOffsets(backgrounds, world, scrollPx) {
  const ratios = backgrounds.scrollRatios || { far: 0.12, mid: 0.38, near: 0.72 };
  return (backgrounds.layerOrder || ['far', 'mid', 'near']).map((id) => {
    const rect = world.cells[id];
    const period = rect.width;
    const off = (((scrollPx * ratios[id]) % period) + period) % period;
    return { id, ratio: ratios[id], rect, offset: off };
  });
}

// ---------------------------------------------------------------- character

// Legacy: pick a character frame: 0-3 run, 4-5 duck, 6 rise, 7 fall.
export function characterFrame({ heightPx, ducking, vy, tick, speedMmPerSec }) {
  if (heightPx > 0) return vy > 0 ? 6 : 7;
  const rate = Math.max(3, Math.round(9 - (speedMmPerSec || 0) / 2500));
  if (ducking) return 4 + (Math.floor(tick / rate) % 2);
  return Math.floor(tick / rate) % 4;
}

const FALLBACK_ANIMS = {
  run: { columns: [0, 1, 2, 3], frameMs: [90, 90, 90, 90] },
  duck: { columns: [4, 5], frameMs: [110, 110] },
  jumpRise: { columns: [6], frameMs: [0] },
  jumpFall: { columns: [7], frameMs: [0] },
};

export function newPoseState() { return { tick: null, kind: 'run', idx: 0, ms: 0 }; }

/** Pose kind from the engine snapshot: vyQ8 > 0 is rising (engine y is up); falls back to height delta. */
export function poseKind(v, prevHeight = v.heightPx) {
  const airborne = v.heightPx > 0 || v.airborne === true;
  if (airborne) {
    const vy = Number.isFinite(v.vyQ8) ? v.vyQ8 : (v.heightPx - prevHeight) * 256;
    return vy > 0 ? 'jumpRise' : 'jumpFall';
  }
  return v.ducking ? 'duck' : 'run';
}

/**
 * Advance the cosmetic pose clock to snapshot tick v.tick and return { kind, col, bobPx }.
 * Run/duck frames follow metadata frameMs divided by speed/baseSpeed (clamped >= 45 ms); landing restarts run-1.
 */
export function stepPose(state, v, meta, prevHeight) {
  const anims = (meta && meta.animations) || FALLBACK_ANIMS;
  const kind = poseKind(v, prevHeight);
  const dTicks = state.tick == null || v.tick < state.tick ? 0 : Math.min(8, v.tick - state.tick);
  if (state.tick == null || v.tick < state.tick || kind !== state.kind) { state.idx = 0; state.ms = 0; }
  state.kind = kind;
  state.tick = v.tick;
  const a = anims[kind] || FALLBACK_ANIMS[kind];
  const n = a.columns.length;
  if (n > 1 && a.loop !== false) {
    const ratio = Math.max(1, (v.speedMmPerSec || BASE_SPEED_MM_S) / BASE_SPEED_MM_S);
    state.ms += dTicks * TICK_MS;
    for (let guard = 0; guard < 64; guard++) {
      const eff = Math.max(45, a.frameMs[state.idx % n] / ratio);
      if (state.ms < eff) break;
      state.ms -= eff;
      state.idx = (state.idx + 1) % n;
    }
  } else state.idx = 0;
  const col = a.columns[state.idx % n];
  const colMeta = meta && meta.columns ? meta.columns.find((c) => c.col === col) : null;
  return { kind, col, bobPx: colMeta ? colMeta.bobPx : 0 };
}

/** Atlas row for an engine skin index 0..20 (Classic..). Royal (row 21) is never an owned skin: falls back to Classic. */
export function skinRow(characters, skinId) {
  const skins = characters && characters.skins;
  if (!skins) return 0;
  const s = Number.isInteger(skinId) && skinId >= 0 ? skins[skinId] : null;
  return s && s.tier !== 'royal' ? s.row : skins[0].row;
}

/** Atlas row of the Royal Pepe (crown and cape). Shown for the whole of a Royal run; never an owned skin. */
export function royalRow(characters) {
  const s = characters && characters.skins && characters.skins.find((x) => x.tier === 'royal');
  return s ? s.row : 0;
}

/**
 * Where the 64x64 character cell goes. The foot anchor (metadata anchor 32,60) is placed on the
 * physics position: horizontally the centre of the 32 px collision box (leading edge - 16), vertically
 * the ground line minus heightPx. bobPx is the metadata's cosmetic offset.
 */
export function characterPlacement(heightPx, anchor = { x: 32, y: 60 }, bobPx = 0) {
  const footX = RUNNER_FRONT_X - PLAYER_WIDTH_PX / 2;
  const footY = GROUND_Y - heightPx;
  return { x: Math.round(footX - anchor.x), y: Math.round(footY - anchor.y + bobPx), footX, footY };
}

// ---------------------------------------------------------------- obstacles

export function obstacleFrameIndex(durations, tick, reduced = false) {
  if (reduced || !durations || !durations.length) return 0;
  const total = durations.reduce((a, b) => a + b, 0);
  let t = (tick * TICK_MS) % total;
  for (let i = 0; i < durations.length; i++) { if (t < durations[i]) return i; t -= durations[i]; }
  return 0;
}

/**
 * Draw plan for one obstacle: { sx,sy,sw,sh, dx,dy,dw,dh, rect, frame, world } or null (no art: caller fills rect).
 * The frame's anchor (bottom-left) sits on the engine rect's bottom-left corner, 1:1 with no stretch;
 * the source is cropped to the metadata solidBounds. fits=false when the art cannot cover the engine rect.
 */
export function obstaclePlan(o, obstaclesMeta, worldId, tick, reduced = false) {
  const k = obstaclesMeta && obstaclesMeta.kinds && obstaclesMeta.kinds[o.kind];
  const variant = k && (k.variants[worldId] || Object.values(k.variants)[0]);
  const rect = { x: RUNNER_FRONT_X + o.xPx, y: GROUND_Y - o.bottomPx - o.heightPx, w: o.widthPx, h: o.heightPx };
  if (!variant) return null;
  const fi = obstacleFrameIndex(variant.frames.map((f) => f.durationMs), tick, reduced);
  const f = variant.frames[fi];
  const r = f.sourceRect;
  const sb = k.solidBounds || { x: 0, y: 0, w: r.w, h: r.h };
  const bottomY = rect.y + rect.h; // frame bottom row sits on the rect's bottom edge
  const plan = {
    sx: r.x + sb.x, sy: r.y + sb.y, sw: sb.w, sh: sb.h,
    dx: rect.x + sb.x, dy: bottomY - (r.h - sb.y), dw: sb.w, dh: sb.h,
    rect, frame: fi, world: variant === k.variants[worldId] ? worldId : null,
  };
  plan.fits = sb.x === 0 && sb.y === 0 && sb.w === rect.w && sb.h === rect.h && r.w === rect.w && r.h === rect.h;
  return plan;
}

/**
 * Compare engine rects with metadata art. Returns the exact asset corrections the media pack needs
 * (empty when every frame matches its engine rectangle). engineKinds = game/engine.mjs OBSTACLE_KINDS.
 */
export function assetCorrections(obstaclesMeta, engineKinds) {
  const out = [];
  for (const [kind, e] of Object.entries(engineKinds)) {
    const k = obstaclesMeta.kinds && obstaclesMeta.kinds[kind];
    if (!k) { out.push({ kind, problem: 'kind missing from obstacles.json', need: e }); continue; }
    for (const [world, v] of Object.entries(k.variants)) {
      v.frames.forEach((f, i) => {
        const r = f.sourceRect;
        if (r.w !== e.widthPx || r.h !== e.heightPx) out.push({ kind, world, frame: i, problem: 'frame size differs from engine rect', have: [r.w, r.h], need: [e.widthPx, e.heightPx] });
      });
    }
    const sb = k.solidBounds;
    if (sb && (sb.x !== 0 || sb.y !== 0 || sb.w !== e.widthPx || sb.h !== e.heightPx)) out.push({ kind, problem: 'solidBounds do not equal the engine rect', have: sb, need: { x: 0, y: 0, w: e.widthPx, h: e.heightPx } });
  }
  return out;
}

// ---------------------------------------------------------------- renderer

export class Renderer {
  constructor(canvas, sprites = {}, { reducedMotion } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.sprites = sprites;
    this.meta = sprites.meta || {};
    this.reduced = reducedMotion === undefined ? prefersReducedMotion() : !!reducedMotion;
    this.vp = computeViewport(canvas.width || LOGICAL_W, canvas.height || LOGICAL_H);
    this.lastHeight = 0;
    this.pose = newPoseState();
    this.lastTick = null;
    this.reviveAt = null;
    this.lastLives = null;
    this.pxPerMm = 1 / MM_PER_PX;
    this.scrollPx = 0;
    // legacy fields kept so older callers keep working
    this.scale = this.vp.scale;
    this.viewW = LOGICAL_W;
  }

  resize() {
    const c = this.canvas;
    const rect = c.getBoundingClientRect();
    const dpr = Math.min(3, globalThis.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(Math.max(1, rect.width) * dpr));
    const h = Math.max(1, Math.round(Math.max(1, rect.height) * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    this.vp = computeViewport(w, h);
    this.scale = this.vp.scale;
  }

  draw(view, { phase = 'ready' } = {}) {
    const ctx = this.ctx;
    const vp = this.vp;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = COLORS.black;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.offX, vp.offY, vp.pxW, vp.pxH);
    ctx.clip();
    ctx.setTransform(vp.scale, 0, 0, vp.scale, vp.offX, vp.offY);

    const v = view || { tick: 0, distanceMm: 0, speedMmPerSec: 0, heightPx: 0, ducking: false, alive: true, obstacles: [] };
    this.scrollPx = (v.distanceMm || 0) / MM_PER_PX; // camera x in world px: exact, no learned scale
    this.drawBackground(v);
    this.drawGround(v);
    if (!this.reduced) this.drawSpeedLines(v, phase);
    for (const o of v.obstacles || []) this.drawObstacle(o, v);
    if (v.royal && v.alive !== false && !this.reduced) this.drawRoyalTrail(v);
    this.drawRunner(v, phase);
    this.drawBanner(v);
    ctx.restore();
  }

  // Cosmetic only: drawn from the tick counter, never read back by the simulation.
  drawSpeedLines(v, phase) {
    const speed = v.speedMmPerSec || 0;
    if (phase !== 'running' || speed < 11000) return;
    const ctx = this.ctx;
    const strength = Math.min(1, (speed - 11000) / 7000);
    ctx.fillStyle = '#ffffff';
    for (let i = 0; i < 7; i++) {
      const y = 22 + ((i * 53) % 150);
      const x = LOGICAL_W - ((this.scrollPx * (1.6 + (i % 3) * 0.4) + i * 211) % (LOGICAL_W + 80));
      ctx.globalAlpha = 0.05 + 0.12 * strength;
      ctx.fillRect(Math.round(x), y, 18 + Math.round(34 * strength), 1);
    }
    ctx.globalAlpha = 1;
  }

  drawRoyalTrail(v) {
    const ctx = this.ctx;
    const t = v.tick || 0;
    const baseX = RUNNER_FRONT_X - PLAYER_WIDTH_PX - 4;
    const baseY = GROUND_Y - v.heightPx - (v.ducking ? 12 : 26);
    for (let i = 0; i < 9; i++) {
      const age = (t + i * 5) % 45;
      const x = baseX - age * 1.5 - ((i * 13) % 9);
      const y = baseY + (((i * 17) % 23) - 11) - age * 0.25;
      ctx.globalAlpha = Math.max(0, 1 - age / 45) * (v.livesLeft > 0 ? 0.95 : 0.4);
      ctx.fillStyle = i % 3 === 0 ? '#fff6c2' : COLORS.gold;
      const size = age < 15 ? 2 : 1;
      ctx.fillRect(Math.round(x), Math.round(y), size, size);
    }
    ctx.globalAlpha = 1;
  }

  /** World name when a new environment begins, and a banner every 500 m. */
  drawBanner(v) {
    const bg = this.meta.backgrounds;
    const m = (v.distanceMm || 0) / 1000;
    let text = null, since = 0;
    if (bg && bg.worlds) {
      const w = worldAt(bg, v.distanceMm);
      if (w && w.startDistanceMeters > 0 && m - w.startDistanceMeters < 22) { text = String(w.name || w.id).replace(/-/g, ' ').toUpperCase(); since = m - w.startDistanceMeters; }
    }
    if (!text && m >= 500 && m % 500 < 18) { text = (Math.floor(m / 500) * 500).toLocaleString('en-US') + ' M'; since = m % 500; }
    const ctx = this.ctx;
    if (!text || v.alive === false || typeof ctx.fillText !== 'function') return;
    ctx.globalAlpha = Math.max(0, Math.min(1, since / 2, (22 - since) / 6));
    ctx.font = 'bold 16px ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = COLORS.black;
    ctx.fillText(text, LOGICAL_W / 2 + 1, 41);
    ctx.fillStyle = COLORS.gold;
    ctx.fillText(text, LOGICAL_W / 2, 40);
    ctx.globalAlpha = 1;
    ctx.textAlign = 'start';
  }

  drawBackground(v) {
    const ctx = this.ctx;
    const img = this.sprites.backgrounds;
    const bg = this.meta.backgrounds;
    if (!img || !bg) {
      ctx.fillStyle = COLORS.dim;
      const off = (this.scrollPx * 0.3) % 48;
      for (let x = -off; x < LOGICAL_W; x += 48) ctx.fillRect(Math.round(x), GROUND_Y - 74, 30, 74);
      ctx.fillStyle = COLORS.gold;
      for (let i = 0; i < 40; i++) ctx.fillRect(((i * 73 - this.scrollPx * 0.05) % LOGICAL_W + LOGICAL_W) % LOGICAL_W, (i * 37) % 120 + 6, 1, 1);
      return;
    }
    const world = worldAt(bg, v.distanceMm);
    const top = GROUND_Y - bg.horizonY; // cell top: horizon (104) lands on the ground line
    for (const L of layerOffsets(bg, world, this.scrollPx)) {
      const r = L.rect;
      for (let x = -Math.floor(L.offset); x < LOGICAL_W; x += r.width) {
        if (L.id === 'far' && top > 0) ctx.drawImage(img, r.x, r.y, r.width, 1, x, 0, r.width, top); // sky above the cell: top row extended
        ctx.drawImage(img, r.x, r.y, r.width, r.height, x, top, r.width, r.height);
      }
    }
  }

  drawGround(v) {
    const ctx = this.ctx;
    const img = this.sprites.backgrounds;
    const bg = this.meta.backgrounds;
    if (!img || !bg) {
      ctx.fillStyle = COLORS.black;
      ctx.fillRect(0, GROUND_Y, LOGICAL_W, LOGICAL_H - GROUND_Y);
      ctx.fillStyle = COLORS.green;
      ctx.fillRect(0, GROUND_Y, LOGICAL_W, 2);
      return;
    }
    for (const t of groundTiles(bg, this.scrollPx)) {
      ctx.drawImage(img, t.rect.x, t.rect.y, t.rect.width, t.rect.height, t.x, GROUND_Y, t.rect.width, t.rect.height);
    }
  }

  drawObstacle(o, v) {
    const ctx = this.ctx;
    const x = RUNNER_FRONT_X + o.xPx;
    if (x > LOGICAL_W + 8 || x + o.widthPx < -8) return;
    const atlas = this.sprites.obstacles;
    const bg = this.meta.backgrounds;
    const worldId = bg ? worldIdAt(bg, (v.distanceMm || 0) + o.xPx * MM_PER_PX) : null;
    const plan = atlas && this.meta.obstacles ? obstaclePlan(o, this.meta.obstacles, worldId, v.tick || 0, this.reduced) : null;
    if (plan) {
      ctx.drawImage(atlas, plan.sx, plan.sy, plan.sw, plan.sh, Math.round(plan.dx), Math.round(plan.dy), plan.dw, plan.dh);
    } else {
      const r = { x: Math.round(x), y: Math.round(GROUND_Y - o.bottomPx - o.heightPx), w: Math.round(o.widthPx), h: Math.round(o.heightPx) };
      ctx.fillStyle = o.bottomPx > 0 ? COLORS.gold : COLORS.red;
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.fillStyle = COLORS.black;
      ctx.fillRect(r.x + 2, r.y + 2, Math.max(0, r.w - 4), 2);
    }
  }

  drawRunner(v, phase) {
    const ctx = this.ctx;
    const chars = this.meta.characters;
    const prevH = this.lastHeight;
    this.lastHeight = v.heightPx;
    const pose = stepPose(this.pose, v, chars, prevH);
    const dead = phase === 'dead' || v.alive === false;
    const place = characterPlacement(v.heightPx, chars && chars.anchor, pose.bobPx);
    const img = this.sprites.characters;
    const age = v.terminalAgeMs ?? 0;
    const blink = dead && !this.reduced && age < 360 && Math.floor(age / 120) % 2 === 0;
    ctx.globalAlpha = blink ? 0.45 : dead && this.reduced ? 0.6 : 1;
    if (img) {
      const row = v.royal ? royalRow(chars) : skinRow(chars, v.skinId | 0);
      ctx.drawImage(img, pose.col * CELL, row * CELL, CELL, CELL, place.x, place.y, CELL, CELL);
    } else {
      const h = v.ducking ? 24 : 44;
      ctx.fillStyle = COLORS.green;
      ctx.fillRect(RUNNER_FRONT_X - PLAYER_WIDTH_PX, Math.round(GROUND_Y - v.heightPx - h), PLAYER_WIDTH_PX, h);
    }
    ctx.globalAlpha = 1;
    this.drawStatus(v, place);
    this.drawEffects(v, place);
  }

  // Royal is a status overlay only (gold crown pip + corner brackets), never an owned skin or hitbox change.
  drawStatus(v, place) {
    if (!v.royal || !(v.livesLeft > 0) || v.alive === false) return;
    const ctx = this.ctx;
    const pulse = this.reduced ? 1 : 0.6 + 0.4 * Math.sin((v.tick || 0) / 8);
    const x = RUNNER_FRONT_X - PLAYER_WIDTH_PX;
    const top = Math.round(GROUND_Y - v.heightPx - (v.ducking ? 24 : 44));
    ctx.globalAlpha = pulse;
    ctx.fillStyle = COLORS.gold;
    ctx.fillRect(x, top - 6, 2, 4); ctx.fillRect(x + 4, top - 8, 2, 6); ctx.fillRect(x + 8, top - 6, 2, 4); ctx.fillRect(x, top - 3, 10, 2);
    ctx.fillRect(x - 2, top, 4, 1); ctx.fillRect(x - 2, top, 1, 4);
    ctx.fillRect(x + PLAYER_WIDTH_PX - 2, top, 4, 1); ctx.fillRect(x + PLAYER_WIDTH_PX + 1, top, 1, 4);
    ctx.globalAlpha = 1;
  }

  drawEffects(v, place) {
    const img = this.sprites.effects;
    const fx = this.meta.characters && this.meta.characters.effects;
    if (!img || !fx || this.reduced) return;
    const tick = v.tick || 0;
    if (this.lastTick != null && tick < this.lastTick) {
      this.reviveAt = null;
      this.lastLives = null;
    }
    this.lastTick = tick;
    if (this.lastLives != null && v.livesLeft < this.lastLives) this.reviveAt = tick;
    this.lastLives = v.livesLeft;
    let name = null, age = 0;
    if (v.alive === false && v.deathTick >= 0) {
      age = v.terminalAgeMs ?? 0;
      const hitMs = fx.animations.hit.frameMs.reduce((sum, ms) => sum + ms, 0);
      name = age < hitMs ? 'hit' : 'death';
      if (name === 'death') age -= hitMs;
    } else if (this.reviveAt != null) {
      age = (tick - this.reviveAt) * TICK_MS;
      name = 'revive';
    }
    if (!name) return;
    const a = fx.animations[name];
    if (age >= a.frameMs.reduce((sum, ms) => sum + ms, 0)) return;
    let i = 0, t = age;
    while (i < a.columns.length - 1 && t >= a.frameMs[i]) { t -= a.frameMs[i]; i++; }
    const col = fx.columns.find((c) => c.col === a.columns[i]);
    if (col) this.ctx.drawImage(img, col.rect.x, col.rect.y, col.rect.w, col.rect.h, place.x, place.y, CELL, CELL);
  }
}
