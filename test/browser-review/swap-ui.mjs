import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {makeProvider,receiptFor,validPolicy} from './swap-fixture.mjs';
import {ICON,uuid} from '../../web/js/chain/test/fixture.mjs';
import {verifySwapCalldata,maxInput} from '../../web/js/swap/index.mjs';

const origin='https://swap-browser.test';
const wait=(p,id,re)=>p.waitForFunction(({id,re})=>new RegExp(re).test(document.getElementById(id)?.textContent),{id,re:re.source});
export async function swapUi(context,base,record,screenshot){
  const page=await context.newPage(),ch=makeProvider(),errors=[],trace=[];
  let eligible=true,answer=true;
  page.setDefaultTimeout(8000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',async d=>{trace.push({dialog:d.message()});if(answer)await d.accept();else await d.dismiss();});
  await page.exposeBinding('swapWallet',(_,r)=>ch.provider.request(r));
  await page.addInitScript(({icon,id})=>{
    const handlers={};globalThis.swapEmit=(n,v)=>{for(const f of handlers[n]||[])f(v);};
    const provider={request:r=>swapWallet(r),on(n,f){(handlers[n]||=[]).push(f);},removeListener(n,f){handlers[n]=(handlers[n]||[]).filter(x=>x!==f);}};
    addEventListener('eip6963:requestProvider',()=>dispatchEvent(new CustomEvent('eip6963:announceProvider',{detail:{info:{uuid:id,name:'Swap fixture',icon,rdns:'io.rabby'},provider}})));
  },{icon:ICON,id:uuid()});
  const index=(await readFile('dist/index.html','utf8')).replace('name="peperun-api" content=""',`name="peperun-api" content="${origin}"`).replace('name="peperun-swap-policy" content=""','name="peperun-swap-policy" content="swap-policy.json"');
  await page.route(origin+'/**',async route=>{
    const r=route.request(),u=new URL(r.url());
    if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:index});
    if(u.pathname==='/swap-policy.json')return route.fulfill({json:validPolicy()});
    if(u.pathname==='/v1/swap/eligibility'){trace.push({path:u.pathname,body:r.postDataJSON()});return route.fulfill({json:{eligible}});}
    // Paid play is deliberately closed on the swap fixture; it cannot approve an admission or mutate inventory.
    if(u.pathname==='/v1/ready')return route.fulfill({json:{freePlay:{enabled:true},paid:{enabled:false,reasons:[{code:'LEGAL_NOT_APPROVED'}]}}});
    if(u.pathname.startsWith('/v1/projections/'))return route.fulfill({json:{status:'unavailable',reason:'PROJECTIONS_UNAVAILABLE',data:null}});
    return route.fulfill({response:await context.request.get(base+u.pathname)});
  });
  const set=async(amount='10',cap='1',slippage='50',deadline='300')=>{
    for(const [id,v]of Object.entries({'swap-amount':amount,'swap-max-eth':cap,'swap-slippage':slippage,'swap-deadline':deadline}))await page.locator('#'+id).fill(v);
  };
  const quote=async()=>{await page.locator('#swap-quote').click();await wait(page,'swap-quote-view',/^Live quote/);};
  try{
    await record('full-configured-swap','chromium-swap-fixture',async()=>{
      await page.goto(origin);await page.getByRole('button',{name:'Connect Rabby'}).click();
      await page.locator('#swap-check').click();await wait(page,'swap-state',/^Swap ready/);
      await set('10','');await page.locator('#swap-quote').click();await wait(page,'swap-step',/maximum ETH/);
      await set('10','1','400');await page.locator('#swap-quote').click();await wait(page,'swap-step',/Slippage outside/);
      await set('10','1','50','1000');await page.locator('#swap-quote').click();await wait(page,'swap-step',/Deadline outside/);
      await set('abc');await page.locator('#swap-quote').click();await wait(page,'swap-step',/valid IMD amount/);
      await set();await quote();
      await screenshot(page.locator('section').filter({has:page.locator('#swap-state')}));
      answer=false;await page.locator('#swap-exec').click();await wait(page,'swap-step',/Cancelled/);assert.equal(ch.sent.length,0);
      answer=true;ch.head+=3n;await page.locator('#swap-exec').click();await wait(page,'swap-step',/Quote is stale/);assert.equal(ch.sent.length,0);
      await quote();ch.callFails=true;await page.locator('#swap-exec').click();await wait(page,'swap-step',/Simulation failed/);ch.callFails=false;assert.equal(ch.sent.length,0);
      await quote();
      const q={account:ch.accounts[0],recipient:ch.accounts[0],amountOut:10n*10n**18n,amountIn:ch.quoteIn,block:{number:ch.head}};
      ch.receipt=receiptFor(q,{amountOut:q.amountOut-1n});
      await page.locator('#swap-exec').click();await wait(page,'swap-step',/Receipt does not show the exact/);assert.equal(ch.sent.length,1);
      await quote();ch.receipt=receiptFor(q);await page.locator('#swap-exec').click();await wait(page,'swap-result',/^Swap verified from receipt/);
      assert.equal(ch.sent.length,2);assert.equal(BigInt(ch.sent[1].value),maxInput(ch.quoteIn,50));
      const success=await page.locator('#swap-result').textContent();
      await quote();ch.accounts=['0x'+(0x4444).toString(16).padStart(40,'0')];await page.evaluate(a=>swapEmit('accountsChanged',a),ch.accounts);
      await wait(page,'swap-step',/Swap cancelled/);assert.equal(await page.locator('#swap-quote-view').textContent(),'');assert.ok(await page.locator('#swap-exec').isDisabled());
      eligible=false;await page.locator('#swap-check').click();await wait(page,'swap-state',/not eligible/);
      assert.ok(await page.locator('#swap-quote').isDisabled());assert.deepEqual(errors,[]);
      return {validated:['max ETH','amount','slippage','deadline','live quote','confirmation refusal','block staleness','simulation refusal','receipt output mismatch','capped successful receipt','account cancellation','eligibility refusal'],success,walletSends:ch.sent.length,trace,errors,limits:'Scripted mainnet RPC/code/receipt fixture; real shipped swap UI and client, no real swap, extension, fork or approval.'};
    });
  }finally{await page.close();}
}
