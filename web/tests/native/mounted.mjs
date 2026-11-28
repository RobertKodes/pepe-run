import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { get } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { assembledFixture } from '../../../test/browser-review/assembled-fixture.mjs';
import { advanceInputChain, initialInputCursor } from '../../../backend/protocol/witness.mjs';
import { personalMessageDigest } from '../../../backend/admission/index.mjs';
import { sign } from '../../../services/api/test/fixture.mjs';
import { signTransaction } from '../../../services/settlement/codec.mjs';
import { ICON, uuid } from '../../js/chain/test/fixture.mjs';

const origin = 'https://peperun.imd.site';

async function until(test, label) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = test();
    if (result) return result;
    await setTimeout(15);
  }
  throw new Error('Timed out waiting for ' + label);
}

const view = ({ tick, distanceMm, heightPx, ducking, lastSeq, held }) =>
  ({ tick, distanceMm, heightPx, ducking, lastSeq, held });

// Reuse the browser-review assembled application, EVM, clock and separate
// witness processes. The route and wallet adapters mirror mounted.mjs. Each
// mode runs before disconnect, with the controlled clock advanced to the
// exact tick where the claimed movement should be visible.
export async function mountedNative(context, base) {
  await mkdir('test/scratch/mounted-browser', { recursive: true });
  const dir = await mkdtemp('test/scratch/mounted-browser/native-');
  let evidence;
  await assembledFixture(dir, 'dist', async ({ app, chain, player, identity, deployment, clock, move }) => {
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const frames = [], acknowledgements = [], snapshots = [], errors = [];
    let startedAt, db;
    const requests = [];
    const index = (await readFile('dist/index.html','utf8')).replace('name="peperun-api" content=""', `name="peperun-api" content="${origin}"`).replace("connect-src 'self';", `connect-src 'self' wss://peperun.imd.site;`);
    await page.exposeBinding('mountedWallet', async (_, {method, params=[]}) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [player.address];
      if (method === 'eth_chainId') return '0x1';
      if (method === 'personal_sign') {
        return sign(personalMessageDigest(Buffer.from(params[0].slice(2),'hex').toString()), identity.secret);
      }
      if (method === 'eth_sendTransaction') {
        const tx = params[0];
        const nonce = BigInt(await chain.rpc('eth_getTransactionCount',[player.address,'latest']));
        const { raw } = await signTransaction({chainId:1, nonce, tip:1000000000n, fee:10000000000n, gas:8000000n, to:tx.to, data:tx.data, value:BigInt(tx.value || 0)},player);
        const hash = await chain.rpc('eth_sendRawTransaction',[raw]);
        await chain.finalize();
        await app.jobs.sync(); await app.jobs.probe();
        return hash;
      }
      // FixtureIMD is a minimal transfer token lacking ERC20 display metadata; only these two display
      // calls are supplied by the test adapter. All price/storage/purchase calls execute in the EVM.
      if (method === 'eth_call' && params[0].to.toLowerCase() === deployment.token.address.toLowerCase() && ['0x06fdde03','0x95d89b41'].includes(params[0].data)) {
        const hex = Buffer.from(params[0].data === '0x06fdde03' ? 'Fixture IMD' : 'IMD').toString('hex');
        return '0x'+(32).toString(16).padStart(64,'0')+(hex.length/2).toString(16).padStart(64,'0')+hex.padEnd(64,'0');
      }
      return chain.rpc(method, params);
    });
    await page.addInitScript(({icon,id,now}) => {
      // The isolated integration clock is fixed; align browser SIWE/quote validation with that clock.
      Date.now = () => now;
      const listeners = new Map();
      globalThis.mountedEmit = (name, value) => { for (const fn of listeners.get(name)||[]) fn(value); };
      const provider = { async request(r) { const v=await globalThis.mountedWallet(r); return v; }, on(n,f){listeners.set(n,[...(listeners.get(n)||[]),f]);},removeListener(n,f){listeners.set(n,(listeners.get(n)||[]).filter(x=>x!==f));} };
      addEventListener('eip6963:requestProvider',()=>dispatchEvent(new CustomEvent('eip6963:announceProvider',{detail:{info:{uuid:id,name:'Isolated wallet fixture',icon,rdns:'io.metamask'},provider}})));
      globalThis.nativeInputs = [];
      globalThis.savedInputs = [];
      for (const type of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture']) {
        addEventListener(type, event => {
          if (!event.isTrusted) return;
          savedInputs.push([event.target, event]);
          nativeInputs.push({ type, code: event.code, target: event.target.id, pointerType: event.pointerType, trusted: true });
        }, true);
      }
    },{icon:ICON,id:uuid(),now:clock()});
    page.on('dialog', dialog => dialog.accept());
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    // Secure virtual origin and static responses; no application data or browser request is rewritten.
    await page.route('https://peperun.imd.site/**', async route => {
      const req=route.request(), u=new URL(req.url());
      if(u.pathname==='/') return route.fulfill({contentType:'text/html',body:index});
      if(u.pathname==='/deployments/chain-1.json')return route.fulfill({json:deployment});
      if(u.pathname.startsWith('/v1/')) {
        const body=req.postData()||'';
        const out=await app.api.handle({method:req.method(),path:u.pathname,headers:req.headers(),body,clientId:'mounted-browser'});
        requests.push([u.pathname, out.status, JSON.parse(out.body || '{}').error?.code]);
        // Preserve both Set-Cookie headers; Playwright's route API encodes multiple headers with newlines.
        const headers=Object.fromEntries(Object.entries(out.headers).map(([k,v])=>[k,Array.isArray(v)?v.join('\n'):v]));
        return route.fulfill({status:out.status,headers,body:out.body});
      }
      const asset = await new Promise((resolve, reject) => {
        get(base + u.pathname, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
          response.on('error', reject);
        }).on('error', reject);
      });
      return route.fulfill(asset);
    });
    await page.routeWebSocket('wss://peperun.imd.site/**', async socket => {
      const cookies=await context.cookies(origin);
      const connection=app.api.upgrade({method:'GET',path:'/v1/ws',clientId:'mounted-browser',headers:{origin,'sec-websocket-protocol':'peperun.v1',cookie:cookies.map(c=>c.name+'='+c.value).join('; ')}});
      connection.closeTransport=()=>socket.close();
      socket.onMessage(async raw=> {
        const msg=JSON.parse(raw.toString());
        if (msg.op === 'input') frames.push(...msg.body.events);
        if (msg.op === 'start') startedAt = clock();
        const reply=await app.api.message(connection,raw.toString());
        if (!reply.ok) errors.push(msg.op + ': ' + reply.error?.code);
        if (msg.op === 'input' && reply.ok) acknowledgements.push(...reply.data);
        if (msg.op === 'start' && reply.ok) snapshots.push(reply.data.snapshot);
        if (msg.op === 'snapshot' && reply.ok) snapshots.push(reply.data);
        socket.send(JSON.stringify(reply));
      });
      socket.onClose(()=>app.api.closeConnection(connection));
    });
    try {
      await page.goto(origin);
      await page.getByRole('button', { name: 'Connect MetaMask' }).click();
      await page.waitForFunction(() => /Paid play available/.test(document.querySelector('#paid-state').textContent));
      await page.locator('#buy-entry').click();
      await page.waitForFunction(() => /Paid run #2: running/.test(document.querySelector('#paid-run').textContent));
      assert.ok(snapshots[0]?.sessionId);
      db = new DatabaseSync(join(dir, 'replay-verifier', 'witness.sqlite'), { readOnly: true });
      const readRows = db.prepare('SELECT seq, tick, action FROM witness_events WHERE id = ? AND seq > ? AND seq <= ? ORDER BY seq');
      const witnessId = snapshots[0].sessionId;
      const readAppends = db.prepare('SELECT request, ack FROM witness_appends WHERE id = ? AND to_seq > ? AND to_seq <= ? ORDER BY to_seq');
      const header = db.prepare('SELECT header FROM witness_sessions WHERE id = ?').get(witnessId).header;
      let cursor = initialInputCursor(JSON.parse(header));
      const initialWitnessRoot = cursor.root;
      const modes = {};
      const advance = async tick => {
        const targetMs = startedAt + Math.ceil(tick * 1000 / 60);
        assert.ok(targetMs >= clock());
        move(targetMs - clock());
        for (let i = 0; i < 12; i++) {
          if ((await app.jobs.tickRuntime()).maxBacklogTicks === 0) break;
        }
        return until(() => snapshots.find(s => s.tick === tick), 'authoritative snapshot at ' + tick);
      };
      const proveEdge = async (name, action, perform) => {
        const first = frames.length;
        const nativeStart = await page.evaluate(() => nativeInputs.length);
        const before = view(snapshots.at(-1));
        await perform();
        await until(() => acknowledgements.length >= first + 2, name + ' acknowledgements (' + errors.join(',') + ')');
        const input = frames.slice(first);
        const ack = acknowledgements.slice(first);
        assert.deepEqual(input.map(e => e.action), [action + '_start', action + '_end']);
        assert.deepEqual(ack.map(a => a.seq), [first + 1, first + 2]);
        const durable = readRows.all(witnessId, first, first + 2).map(row => ({ ...row }));
        assert.deepEqual(durable, ack.map(({ seq, tick }, i) => ({ seq, tick, action: input[i].action })));
        const witness = readAppends.all(witnessId, first, first + 2).map(row => {
          const { previousRoot, previousSeq, events } = JSON.parse(row.request);
          const { sessionId, ...receipt } = JSON.parse(row.ack);
          assert.equal(sessionId, witnessId);
          assert.equal(previousRoot, cursor.root);
          assert.equal(previousSeq, cursor.seq);
          cursor = advanceInputChain(cursor, events);
          assert.deepEqual(receipt, cursor);
          return { previousRoot, previousSeq, events, receipt };
        });
        assert.deepEqual(witness.flatMap(append => append.events), durable);
        const active = view(await advance(ack[0].tick + 1));
        assert.ok(active.distanceMm > before.distanceMm);
        assert.equal(active.held & (action === 'jump' ? 1 : 2), action === 'jump' ? 1 : 2);
        if (action === 'jump') assert.ok(active.heightPx > before.heightPx);
        else assert.equal(active.ducking, true);
        const native = await page.evaluate(start => nativeInputs.slice(start), nativeStart);
        assert.ok(native.length >= 2);
        const recovered = view(await advance(ack[1].tick + (action === 'jump' ? 29 : 1)));
        assert.equal(recovered.held, 0);
        assert.equal(recovered.heightPx, 0);
        assert.equal(recovered.ducking, false);
        (modes[name] ??= []).push({ action, viewport: page.viewportSize(), native, input, ack, durable, witness, before, active, recovered });
      };
      await page.locator('#hud-distance').click();
      await proveEdge('keyboard', 'jump', () => page.keyboard.press('Space'));
      await proveEdge('keyboard', 'duck', async () => {
        await page.locator('#btn-duck').focus();
        await page.keyboard.press('Enter');
      });
      await proveEdge('mouse', 'jump', () => page.locator('#btn-jump').click());
      await proveEdge('mouse', 'duck', () => page.locator('#btn-duck').click());
      for (const [mode, width, height] of [['portrait', 393, 852], ['landscape', 852, 393]]) {
        await page.setViewportSize({ width, height });
        await proveEdge(mode, 'jump', () => page.locator('#btn-jump').tap());
        await proveEdge(mode, 'duck', async () => {
          const pad = page.locator('#btn-duck');
          if (mode === 'portrait') return pad.tap();
          await pad.scrollIntoViewIfNeeded();
          const rect = await pad.boundingBox();
          const cdp = await context.newCDPSession(page);
          try {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart',
              touchPoints: [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }] });
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
          } finally { await cdp.detach(); }
        });
      }
      const count = frames.length;
      const rejected = await page.evaluate(() => {
        const pad = document.querySelector('#btn-jump');
        const fake = new PointerEvent('pointerdown', { bubbles: true, pointerId: 875 });
        pad.dispatchEvent(fake);
        const keyboard = new KeyboardEvent('keydown', { bubbles: true, code: 'ArrowUp' });
        document.body.dispatchEvent(keyboard);
        const [target, previous] = savedInputs.find(([, event]) => event.type === 'pointerdown' && event.target.id === 'btn-jump');
        const originallyTrusted = previous.isTrusted;
        target.dispatchEvent(previous);
        return { synthetic: fake.isTrusted || keyboard.isTrusted, originallyTrusted, redispatched: previous.isTrusted };
      });
      await page.waitForTimeout(150);
      assert.equal(frames.length, count);
      assert.deepEqual(rejected, { synthetic: false, originallyTrusted: true, redispatched: false });
      const stage = await page.evaluate(() => ({
        owner: document.querySelector('#stage').dataset.owner,
        practiceRun: peperunPractice.session.run,
        plays: document.querySelector('#plays').textContent,
      }));
      assert.deepEqual(stage, { owner: 'paid', practiceRun: null, plays: '0' });
      await page.locator('#wallet-disconnect').click();
      await page.waitForFunction(() => /invalidated/.test(document.querySelector('#paid-run').textContent));
      await page.locator('#btn-jump').tap();
      await page.waitForTimeout(150);
      assert.equal(frames.length, count);
      assert.deepEqual(errors, []);
      evidence = { modes, initialWitnessRoot, rejected, framesAfterRejected: count, framesAfterInvalidated: frames.length, stage, errors };
    } catch (cause) {
      const ui = await page.evaluate(() => Object.fromEntries(
        ['app-live', 'wallet-state', 'paid-state', 'paid-run'].map(id => [id, document.getElementById(id)?.textContent])));
      throw new Error(JSON.stringify({ ui, requests, errors }), { cause });
    } finally {
      db?.close();
      await page.close();
    }
  });
  return evidence;
}
