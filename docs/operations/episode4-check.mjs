// Episode-4 evidence check. Exit 0 means the release-e4 handoff is consistent with the committed
// evidence and current tree. It is NOT security approval and NOT release approval.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, sha256, manifestPaths, EV, FORK } from '../../test/release-e4/handoff.mjs';
import { SINK, DEV, PRICES_IMD } from '../../script/lib.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) failures++; };
const read = p => readFileSync(join(ROOT, p));
const text = p => read(p).toString();
const json = p => JSON.parse(text(p));

const r = json('docs/operations/release-e4.json');
ok(r.schema === 'peperun.release-e4/1' && /^[0-9a-f]{40}$/.test(r.commit), 'schema and tested commit');
ok(r.paidRelease === false, 'paidRelease is false');
ok(r.reviewer?.independent === false && r.reviewer?.externalAudit === false && r.reviewer.authorshipConflicts.length > 0, 'reviewer discloses non-independence and authorship conflicts');

// Constants against source of truth
ok(JSON.stringify(r.constants.pricesIMD) === JSON.stringify({ entry: PRICES_IMD.entry, skin: PRICES_IMD.skin, royal: PRICES_IMD.royal }) && PRICES_IMD.entry === 1 && PRICES_IMD.skin === 5 && PRICES_IMD.royal === 10, 'prices 1/5/10 IMD');
ok(r.constants.sink === SINK && SINK === '0x000000000000000000000000000000000000dEaD', 'sink address');
ok(r.constants.developer === DEV && DEV === '0x83027AD9d0D5374335086c539dADD1db983441B0', 'developer address');
ok(r.constants.split.jackpot === 50 && r.constants.split.sink === 25 && r.constants.split.developer === 25, '50/25/25 split');
ok(/totalSupply is unchanged/.test(r.constants.sinkDisclosure), 'sink disclosure: circulation removed, totalSupply unchanged');

// File manifest
const paths = manifestPaths();
ok(JSON.stringify(Object.keys(r.fileManifest)) === JSON.stringify(paths), 'file manifest covers the expected set');
for (const p of paths) ok(existsSync(join(ROOT, p)) && sha256(read(p)) === r.fileManifest[p], `sha256 ${p}`);

// Contracts / prepared artifacts
const deploy = json('deployments/manifest.json');
for (const [n, c] of Object.entries(r.contracts)) ok(deploy.contracts[n]?.runtimeBytecodeKeccak256 === c.runtimeKeccak256 && text('web/js/chain/pinned.mjs').includes(String(c.runtimeKeccak256).replace(/^0x/, '').slice(0, 16)) || n !== 'RunArcade', `${n} runtime pin consistent`);
const contracts = json('docs/audit/contracts/report.json');
const cf = id => contracts.findings.find(f => f.id === id);
ok(cf('CR-10')?.status === 'fixed' && contracts.preparedArtifacts.status === 'current', 'CR-10 fixed, prepared artifacts current');
for (const id of ['F-01', 'F-02', 'F-03']) ok(cf(id) && cf(id).status !== 'fixed' && r.findings.releaseBlocking.includes(id), `${id} retained open and blocking`);
ok(contracts.verdict.release === 'FAIL' && contracts.verdict.paidPlayEnabled === false, 'contracts verdict FAIL, paid closed');

// Open IDs match triage
const triage = json('docs/audit/triage/index.json').findings;
const open = Object.entries(triage).flatMap(([l, f]) => Object.entries(f).filter(([, s]) => !/^fixed|accepted-risk/.test(s)).map(([id]) => `${l}:${id}`));
ok(JSON.stringify(open) === JSON.stringify(r.findings.open), `open IDs match triage (${open.length})`);
for (const id of ['SR-01', 'SR-02', 'SR-03', 'SR-04', 'BR-04', 'BR-05']) ok(r.findings.releaseBlocking.includes(id) && open.some(o => o.endsWith(':' + id)), `${id} retained as blocker`);
ok(triage.contracts['CR-10'] === 'fixed', 'triage CR-10 fixed');

// Lane evidence
const off = text(`${EV}/offline.log`);
ok(/offline lane complete: (\d+) failed/.test(off) && Number(off.match(/offline lane complete: (\d+)/)[1]) === r.lanes.offline.failedSteps.length, 'offline aggregate reached its bounded final line; failure count matches');
for (const s of r.lanes.offline.failedSteps) ok(off.includes(`FAIL step ${s}`), `retained offline failure recorded: ${s}`);
ok(/^# pass 215$/m.test(off) && /^# fail 0$/m.test(off) && /^# skipped 0$/m.test(off) && off.includes('PASS step offline Forge'), 'offline node tests 215/0/0 and Forge pass');
for (const t of r.lanes.pocs.tests) ok(new RegExp(`\\[PASS\\] ${t}\\(`).test(off + text(`${EV}/fork.log`)), `PoC rerun passed: ${t}`);
const fork = text(`${EV}/fork.log`);
for (const s of ['RunArcadeForkTest', 'RunArcadeIntegrationForkTest', 'ContractAuditForkTest', 'swap fork']) ok(fork.includes(`PASS step ${s}`), `fork lane: ${s}`);
ok(fork.includes('fork lane complete: 0 failed') && fork.includes(`fork.block: ${FORK.block}`) && fork.includes(`fork.blockhash(n-1): ${FORK.parentHash}`), 'fork lane complete at pinned block');
ok(fork.includes('afterSettle.totalSupply: 4215874631149000000000000') && fork.includes('start.totalSupply: 4215874631149000000000000'), 'fork: totalSupply unchanged by sink');
ok(text(`${EV}/fork-block.txt`).includes(`block ${FORK.block} ${FORK.blockHash} ${FORK.parentHash}`) && r.lanes.fork.blockHash === FORK.blockHash, 'decimal block 26511406 and hash confirmed');
ok(!/https?:\/\/[^\s]*(key|token)=/i.test(fork + off), 'no credentialed RPC URL in logs');
const br = text(`${EV}/browser-attempt.log`);
ok(r.lanes.browser.status === 'NOT RUN' ? /NOT TESTED chromium/.test(br) && /libglib/.test(br) : false, 'browser lane NOT RUN with recorded launch failure');
ok(r.lanes.sepolia.status === 'NOT RUN', 'Sepolia NOT RUN (no receipts)');

// Readiness flags
const allPass = ['offline', 'fork', 'browser'].every(l => r.lanes[l].status === 'PASS');
ok(r.freeCandidateReady === false || allPass, 'freeCandidateReady only when offline, fork and browser lanes pass');
ok(r.published === false || r.lanes.publication.status === 'PUBLISHED-MATCHING-BYTES', 'published only with fetched matching HTTPS bytes');
ok(r.deploymentPrepared === false && r.deploymentArtifactsCurrent === true, 'deployment artifacts current but deployment not prepared (operators/Sepolia missing)');
ok(r.prerequisites.includes('external-audit') && r.prerequisites.includes('legal-eligibility') && r.prerequisites.some(p => p.startsWith('operator:')), 'prerequisites listed');

// Site order: rebuild offline and compare
execFileSync(process.execPath, ['tools/build-site.mjs'], { cwd: ROOT, stdio: 'ignore' });
const sums = read('dist/SHA256SUMS');
ok(sha256(sums) === r.siteOrder.manifestSha256, `rebuilt site manifest matches siteOrder (${r.siteOrder.manifestSha256.slice(0, 12)}…)`);
const lines = sums.toString().trimEnd().split('\n');
ok(lines.length === r.siteOrder.fileCount && r.siteOrder.uploadOrder.length === lines.length + 1, 'upload order covers every public file plus manifest');
ok(r.siteOrder.uploadOrder.at(-1).path === 'SHA256SUMS' && r.siteOrder.uploadOrder.at(-2).path === 'index.html', 'index.html then SHA256SUMS last');
for (const l of lines) { const e = r.siteOrder.uploadOrder.find(o => o.path === l.slice(66)); if (!e || e.sha256 !== l.slice(0, 64)) ok(false, `site order hash ${l.slice(66)}`); }
ok(r.siteOrder.cost.charged === false && r.siteOrder.cost.quoteConfirmed === false, 'no charge made; cost disclosed as unconfirmed');

console.log(`\nepisode4 evidence check: ${failures} failure(s). This validates evidence consistency only; it is not security or release approval. paidRelease=false.`);
process.exitCode = failures ? 1 : 0;
