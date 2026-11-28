import assert from 'node:assert/strict';
import { watch } from '../../../test/browser-review/gameplay.mjs';

// Scene changes call the public GameAudio API. The browser performs the
// media load and playback, while the first run response is held by the probe.
export async function audioLifecycle(page, base) {
  const watcher = watch(page, base);
  page.setDefaultTimeout(8000);
  let release, requestArrived;
  const requested = new Promise(resolve => { requestArrived = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  let requests = 0;
  let routeError;
  await page.route('**/media/music/run.ogg', async route => {
    if (++requests === 1) {
      requestArrived();
      await hold;
    }
    try { await route.continue(); }
    catch (error) { routeError = error.message; }
  });
  try {
    await page.goto(base);
    await page.waitForFunction(() => !!globalThis.peperunPractice);
    await page.evaluate(async () => {
      const { GameAudio } = await import('/web/js/audio.mjs');
      const audio = globalThis.lifecycleAudio = new GameAudio(location.href + 'web/js/audio.mjs');
      const button = document.createElement('button');
      button.id = 'lifecycle-sound';
      button.textContent = 'Test sound';
      document.body.append(button);
      button.addEventListener('click', () => audio.enable(), { once: true });
    });
    await page.locator('#lifecycle-sound').tap();
    await page.evaluate(() => lifecycleAudio.onGameEvent('start'));
    await page.waitForFunction(() => lifecycleAudio.pendingMusic.has(lifecycleAudio.music));
    let timer;
    try {
      await Promise.race([requested, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Browser did not request run.ogg')), 8000);
      })]);
    } finally { clearTimeout(timer); }
    const hidden = await page.evaluate(() => {
      const audio = lifecycleAudio, run = audio.music;
      audio.setHidden(true);
      audio.onGameEvent('death');
      audio.disable();
      audio.enable();
      return { muted: run.muted, pending: audio.pendingMusic.has(run), active: audio.activeMusic !== null };
    });
    assert.deepEqual(hidden, { muted: true, pending: true, active: false });
    await page.setViewportSize({ width: 852, height: 393 });
    const resumed = await page.evaluate(() => {
      const audio = lifecycleAudio;
      audio.setHidden(false);
      audio.onGameEvent('start');
      return { track: audio.track, pending: audio.pendingMusic.has(audio.music), muted: audio.music.muted };
    });
    assert.deepEqual(resumed, { track: 'run', pending: true, muted: false });
    release();
    await page.waitForFunction(() => lifecycleAudio.music.currentTime > 0.12);
    const native = await page.evaluate(() => {
      const audio = lifecycleAudio, run = audio.music;
      audio.disable();
      const paused = run.paused;
      audio.enable();
      return { paused, sameElement: run === audio.music, before: run.currentTime };
    });
    assert.equal(native.paused, true);
    assert.equal(native.sameElement, true);
    await page.waitForFunction(before => lifecycleAudio.music.currentTime > before + 0.12, native.before);
    const time = await page.evaluate(() => {
      const audio = lifecycleAudio;
      const time = audio.music.currentTime;
      audio.disable();
      return time;
    });
    assert.equal(routeError, undefined);
    const diagnostics = watcher.diagnostics;
    assert.deepEqual([...diagnostics.consoleErrors, ...diagnostics.pageErrors, ...diagnostics.httpErrors,
      ...diagnostics.requestFailures], []);
    assert.ok(requests > 0 && diagnostics.audioRequests.some(entry => /^(200|206) .*run\.ogg$/.test(entry)));
    const exerciseDiagnostics = structuredClone(diagnostics);
    // A real same-origin navigation supplies the document's lifecycle
    // event. Save the observation before the old page is discarded.
    await page.evaluate(async () => {
      const { GameAudio } = await import('/web/js/audio.mjs');
      const { setHidden } = GameAudio.prototype;
      GameAudio.prototype.setHidden = function (hidden) {
        if (this !== lifecycleAudio && hidden) sessionStorage.setItem('mainAudioHidden', String(hidden));
        return setHidden.call(this, hidden);
      };
      addEventListener('pagehide', event => sessionStorage.setItem('nativePageHide', String(event.isTrusted)), { once: true });
    });
    watcher.mark('navigation');
    await page.goto(base + '/web/');
    const navigation = await page.evaluate(() => ({
      mainAudioHidden: sessionStorage.getItem('mainAudioHidden') === 'true',
      trustedPageHide: sessionStorage.getItem('nativePageHide') === 'true',
    }));
    assert.deepEqual(navigation, { mainAudioHidden: true, trustedPageHide: true });
    return { hidden, resumed, native, time, requests, diagnostics: exerciseDiagnostics, navigation,
      navigationDiagnostics: diagnostics.requestFailures.filter(message => message.startsWith('[navigation]')),
      visibility: 'Controlled GameAudio.setHidden while startup was pending, plus native pagehide on navigation',
      orientation: 'Chromium touch emulation resized portrait to landscape' };
  } finally {
    release();
    watcher.stop();
  }
}
