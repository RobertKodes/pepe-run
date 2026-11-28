import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createStaticHandler } from '../../tools/static-server.mjs';
import { gameplay, checkKeyboard, checkCsp, watch } from './gameplay.mjs';
import { renderFixtures, reviveAudio } from './render-fixtures.mjs';
import { mediaPlayback, touchCancellation } from './media.mjs';
import { swapUi } from './swap-ui.mjs';
import { mounted } from './mounted.mjs';
import { configured } from './configured.mjs';
import { checkPublication } from './publication.mjs';

const { values: options } = parseArgs({ options: {
  driver: { type: 'string' }, browser: { type: 'string', multiple: true },
  output: { type: 'string', default: 'test/scratch/browser-review' },
} });
if (!options.driver) throw new Error('Pass --driver /path/to/playwright-core/index.mjs');
const driverEntry = pathToFileURL(resolve(options.driver));
const driver = (await import(driverEntry)).default;
const { version: driverVersion } = JSON.parse(await readFile(new URL('./package.json', driverEntry), 'utf8'));
const mode = options.browser ?? ['chromium', 'firefox', 'webkit'];
const output = resolve(options.output);
await mkdir(output, { recursive: true });
const handler = await createStaticHandler('dist');
const server = createServer(handler);
await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
const base = 'http://127.0.0.1:' + server.address().port;
const checks = [], metrics = [], evidence = [], engines = [];
const record = async (id, context, run) => {
  try {
    const observed = await run();
    checks.push({ id, context, status: 'PASS', observed });
    console.log('PASS', context, id);
    return true;
  } catch (error) {
    const observed = (error.stack || error.message || String(error)).replaceAll(base, '<local>').replaceAll(process.cwd() + '/', '').slice(0, 650);
    checks.push({ id, context, status: 'FAIL', observed });
    console.log('FAIL', context, id, observed);
    return false;
  }
};
const skip = (id, context, observed) => {
  checks.push({ id, context, status: 'NOT TESTED', observed });
  console.log('NOT TESTED', context, id, observed);
};
async function preflight(browser) {
  let timer;
  const context = await browser.newContext();
  try {
    await Promise.race([
      context.newPage().then(page => page.goto(base + '/', { timeout: 8000 })),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Local browser page did not open')), 10000); }),
    ]);
  } finally {
    clearTimeout(timer);
    await context.close();
  }
}
const screenshot = (file) => async (locator) => {
  const body = await locator.screenshot({ timeout: 5000, caret: 'initial' });
  assert.ok(body.length < 300_000, 'Screenshot exceeds per-image bound');
  await writeFile(resolve(output, file), body);
  evidence.push({ file, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') });
};

try {
  for (const specification of mode) {
    const [name, executablePath] = specification.split('=', 2);
    assert.ok(['chromium', 'firefox', 'webkit'].includes(name), 'Unknown engine');
    let browser;
    try {
      browser = await driver[name].launch({ headless: true, timeout: 15000, ...(executablePath && { executablePath }) });
      await preflight(browser);
    } catch (error) {
      if (error.name === 'TypeError') throw error;
      const reason = /missing (libraries|dependencies)|Host system is missing/i.test(error.message) ? 'Playwright reported missing system libraries.'
        : browser ? 'Browser launched but could not open the local page.' : 'Browser executable unavailable or failed to launch.';
      await browser?.close().catch(() => {});
      engines.push({ name, status: 'NOT TESTED', reason, driverVersion, launchAttempted:true, launchDetail:error.message.replaceAll(process.cwd()+'/', '').split('\n').filter(l=>/lib[A-Za-z0-9_-]+\.so|missing dependencies|missing libraries|Host system|cannot open shared|not found/i.test(l)).slice(0,15).join('\n').slice(0,1200) });
      console.log('NOT TESTED', name, reason);
      for(const label of ['desktop','portrait','landscape']) skip('practice',name+'-'+label,reason);
      continue;
    }
    engines.push({ name, status: 'PASS', version: browser.version(), driverVersion });
    try {
      const profiles = [
        { label: 'desktop', viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1 },
        { label: 'portrait', viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, hasTouch: true },
        { label: 'landscape', viewport: { width: 852, height: 393 }, deviceScaleFactor: 2, hasTouch: true },
      ];
      for (const { label, ...profile } of profiles) {
        const id = name + '-' + label;
        const context = await browser.newContext({ ...profile, ...(profile.hasTouch && name !== 'firefox' && { isMobile: true }) });
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(5500);
          const log = watch(page, base);
          try { await record('practice', id, () => gameplay(page, base, name, label, screenshot(id + '.png'), metrics, log, record)); }
          finally { log.stop(); }
          if (label !== 'desktop') await record('touch-cancellation', id, () => touchCancellation(page, base, name));
          if (label === 'desktop') {
            for (const test of ['practice-terminal-animation', 'practice-game-over-music']) {
              if (!checks.some(c => c.id === test && c.context === id)) skip(test, id, 'Practice did not reach the terminal audio and animation checks.');
            }
            await record('keyboard-accessibility', id, () => checkKeyboard(page, base));
            await record('csp', id, () => checkCsp(page, base));
          }
        } finally { await context.close(); }
      }
      const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, reducedMotion: 'reduce' });
      try {
        const page = await context.newPage();
        const rendered = await record('renderer-fixtures', name, () => renderFixtures(page, base, screenshot(name + '-renderer.png')));
        if (rendered) await record('royal-revive-audio', name, () => reviveAudio(page));
        else skip('royal-revive-audio', name, 'Renderer fixture did not establish a Royal collision snapshot.');
        await record('six-media-packs', name, () => mediaPlayback(page, base));
        if (name === 'chromium') {
          await configured(context, base, record);
          await swapUi(context, base, record, screenshot('chromium-swap.png'));
          await record('mounted-application-lifecycle', 'chromium-mounted', async () => { const mountedContext=await browser.newContext({viewport:{width:1366,height:768},hasTouch:true,isMobile:true,deviceScaleFactor:2}); try { await mounted(mountedContext, base, record, screenshot('chromium-mounted.png'), metrics); } finally { await mountedContext.close(); } return { implementation: 'createApplication + SQLite + local EVM + separate signer/witness processes', synthetic: ['RPC block production/finality', 'operator approvals', 'generated signers', 'wallet provider', 'clock'], productionApproval: false }; });
        }
      } finally { await context.close(); }
    } finally { await browser.close(); }
  }

  const manifest = await readFile('dist/SHA256SUMS');
  const publication = await checkPublication(manifest);
  console.log(publication.status, 'publication', JSON.stringify(publication.resources));
  const report = {
    schema: 'peperun.browser-review/1',
    reviewedAt: new Date().toISOString(),
    sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    manifestSha256: createHash('sha256').update(manifest).digest('hex'),
    independence: 'Separate browser-review contributor. Reviewed the landed checkout without authoring or modifying the application, integration, contracts, media or deployment. This review did not use any production operator access.',
    releaseApproved: false,
    engines, checks, metrics, evidence, publication,
    outstanding: [
      { id: 'physical-ios', status: 'NOT TESTED', needs: 'An iPhone running Safari and a tester. Repeat touch jump/hold duck/cancel, pause on app switch, PB reload, portrait/landscape rotation, safe-area and audio-interruption checks on the published candidate. Record device, OS and Safari version.' },
      { id: 'physical-android', status: 'NOT TESTED', needs: 'An Android phone running Chrome and a tester. Repeat touch jump/hold duck/cancel, pause on app switch, PB reload, portrait/landscape rotation and audio checks on the published candidate. Record device, OS and Chrome version.' },
      { id: 'listening', status: 'NOT TESTED', needs: 'A listener with speakers/headphones on desktop and both phones. Verify opt-in, mute, music and cue audibility, landing, impact followed by best, Royal revive, volume balance and discontinuities at loop points and app interruptions.' },
      { id: 'hosted-build', status: 'FAIL', needs: 'A domain/hosting operator, published candidate URL with the expected CSP, and a release manifest identifying the exact deployed build. Re-run byte comparison and smoke tests after publication.' },
      { id: 'production-wallet-paid', status: 'NOT TESTED', needs: 'Real supported wallets and Sepolia rehearsal evidence, signed deployment descriptors, independent signer and witness operators, finalized RPC quorum, approved funded settlement and swap routing, live API and storage, eligibility, security, infrastructure and media/IP/legal approvals. See docs/operations/readiness.json.' },
    ],
  };
  report.outstanding.find(item => item.id === 'hosted-build').status = publication.status === 'PASS' ? 'PASS' : publication.status;
  const hasIncompleteChecks = checks.some(({ status }) => status !== 'PASS') || engines.some(({ status }) => status !== 'PASS');
  report.probeExitCode = hasIncompleteChecks || publication.status !== 'PASS' ? 1 : 0;
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.probeExitCode;
} finally {
  server.closeAllConnections();
  await new Promise(ok => server.close(ok));
}
