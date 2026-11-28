import assert from 'node:assert/strict';

// These controlled snapshots run against the same browser-served modules and assets as the site.
// Canvas drawing and audio decoding use the browser's native implementations.
export async function renderFixtures(page, base, screenshot) {
  await page.goto(base + '/');
  await page.waitForFunction(() => !!globalThis.peperunPractice);
  const result = await page.evaluate(async () => {
    const [gfx, rules, session] = await Promise.all([
      import('/web/js/render.mjs'), import('/game/engine.mjs'), import('/web/js/session.mjs'),
    ]);
    const sprites = await gfx.loadSprites(location.origin + '/web/js/render.mjs');
    const canvas = document.createElement('canvas');
    canvas.width = gfx.LOGICAL_W;
    canvas.height = gfx.LOGICAL_H;
    const proof = document.createElement('canvas');
    proof.id = 'browser-review-render';
    proof.width = 912;
    proof.height = 630;
    document.body.append(proof);
    const panel = proof.getContext('2d');
    panel.fillStyle = '#101710';
    panel.fillRect(0, 0, proof.width, proof.height);
    panel.imageSmoothingEnabled = false;
    const label = (words, x, y) => {
      panel.font = '13px monospace';
      panel.fillStyle = 'white';
      panel.fillText(words, x, y);
    };

    const renderer = new gfx.Renderer(canvas, sprites, { reducedMotion: false });
    const draws = [];
    const native = renderer.ctx.drawImage;
    renderer.ctx.drawImage = function (image, ...args) {
      draws.push({ asset: new URL(image.src).pathname.split('/').at(-1), args });
      return Reflect.apply(native, this, [image, ...args]);
    };
    const view = session.snapshot(rules.createRun(17));
    const draw = (state, instance = renderer) => {
      draws.length = 0;
      instance.draw({ ...view, ...state });
      return draws.slice();
    };
    const onAtlas = (calls, asset) => calls.filter(call => call.asset === asset).map(call => call.args);
    const pickCharacter = calls => onAtlas(calls, 'characters.png')[0];
    const skinRows = [];
    for (let id = 0; id <= 20; id++) {
      const sprite = pickCharacter(draw({ skinId: id }));
      skinRows.push(sprite[1] / 64);
      const x = 16 + (id % 11) * 81;
      const y = 27 + Math.floor(id / 11) * 82;
      panel.drawImage(canvas, 64, 124, 64, 64, x, y, 64, 64);
      label('ID ' + id, x, y + 74);
    }
    label('CLASSIC + 20 PERMANENT SKINS', 16, 19);
    const normal = pickCharacter(draw({ skinId: 5 }));
    const statusRenderer = new gfx.Renderer(canvas, sprites, { reducedMotion: false });
    const royal = pickCharacter(draw({ skinId: 5, royal: true, livesLeft: 1 }, statusRenderer));
    panel.drawImage(canvas, 64, 122, 64, 66, 16 + 10 * 81, 107, 64, 66);
    label('Royal', 16 + 10 * 81, 183);
    // Inventory display and renderer are independent: the Royal crown is drawn over the equipped row.
    const engineBoxes = new Set(Array.from({ length: 21 }, (_, id) => JSON.stringify(rules.playerHitbox(id, false))));
    const worldSamples = [];
    const groundSeams = [];
    for (const [index, distance] of [0, 399999, 400000, 999999, 1000000, 1200000].entries()) {
      const background = onAtlas(draw({ distanceMm: distance }), 'backgrounds.png');
      worldSamples.push([distance, gfx.worldIdAt(sprites.meta.backgrounds, distance), background[0][1]]);
      if (distance === 400000 || distance === 1000000) {
        const seam = sprites.meta.backgrounds.transitions[distance === 400000 ? 0 : 1].ground;
        groundSeams.push(background.some(args =>
          args[0] === seam.x && args[1] === seam.y && args[2] === seam.width && args[3] === seam.height && args[5] === gfx.GROUND_Y));
      }
      const x = (index % 3) * 304;
      const y = 210 + Math.floor(index / 3) * 100;
      label((distance / 1000).toFixed(3) + ' m', x + 8, y);
      panel.drawImage(canvas, x, y + 6, 304, 69);
    }

    const obstacles = Object.entries(rules.OBSTACLE_KINDS).map(([kind, geometry], index) => ({
      kind, xPx: 115 + index * 180, ...geometry,
    }));
    const frames = [0, 8, 15, 22].map(tick => ({
      tick,
      obstacles: onAtlas(draw({ tick, obstacles }), 'obstacles-atlas.png'),
      characterColumn: pickCharacter(draw({ tick }))[0] / 64,
    }));
    const freshPose = (fields) => {
      const pose = new gfx.Renderer(canvas, sprites);
      draws.length = 0;
      pose.draw({ ...view, ...fields });
      return pickCharacter(draws)[0] / 64;
    };
    const poseColumns = {
      run: freshPose({}),
      duck: freshPose({ ducking: true }),
      rise: freshPose({ heightPx: 33, vyQ8: 128 }),
      fall: freshPose({ heightPx: 33, vyQ8: -128 }),
    };
    draw({ obstacles });
    const collision = canvas.getContext('2d');
    collision.lineWidth = 1;
    collision.strokeStyle = '#ff5269';
    const rects = obstacles.map(o => [112 + o.xPx, 184 - o.bottomPx - o.heightPx, o.widthPx, o.heightPx]);
    for (const [x, y, w, h] of rects) collision.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    collision.strokeStyle = '#61f6ff';
    collision.strokeRect(80.5, 140.5, 31, 43);
    label('AUDIT OVERLAY  player (cyan)  obstacle bounds (red)', 16, 414);
    panel.drawImage(canvas, 0, 422);

    let paid = rules.createPaidRun(rules.practiceSeed(17), true);
    let revivedAt = null, revivedState = null, beforeRevive = null;
    for (let i = 0; paid.alive && i < 1500; i++) {
      const prior = paid;
      paid = rules.stepRun(prior, 0);
      if (paid.savedAtTick > 0 && revivedAt === null) {
        beforeRevive = session.snapshot(prior);
        revivedAt = paid.savedAtTick;
        revivedState = session.snapshot(paid);
      }
    }
    draw(beforeRevive);
    const effect = onAtlas(draw(revivedState), 'character-effects.png').length;
    panel.drawImage(canvas, 64, 120, 64, 64, 8, 433, 64, 64);
    label('Revive pulse', 8, 513);
    const reduced = new gfx.Renderer(canvas, sprites, { reducedMotion: true });
    const reducedFrames = [0, 8, 15].map(tick => onAtlas(draw({ tick, obstacles }, reduced), 'obstacles-atlas.png'));
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Show the renderer's own automatic reduced-motion behavior as well.
    const automaticReduced = new gfx.Renderer(canvas, sprites).reduced;

    globalThis.browserReviewRevivedState = revivedState;
    return { skinRows, sameRoyalRow: normal[1] === royal[1], distinctEngineBoxes: engineBoxes.size, worldSamples, groundSeams, frames, poseColumns,
      rects, overheadBottom: rects.at(-1)[1] + rects.at(-1)[3], effect, revivedAt, deadAt: paid.deathTick, livesLeft: paid.livesLeft,
      reducedMotion, automaticReduced, reducedFrames };
  });
  assert.deepEqual(result.skinRows, Array.from({ length: 21 }, (_, i) => i));
  assert.ok(result.sameRoyalRow);
  assert.equal(result.distinctEngineBoxes, 1);
  assert.deepEqual(result.worldSamples.map(([, world]) => world),
    ['lily-marsh', 'lily-marsh', 'neon-rooftops', 'neon-rooftops', 'ruined-observatory', 'ruined-observatory']);
  assert.equal(new Set(result.worldSamples.map(([, , atlasY]) => atlasY)).size, 3);
  assert.deepEqual(result.groundSeams, [true, true]);
  assert.deepEqual(result.poseColumns, { run: 0, duck: 4, rise: 6, fall: 7 });
  assert.ok(new Set(result.frames.map(frame => frame.characterColumn)).size > 1, 'Run sprite never advanced');
  for (const [index, rect] of result.rects.entries()) {
    for (const frame of result.frames) assert.deepEqual(frame.obstacles[index].slice(4), rect);
    assert.ok(new Set(result.frames.map(frame => frame.obstacles[index][0])).size > 1, 'Obstacle sprite never advanced');
  }
  assert.equal(result.overheadBottom, 154);
  assert.ok(result.reducedMotion && result.automaticReduced);
  assert.deepEqual(result.reducedFrames[0], result.reducedFrames[1]);
  assert.deepEqual(result.reducedFrames[0], result.reducedFrames[2]);
  assert.ok(result.revivedAt > 0 && result.deadAt > result.revivedAt && result.livesLeft === 0 && result.effect > 0);
  await screenshot(page.locator('#browser-review-render'));
  return {
    skinRows: result.skinRows, royalOverlayPreservesRow: result.sameRoyalRow, sharedHitbox: true,
    worlds: result.worldSamples, groundSeams: result.groundSeams, poseColumns: result.poseColumns, obstacleRectangles: result.rects, reducedMotion: result.automaticReduced,
    royalCollision: { revivedAt: result.revivedAt, terminalCollision: result.deadAt, remainingLives: result.livesLeft, effectDraws: result.effect },
  };
}

export async function reviveAudio(page) {
  await page.evaluate(async () => {
    const { GameAudio, resolveCue } = await import('/web/js/audio.mjs');
    const { PracticeSession } = await import('/web/js/session.mjs');
    const { createPaidRun, practiceSeed, stepRun } = await import('/game/engine.mjs');
    const audio = new GameAudio(location.origin + '/web/js/audio.mjs');
    let scheduled = [];
    const session = new PracticeSession({
      engine: { createRun: () => createPaidRun(practiceSeed(17), true), stepRun },
      controls: { consume: () => 0, releaseAll() {} },
      records: {},
      seedFn: () => 17,
      onEvent(type) { if (type === 'revive') scheduled = audio.onGameEvent(type); },
    });
    document.querySelector('#browser-review-render').addEventListener('click', async () => {
      await audio.enable();
      session.start();
      for (let i = 0; i < globalThis.browserReviewRevivedState.tick; i++) session.tick();
      globalThis.browserReviewReviveAudio = { scheduled, state: audio.ctx?.state, sampleRate: audio.buffer?.sampleRate,
        cue: resolveCue(audio.cues, 'revive')?.name, savedAtTick: session.cur.savedAtTick };
    }, { once: true });
  });
  await page.locator('#browser-review-render').click();
  await page.waitForFunction(() => !!globalThis.browserReviewReviveAudio);
  const result = await page.evaluate(() => globalThis.browserReviewReviveAudio);
  assert.deepEqual(result.scheduled, ['revive']);
  assert.equal(result.state, 'running');
  assert.equal(result.cue, 'revive');
  assert.ok(result.sampleRate > 0 && result.savedAtTick > 0);
  return result;
}
