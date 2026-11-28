import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeApi, createFakeWsServer, createWorld, ICON, uuid } from '../../web/js/chain/test/fixture.mjs';
import { PERMANENT_SKINS } from '../../web/js/app/catalog.mjs';
import { createProjectionApi } from '../../services/projections/api.mjs';

const origin = 'https://browser-review.test';

async function text(page, selector, pattern) {
  await page.waitForFunction(({ selector, source }) =>
    new RegExp(source).test(document.querySelector(selector)?.textContent), { selector, source: pattern.source });
  return page.locator(selector).textContent();
}

export async function configured(context, base, recordOuter) {
  const page = await context.newPage();
  const record = (id,ctx,fn) => recordOuter(id,ctx,async()=>{try{return await fn();}catch(e){const ui=await page.evaluate(()=>Object.fromEntries(['wallet-state','paid-state','paid-reasons','app-live','swap-state'].map(id=>[id,document.getElementById(id)?.textContent])));throw new Error(JSON.stringify(ui)+' '+e.message);}});
  let projectionApi;
  try {
    const guest = await createWorld();
    const player = guest.users[0].address;
    guest.S.skinMask.set(player, (1n << 21n) - 2n);
    guest.S.royal.set(player, guest.epochNow() + 1n);
    const provider = guest.createWallet();
    const api = createFakeApi(guest, { origin });
    const { srv, FakeWS } = createFakeWsServer({ api });
    let rejectConnect = true;
    let deploymentHold = null;
    let projections = 'ok';

    const projection = (data) => ({
      status: projections, data: projections === 'unavailable' ? null : data,
      asOf: { blockNumber: 100 }, ...(projections === 'stale' ? { reason: 'PROJECTION_BEHIND' } : {}),
    });
    const item = { entryId: '7', wallet: player, distanceMeters: 418, royal: true, finality: 'finalized', mode: 'paid', scoreReceiptState: 'recorded' };
    projectionApi = createProjectionApi({
      allowedOrigins: [origin],
      projections: {
        jackpot: () => projection({ tokenUnit: guest.UNIT.toString(), currentWeek: { pot: (42n * guest.UNIT).toString() } }),
        leaderboard: () => projection({ items: [item] }),
        hallOfFame: () => projection({ items: [{ ...item, kind: 'won', amount: '1', epoch: Number(guest.epochNow()) - 1, winner: player }] }),
        history: () => projection({ items: [] }), inventory: () => projection({ skins: [0], royal: { active: false } }),
        achievements: () => projection({ items: [], reward: 'none' }), entriesByWallet: () => projection({ items: [] }),
      },
    });
    const projectionCalls = [];
    const wsOps = [];
    const unexpected = [];
    const consoleWarnings = [];
    page.on('console', message => {
      if (message.type() === 'error') unexpected.push(message.text());
      if (message.type() === 'warning' && consoleWarnings.length < 12) consoleWarnings.push(message.text().slice(0, 380));
    });
    const confirms = [];
    page.setDefaultTimeout(7000);
    await page.exposeBinding('browserReviewWalletRequest', async (_, request) => {
      if (request.method === 'eth_requestAccounts' && rejectConnect) return { error: 4001 };
      try {
        const value = await provider.request(request);
        if (request.method === 'eth_sendTransaction') guest.mine(2n);
        return { value };
      } catch (error) { return { error: error.code ?? 4200 }; }
    });
    await page.addInitScript(({ uuid, icon }) => {
      const events = new EventTarget();
      globalThis.browserReviewWalletEmit = (name, payload) => events.dispatchEvent(new CustomEvent(name, { detail: payload }));
      const listeners = new Map();
      const provider = {
        async request(request) {
          const result = await globalThis.browserReviewWalletRequest(request);
          if (result.error !== undefined) throw Object.assign(new Error('Fixture wallet rejected'), { code: result.error });
          return result.value;
        },
        on(name, fn) {
          const listener = event => fn(event.detail);
          listeners.set(fn, listener);
          events.addEventListener(name, listener);
        },
        removeListener(name, fn) {
          events.removeEventListener(name, listeners.get(fn));
          listeners.delete(fn);
        },
      };
      addEventListener('eip6963:requestProvider', () => dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: { info: { uuid, name: 'Fixture wallet', icon, rdns: 'io.metamask' }, provider },
      })));
    }, { uuid: uuid(), icon: ICON });
    async function emit(name, payload) {
      await page.evaluate(args => globalThis.browserReviewWalletEmit(...args), [name, payload]);
    }
    await page.routeWebSocket('wss://browser-review.test/**', socket => {
      const fixture = new FakeWS(socket.url(), 'peperun.v1');
      fixture.onmessage = ({ data }) => socket.send(data);
      fixture.onclose = ({ code }) => socket.close({ code });
      socket.onMessage(data => {
        wsOps.push(JSON.parse(data.toString()).op);
        fixture.send(data.toString());
      });
    });
    page.on('dialog', async dialog => {
      confirms.push(dialog.message().split('\n')[0]);
      await dialog.accept();
    });
    page.on('pageerror', error => unexpected.push(error.message));
    page.on('requestfailed', request => unexpected.push(new URL(request.url()).pathname + ' ' + request.failure()?.errorText));
    page.on('response', response => {
      if (response.status() >= 400) unexpected.push(response.status() + ' ' + new URL(response.url()).pathname);
    });

    const index = (await readFile('dist/index.html', 'utf8'))
      .replace('name="peperun-api" content=""', 'name="peperun-api" content="' + origin + '"')
      .replace("connect-src 'self';", "connect-src 'self' wss://browser-review.test;");
    const metaCsp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(index)[1];
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) {
        unexpected.push('Unexpected origin ' + url.origin);
        await route.abort();
        return;
      }
      const path = url.pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: index,
        headers: { 'content-security-policy': metaCsp + "; frame-ancestors 'none'" } });
      if (path === '/deployments/chain-1.json') { const hold=deploymentHold; if(hold) { hold.started.resolve(); await hold.release.promise; } return route.fulfill({ json: guest.config() }); }
      if (path.startsWith('/v1/projections/')) {
        const body = request.postDataJSON();
        const headers = { ...request.headers() };
        delete headers['content-length'];
        const reply = await projectionApi.handle({ method: request.method(), path, headers,
          body: request.postData(), clientId: 'browser-review' });
        projectionCalls.push({ path, method: request.method(), body, status: reply.status, code: JSON.parse(reply.body).error?.code });
        return route.fulfill(reply);
      }
      if (path.startsWith('/v1/')) {
        const response = await api.fetch(url.href, {
          headers: request.headers(), body: request.postData(), credentials: 'include',
        });
        return route.fulfill({ status: response.status, json: await response.json() });
      }
      const response = await context.request.get(base + path, {
        headers: request.headers()['range'] ? { range: request.headers()['range'] } : {},
      });
      await route.fulfill({ response });
    });
    const connect = page.getByRole('button', { name: 'Connect MetaMask' });
    const entry = page.locator('#buy-entry');

    await record('configured-projections', 'chromium-fixture', async () => {
      await page.goto(origin);
      await text(page, '#jackpot', /Pot: 42\.00 IMD/);
      await text(page, '#verified li', /#7 .*418 m · Royal · finalized/);
      await text(page, '#hof li', /Week .*418 m/);
      assert.equal(provider.calls.length, 0, 'Wallet called before a user action');
      assert.ok(await entry.isDisabled());
      assert.match(await page.locator('#countdown').textContent(), /Week \d+: .*\(local clock; the contract decides\)/);
      assert.equal(projectionCalls.length, 4);
      assert.ok(projectionCalls.every(call => call.method === 'POST'));
      assert.equal(projectionCalls.find(call => call.path.endsWith('leaderboard')).body.finality, 'finalized');
      projections = 'unavailable';
      await page.reload();
      await text(page, '#jackpot', /Jackpot: unavailable/);
      await text(page, '#verified-empty', /Unavailable right now/);
      await text(page, '#hof-empty', /Unavailable right now/);
      assert.equal(await page.locator('#verified li').count(), 0);
      assert.equal(await page.locator('#hof li').count(), 0);
      projections = 'ok';
      await page.reload();
      return { fixturePot: '42.00 IMD', fixtureVerifiedEntry: 7, adapter: 'No body rewriting; real mounted projection API with scripted read models (fixture only)',
        outage: 'Explicit unavailable copy and empty lists' };
    });

    await record('wallet-reject-switch-gate', 'chromium-fixture', async () => {
      await connect.click();
      await text(page, '#app-live', /Cancelled in the wallet/);
      assert.ok(await entry.isDisabled());
      rejectConnect = false;
      guest.S.chainId = 11155111;
      await connect.click();
      await text(page, '#wallet-state', /wrong network/);
      assert.ok(await entry.isDisabled());
      api.st.gatesOpen = false;
      await page.locator('#wallet-switch').click();
      await emit('chainChanged', '0x1');
      await text(page, '#wallet-state', /Ethereum mainnet/);
      await text(page, '#paid-reasons', /LEGAL_NOT_APPROVED/);
      assert.ok(await entry.isDisabled());
      api.st.gatesOpen = true;
      await page.locator('#wallet-disconnect').click();
      await connect.click();
      await text(page, '#paid-state', /Paid play available/);
      assert.ok(await entry.isEnabled());
      return { rejection: 'USER_REJECTED', wrongChain: 11155111, switchedTo: 1, gateClosedOn: 'LEGAL_NOT_APPROVED' };
    });

    await record('configured-shop-royal', 'chromium-fixture', async () => {
      await text(page, '#inv-source', /finalized Ethereum block/);
      await text(page, '#royal-state', /Royal active this week/);
      assert.match(await page.locator('#buy-royal').textContent(), /10 IMD/);
      assert.match(await entry.textContent(), /1 IMD/);
      const items = page.locator('#shop li');
      const names = [];
      for (const [index, skin] of PERMANENT_SKINS.entries()) {
        const item = items.nth(index);
        assert.match(await item.textContent(), new RegExp(skin.name + ' · 5 IMD'));
        await item.getByRole('button', { name: 'Equip' }).click();
        assert.equal(await page.locator('#equipped').textContent(), 'Equipped: ' + skin.name);
        names.push(skin.name);
      }
      await page.locator('#equip-classic').click();
      assert.equal(await page.locator('#equipped').textContent(), 'Equipped: Classic');
      guest.S.royal.set(player, guest.epochNow());
      await page.locator('#wallet-disconnect').click();
      await connect.click();
      await text(page, '#royal-state', /No Royal this week/);
      guest.S.royal.set(player, guest.epochNow() + 1n);
      return { equipped: names, royal: 'Current-week entitlement displayed, expired entitlement inactive on reread' };
    });

    await record('swap-client-policy', 'chromium-fixture', async () => {
      const readiness = await page.evaluate(async account => {
        const { createSwapClient } = await import('/web/js/swap/index.mjs');
        const wallet = {
          state: () => ({ status: 'connected', account }),
          assertCurrent: () => account,
          request: () => { throw new Error('Unexpected chain RPC during readiness'); },
        };
        const policy = { enabled: true, approvalRef: 'browser-fixture',
          eligibility: async checked => ({ eligible: checked === account }) };
        return {
          missing: await createSwapClient({ wallet }).readiness(),
          configured: await createSwapClient({ wallet, policy }).readiness(),
        };
      }, player);
      assert.deepEqual(readiness, { missing: { available: false, reasons: ['SWAP_POLICY_MISSING'] },
        configured: { available: true, reasons: [] } });
      return readiness;
    });

    await record('configured-swap', 'chromium-fixture', async () => {
      await page.locator('#swap-check').click();
      const state = await text(page, '#swap-state', /Swap (ready|unavailable)/);
      assert.match(state, /Swap unavailable.*no published swap policy/);
      assert.ok(await page.locator('#swap-quote').isDisabled());
      return state;
    });

    await record('paid-fixture-start', 'chromium-fixture', async () => {
      api.st.indexerLag = 0;
      provider.rejectSign = true;
      await entry.click();
      await text(page, '#app-live', /Purchase stopped.*Cancelled/);
      assert.equal(provider.calls.filter(method => method === 'eth_sendTransaction').length, 0);
      provider.rejectSign = false;
      await entry.click();
      await text(page, '#paid-run', /Paid run #1: running/);
      assert.equal(guest.S.lastEntryId, 1n);
      assert.equal(guest.S.bal.get(player), 99n * guest.UNIT);
      assert.equal(provider.calls.filter(method => method === 'eth_sendTransaction').length, 2);
      assert.deepEqual(wsOps.slice(0, 2), ['auth', 'start']);
      assert.ok(confirms.some(message => message.startsWith('Approve exactly')));
      return { entryId: 1, debitedImd: 1, walletSends: 2, webSocketOps: wsOps.slice(), unexpectedErrors: unexpected.slice() };
    });

    await record('paid-fixture-gameplay', 'chromium-fixture', async () => {
      await text(page, '#paid-run', /Paid run #1: running/);
      await page.locator('#hud-distance').click();
      await page.keyboard.press('Space');
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() => document.querySelector('#stage').dataset.owner === 'paid');
      const phase = await page.locator('#stage').getAttribute('data-phase');
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      assert.equal(await page.evaluate(() => peperunPractice.session.run), null);
      assert.ok(srv.acceptedSeqs.size > 0, 'Paid status running, received WS ops ' + wsOps.join(', ') + '; trusted Space/ArrowDown produced no accepted server input; stage=' + phase);
      return { acceptedInputEdges: srv.acceptedSeqs.size, phase };
    });

    await record('wallet-account-change', 'chromium-fixture', async () => {
      provider.switchAccount(1);
      await emit('accountsChanged', [guest.users[1].address]);
      await text(page, '#wallet-state', new RegExp(guest.users[1].address.slice(0, 6)));
      await text(page, '#royal-state', /No Royal this week/);
      await page.waitForFunction(() => document.querySelectorAll('#shop [data-paid]').length === 20);
      return { accountChanged: true, newAccountPermanentSkins: 0 };
    });

    await record('configured-shop-purchases', 'chromium-fixture', async () => {
      const second = guest.users[1].address;
      const buySkin = page.locator('#shop li').first().getByRole('button', { name: 'Buy' });
      await buySkin.click();
      await text(page, '#app-live', /Purchase finalized/);
      await page.locator('#shop li').first().getByRole('button', { name: 'Equip' }).waitFor();
      assert.equal(guest.S.bal.get(second), 95n * guest.UNIT);
      await page.locator('#buy-royal').click();
      await text(page, '#royal-state', /Royal active this week/);
      assert.equal(guest.S.bal.get(second), 85n * guest.UNIT);
      assert.equal(guest.S.skinMask.get(second), 2n);
      assert.equal(guest.S.royal.get(second), guest.epochNow() + 1n);
      await page.locator('#wallet-disconnect').click();
      await text(page, '#wallet-state', /Not connected/);
      assert.ok(await entry.isDisabled());
      return { skinImd: 5, royalImd: 10, finalizedInventory: true, paidDisabledOnDisconnect: true };
    });

    await record('wallet-disconnect-inventory', 'chromium-fixture', async () => {
      provider.switchAccount(0);
      await connect.click();
      await text(page, '#royal-state', /Royal active this week/);
      await page.locator('#shop li').first().getByRole('button', { name: 'Equip' }).click();
      await page.evaluate(() => {
        document.querySelector('#wallet-disconnect').addEventListener('click', () => {
          globalThis.browserReviewAfterDisconnect = {
            enabledEntry: !document.querySelector('#buy-entry').disabled,
            inventory: document.querySelector('#inv-source').textContent,
            equipped: document.querySelector('#equipped').textContent,
            royal: document.querySelector('#royal-state').textContent,
          };
        }, { once: true });
      });
      await page.locator('#wallet-disconnect').click();
      await text(page, '#wallet-state', /Not connected/);
      const observed = await page.evaluate(() => globalThis.browserReviewAfterDisconnect);
      assert.ok(!observed.enabledEntry && observed.equipped === 'Equipped: Classic' &&
        observed.inventory.includes('Classic only') && observed.royal.includes('Not connected'),
      'UI after disconnect: ' + JSON.stringify(observed));
      return observed;
    });

    await record('wallet-cancellation-race','chromium-fixture',async()=>{
      deploymentHold={started:Promise.withResolvers(),release:Promise.withResolvers()};
      await connect.click();await deploymentHold.started.promise;
      await page.locator('#wallet-disconnect').click();
      const finished=page.waitForResponse(r=>new URL(r.url()).pathname==='/deployments/chain-1.json');
      deploymentHold.release.resolve();deploymentHold=null;await finished;
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      assert.ok(await entry.isDisabled());
      assert.equal(await page.locator('#equipped').textContent(),'Equipped: Classic');
      assert.match(await page.locator('#royal-state').textContent(),/Not connected/);
      assert.match(await page.locator('#inv-source').textContent(),/Classic only/);
      return {sequence:'Connect -> deployment response held -> disconnect -> release late response',lateResponseRestoredPaid:false};
    });

    await record('configured-transport', 'chromium-fixture', async () => {
      assert.deepEqual(unexpected, []);
      return { requestFailures: 0, httpErrors: 0, pageErrors: 0, consoleErrors: 0, consoleWarnings };
    });

    await record('projection-staleness', 'chromium-fixture', async () => {
      projections = 'stale';
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#jackpot').textContent !== 'Jackpot: Not connected');
      const pot = await page.locator('#jackpot').textContent();
      const rows = await page.locator('#verified li').count();
      assert.ok(!pot.startsWith('Pot:') || /stale/i.test(pot), 'PROJECTION_BEHIND still shown as "' + pot + '" with ' + rows + ' verified rows and no freshness label');
      return { pot, rows };
    });

    await record('leaderboard-api-contract', 'chromium-fixture', async () => {
      projections = 'ok';
      await page.reload();
      await page.waitForFunction(() => {
        const summary = document.querySelector('#verified-empty').textContent;
        return summary.includes('Unavailable right now') || document.querySelectorAll('#verified li').length > 0;
      });
      const call = projectionCalls.filter(call => call.path.endsWith('/leaderboard')).at(-1);
      assert.equal(call.status, 200, 'Unmodified browser POST epoch (' + typeof call.body.epoch + ') returned ' +
        call.status + ' ' + call.code + ' from the mounted projection API');
      return { epochType: typeof call.body.epoch, httpStatus: call.status };
    });
  } finally {
    await page.close();
    await projectionApi?.close();
  }
}
