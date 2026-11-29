import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStaticHandler } from '../../tools/static-server.mjs';
import { gameplay, watch } from '../browser-review/gameplay.mjs';
import { lifecycle } from '../../web/tests/native/lifecycle.mjs';
import { checkPublication } from '../browser-review/publication.mjs';
import { mounted } from '../browser-review/mounted.mjs';
import { ICON, uuid } from '../../web/js/chain/test/fixture.mjs';

const [driverPath, executablePath, output] = process.argv.slice(2);
assert.ok(driverPath && executablePath && output, 'Supply Playwright entry, Chromium executable and evidence JSON path');
const { chromium } = (await import(pathToFileURL(resolve(driverPath)))).default;
const manifest = await readFile('dist/SHA256SUMS');
const evidence = {
  observedAt: new Date().toISOString(),
  buildSha256: createHash('sha256').update(manifest).digest('hex'),
  publicFiles: manifest.toString().trimEnd().split('\n').length,
  checks: [],
};
const server = createServer(await createStaticHandler('dist'));
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
const record = async (id, run) => {
  try {
    evidence.checks.push({ id, status: 'pass', observed: await run() });
    console.log('PASS', id);
  } catch (error) {
    const detail = String(error.stack).replaceAll(process.cwd() + '/', '').replaceAll(base, '<local>');
    evidence.checks.push({ id, status: 'fail', detail: detail.slice(0, 1800) });
    console.log('FAIL', id, detail.slice(0, 500));
    process.exitCode = 1;
  }
};

async function wallet(page, label, rdns) {
  await page.addInitScript(({ label, rdns, icon, id }) => {
    const calls = [];
    const listeners = new Map();
    let chain = '0xaa36a7';
    const address = '0x83027AD9d0D5374335086c539dADD1db983441B0';
    const provider = {
      on(type, fn) { listeners.set(type, fn); },
      removeListener(type) { listeners.delete(type); },
      async request({ method }) {
        calls.push(method);
        if (method === 'eth_requestAccounts') return [address];
        if (method === 'eth_chainId') return chain;
        if (method === 'wallet_switchEthereumChain') { chain = '0x1'; return null; }
        throw new Error('Unexpected wallet call ' + method);
      },
    };
    globalThis.adapterReview = { calls, drop: () => listeners.get('accountsChanged')([]) };
    addEventListener('eip6963:requestProvider', () => dispatchEvent(new CustomEvent('eip6963:announceProvider', {
      detail: { info: { uuid: id, name: label, rdns, icon }, provider },
    })));
  }, { label, rdns, icon: ICON, id: uuid() });
  await page.goto(base);
  const connect = page.getByRole('button', { name: 'Connect ' + label });
  await connect.waitFor();
  assert.deepEqual(await page.evaluate(() => adapterReview.calls), []);
  await connect.click();
  await page.waitForFunction(() => document.querySelector('#wallet-state').textContent.includes('wrong network'));
  await page.locator('#wallet-switch').click();
  await page.waitForFunction(() => document.querySelector('#wallet-state').textContent.includes('Ethereum mainnet'));
  await page.locator('#swap-check').click();
  const swap = await page.locator('#swap-state').textContent();
  const policy = await page.locator('#swap-policy').textContent();
  assert.match(policy, /no published swap policy/i);
  assert.match(swap, /unavailable|not connected/i);
  const paidControlsDisabled = await page.locator('[data-paid]:disabled[aria-disabled=true]').count();
  assert.equal(paidControlsDisabled, 22);
  assert.equal(await page.locator('#swap-quote').isDisabled(), true);
  assert.equal(await page.locator('#swap-exec').isDisabled(), true);
  const calls = await page.evaluate(() => adapterReview.calls);
  assert.ok(calls.includes('wallet_switchEthereumChain'));
  assert.ok(calls.every(method => ['eth_requestAccounts', 'eth_chainId', 'wallet_switchEthereumChain'].includes(method)));
  await page.evaluate(() => adapterReview.drop());
  await page.waitForFunction(() => document.querySelector('#wallet-state').textContent.includes('Not connected'));
  return { rdns, calls, swap, policy, paidControlsDisabled, adapter: 'injected EIP-6963 provider' };
}

try {
  browser = await chromium.launch({ executablePath: resolve(executablePath), args: ['--no-sandbox', '--disable-dev-shm-usage'], timeout: 15000 });
  evidence.browser = { name: 'Chromium', version: browser.version(), headless: true };
  for (const [mode, width, height] of [['desktop', 1366, 768], ['portrait', 393, 852], ['landscape', 852, 393]]) {
    const mobile = mode !== 'desktop';
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile, deviceScaleFactor: mobile ? 2 : 1 });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5500);
      const watcher = watch(page, base);
      const metrics = [];
      await record('practice-' + mode, async () => {
        const result = await gameplay(page, base, 'chromium', mode, async () => {}, metrics, watcher,
          (id, _context, fn) => record(id, fn));
        const profile = await page.locator('#profile-best').textContent();
        assert.match(profile, /Practice best: \d+ m \(local, unverified\)/);
        const speedMmPerSec = await page.evaluate(async () => {
          const { RULES_VERSION, speedAt } = await import('/game/engine.mjs');
          return { rules: RULES_VERSION, samples: [0, 30_000, 100_000, 880_000].map(mm => [mm, speedAt(mm)]) };
        });
        assert.equal(speedMmPerSec.rules, 'peperun-physics/2');
        assert.ok(speedMmPerSec.samples.every((sample, i, list) => i === 0 || sample[1] > list[i - 1][1]));
        return { ...result, ...metrics[0], profile, speedMmPerSec };
      });
      watcher.stop();
    } finally { await context.close(); }
  }
  for (const [mode, width, height] of [['keyboard', 1366, 768], ['portrait', 393, 852]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: mode !== 'keyboard' });
    try {
      await record('reconnect-' + mode, async () => {
        const { final, reconnects, observations, native, acks, hud } = await lifecycle(context, base, mode);
        return { final, reconnects, observations, trustedEvents: native.filter(e => e.trusted).length, acknowledgments: acks.length, hud };
      });
    } finally { await context.close(); }
  }
  for (const [label, rdns] of [['MetaMask', 'io.metamask'], ['Rabby', 'io.rabby']]) {
    const page = await browser.newPage();
    try { await record('adapter-' + rdns, () => wallet(page, label, rdns)); }
    finally { await page.close(); }
  }
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, hasTouch: true, isMobile: true });
  try {
    const checksBefore = evidence.checks.length;
    await record('mounted-assembly', async () => {
      await mounted(context, base, (id, _context, fn) => record(id, async () => {
        const result = await fn();
        if (result && 'trace' in result) {
          return { ...result, trace: [].concat(result.trace).filter(Boolean).map(({path, method, status}) => ({path, method, status})) };
        }
        return result;
      }), async () => {});
      return {
        transport: 'virtual HTTPS/WS to assembled application, SQLite and local EVM',
        checks: evidence.checks.slice(checksBefore).map(({ id, status }) => ({ id, status })),
      };
    });
  } finally { await context.close(); }
} catch (error) {
  await record('browser-boot', () => { throw error; });
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  evidence.publication = await checkPublication(manifest);
  await writeFile(output, JSON.stringify(evidence, null, 2) + '\n');
}
