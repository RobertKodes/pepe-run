import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {publicInputs,publicOutputs} from '../../tools/site-graph.mjs';

// Independent audit roots only; other audit workers' reports are deliberately outside this pin set.
export const sourceRoots=['backend','deployments','game','media','services','shared','src','tools','web','test/browser-review','test/integration'];
export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function filesIn(root,path){
  const full=join(root,path),stat=await lstat(full);
  assert.ok(!stat.isSymbolicLink(),'Symlink in audited tree: '+path);
  if(stat.isFile())return [path];
  assert.ok(stat.isDirectory(),'Non-file in audited tree: '+path);
  return (await Promise.all((await readdir(full)).sort().map(name=>filesIn(root,path+'/'+name)))).flat();
}
export async function sourceFiles(root='.'){
  return [...(await Promise.all(sourceRoots.map(p=>filesIn(root,p)))).flat(),'package.json'].sort();
}
export async function snapshot(root='.'){
  return Promise.all((await sourceFiles(root)).map(async path=>{const b=await readFile(join(root,path));return {path,bytes:b.length,sha256:hash(b)};}));
}
export async function verifyPins({root='.',directory='docs/audit/browser',report}){
  const pinsBytes=await readFile(join(directory,'source-manifest.json'));
  assert.equal(hash(pinsBytes),report.sourceManifestSha256,'Source pin manifest drift');
  const pins=JSON.parse(pinsBytes);
  assert.deepEqual(pins.roots,sourceRoots,'Incomplete source roots');
  assert.equal(pins.sourceCommit,report.sourceCommit);
  const paths=await sourceFiles(root);
  assert.deepEqual(pins.files.map(f=>f.path),paths,'Audited source file set drift');
  for(const p of pins.files){
    const b=await readFile(join(root,p.path));
    assert.equal(b.length,p.bytes,'Source length drift: '+p.path);
    assert.equal(hash(b),p.sha256,'Source hash drift: '+p.path);
  }
  const manifest=await readFile(join(directory,'SHA256SUMS'));
  assert.equal(hash(manifest),report.manifestSha256,'Static manifest drift');
  const lines=manifest.toString().trimEnd().split('\n');
  assert.ok(lines.every(l=>/^[a-f0-9]{64}  [a-zA-Z0-9_./-]+$/.test(l)),'Malformed SHA256SUMS');
  assert.deepEqual(lines.map(l=>l.slice(66)),publicOutputs,'Incomplete static manifest');
  const sums=new Map(lines.map(l=>[l.slice(66),l.slice(0,64)]));
  // Reconstruct just the three build transformations. All other emitted bytes must equal source bytes.
  const descriptor='deployments/chain-1.json';
  const {schema,chainId,token}=JSON.parse(await readFile(join(root,descriptor),'utf8'));
  const publicDescriptor=JSON.stringify({schema,chainId,token:{address:token.address},roles:{admissionAuthority:null,scoreAuthority:null,replayVerifier:null},deployed:{RunArcade:null,RunVerifier:null}},null,2)+'\n';
  const html=await readFile(join(root,'web/index.html'),'utf8');
  const rootHtml=html.replaceAll(/((?:src|href|content)=")\.\.\/(media|deployments)\//g,'$1$2/').replaceAll(/((?:src|href)=")(css|js)\//g,'$1web/$2/');
  for(const path of publicOutputs){
    const b=path==='index.html'?rootHtml:path===descriptor?publicDescriptor:await readFile(join(root,path));
    assert.equal(hash(b),sums.get(path),'Build/source manifest drift: '+path);
  }
  assert.ok(publicInputs.every(p=>pins.files.some(f=>f.path===p)));
  const archive=await filesIn(root,'docs/audit/browser/episode-2');
  assert.deepEqual(pins.previousEpisode.map(p=>p.path),archive.sort(),'Episode-2 evidence file set drift');
  for(const p of pins.previousEpisode)assert.equal(hash(await readFile(join(root,p.path))),p.sha256,'Episode-2 evidence drift: '+p.path);
  return {files:pins.files.length,outputs:publicOutputs.length,archive:archive.length};
}
