import assert from 'node:assert/strict';

export function watch(page, base) {
  const result = { consoleWarnings: [], consoleErrors: [], pageErrors: [], requestFailures: [], httpErrors: [], audioRequests: [] };
  const record = (kind, text) => {
    if (result[kind].length < 25) result[kind].push(text.replaceAll(base, '<local>').slice(0, 380));
  };
  let phase = 'exercise';
  const listeners = {
    console(message) {
      if (message.type() === 'warning') record('consoleWarnings', message.text());
      if (message.type() === 'error') record('consoleErrors', '[' + phase + '] ' + message.text());
    },
    pageerror(error) { record('pageErrors', error.message); },
    requestfailed(request) {
      record('requestFailures', '[' + phase + '] ' + request.url() + ' ' + request.failure()?.errorText);
    },
    response(response) {
      if (response.status() >= 400) record('httpErrors', response.status() + ' ' + response.url());
      const path = new URL(response.url()).pathname;
      if (/^\/media\/(sfx|music)\//.test(path)) record('audioRequests', response.status() + ' ' + path);
    },
  };
  for (const [event, listener] of Object.entries(listeners)) page.on(event, listener);
  return {
    diagnostics: result,
    mark: name => { phase = name; },
    stop: () => { for (const [event, listener] of Object.entries(listeners)) page.off(event, listener); },
  };
}

async function boot(page, base) {
  const response = await page.goto(base + '/');
  await page.waitForFunction(() => !!globalThis.peperunPractice);
  return response;
}

function observeAudio() {
  const review = { sources: [], playback: [], pointers: [], keys: [], terminal: [] };
  for (const type of ['keydown', 'keyup']) addEventListener(type, e => { if (e.isTrusted) review.keys.push({ type, code: e.code, target: e.target.id }); });
  const drawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function(image, ...args) {
    if (this.canvas.id === 'playfield' && image.src?.endsWith('/character-effects.png') && document.querySelector('#stage')?.dataset.phase === 'dead') review.terminal.push({ at: performance.now(), column: args[0], tick: globalThis.peperunPractice?.session.cur?.tick });
    return Reflect.apply(drawImage, this, [image, ...args]);
  };
  for (const type of ['pointerdown', 'touchstart']) {
    globalThis.addEventListener(type, event => {
      if (event.isTrusted) review.pointers.push({ type, target: event.target.id, pointerType: event.pointerType });
    }, { passive: true });
  }
  globalThis.browserReviewAudio = review;
  const sources = globalThis.AudioBufferSourceNode?.prototype;
  if (sources) {
    const start = sources.start;
    sources.start = function (when, offset, duration) {
      review.sources.push({ when, offset, duration, sampleRate: this.buffer?.sampleRate });
      return Reflect.apply(start, this, arguments);
    };
  }
  const AudioClass = globalThis.Audio;
  globalThis.Audio = class extends AudioClass {
    constructor(...args) {
      super(...args);
      for (const event of ['playing', 'pause', 'error']) {
        this.addEventListener(event, () => review.playback.push({ event, path: new URL(this.src).pathname }));
      }
    }
  };
}

async function phase(page, expected) {
  await page.waitForFunction(phase => document.querySelector('#stage').dataset.phase === phase, expected, { timeout: 25000 });
}

async function stateText(page, selector, regex) {
  const observed = await page.locator(selector).textContent();
  assert.match(observed, regex);
  return observed;
}

export async function gameplay(page, base, engine, label, screenshot, metrics, watcher, record) {
  const mobile = label !== 'desktop';
  const interact = (selector) => mobile ? page.locator(selector).tap() : page.locator(selector).click();
  const log = watcher.diagnostics;
  const metric = { context: engine + '-' + label, diagnostics: log };
  metrics.push(metric);
  await page.addInitScript(observeAudio);
  await boot(page, base);
  const geometry = await page.evaluate(async () => {
    const canvas = document.querySelector('#playfield');
    const rectangle = canvas.getBoundingClientRect();
    const { computeViewport } = await import('/web/js/render.mjs');
    const viewport = computeViewport(canvas.width, canvas.height);
    const context = canvas.getContext('2d');
    const clipRects = [];
    const original = context.rect;
    context.rect = function (...args) {
      clipRects.push(args);
      return Reflect.apply(original, this, args);
    };
    try { await new Promise(resolve => requestAnimationFrame(resolve)); }
    finally { context.rect = original; }
    const targets = ['#btn-jump', '#btn-duck'].map(id => {
      const rect = document.querySelector(id).getBoundingClientRect();
      return [rect.width, rect.height];
    });
    return {
      css: [rectangle.width, rectangle.height], backing: [canvas.width, canvas.height],
      clipRects, touchTargetsCss: targets,
      expectedClip: [viewport.offX, viewport.offY, viewport.pxW, viewport.pxH],
      window: [innerWidth, innerHeight], dpr: devicePixelRatio, points: navigator.maxTouchPoints,
      visible: [viewport.logicalW, viewport.logicalH], aheadPx: viewport.aheadPx,
      contentCssWidth: viewport.pxW / devicePixelRatio, horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  metric.geometry = geometry;
  assert.equal(geometry.aheadPx, 800);
  assert.deepEqual(geometry.visible, [912, 208]);
  assert.ok(geometry.horizontalOverflow <= 1, 'Horizontal overflow');
  if (!mobile) assert.equal(geometry.points, 0);
  assert.deepEqual(geometry.clipRects.at(-1), geometry.expectedClip);
  if (mobile) assert.ok(geometry.touchTargetsCss.every(([w, h]) => w >= 44 && h >= 44), 'Touch target below 44 CSS px');
  await stateText(page, '#api-status', /Not connected/);
  await stateText(page, '#jackpot', /Not connected/);
  await stateText(page, '#verified-empty', /Not connected/);
  await stateText(page, '#hof-empty', /Not connected/);
  await stateText(page, '#swap-state', /Not connected/);
  await stateText(page, '#royal-state', /Not connected/);
  await stateText(page, '#disc-split', /totalSupply unchanged/);
  assert.equal(await page.locator('#shop li').count(), 20);
  assert.equal(await page.locator('[data-paid]:disabled[aria-disabled="true"]').count(), 22);
  assert.equal(log.audioRequests.length, 0, 'Audio loaded before user opt-in');

  await interact('#sound');
  await page.waitForFunction(() => document.querySelector('#sound').getAttribute('aria-pressed') === 'true');
  if (mobile) await interact('#primary'); else { await page.locator('#primary').focus(); await page.keyboard.press('Enter'); }
  await phase(page, 'running');
  // Move keyboard focus from the native Play button onto the canvas before game keys.
  if (!mobile) await page.locator('#hud-distance').click();
  metric.progress = 'jump';
  if (mobile) await interact('#btn-jump'); else await page.keyboard.press('Space');
  await page.waitForFunction(() => globalThis.peperunPractice.session.cur.heightPx > 0);
  await page.waitForFunction(() => globalThis.peperunPractice.session.cur.heightPx === 0);

  metric.progress = 'duck';
  let holdMethod = 'keyboard hold';
  if (!mobile) {
    await page.keyboard.down('ArrowDown');
    try {
      await page.waitForFunction(() => globalThis.peperunPractice.session.cur.ducking);
      await page.waitForFunction(() => document.querySelector('#stage').dataset.ducking === 'true');
    } finally { await page.keyboard.up('ArrowDown'); }
  } else if (engine === 'chromium') {
    holdMethod = 'Chromium CDP touchStart/touchEnd hold';
    const control = page.locator('#btn-duck');
    await control.scrollIntoViewIfNeeded();
    const rect = await control.boundingBox();
    const input = await page.context().newCDPSession(page);
    const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    try {
      await page.waitForFunction(() => globalThis.peperunPractice.session.cur.ducking);
      await page.waitForFunction(() => document.querySelector('#btn-duck').getAttribute('aria-pressed') === 'true');
    } finally {
      await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await input.detach();
    }
  } else {
    holdMethod = 'browser touchscreen tap (duck cue confirms latched duck)';
    await interact('#btn-duck');
  }
  await page.waitForFunction(() => !globalThis.peperunPractice.session.cur.ducking);
  metric.progress = 'screenshot';
  // Let the first obstacle enter the viewport before capturing the live canvas.
  await page.waitForFunction(() => globalThis.peperunPractice.session.cur.distanceMm >= 17500, null, { timeout: 15000 });
  watcher.mark('screenshot');
  try {
    await screenshot(page.locator('#play'));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  } finally { watcher.mark('exercise'); }
  metric.progress = 'death';
  await phase(page, 'dead');
  const perf = await page.evaluate(() => globalThis.peperunPerf.stats());
  metric.frameTimes = perf;
  assert.ok(perf.frames > 0, 'No running frame samples');
  const best = await page.locator('#hud-best').textContent();
  const run = await page.evaluate(() => {
    const { cur, result } = globalThis.peperunPractice.session;
    return { meters: cur.distanceMm / 1000, tick: cur.tick, alive: cur.alive, newBest: result.newBest };
  });
  assert.equal(run.alive, false);
  assert.equal(run.newBest, true);
  assert.ok(run.meters >= 29);
  assert.equal(await page.locator('#ranking li').count(), 1);
  assert.ok(await page.locator('#achievements .got').count() > 0);

  metric.inputTrace = await page.evaluate(() => ({ keys: browserReviewAudio.keys, pointers: browserReviewAudio.pointers }));
  metric.achievements = await page.locator('#achievements').textContent();
  const cues = await (await page.request.get(base + '/media/sfx/cues.json')).json();
  const audio = await page.evaluate(() => globalThis.browserReviewAudio);
  if (mobile) {
    metric.nativeTouchInputs = audio.pointers.filter(e => e.type === 'touchstart' || e.pointerType === 'touch');
    for (const target of ['primary', 'btn-jump', 'btn-duck']) {
      assert.ok(metric.nativeTouchInputs.some(e => e.target === target), 'No trusted touch event on #' + target);
    }
  }
  metric.audio = {
    cues: audio.sources.map(source => {
      const cue = Object.entries(cues).find(([, interval]) => interval[0] === Math.round(source.offset * 1000));
      return cue?.[0] ?? 'unknown';
    }),
    mediaEvents: audio.playback,
  };
  for (const cue of ['start', 'jump', 'duck', 'landing', 'death', 'best']) {
    assert.ok(metric.audio.cues.includes(cue), 'Missing scheduled cue ' + cue);
  }
  const deathIndex = metric.audio.cues.indexOf('death');
  const next = audio.sources[deathIndex + 1];
  assert.equal(metric.audio.cues[deathIndex + 1], 'best');
  metric.audio.deathBestGapMs = Math.round(1000 * (next.when - audio.sources[deathIndex].when - audio.sources[deathIndex].duration));
  assert.equal(metric.audio.deathBestGapMs, 120);
  assert.ok(audio.playback.some(e => e.event === 'playing' && e.path.endsWith('/run.ogg')), 'Run music did not emit playing');

  if (!mobile) {
    await record('practice-terminal-animation', metric.context, () => checkTerminalAnimation(page));
    await record('practice-game-over-music', metric.context, async () => {
      const tracks = await page.evaluate(() => globalThis.browserReviewAudio.playback.filter(e => e.event === 'playing').map(e => e.path));
      assert.ok(tracks.some(path => path.endsWith('/game-over.ogg')), 'Tracks with native playing event after collision: ' + tracks.join(', '));
      return tracks;
    });
  }
  metric.progress = 'mute';
  await interact('#sound');
  await page.waitForFunction(() => document.querySelector('#sound').getAttribute('aria-pressed') === 'false');
  // Wait for the app's replay guard, avoiding a flaky click before it accepts a new run.
  await page.waitForFunction(() => performance.now() - globalThis.peperunPractice.session.deadAt >= 450);
  if (mobile) await interact('#primary'); else { await page.locator('#primary').focus(); await page.keyboard.press('Enter'); }
  await phase(page, 'running');
  await page.waitForFunction(() => globalThis.peperunPractice.session.cur.tick >= 12);
  assert.equal(await page.evaluate(() => globalThis.browserReviewAudio.sources.length), audio.sources.length, 'Audio cue was scheduled after mute');
  assert.equal(await page.evaluate(() => globalThis.browserReviewAudio.playback.filter(e => e.event === 'playing').length),
    audio.playback.filter(e => e.event === 'playing').length, 'Music resumed after mute');
  if (!mobile) await page.locator('#hud-distance').click();
  if (mobile) await interact('#pause'); else await page.keyboard.press('KeyP');
  await phase(page, 'paused');
  metric.progress = 'reload';
  // Reload while paused to preserve exactly one completed run.
  watcher.mark('reload');
  await boot(page, base);
  assert.equal(await page.locator('#hud-best').textContent(), best);
  assert.equal(await page.locator('#plays').textContent(), '1');
  assert.equal(await page.locator('#ranking li').count(), 1);
  assert.equal(await page.locator('#verified li').count(), 0);
  // Preserve aborted old-page media requests in diagnostics. Require successful playback
  // and allow only the browser cancelling that specific resource during the deliberate reload.
  const reloadCancels = log.requestFailures.filter(message =>
    /^\[reload\] .*\/media\/music\/run\.ogg (net::ERR_ABORTED|NS_BINDING_ABORTED|Cancelled)$/.test(message));
  // Playwright's WebKit screenshot utility inserts an inline style to sync animations.
  // The site CSP blocks it. Keep the messages and only attribute this screenshot-phase
  // signature to the harness, leaving the rest of the exercise subject to the full check.
  const screenshotCsp = engine === 'webkit' ? log.consoleErrors.filter(message =>
    /^\[screenshot\] Refused to apply a stylesheet .*style-src directive of the Content Security Policy\.$/.test(message)) : [];
  assert.deepEqual([...log.consoleErrors.filter(message => !screenshotCsp.includes(message)), ...log.pageErrors, ...log.httpErrors,
    ...log.requestFailures.filter(message => !reloadCancels.includes(message))], []);
  metric.reloadMediaCancellations = reloadCancels.length;
  metric.screenshotCspMessages = screenshotCsp.length;
  return { input: mobile ? 'touch' : 'keyboard', duck: holdMethod, run, bestAfterReload: best, paidControlsDisabled: 22 };
}

async function checkTerminalAnimation(page) {
  const result = await page.evaluate(async () => {
    await new Promise(resolve => setTimeout(resolve, 450));
    const samples = browserReviewAudio.terminal;
    return { draws: samples.length, atlasOffsets: [...new Set(samples.map(s => s.column))], terminalTicks: [...new Set(samples.map(s => s.tick))] };
  });
  assert.ok(result.draws > 1 && result.atlasOffsets.length > 1, 'Terminal effect in 450 ms: ' + JSON.stringify(result));
  return result;
}

export async function checkKeyboard(page, base) {
  await boot(page, base);
  await page.keyboard.press('Shift+Tab');
  const order = [await page.evaluate(() => document.activeElement.id)];
  if (order[0] === 'sound') {
    await page.keyboard.press('Shift+Tab');
    order.push(await page.evaluate(() => document.activeElement.textContent.trim()));
  }
  assert.deepEqual(order, ['sound', 'Skip to game']);
  const sound = page.locator('#sound');
  await page.keyboard.press('Tab');
  assert.equal(await sound.evaluate(element => element === document.activeElement), true);
  assert.equal(await page.getByRole('img', { name: 'PEPE RUN playfield' }).count(), 1);
  assert.ok(await page.getByRole('status').count() >= 2);
  await page.keyboard.press('Enter');
  const pressed = await sound.getAttribute('aria-pressed');
  const stage = await page.locator('#stage').getAttribute('data-phase');
  assert.equal(pressed, 'true', 'Enter on focused Sound control left aria-pressed=' + pressed + ' and stage=' + stage);
  assert.equal(stage, 'ready');
  return { order, controls: 'Accessible names and live status roles present. Enter activated the focused Sound button.' };
}

export async function checkCsp(page, base) {
  const response = await boot(page, base);
  const headers = response.headers();
  assert.match(headers['content-security-policy'], /script-src 'self'.*frame-ancestors 'none'/);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');
  const violation = await page.evaluate(() => new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 1200);
    document.addEventListener('securitypolicyviolation', e => {
      clearTimeout(timer);
      resolve({ uri: e.blockedURI, directive: e.effectiveDirective });
    }, { once: true });
    const inline = document.createElement('script');
    inline.textContent = 'window.browserReviewInlineRan = true';
    document.head.append(inline);
  }));
  assert.deepEqual(violation, { uri: 'inline', directive: 'script-src-elem' });
  assert.equal(await page.evaluate(() => !!globalThis.browserReviewInlineRan), false);
  return { violation, frameOptions: 'DENY', nosniff: true };
}
