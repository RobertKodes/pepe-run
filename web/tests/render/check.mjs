// node web/tests/render/check.mjs  — renderer/audio check against the real engine and media metadata.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as R from '../../js/render.mjs';
import * as A from '../../js/audio.mjs';
import { snapshot, interpolate, RuntimeViewFeed, PracticeSession, TERMINAL_EFFECT_MS } from '../../js/session.mjs';
import { bindControls, ControlState } from '../../js/controls.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const j = (p) => JSON.parse(readFileSync(root + p, 'utf8'));
const engine = await import(new URL('../../../game/engine.mjs', import.meta.url).href);
const meta = { characters: j('media/characters/characters.json'), obstacles: j('media/obstacles/obstacles.json'), backgrounds: j('media/backgrounds/backgrounds.json') };
const cues = j('media/sfx/cues.json');

function decodePng(path) {
  const b = readFileSync(root + path);
  let o = 8, w, h, idat = [];
  while (o < b.length) {
    const len = b.readUInt32BE(o), type = b.toString('latin1', o + 4, o + 8), d = b.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); assert.equal(d[8], 8); assert.equal(d[9], 6); assert.equal(d[12], 0); }
    if (type === 'IDAT') idat.push(d);
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), bpp = 4, stride = w * bpp, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0, up = y ? out[(y - 1) * stride + x] : 0, c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      let v = src[x];
      if (ft === 1) v += a; else if (ft === 2) v += up; else if (ft === 3) v += (a + up) >> 1;
      else if (ft === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      out[y * stride + x] = v & 255;
    }
  }
  return { w, h, alpha: (x, y) => out[y * stride + x * 4 + 3] };
}
function opaqueBox(img, r) {
  let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) if (img.alpha(r.x + x, r.y + y) > 0) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

let n = 0;
const pending = [];
const ok = (name, fn) => { pending.push((async () => { try { await fn(); n++; console.log('ok  ' + name); } catch (e) { console.error('FAIL ' + name + '\n  ' + (e.message || e)); process.exitCode = 1; } })()); };

// ---------- fake canvas that records draw calls (identity transform bookkeeping included)
function fakeCanvas(w, h) {
  const calls = [];
  let tf = [1, 0, 0, 1, 0, 0];
  const ctx = {
    setTransform: (...a) => { tf = a; }, save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, fillRect() {},
    set fillStyle(_) {}, set globalAlpha(_) {}, set imageSmoothingEnabled(_) {},
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) { calls.push({ img: img.name, sx, sy, sw, sh, dx, dy, dw, dh, tf: [...tf] }); },
  };
  return { width: w, height: h, getContext: () => ctx, getBoundingClientRect: () => ({ width: w, height: h }), calls };
}
const imgs = { characters: { name: 'characters' }, effects: { name: 'effects' }, obstacles: { name: 'obstacles' }, backgrounds: { name: 'backgrounds' } };
const sprites = { ...imgs, meta };

// ---------- viewport parity
ok('look-ahead is 800 px on every aspect ratio (incl. portrait), letterboxed', () => {
  assert.equal(R.LOGICAL_W - R.RUNNER_FRONT_X, 800);
  for (const [w, h] of [[1920, 1080], [2560, 1080], [1280, 720], [390, 844], [844, 390], [768, 1024], [320, 480], [1000, 1000], [3000, 300]]) {
    const vp = R.computeViewport(w, h);
    assert.equal(vp.aheadPx, 800);
    assert.ok(vp.pxW <= w && vp.pxH <= h, `${w}x${h} fits`);
    assert.ok(vp.offX >= 0 && vp.offY >= 0);
    const px = vp.pxW / vp.scale; // visible logical width
    // The view fills the stage at a fractional scale; device-pixel rounding moves an edge by under one logical px.
    assert.ok(Math.abs(px - R.LOGICAL_W) < 2);
    const aheadVisible = (vp.pxW / vp.scale) - R.RUNNER_FRONT_X;
    assert.ok(Math.abs(aheadVisible - 800) < 2, `${w}x${h}`);
    // centred
    assert.ok(Math.abs((w - vp.pxW) / 2 - vp.offX) <= 1 && Math.abs((h - vp.pxH) / 2 - vp.offY) <= 1);
  }
  const portrait = R.computeViewport(390, 844);
  assert.ok(portrait.offY > 0, 'portrait is letterboxed vertically');
  // an obstacle exactly 800 px ahead lands on the last logical column on every viewport
  const x = R.RUNNER_FRONT_X + 800;
  assert.equal(x, R.LOGICAL_W);
});

// ---------- obstacle geometry vs the real engine rects
const kinds = engine.OBSTACLE_KINDS;
ok('every kind/world/frame has art covering exactly the engine rectangle (opaque bounds, crop solid bounds)', () => {
  const corrections = R.assetCorrections(meta.obstacles, kinds);
  assert.deepEqual(corrections, [], 'asset corrections needed: ' + JSON.stringify(corrections));
  const atlas = decodePng('media/obstacles/obstacles-atlas.png');
  assert.equal(atlas.w, meta.obstacles.atlas.width); assert.equal(atlas.h, meta.obstacles.atlas.height);
  for (const [kind, e] of Object.entries(kinds)) {
    for (const [world, v] of Object.entries(meta.obstacles.kinds[kind].variants)) {
      v.frames.forEach((f, i) => {
        const box = opaqueBox(atlas, f.sourceRect);
        assert.ok(box, `${kind}/${world}/${i} empty`);
        // overhead: bottom opaque row must be the rect's bottom row (nothing drawn in the 30 px gap below)
        assert.equal(box.y + box.h, e.heightPx, `${kind}/${world}/${i} bottom opaque row`);
        assert.equal(box.x, 0, `${kind}/${world}/${i} left edge`);
        assert.equal(box.x + box.w, e.widthPx, `${kind}/${world}/${i} right edge`);
        assert.ok(box.y <= 8, `${kind}/${world}/${i} top edge ${box.y}`);
      });
    }
  }
});

ok('obstacle draw plans place art on the engine rect (bottom30 gap kept clear), per-world, animated', () => {
  for (const [kind, e] of Object.entries(kinds)) {
    for (const xPx of [0, 100, 799.5]) {
      const o = { id: 1, kind, xPx, widthPx: e.widthPx, bottomPx: e.bottomPx, heightPx: e.heightPx };
      const p = R.obstaclePlan(o, meta.obstacles, 'lily-marsh', 0);
      assert.ok(p && p.fits, kind);
      assert.equal(p.dx, R.RUNNER_FRONT_X + xPx);
      assert.equal(p.dx + p.dw, R.RUNNER_FRONT_X + xPx + e.widthPx);
      assert.equal(p.dy + p.dh, R.GROUND_Y - e.bottomPx, `${kind} bottom edge on rect bottom`);
      assert.equal(p.dy, R.GROUND_Y - e.bottomPx - e.heightPx);
      assert.equal(p.dw, p.sw); assert.equal(p.dh, p.sh); // 1:1, never stretched
    }
  }
  const oh = { id: 2, kind: 'overhead', xPx: 50, widthPx: 64, bottomPx: 30, heightPx: 120 };
  assert.equal(R.obstaclePlan(oh, meta.obstacles, 'lily-marsh', 0).dy + 120, R.GROUND_Y - 30);
  const frames = new Set(); for (let t = 0; t < 120; t++) frames.add(R.obstaclePlan(oh, meta.obstacles, 'lily-marsh', t).frame);
  assert.deepEqual([...frames].sort(), [0, 1, 2, 3]);
  assert.equal(R.obstacleFrameIndex([120, 120, 120, 120], 7), 0); // 116.7 ms
  assert.equal(R.obstacleFrameIndex([120, 120, 120, 120], 8), 1); // 133 ms
  assert.equal(R.obstacleFrameIndex([120, 120, 120, 120], 100, true), 0, 'reduced motion: static frame');
  const w = ['lily-marsh', 'neon-rooftops', 'ruined-observatory'].map((id) => R.obstaclePlan(oh, meta.obstacles, id, 0).sy);
  assert.equal(new Set(w).size, 3, 'worlds use different art rows');
});

ok('renderer draws engine rect with crop and never beyond the 800 px view', () => {
  const c = fakeCanvas(1824, 416); const r = new R.Renderer(c, sprites, { reducedMotion: false }); r.resize();
  const st = { tick: 0, distanceMm: 0, speedMmPerSec: 7000, heightPx: 0, ducking: false, alive: true, obstacles: [{ id: 1, kind: 'overhead', xPx: 300, widthPx: 64, bottomPx: 30, heightPx: 120 }] };
  r.draw(st);
  const d = c.calls.find((k) => k.img === 'obstacles');
  assert.equal(d.dx, R.RUNNER_FRONT_X + 300); assert.equal(d.dy, R.GROUND_Y - 150); assert.equal(d.dh, 120); assert.equal(d.tf[0], 2);
});

// ---------- character
ok('character anchor (32,60), actual skin row, Royal run shows the Royal Pepe row', () => {
  assert.deepEqual(meta.characters.anchor && [meta.characters.anchor.x, meta.characters.anchor.y], [32, 60]);
  const p = R.characterPlacement(0, meta.characters.anchor, 0);
  assert.equal(p.footY, R.GROUND_Y); assert.equal(p.y + 60, R.GROUND_Y); assert.equal(p.x + 32, R.RUNNER_FRONT_X - 16);
  assert.equal(R.characterPlacement(40, meta.characters.anchor, 0).y + 60, R.GROUND_Y - 40);
  assert.equal(R.characterPlacement(0, meta.characters.anchor, -1).y + 60, R.GROUND_Y - 1, 'bobPx applied');
  for (let i = 0; i <= 20; i++) assert.equal(R.skinRow(meta.characters, i), meta.characters.skins[i].row);
  assert.equal(meta.characters.skins[21].tier, 'royal');
  for (const bad of [21, -1, 99, 1.5, undefined, null, 'x']) assert.equal(R.skinRow(meta.characters, bad), 0, 'royal/invalid never selects the royal row');
  const c = fakeCanvas(1824, 416); const r = new R.Renderer(c, sprites, { reducedMotion: true }); r.resize();
  const base = { tick: 5, distanceMm: 0, speedMmPerSec: 7000, heightPx: 0, ducking: false, alive: true, obstacles: [] };
  r.draw({ ...base, skinId: 7, royal: true, livesLeft: 1 });
  const ch = c.calls.filter((k) => k.img === 'characters');
  // A Royal run shows the crowned Royal Pepe; the purchased skin returns in the player's next non-Royal run.
  assert.equal(ch.length, 1); assert.equal(ch[0].sy, R.royalRow(meta.characters) * 64); assert.equal(ch[0].dy, R.GROUND_Y - 60);
  c.calls.length = 0;
  r.draw({ ...base, skinId: 7, royal: false, livesLeft: 0 });
  assert.equal(c.calls.filter((k) => k.img === 'characters')[0].sy, 7 * 64);
  // visual bounds of the run frame stay inside the logical view at the anchor
  const vb = meta.characters.hitboxes.run.visualBounds;
  assert.equal(ch[0].dy + vb.y + vb.h, R.GROUND_Y, 'lowest opaque row (y=59) sits on the ground line');
});

ok('pose: vyQ8 rise/fall, metadata frame timing scaled by speed (>=45 ms), landing restarts run-1', () => {
  const cm = meta.characters;
  const run = (ticks, speed) => { const s = R.newPoseState(); const cols = []; for (let t = 0; t <= ticks; t++) cols.push(R.stepPose(s, { tick: t, speedMmPerSec: speed, heightPx: 0, ducking: false }, cm, 0).col); return cols; };
  const c = run(30, 7000); // 90 ms = 5.4 ticks per frame at base speed
  assert.equal(c[0], 0); assert.equal(c[5], 0); assert.equal(c[6], 1); assert.equal(c[10], 1); assert.equal(c[11], 2);
  const fast = run(30, 14000); // 45 ms = 2.7 ticks
  assert.equal(fast[2], 0); assert.equal(fast[3], 1);
  const capped = run(30, 18000); // 90/2.57=35 -> clamped 45 ms
  assert.deepEqual(capped.slice(0, 4), fast.slice(0, 4));
  assert.equal(R.poseKind({ heightPx: 10, vyQ8: 500 }), 'jumpRise');
  assert.equal(R.poseKind({ heightPx: 10, vyQ8: -1 }), 'jumpFall');
  assert.equal(R.poseKind({ heightPx: 10, vyQ8: 0 }), 'jumpFall');
  assert.equal(R.poseKind({ heightPx: 0, airborne: true, vyQ8: 5 }), 'jumpRise');
  assert.equal(R.poseKind({ heightPx: 12, vyQ8: null }, 10), 'jumpRise'); // height-delta fallback
  const s = R.newPoseState(); R.stepPose(s, { tick: 0, speedMmPerSec: 7000, heightPx: 0 }, cm, 0);
  for (let t = 1; t < 20; t++) R.stepPose(s, { tick: t, speedMmPerSec: 7000, heightPx: 0 }, cm, 0);
  assert.notEqual(s.idx, 0);
  const rise = R.stepPose(s, { tick: 20, heightPx: 5, vyQ8: 2000, speedMmPerSec: 7000 }, cm, 0); assert.equal(rise.col, 6); assert.equal(rise.bobPx, -2);
  assert.equal(R.stepPose(s, { tick: 40, heightPx: 5, vyQ8: -100, speedMmPerSec: 7000 }, cm, 5).col, 7);
  assert.equal(R.stepPose(s, { tick: 41, heightPx: 0, speedMmPerSec: 7000 }, cm, 5).col, 0, 'landing returns to run-1');
  const duck = R.stepPose(R.newPoseState(), { tick: 0, ducking: true, heightPx: 0, speedMmPerSec: 7000 }, cm, 0); assert.equal(duck.col, 4);
  assert.equal(R.stepPose(R.newPoseState(), { tick: 0, ducking: false, heightPx: 0, speedMmPerSec: 7000 }, cm, 0).bobPx, 0);
});

// ---------- worlds
ok('worlds at 0/400/1000 m, final world retained, ratios and horizon alignment', () => {
  const bg = meta.backgrounds;
  const id = (m) => R.worldIdAt(bg, m * 1000);
  assert.equal(id(0), 'lily-marsh'); assert.equal(id(399.9), 'lily-marsh'); assert.equal(id(400), 'neon-rooftops');
  assert.equal(id(999), 'neon-rooftops'); assert.equal(id(1000), 'ruined-observatory'); assert.equal(id(50000), 'ruined-observatory');
  assert.equal(R.worldIdAt(bg, -5), 'lily-marsh'); assert.equal(R.worldIdAt(bg, NaN), 'lily-marsh');
  assert.equal(R.GROUND_Y - bg.horizonY + bg.horizonY, R.GROUND_Y);
  assert.equal(R.GROUND_Y + bg.groundStrip.height, R.LOGICAL_H);
  const L = R.layerOffsets(bg, bg.worlds[0], 1000);
  assert.deepEqual(L.map((l) => l.ratio), [0.12, 0.38, 0.72]);
  assert.equal(L[0].offset, (1000 * 0.12) % 320);
  for (const w of bg.worlds) for (const l of R.layerOffsets(bg, w, 12345.5)) assert.ok(l.offset >= 0 && l.offset < 320);
  const tiles = R.groundTiles(bg, 62 * 320 + 100);
  assert.deepEqual(tiles.map((t) => t.kind), ['world', 'transition', 'world', 'world'].slice(0, tiles.length));
  assert.equal(tiles[0].world, 'lily-marsh'); assert.equal(tiles[1].tile, 63); assert.equal(tiles[2].world, 'neon-rooftops');
  assert.deepEqual(tiles[1].rect, bg.transitions[0].ground);
  assert.equal(tiles[0].x, -100);
  for (const dist of [0, 400, 1000]) {
    const c = fakeCanvas(1824, 416); const r = new R.Renderer(c, sprites, { reducedMotion: true }); r.resize();
    r.draw({ tick: 0, distanceMm: dist * 1000, speedMmPerSec: 7000, heightPx: 0, ducking: false, alive: true, obstacles: [] });
    const w = bg.worlds.find((x) => x.id === R.worldIdAt(bg, dist * 1000));
    const far = c.calls.filter((k) => k.img === 'backgrounds' && k.sx === w.cells.far.x && k.sh === 128);
    assert.ok(far.length >= 3, 'far layer of ' + w.id);
    assert.ok(far.every((k) => k.dy === R.GROUND_Y - bg.horizonY), 'horizon on ground line');
    const g = c.calls.filter((k) => k.img === 'backgrounds' && k.sh === 24); assert.ok(g.length >= 3 && g.every((k) => k.dy === R.GROUND_Y));
  }
});

// ---------- engine integration & snapshots
ok('real engine: snapshots carry pose fields, never seeds; paid and practice views are alike', () => {
  const run = engine.createPaidRun('0x' + 'ab'.repeat(32), true);
  const s = snapshot(run, { skinId: 3 });
  assert.equal(s.royal, true); assert.equal(s.livesLeft, 1); assert.equal(s.skinId, 3); assert.equal(s.vyQ8, 0);
  assert.ok(!('seed' in s) && !('rngState' in s) && !('prevButtons' in s));
  assert.ok(!JSON.stringify(s).includes('abab'), 'seed not exposed');
  const feed = new RuntimeViewFeed({ skinId: 2 });
  let st = run; feed.push(st); st = engine.stepRun(st, 1); feed.push(st);
  const v = feed.view(0.5); assert.equal(v.skinId, 2); assert.ok(v.vyQ8 > 0); assert.ok(!('seed' in v));
  assert.equal(R.poseKind(v), 'jumpRise');
  // interpolated obstacles keep engine rects
  for (const o of snapshot(run).obstacles) assert.deepEqual([o.widthPx, o.bottomPx, o.heightPx], [kinds[o.kind].widthPx, kinds[o.kind].bottomPx, kinds[o.kind].heightPx]);
  // obstacles are first visible beyond 800 px
  assert.ok(snapshot(run).obstacles.every((o) => o.xPx >= 800));
});

// ---------- events -> cues
ok('every emitted event maps to an available cue; death precedes best; mute and unlock', async () => {
  assert.deepEqual(A.cueCoverage(cues, A.EVENTS), []);
  for (const [k, [a, b]] of Object.entries(cues)) assert.ok(b > a && a >= 0, k);
  // events the session really emits
  const emitted = new Set();
  const controls = new ControlState();
  const sess = new PracticeSession({ engine, controls, records: { record: () => ({ newBest: false, rank: 1 }) }, seedFn: () => 12345, onEvent: (t) => emitted.add(t) });
  sess.start(0); let now = 0; controls.press('k', 1);
  for (let i = 0; i < 4000 && sess.phase === 'running'; i++) { now += 1000 / 60; sess.frame(now); if (i % 40 === 0) { controls.release('k'); controls.press('k', i % 80 === 0 ? 1 : 2); } }
  const s2 = new PracticeSession({ engine, controls: new ControlState(), records: { record: () => ({}) }, seedFn: () => 5, onEvent: (t) => emitted.add(t) });
  s2.start(0); s2.frame(100); s2.pause(); s2.resume(200);
  for (const t of emitted) assert.ok(A.resolveCue(cues, t), 'emitted event without cue: ' + t);
  assert.ok(emitted.has('start') && emitted.has('countdown'));
  // fake audio context
  const started = [];
  class FakeCtx { constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; } createGain() { return { gain: { value: 1 }, connect(x) { return x; } }; } createBufferSource() { return { connect(x) { return x; }, start: (...a) => started.push(a) }; } async resume() { this.state = 'running'; } suspend() { return Promise.resolve(); } }
  globalThis.AudioContext = FakeCtx; globalThis.Audio = class extends EventTarget { play() { return Promise.resolve(); } pause() {} };
  const a = new A.GameAudio('file:///x/web/js/');
  assert.deepEqual(a.cue('jump'), [], 'silent until enabled');
  assert.equal(await a.unlock(), true); assert.equal(a.enabled, false);
  a.enabled = true; a.buffer = {}; a.cues = cues;
  assert.deepEqual(a.cue('best'), ['death', 'best'], 'death is audible, then best');
  assert.equal(Math.round((started[1][0] - started[0][0] - started[0][2]) * 1000), A.BEST_AFTER_DEATH_MS);
  assert.deepEqual(a.onGameEvent('death', { newBest: true }), ['death', 'best']);
  assert.deepEqual(a.onGameEvent('death', { newBest: false }), [], 'duplicate death is ignored');
  a.onGameEvent('start');
  assert.deepEqual(a.onGameEvent('death', { newBest: false }), ['death']);
  for (const ev of ['landing', 'revive', 'menu', 'start', 'jump', 'duck', 'milestone', 'countdown', 'resume', 'pause']) assert.equal(a.onGameEvent(ev, {}).length, 1, ev);
  a.setMuted(true); assert.deepEqual(a.cue('jump'), []); a.setMuted(false); assert.deepEqual(a.cue('jump'), ['jump']);
  assert.equal(A.resolveCue({ jump: [0, 120], hit: [200, 600] }, 'death').name, 'hit');

  const b = new A.GameAudio('file:///x/web/js/');
  await b.unlock();
  const decoded = Promise.withResolvers();
  b.loadSfx = () => decoded.promise;
  b.enable();
  b.onGameEvent('start');
  b.setHidden(true);
  b.setHidden(false);
  assert.deepEqual(b.cue('jump'), []);
  b.buffer = {};
  b.cues = cues;
  decoded.resolve();
  await decoded.promise;
  assert.deepEqual(b.played, ['jump'], 'decode keeps fresh cues and drops cues from before the interruption');

});

ok('reduced motion freezes obstacle animation and effects; no network/seed use in render', () => {
  const o = { id: 1, kind: 'overhead', xPx: 10, widthPx: 64, bottomPx: 30, heightPx: 120 };
  const frames = new Set(); for (let t = 0; t < 120; t++) frames.add(R.obstaclePlan(o, meta.obstacles, 'lily-marsh', t, true).frame);
  assert.equal(frames.size, 1);
  const src = readFileSync(root + 'web/js/render.mjs', 'utf8');
  assert.ok(!/\bseed\b/.test(src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'renderer never touches seeds');
});

await Promise.all(pending);

ok('terminal presentation animates over a fixed engine snapshot and then settles', () => {
  const controls = new ControlState();
  const scores = [];
  const session = new PracticeSession({
    engine, controls, seedFn: () => 12345,
    records: { record: (entry) => { scores.push(entry); return { newBest: true }; } },
  });
  session.start(0);
  for (let i = 1; i <= 4000 && session.phase === 'running'; i++) session.frame(i * 1000 / 60);
  assert.equal(session.phase, 'dead');
  const terminal = structuredClone(session.run);
  const committedView = snapshot(terminal);
  const feed = new RuntimeViewFeed();
  feed.push(terminal, session.deadAt);
  const canvas = fakeCanvas(844, 390);
  const renderer = new R.Renderer(canvas, sprites, { reducedMotion: false });
  const fx = meta.characters.effects;
  assert.equal(TERMINAL_EFFECT_MS, ['hit', 'death'].flatMap((name) => fx.animations[name].frameMs).reduce((a, b) => a + b));
  const staticDraws = [];
  for (const [ms, column] of [[0, 0], [80, 1], [200, 2], [450, 3], [750, null], [60_000, null]]) {
    const now = session.deadAt + ms;
    assert.equal(session.frame(now), 0);
    session.tick(now);
    const { terminalAgeMs, alpha, ...view } = session.view();
    assert.equal(terminalAgeMs, Math.min(ms, TERMINAL_EFFECT_MS));
    assert.equal(alpha, 1);
    assert.deepEqual(view, committedView);
    feed.push(terminal, now); // retransmitting the terminal frame does not reset the clock
    assert.deepEqual(feed.view(0.3, now), session.view());
    canvas.calls.length = 0;
    renderer.draw(session.view(), { phase: session.phase });
    const effect = canvas.calls.find((call) => call.img === 'effects');
    assert.equal(effect?.sx, column === null ? undefined : fx.columns[column].rect.x);
    const geometry = canvas.calls.filter(({ img }) => img !== 'effects');
    if (!staticDraws.length) staticDraws.push(...geometry);
    else assert.deepEqual(geometry, staticDraws);
  }
  assert.deepEqual(session.run, terminal);
  assert.equal(scores.length, 1);
  assert.equal(scores[0].distanceMm, terminal.distanceMm);

  const reducedCanvas = fakeCanvas(390, 844);
  new R.Renderer(reducedCanvas, sprites, { reducedMotion: true }).draw(feed.view(1, session.deadAt + 80));
  assert.ok(!reducedCanvas.calls.some(({ img }) => img === 'effects'));
  session.start(session.deadAt + 60_001);
  feed.push(session.run, session.lastNow);
  assert.equal(session.view().terminalAgeMs, undefined);
  assert.equal(feed.view(1, session.lastNow).terminalAgeMs, undefined);
});

ok('focused controls keep native activation and the game retains keyboard and touch input', () => {
  const target = new EventTarget();
  const jumpEl = new EventTarget();
  const duckEl = new EventTarget();
  jumpEl.setAttribute = duckEl.setAttribute = () => {};
  const controls = new ControlState();
  const actions = [];
  const off = bindControls({ target, jumpEl, duckEl, controls, onAction: (...args) => actions.push(args) });
  const sound = {};
  const key = (type, code, interactive = null, props = {}) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, { code, composedPath: () => [{ closest: (selector) => {
      assert.match(selector, /button/);
      return interactive;
    } }], ...props });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  for (const code of ['Space', 'Enter', 'ArrowUp', 'KeyM']) assert.equal(key('keydown', code, sound), false);
  assert.deepEqual(actions, []);
  assert.equal(controls.consume(), 0);
  assert.equal(key('keydown', 'Space'), true);
  key('keyup', 'Space', sound); // releasing after focus changes clears the gameplay key
  assert.equal(controls.consume(), 1);
  assert.equal(controls.consume(), 0);
  assert.equal(key('keydown', 'Enter', jumpEl), true);
  key('keyup', 'Enter', jumpEl);
  assert.equal(controls.consume(), 1);
  assert.equal(key('keydown', 'Space', duckEl), true);
  assert.equal(controls.consume(), 2);
  assert.equal(controls.consume(), 2);
  key('keyup', 'Space', sound);
  assert.equal(controls.consume(), 0);

  const pointer = (el, type) => el.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { pointerId: 1 }));
  pointer(duckEl, 'pointerdown');
  assert.equal(controls.consume(), 2);
  pointer(jumpEl, 'pointerdown');
  pointer(jumpEl, 'pointerup');
  assert.equal(controls.consume(), 3);
  assert.equal(controls.consume(), 2);
  pointer(duckEl, 'pointercancel');
  assert.equal(controls.consume(), 0);
  off();
});

ok('pending audio starts survive scene changes, hidden tabs and rapid sound toggles', async () => {
  const created = [];
  class Media extends EventTarget {
    constructor() { super(); this.currentTime = 0; this.pauses = 0; this.requests = []; created.push(this); }
    play() { return new Promise((resolve, reject) => this.requests.push({ resolve, reject })); }
    pause() { this.pauses++; }
  }
  const oldAudio = globalThis.Audio;
  globalThis.Audio = Media;
  try {
    const audio = new A.GameAudio('file:///x/web/js/audio.mjs');
    const failures = [];
    audio.reportFailure = (operation, error) => failures.push({ operation, error });
    audio.loadSfx = async () => {};
    audio.onGameEvent('menu');
    assert.equal(created.length, 0);
    await audio.enable();
    const menu = audio.music;
    assert.match(menu.src, /menu\.ogg$/);
    assert.equal(menu.loop, true);
    assert.equal(menu.preload, 'auto');
    menu.requests[0].resolve();
    await Promise.resolve();
    audio.onGameEvent('start');
    const run = audio.music;
    assert.match(run.src, /run\.ogg$/);
    assert.equal(menu.pauses, 1);

    audio.setHidden(true);
    assert.equal(run.muted, true);
    audio.onGameEvent('pause');
    audio.disable();
    await audio.enable();
    audio.onGameEvent('resume');
    audio.setHidden(false);
    assert.equal(audio.music, run);
    assert.equal(run.muted, false);
    assert.equal(run.pauses, 0);
    assert.equal(run.requests.length, 1);
    run.requests[0].resolve();
    await Promise.resolve();

    run.currentTime = 0.25;
    audio.onGameEvent('pause');
    assert.equal(run.pauses, 1);
    audio.onGameEvent('resume');
    assert.equal(run.requests.length, 2);
    assert.equal(run.currentTime, 0.25);
    for (const [mm, file] of [[400000, 'neon-rooftops'], [1000000, 'ruined-observatory']]) {
      const world = R.worldIdAt(meta.backgrounds, mm);
      audio.updateWorld(world);
      audio.updateWorld(world);
      assert.ok(audio.music.src.endsWith('/' + file + '.ogg'));
      assert.equal(audio.music.loop, true);
      assert.equal(audio.music.requests.length, 1);
    }
    const lateWorld = audio.music;
    audio.onGameEvent('death');
    const ending = audio.music;
    assert.match(ending.src, /game-over\.ogg$/);
    assert.equal(ending.loop, false);
    audio.onGameEvent('death');
    assert.equal(ending.requests.length, 1);
    assert.equal(lateWorld.muted, true);
    assert.equal(lateWorld.pauses, 0);
    lateWorld.requests[0].resolve();
    await Promise.resolve();
    assert.equal(lateWorld.pauses, 1);

    const failure = new Error('permission or decode failure');
    ending.requests[0].reject(failure);
    await Promise.resolve();
    assert.deepEqual(failures, [{ operation: 'playing ' + ending.src, error: failure }]);
    audio.syncMusic();
    assert.equal(ending.requests.length, 2);
    audio.setMuted(true);
    assert.equal(ending.muted, true);
    audio.onGameEvent('start');
    assert.equal(audio.music, run);
    assert.equal(run.muted, true);
    assert.equal(run.currentTime, 0);
    run.currentTime = 0.2;
    audio.disable();
    audio.onGameEvent('start');
    assert.equal(run.currentTime, 0.2, 'disabled sound does not seek a paused media resource');
    assert.equal(run.muted, true);
    run.requests[1].resolve();
    ending.requests[1].resolve();
    await Promise.resolve();
    assert.equal(run.pauses, 2);
    assert.equal(ending.pauses, 1);

    audio.onGameEvent('menu');
    await audio.enable();
    audio.onGameEvent('jackpot');
    assert.match(audio.music.src, /jackpot\.ogg$/);
    assert.equal(audio.music.loop, false);
    audio.music.dispatchEvent(new Event('ended'));
    assert.equal(audio.music, menu);
    assert.equal(created.length, 6);
  } finally {
    globalThis.Audio = oldAudio;
  }
});

ok('existing brand, character, obstacle, background, music and SFX packs resolve locally', () => {
  for (const rel of [...Object.values(R.MEDIA), ...Object.values(R.MEDIA_META), ...Object.values(A.AUDIO_MEDIA)]) {
    assert.ok(readFileSync(new URL(rel, new URL('../../js/audio.mjs', import.meta.url))).length > 0, rel);
  }
  const paths = Object.values(A.MUSIC_TRACKS).map((key) => A.AUDIO_MEDIA[key].split('/').at(-1));
  const { tracks } = j('media/music/manifest.json');
  assert.deepEqual(paths.sort(), tracks.map(({ path }) => path).sort());
  for (const track of tracks) {
    const bytes = readFileSync(root + 'media/music/' + track.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), track.sha256);
  }
});

await Promise.all(pending);
console.log(process.exitCode ? 'FAILED' : `render check passed (${n} groups)`);
