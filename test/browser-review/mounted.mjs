import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { assembledFixture } from './assembled-fixture.mjs';
import { personalMessageDigest } from '../../backend/admission/index.mjs';
import { sign } from '../../services/api/test/fixture.mjs';
import { signTransaction } from '../../services/settlement/codec.mjs';
import { ICON, uuid } from '../../web/js/chain/test/fixture.mjs';

const origin = 'https://peperun.imd.site';
const wait = (page, id, pattern) => page.waitForFunction(({id,pattern}) => new RegExp(pattern).test(document.getElementById(id)?.textContent), {id,pattern:pattern.source});

// Isolated test-only chain and operator peers. The browser uses its shipped modules; all /v1 requests and
// websocket frames go unmodified to the actual assembled application API. No production approvals are supplied.
export async function mounted(context, base, recordOuter, screenshot, metrics = []) {
  await mkdir('test/scratch/mounted-browser', {recursive:true});
  const dir = await mkdtemp('test/scratch/mounted-browser/run-');
  await assembledFixture(dir, 'dist', async ({app, chain, player, identity, deployment, clock, move, epoch, week}) => {
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const record=(id,ctx,fn)=>recordOuter(id,ctx,async()=>{try{return await fn();}catch(e){const ui=await page.evaluate(()=>Object.fromEntries(['jackpot','verified','verified-empty','paid-state','paid-reasons','app-live','royal-state','paid-run'].map(id=>[id,document.getElementById(id)?.textContent])));throw new Error(JSON.stringify(ui)+' '+e.stack);}});
    const traces = [], errors = [], sends = [], frames = [], replies = [];
    const inputEvidence=[];
    let rejectSign = false;
    let chainId = '0x1';
    const index = (await readFile('dist/index.html','utf8')).replace('name="peperun-api" content=""', `name="peperun-api" content="${origin}"`).replace("connect-src 'self';", `connect-src 'self' wss://peperun.imd.site;`);
    await page.exposeBinding('mountedWallet', async (_, {method, params=[]}) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [player.address];
      if (method === 'eth_chainId') return chainId;
      if (method === 'wallet_switchEthereumChain') { chainId = '0x1'; return null; }
      if (method === 'personal_sign') {
        if (rejectSign) return {rejected:4001};
        return sign(personalMessageDigest(Buffer.from(params[0].slice(2),'hex').toString()), identity.secret);
      }
      if (method === 'eth_sendTransaction') {
        const tx = params[0];
        const nonce = BigInt(await chain.rpc('eth_getTransactionCount',[player.address,'latest']));
        const { raw } = await signTransaction({chainId:1, nonce, tip:1000000000n, fee:10000000000n, gas:8000000n, to:tx.to, data:tx.data, value:BigInt(tx.value || 0)},player);
        const hash = await chain.rpc('eth_sendRawTransaction',[raw]);
        sends.push({to:tx.to,hash});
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
      const provider = { async request(r) { const v=await globalThis.mountedWallet(r); if(v?.rejected)throw Object.assign(new Error('fixture refusal'),{code:v.rejected});return v; }, on(n,f){listeners.set(n,[...(listeners.get(n)||[]),f]);},removeListener(n,f){listeners.set(n,(listeners.get(n)||[]).filter(x=>x!==f));} };
      addEventListener('eip6963:requestProvider',()=>dispatchEvent(new CustomEvent('eip6963:announceProvider',{detail:{info:{uuid:id,name:'Isolated wallet fixture',icon,rdns:'io.metamask'},provider}})));
      globalThis.mountedInput=[];globalThis.mountedOrder=[];
      addEventListener('keydown',e=>{mountedOrder.push({phase:'capture',trusted:e.isTrusted,code:e.code});queueMicrotask(()=>mountedOrder.push({phase:'microtask',code:e.code}));},true);
      addEventListener('keydown',e=>mountedOrder.push({phase:'bubble',trusted:e.isTrusted,code:e.code}));
      for(const type of ['keydown','keyup','pointerdown','pointerup'])addEventListener(type,e=>{if(e.isTrusted)mountedInput.push({type,code:e.code,target:e.target.id,pointerType:e.pointerType});},true);
    },{icon:ICON,id:uuid(),now:clock()});
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if(m.type()==='error')errors.push(m.text()); });
    page.on('dialog', d => d.accept());
    // Secure virtual origin and static responses; no application data or browser request is rewritten.
    await page.route('https://peperun.imd.site/**', async route => {
      const req=route.request(), u=new URL(req.url());
      if(u.pathname==='/') return route.fulfill({contentType:'text/html',body:index});
      if(u.pathname==='/deployments/chain-1.json')return route.fulfill({json:deployment});
      if(u.pathname.startsWith('/v1/')) {
        const body=req.postData()||'';
        const out=await app.api.handle({method:req.method(),path:u.pathname,headers:req.headers(),body,clientId:'mounted-browser'});
        const value=JSON.parse(out.body||'{}');
        traces.push({path:u.pathname,method:req.method(),body:u.pathname.startsWith('/v1/projections/')?JSON.parse(body||'{}'):undefined,status:out.status,error:value.error?.code});
        // Preserve both Set-Cookie headers; Playwright's route API encodes multiple headers with newlines.
        const headers=Object.fromEntries(Object.entries(out.headers).map(([k,v])=>[k,Array.isArray(v)?v.join('\n'):v]));
        return route.fulfill({status:out.status,headers,body:out.body});
      }
      return route.fulfill({response:await context.request.get(base+u.pathname)});
    });
    await page.routeWebSocket('wss://peperun.imd.site/**', async socket => {
      const cookies=await context.cookies(origin);
      const connection=app.api.upgrade({method:'GET',path:'/v1/ws',clientId:'mounted-browser',headers:{origin,'sec-websocket-protocol':'peperun.v1',cookie:cookies.map(c=>c.name+'='+c.value).join('; ')}});
      connection.closeTransport=()=>socket.close();
      socket.onMessage(async raw=> {
        const msg=JSON.parse(raw.toString());
        frames.push({op:msg.op,events:msg.op==='input'?msg.body.events:undefined});
        const reply=await app.api.message(connection,raw.toString());
        replies.push({op:msg.op,ok:reply.ok,error:reply.error?.code,data:msg.op==='input'?reply.data:undefined});
        socket.send(JSON.stringify(reply));
      });
      socket.onClose(()=>app.api.closeConnection(connection));
    });
    try {
      await record('mounted-api-projections','chromium-mounted',async()=>{
        await page.goto(origin);
        await wait(page,'jackpot',/Pot: 8\.00 IMD/);
        await wait(page,'verified',/#1 .*finalized/);
        const lb=traces.find(t=>t.path.endsWith('/leaderboard'));
        assert.equal(lb.status,200);assert.equal(typeof lb.body.epoch,'string');assert.equal(lb.body.finality,'finalized');
        await page.getByRole('button',{name:'Connect MetaMask'}).click();
        await wait(page,'paid-state',/Paid play available/);
        await wait(page,'inv-source',/finalized Ethereum block/);
        await wait(page,'royal-state',/Royal active/);
        await wait(page,'ach-paid',/Paid \(verified, finalized\)/);
        await screenshot(page.locator('#paid'));
        return {transport:'Actual assembled createApplication.api, including mounted SQLite Projections; unchanged request bodies',epoch:lb.body,trace:traces.slice(),errors:errors.slice()};
      });
      await record('mounted-purchase-runtime-input','chromium-mounted',async()=>{
        rejectSign=true;
        await page.locator('#buy-entry').click();
        await wait(page,'app-live',/Cancelled in the wallet/);
        assert.equal(sends.length,0);
        rejectSign=false;
        await page.locator('#buy-entry').click();
        await wait(page,'paid-run',/Paid run #2: running/);
        await page.locator('#hud-distance').click();
        await page.keyboard.press('Space');await page.keyboard.down('ArrowDown');await page.keyboard.up('ArrowDown');
        await page.locator('#btn-jump').click();await page.locator('#btn-duck').click();
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        const seen=frames.filter(f=>f.op==='input');
        assert.ok(seen.length>0,'Trusted keyboard and pad events generated '+seen.length+' authoritative input frames; '+JSON.stringify(await page.evaluate(()=>({order:mountedOrder,inputs:mountedInput,practice:peperunPractice.session.run,paid:document.querySelector("#paid-run").textContent}))));
        const ack=replies.filter(r=>r.op==='input'&&r.ok).flatMap(r=>r.data);
        assert.ok(ack.length>=4);assert.deepEqual(ack.slice(0,4).map(a=>a.seq),[1,2,3,4]);
        assert.equal(await page.evaluate(()=>peperunPractice.session.run),null);
        move(100);await app.jobs.tickRuntime();
        const snapshot=await page.evaluate(()=>({distance:document.querySelector('#hud-distance').textContent,owner:document.querySelector('#stage').dataset.owner,plays:document.querySelector('#plays').textContent}));
        assert.equal(snapshot.owner,'paid');assert.equal(snapshot.plays,'0');
        const input=await page.evaluate(()=>mountedInput);
        await page.locator('#wallet-disconnect').click();
        await wait(page,'paid-run',/invalidated/);
        const count=frames.filter(f=>f.op==='input').length;
        await page.keyboard.press('Space');
        assert.equal(frames.filter(f=>f.op==='input').length,count);
        assert.equal(await page.evaluate(()=>peperunPractice.session.run),null);
        return {sends:sends.length,frames,replies,serverAcknowledgements:ack,input,snapshot,limits:'EVM fixtures and generated wallet, no extension, real chain or operator approval'};
      });
      for(const [label,width,height] of [['portrait',393,852],['landscape',852,393]]) {
        await record('mounted-paid-touch-'+label,'chromium-mounted',async()=>{
          await page.setViewportSize({width,height});
          const before=frames.filter(f=>f.op==='input').length;
          await page.locator('#btn-jump').tap();await page.locator('#btn-duck').tap();
          await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
          const inputs=await page.evaluate(()=>mountedInput.filter(e=>e.pointerType==='touch'));
          assert.ok(inputs.length>=4,'No trusted touch inputs');
          const delta=frames.filter(f=>f.op==='input').length-before;
          assert.ok(delta>0,'Trusted '+label+' touchscreen jump/duck generated '+inputs.length+' native pointer events but '+delta+' authoritative input frames');
          return {viewport:[width,height],inputs,authoritativeInputFrames:delta};
        });
      }
      inputEvidence.push(await page.evaluate(()=>({inputs:mountedInput,order:mountedOrder})));
      await record('mounted-disconnect-inventory','chromium-mounted',async()=>{
        if(await page.locator('#wallet-disconnect').isVisible())await page.locator('#wallet-disconnect').click();
        await wait(page,'wallet-state',/Not connected/);
        await wait(page,'royal-state',/Not connected/);
        assert.match(await page.locator('#inv-source').textContent(),/Classic only/);
        assert.equal(await page.locator('#equipped').textContent(),'Equipped: Classic');
        assert.ok(await page.locator('#buy-entry').isDisabled());
        return {inventory:await page.locator('#inv-source').textContent(),royal:await page.locator('#royal-state').textContent()};
      });
      await record('mounted-projection-staleness','chromium-mounted',async()=>{
        move(120000);
        await page.reload();
        await wait(page,'jackpot',/Stale|unavailable/);
        return {jackpot:await page.locator('#jackpot').textContent(),leaderboard:await page.locator('#verified-empty').textContent(),trace:traces.filter(t=>t.path.endsWith('/leaderboard')).at(-1)};
      });
      await record('mounted-royal-expiry','chromium-mounted',async()=>{
        await chain.advance(week.end+1);move((week.end+15)*1000-clock());await app.jobs.sync();
        const out=await app.api.handle({method:'POST',path:'/v1/projections/inventory',headers:{origin,'content-type':'application/json'},body:JSON.stringify({wallet:player.address}),clientId:'expiry-browser'});
        const value=JSON.parse(out.body);assert.equal(out.status,200);assert.equal(value.data.royal.active,false);assert.deepEqual(value.data.skins,[0,7]);
        // Unchanged browser reads show the same expired entitlement.
        await page.reload();await page.getByRole('button',{name:'Connect MetaMask'}).click();
        await wait(page,'royal-state',/No Royal this week/);
        return {royal:value.data.royal,permanentSkins:value.data.skins,ui:await page.locator('#royal-state').textContent()};
      });
    } finally {
      metrics.push({context:'chromium-mounted',fixtureLimits:['virtual HTTPS/WS transport to actual mounted API','local EVM and generated wallet','synthetic operator approvals','FixtureIMD display metadata adapter','controlled clock'],traces,frames,replies,errors,inputEvidence});
      await page.close();
    }
  });
}
