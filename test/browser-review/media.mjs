import assert from 'node:assert/strict';

export async function mediaPlayback(page, base) {
  await page.goto(base+'/');
  await page.waitForFunction(()=>!!globalThis.peperunPractice);
  await page.evaluate(async()=>{
    const {GameAudio,EVENTS}=await import('/web/js/audio.mjs');
    const a=globalThis.reviewMedia=new GameAudio(location.origin+'/web/js/audio.mjs');
    globalThis.reviewMediaResults={tracks:[],events:EVENTS};
    const button=document.createElement('button');button.id='review-audio';button.textContent='Test media';document.body.append(button);
    button.addEventListener('click',async()=>{await a.enable();globalThis.reviewMediaEnabled=true;});
  });
  await page.locator('#review-audio').click();
  await page.waitForFunction(()=>globalThis.reviewMediaEnabled);
  const result=await page.evaluate(async()=>{
    const a=reviewMedia,r=reviewMediaResults;
    async function playing(name,action){
      action();const m=a.music;
      await new Promise((resolve,reject)=>{if(!m.paused&&m.readyState>=3)return resolve();const t=setTimeout(()=>reject(new Error('No native playing event for '+name)),5000);m.addEventListener('playing',()=>{clearTimeout(t);resolve();},{once:true});m.addEventListener('error',()=>{clearTimeout(t);reject(new Error('Native media error '+name));},{once:true});});
      const before=m.currentTime;await new Promise(resolve=>setTimeout(resolve,120));
      r.tracks.push({name,path:new URL(m.src).pathname,readyState:m.readyState,advanced:m.currentTime>before,paused:m.paused,loop:m.loop,duration:m.duration});
    }
    await playing('menu',()=>a.onGameEvent('menu'));
    await playing('run',()=>a.onGameEvent('start'));
    await playing('neon-rooftops',()=>a.updateWorld('neon-rooftops'));
    const neon=a.music;
    a.onGameEvent('pause');await playing('resume-neon',()=>a.onGameEvent('resume'));
    r.sameWorldElement=neon===a.music;
    await playing('ruined-observatory',()=>a.updateWorld('ruined-observatory'));
    await playing('gameOver',()=>a.onGameEvent('death',{newBest:true}));
    await playing('menu-return',()=>a.onGameEvent('menu'));
    await playing('jackpot',()=>a.onGameEvent('jackpot'));
    r.sfx={sampleRate:a.buffer?.sampleRate,duration:a.buffer?.duration,cues:Object.keys(a.cues||{}),scheduled:[]};
    for(const e of r.events)r.sfx.scheduled.push({event:e,cues:a.cue(e)});
    // Rapid cancel/re-enable while a play promise is pending, followed by actual native playback.
    a.onGameEvent('start');a.disable();a.enable();a.onGameEvent('pause');a.onGameEvent('resume');
    await playing('cancellation-recovered',()=>a.syncMusic());
    a.disable();r.silenced=[...a.tracks.values()].every(m=>m.paused);r.sfxRemaining=a.sources.size;
    const imagePaths=['logo/logo.png','logo/favicon-32.png','logo/apple-touch-icon.png','logo/icon-192.png','logo/icon-512.png','logo/social-card.png','characters/characters.png','characters/character-effects.png','characters/characters-shop.png','backgrounds/backgrounds.png','obstacles/obstacles.png','obstacles/obstacles-atlas.png'];
    r.images=await Promise.all(imagePaths.map(async p=>{const i=new Image();i.src='/media/'+p;await i.decode();return {path:p,width:i.naturalWidth,height:i.naturalHeight};}));
    return r;
  });
  assert.equal(result.sameWorldElement,true);
  assert.ok(result.tracks.every(t=>t.advanced&&!t.paused&&Number.isFinite(t.duration)&&t.duration>0));
  assert.equal(result.sfx.sampleRate,44100);
  assert.ok(result.sfx.scheduled.every(e=>e.cues.length));
  assert.equal(result.silenced,true);assert.equal(result.sfxRemaining,0);
  assert.equal(result.images.length,12);
  return {packs:['logo','characters','backgrounds','obstacles','sfx','music'],...result,limits:'Browser decode and native playback/time advancement only. No human listening or IP approval; world/long-distance scenes explicitly driven through real GameAudio and Renderer fixtures.'};
}

export async function touchCancellation(page,base,engine) {
  await page.goto(base+'/');await page.waitForFunction(()=>!!globalThis.peperunPractice);
  await page.locator('#primary').tap();
  await page.waitForFunction(()=>document.querySelector('#stage').dataset.phase==='running');
  if(engine!=='chromium')return {status:'limited',reason:'Trusted tap tested in gameplay; this driver has no native touchCancel/hold API. Synthetic dispatch is not device evidence.'};
  await page.locator('#btn-duck').scrollIntoViewIfNeeded();
  const rect=await page.locator('#btn-duck').boundingBox();
  const cdp=await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:rect.x+rect.width/2,y:rect.y+rect.height/2}]});
    await page.waitForFunction(()=>peperunPractice.session.cur.ducking);
    await cdp.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
    await page.waitForFunction(()=>!peperunPractice.session.cur.ducking);
    assert.equal(await page.locator('#btn-duck').getAttribute('aria-pressed'),'false');
    return {trusted:true,input:'CDP touchStart -> duck held -> touchCancel -> released',pressed:false};
  } finally {await cdp.detach();}
}
