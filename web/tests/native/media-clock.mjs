import assert from 'node:assert/strict';
import { watch } from '../../../test/browser-review/gameplay.mjs';

// Some headless audio outputs report currentTime in larger increments than
// the shared media probe's 120 ms sample. Wait for an actual clock change.
export async function mediaClocks(page, base) {
  const watcher = watch(page, base);
  try {
    await page.goto(base);
    await page.evaluate(async () => {
      const { GameAudio } = await import('/web/js/audio.mjs');
      const audio = globalThis.probeAudio = new GameAudio(new URL('/web/js/audio.mjs', location.href));
      const button = document.createElement('button');
      button.id = 'probe-audio';
      button.textContent = 'Test media clock';
      document.body.append(button);
      button.addEventListener('click', () => audio.enable(), { once: true });
    });
    await page.locator('#probe-audio').click();
    const results = [];
    for (const [track, event, world] of [
      ['menu'],
      ['run', 'start'],
      ['neon-rooftops', null, 'neon-rooftops'],
      ['ruined-observatory', null, 'ruined-observatory'],
      ['gameOver', 'death'],
      ['menu', 'menu'],
      ['jackpot', 'jackpot'],
    ]) {
      const before = await page.evaluate(({ event, world }) => {
        if (event) probeAudio.onGameEvent(event);
        if (world) probeAudio.updateWorld(world);
        return probeAudio.music.currentTime;
      }, { event, world });
      await page.waitForFunction(({ track, before }) => {
        const { music } = probeAudio;
        return probeAudio.track === track && !music.paused && !music.error && music.currentTime > before;
      }, { track, before }, { timeout: 3000 });
      const sample = await page.evaluate(() => {
        const { music } = probeAudio;
        return { path: new URL(music.src).pathname, time: music.currentTime, duration: music.duration };
      });
      assert.ok(sample.time > before && sample.time <= sample.duration);
      results.push({ track, before, ...sample });
    }
    await page.evaluate(() => probeAudio.disable());
    const diagnostics = watcher.diagnostics;
    assert.deepEqual([...diagnostics.requestFailures, ...diagnostics.httpErrors, ...diagnostics.pageErrors, ...diagnostics.consoleErrors], []);
    return { results, diagnostics };
  } finally { watcher.stop(); }
}
