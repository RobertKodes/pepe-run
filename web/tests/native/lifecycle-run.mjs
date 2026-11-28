import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStaticHandler } from '../../../tools/static-server.mjs';
import { lifecycle } from './lifecycle.mjs';
import { sha256 } from './source.mjs';
import { lifecycleSources } from './lifecycle-sources.mjs';
const driverPath = process.argv[2];
assert.ok(driverPath, 'Usage: node web/tests/native/lifecycle-run.mjs path/to/playwright/index.mjs');
const driver = (await import(pathToFileURL(resolve(driverPath)))).default;
execFileSync(process.execPath, ['tools/build-site.mjs'], { stdio: 'inherit' });
const server = createServer(await createStaticHandler('dist'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const result = { schema: 'peperun.mounted-lifecycle/1', kind: 'fixture',
  startingCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  physicalDevices: 'not tested', fork: 'not tested', live: 'not tested', sources: await lifecycleSources(),
  buildSha256: sha256(await readFile('dist/SHA256SUMS')), checks: [] };
let browser;
try {
  browser = await driver.chromium.launch({ args: ['--no-sandbox'] });
  result.browser = { name: 'chromium', version: browser.version() };
  for (const [mode, width, height] of [['keyboard', 1366, 768], ['portrait', 393, 852], ['landscape', 852, 393]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: mode !== 'keyboard' });
    try {
      const observed = await lifecycle(context, base, mode);
      result.checks.push({ mode, status: 'pass', observed }); console.log('PASS native lifecycle', mode, observed.final);
    } catch (error) {
      result.checks.push({ mode, status: 'fail', error: String(error.stack) });
      console.error('FAIL', mode, error); process.exitCode = 1;
    } finally { await context.close(); }
  }
} finally {
  await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  assert.deepEqual(await lifecycleSources(), result.sources, 'Source changed during native run');
  await writeFile('web/tests/native/lifecycle-evidence.json', JSON.stringify(result, null, 2) + '\n');
}
