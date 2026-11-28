import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createStaticHandler } from '../../../tools/static-server.mjs';
import { gameplay, watch } from '../../../test/browser-review/gameplay.mjs';
import { renderFixtures, reviveAudio } from '../../../test/browser-review/render-fixtures.mjs';
import { mediaPlayback, touchCancellation } from '../../../test/browser-review/media.mjs';
import { audioLifecycle } from './audio.mjs';
import { mediaClocks } from './media-clock.mjs';
import { mountedNative } from './mounted.mjs';
import { browserSources, sha256 } from './source.mjs';

const { values: options } = parseArgs({ options: {
  'firefox-mock-audio': { type: 'boolean' }, 'mounted-only': { type: 'boolean' }, browser: { type: 'string', multiple: true }, driver: { type: 'string' }, output: { type: 'string', default: 'test/scratch/native.json' },
} });
assert.ok(options.driver, 'Pass --driver /path/to/playwright-core/index.mjs');
const entry = pathToFileURL(resolve(options.driver));
const driver = (await import(entry)).default;
const { version: driverVersion } = JSON.parse(await readFile(new URL('./package.json', entry)));
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const sources = await browserSources();
execFileSync(process.execPath, ['tools/build-site.mjs'], { stdio: 'inherit' });
const buildManifest = await readFile('dist/SHA256SUMS', 'utf8');
const server = createServer(await createStaticHandler('dist'));
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const result = { schema: 'peperun.native-browser/1', sourceCommit, sources, buildManifest,
  buildSha256: sha256(buildManifest), driverVersion, physicalDevices: 'not tested', engines: {}, checks: {} };
const clean = value => String(value).replaceAll(base, '<local>').replaceAll(process.cwd() + '/', '');
async function record(name, run, diagnostic = () => undefined) {
  try {
    const observed = await run();
    const status = observed?.status === 'limited' ? 'limited' : 'pass';
    result.checks[name] = { status, observed };
    console.log(status.toUpperCase(), name);
  } catch (error) {
    const detail = clean((error.stack || error) + (error.cause ? '\n' + error.cause.stack : '')).slice(0, 2400);
    result.checks[name] = { status: 'fail', detail, diagnostics: await diagnostic() };
    console.error('FAIL', name, detail);
  }
}
const noImage = async () => {};
try {
  for (const name of options['browser'] ?? (options['mounted-only'] ? ['chromium'] : ['chromium', 'firefox', 'webkit'])) {
    let browser;
    try {
      assert.ok(['chromium', 'firefox', 'webkit'].includes(name));
      browser = await driver[name].launch({ timeout: 15000, ...(name === 'firefox' && {
        firefoxUserPrefs: { 'network.proxy.type': 0,
          ...(options['firefox-mock-audio'] && { 'media.cubeb.force_mock_context': true }) },
      }) });
    } catch (error) {
      result.engines[name] = { status: 'unavailable', reason: clean(error.message).split('\n').filter(line =>
        /library|libraries|dependencies|not found|ENOENT|executable|lib[^ ]+\.so/i.test(line)).join('\n').slice(0, 1200) || 'Launch failed' };
      console.log('UNAVAILABLE', name, result.engines[name].reason);
      continue;
    }
    result.engines[name] = { status: 'executed', version: browser.version(),
      ...(name === 'firefox' && options['firefox-mock-audio'] && { audioOutput: 'Gecko mock Cubeb device' }) };
    try {
      // Chromium supplies all four required assembled input modes. The other
      // engines, if installed, also exercise the shipped free-play surface.
      if (name === 'chromium') {
        const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, hasTouch: true });
        try { await record('chromium-mounted', () => mountedNative(context, base)); }
        finally { await context.close(); }
      }
      if (options['mounted-only']) continue;
      if (name === 'chromium') {
        const context = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
        try { await record('chromium-audio-lifecycle', async () => audioLifecycle(await context.newPage(), base)); }
        finally { await context.close(); }
      }
      for (const [profile, width, height] of [['desktop', 1366, 768], ['portrait', 393, 852], ['landscape', 852, 393]]) {
        const hasTouch = profile !== 'desktop';
        const context = await browser.newContext({ viewport: { width, height }, hasTouch, isMobile: hasTouch && name !== 'firefox' });
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(8000);
          page.setDefaultNavigationTimeout(12000);
          const watcher = watch(page, base);
          const metrics = [], runRequests = [];
          const requestTrace = (kind, request, detail) => {
            if (new URL(request.url()).pathname === '/media/music/run.ogg') {
              runRequests.push({ kind, range: request.headers().range, phase: metrics.at(-1)?.progress, detail });
            }
          };
          page.on('request', request => requestTrace('request', request));
          page.on('response', response => requestTrace('response', response.request(), response.status()));
          page.on('requestfinished', request => requestTrace('finished', request));
          page.on('requestfailed', request => requestTrace('failed', request, request.failure()?.errorText));
          const key = name + '-' + profile;
          try {
            await record(key + '-practice', async () => {
              const practice = await gameplay(page, base, name, profile, noImage, metrics, watcher,
                (test, _context, run) => record(key + '-' + test, run));
              return { practice, metrics, runRequests, diagnostics: watcher.diagnostics };
            }, () => ({ metrics, runRequests, ...watcher.diagnostics }));
          } finally { watcher.stop(); }
          if (hasTouch) await record(key + '-cancel', () => touchCancellation(page, base, name));
        } finally { await context.close(); }
      }
      const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, reducedMotion: 'reduce' });
      try {
        const page = await context.newPage();
        await record(name + '-worlds', () => renderFixtures(page, base, noImage));
        await record(name + '-revive', () => reviveAudio(page));
        await record(name + '-media', () => mediaPlayback(page, base),
          () => page.evaluate(() => globalThis.reviewMediaResults ?? null).catch(() => null));
        if (name === 'firefox' && options['firefox-mock-audio']) {
          await record(name + '-media-clock', () => mediaClocks(page, base));
        }
      } finally { await context.close(); }
    } finally { await browser.close(); }
  }
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  const after = await browserSources();
  for (const [path, digest] of Object.entries(sources)) assert.equal(after[path], digest, 'Changed during native execution: ' + path);
  await writeFile(options.output, JSON.stringify(result, null, 2) + '\n');
}
if ((result.engines.chromium && !result.checks['chromium-mounted']) ||
    Object.values(result.checks).some(check => check.status === 'fail')) process.exitCode = 1;
