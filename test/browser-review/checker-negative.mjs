// Run only after sealing the evidence. Every mutation is confined to test/scratch, never to production.
import assert from 'node:assert/strict';
import {cp,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {sourceRoots,hash} from './pins.mjs';
const checker=resolve('docs/audit/browser/check.mjs');
await mkdir('test/scratch/checker-negative',{recursive:true});
const root=await mkdtemp('test/scratch/checker-negative/run-');
for(const path of [...sourceRoots,'package.json','docs/audit/browser'])await cp(path,join(root,path),{recursive:true});
const directory=resolve(root,'docs/audit/browser');
const check=()=>spawnSync(process.execPath,[checker,directory,resolve(root)],{encoding:'utf8',timeout:30000});
const positive=check();assert.equal(positive.status,0,positive.stdout+positive.stderr);console.log('PASS pristine copied evidence');
async function mutation(label,path,change,reason){
  const file=join(root,path),original=await readFile(file);
  try{await writeFile(file,change(original));const r=check();assert.equal(r.status,1,'Mutation escaped: '+label);assert.match(r.stdout+r.stderr,reason);console.log('PASS rejects '+label);}
  finally{await writeFile(file,original);}
}
await mutation('production source drift','web/js/main.mjs',b=>Buffer.concat([b,Buffer.from('\n// mutation\n')]),/Source length drift/);
await mutation('manifest drift','docs/audit/browser/SHA256SUMS',b=>Buffer.from((b[0]===97?'b':'a')+b.toString().slice(1)),/Static manifest drift/);
async function omit(id,reason){
  const reportPath=join(directory,'report.json'),probePath=join(directory,'probe.json');
  const a=await readFile(reportPath),b=await readFile(probePath);
  try{
    const report=JSON.parse(a),probe=JSON.parse(b);
    report.checks=report.checks.filter(c=>c.id!==id);probe.checks=probe.checks.filter(c=>c.id!==id);
    const bytes=JSON.stringify(probe);report.probeSha256=hash(bytes);
    await writeFile(probePath,bytes);await writeFile(reportPath,JSON.stringify(report));
    const r=check();assert.equal(r.status,1);assert.match(r.stderr,reason);console.log('PASS rejects omitted required case even with rehashed raw probe: '+id);
  }finally{await writeFile(reportPath,a);await writeFile(probePath,b);}
}
await omit('leaderboard-api-contract',/Missing chromium-fixture\/leaderboard-api-contract/);
await omit('mounted-paid-touch-portrait',/Missing chromium-mounted\/mounted-paid-touch-portrait/);
await mutation('screenshot drift','docs/audit/browser/evidence/chromium-desktop.png',b=>{const a=Buffer.from(b);a[a.length-10]^=1;return a;},/Expected values to be strictly equal/);
await mutation('episode-2 drift','docs/audit/browser/episode-2/report.json',b=>Buffer.concat([b,Buffer.from('\n')]),/Episode-2 evidence drift/);
await mutation('fixture release approval','docs/audit/browser/report.json',b=>{const r=JSON.parse(b);r.paidRelease=true;return JSON.stringify(r);},/No fixture\/evidence check can enable paid release/);
const extra=join(root,'web/js/unreviewed.mjs');
try{await writeFile(extra,'// mutation\n');const r=check();assert.equal(r.status,1);assert.match(r.stderr,/Audited source file set drift/);console.log('PASS rejects added unreviewed source');}finally{await rm(extra);}
// A rewritten manifest plus rewritten report/raw digests still cannot disagree with the built source.
const manifestPath=join(directory,'SHA256SUMS'),reportPath=join(directory,'report.json'),probePath=join(directory,'probe.json');
const originals=await Promise.all([manifestPath,reportPath,probePath].map(p=>readFile(p)));
try{
  const manifest=Buffer.from((originals[0][0]===97?'b':'a')+originals[0].toString().slice(1));
  const report=JSON.parse(originals[1]),probe=JSON.parse(originals[2]);
  report.manifestSha256=probe.manifestSha256=hash(manifest);const raw=JSON.stringify(probe);report.probeSha256=hash(raw);
  await writeFile(manifestPath,manifest);await writeFile(reportPath,JSON.stringify(report));await writeFile(probePath,raw);
  const r=check();assert.equal(r.status,1);assert.match(r.stderr,/Build\/source manifest drift/);console.log('PASS rejects manifest/source mismatch even after digest rewrite');
}finally{await Promise.all([manifestPath,reportPath,probePath].map((p,i)=>writeFile(p,originals[i])));}
console.log('PASS 9 rejection cases; checker success means evidence integrity only, never release approval.');
