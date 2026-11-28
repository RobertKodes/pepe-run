import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../../tools/common.mjs';
import { createStaticHandler } from '../../tools/static-server.mjs';
import { staticResponse } from './static-response.mjs';

const [driver, executable] = process.argv.slice(2);
if (!driver || !executable) throw new Error('Pass paths to Playwright Core entry point and Chromium binary');
const { chromium } = (await import(pathToFileURL(resolve(driver)))).default;
const serve = await createStaticHandler(join(ROOT, 'dist'));
const scratch = join(ROOT, 'test/scratch');
await mkdir(scratch, { recursive: true });
const origin = 'https://practice-fixture.test';

for (const mobile of [false, true]) {
  const profile = await mkdtemp(join(scratch, 'browser-profile-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      executablePath: resolve(executable), headless: true,
      args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking', '--disable-gpu'],
      viewport: mobile ? { width: 393, height: 852 } : { width: 1366, height: 768 },
      deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile,
    });
    const failures = [], delivered = new Set();
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) {
        failures.push('Unexpected network request ' + url.origin);
        await route.abort();
        return;
      }
      const result = await staticResponse(serve, url.pathname + url.search, {
        method: request.method(), headers: request.headers(),
      });
      if (result.status >= 400) failures.push('Missing ' + url.pathname);
      delivered.add(url.pathname);
      await route.fulfill({ ...result, headers: Object.fromEntries(result.headers) });
    });
    const page = context.pages()[0];
    page.on('pageerror', error => failures.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') failures.push(message.text());
    });
    await page.goto(origin + (mobile ? '/web/' : '/'), { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelector('#api-status')?.textContent.includes('Not connected'), null, { timeout: 2000 });
    if (mobile) await page.getByRole('button', { name: 'Play practice' }).tap();
    else await page.keyboard.press('Enter');
    const stage = page.locator('#stage');
    await page.waitForFunction(() => document.querySelector('#stage')?.dataset.phase === 'running');
    if (mobile) {
      await page.locator('#btn-jump').tap();
      await page.locator('#btn-duck').tap();
    } else {
      await page.keyboard.press('Space');
      await page.keyboard.down('ArrowDown');
      await page.waitForFunction(() => document.querySelector('#stage')?.dataset.ducking === 'true');
      await page.keyboard.up('ArrowDown');
    }
    await page.waitForFunction(() => Number.parseInt(document.querySelector('#hud-distance')?.textContent) >= 3);
    await page.locator('#sound').click();
    await page.waitForFunction(() => document.querySelector('#sound')?.getAttribute('aria-pressed') === 'true');
    await page.waitForFunction(() => document.querySelector('#stage')?.dataset.phase === 'dead', null, { timeout: 20000 });
    assert.equal(await stage.getAttribute('data-phase'), 'dead');
    assert.ok(await page.evaluate(() => Object.keys(localStorage).includes('peperun.practice.v1')));
    for (const path of ['/game/engine.mjs', '/media/characters/characters.png',
      '/media/backgrounds/backgrounds.png', '/media/obstacles/obstacles-atlas.png', '/media/sfx/cues.wav']) {
      assert.ok(delivered.has(path), path);
    }
    assert.deepEqual(failures, []);
    console.log(`PASS Chromium ${mobile ? 'mobile touch emulation' : 'desktop keyboard'}: guest run, controls, audio load, game over and local record`);
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
}
