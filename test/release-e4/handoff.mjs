// Generates docs/operations/release-e4.json from committed evidence and the current tree.
// Usage: node tools/build-site.mjs && node test/release-e4/handoff.mjs <tested-base-commit>
// It records outcomes; it never promotes a NOT RUN lane, never enables paid play.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = p => readFileSync(join(ROOT, p));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = p => JSON.parse(read(p));

export const EV = 'docs/operations/release-e4';
export const FORK = { block: 26511406, blockHash: '0x93631a0b503fc9593bc0dc9c9b3482a4f2feada79e9e305bc914e661aed7f7b9', parentHash: '0xd32edf7a9a89a8498f601c6ed51651d871e120bfbfebcc54e1aed091a63f325a' };

// E4 is a historical snapshot serializer. Current-source execution belongs to
// tools/check.mjs --lane current; this helper deliberately does not read or
// rewrite that report and cannot turn NOT RUN into approval.
export function executionReleaseStatus(report) {
  const steps = report?.steps ?? [];
  const unperformed = steps.filter(s => ['unperformed', 'skip', 'timeout'].includes(s.status));
  const failed = steps.filter(s => s.status === 'fail');
  return { status: failed.length || unperformed.length ? 'blocked' : 'candidate', failed: failed.length, unperformed: unperformed.length };
}

export function manifestPaths() {
  const compiled = readdirSync(join(ROOT, 'deployments/compiled')).sort().map(f => `deployments/compiled/${f}`);
  return [
    'src/RunArcade.sol', 'src/RunVerifier.sol', 'src/arcade/IArcadeToken.sol',
    'deployments/manifest.json', ...compiled, 'web/js/chain/pinned.mjs', 'script/lib.mjs',
    'tools/check.mjs', 'docs/audit/contracts/report.json', 'docs/audit/contracts/check.mjs',
    'docs/audit/triage/index.json', 'docs/operations/readiness.json', 'docs/operations/reuse.md',
    'test/audit-contracts/ContractAudit.t.sol', 'test/release-e4/handoff.mjs',
    `${EV}/offline.log`, `${EV}/fork.log`, `${EV}/fork-block.txt`, `${EV}/browser-attempt.log`, `${EV}/README.md`,
  ];
}

function main() {
  const commit = process.argv[2];
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('Pass the tested base commit (40 hex)');
  const triage = json('docs/audit/triage/index.json').findings;
  const readiness = json('docs/operations/readiness.json');
  const deploy = json('deployments/manifest.json');
  const sums = read('dist/SHA256SUMS').toString().trimEnd().split('\n').map(l => ({ path: l.slice(66), sha256: l.slice(0, 64) }));
  const rank = p => (p === 'SHA256SUMS' ? 2 : p === 'index.html' ? 1 : 0);
  const order = [...sums, { path: 'SHA256SUMS', sha256: sha256(read('dist/SHA256SUMS')) }]
    .sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
  const all = Object.entries(triage).flatMap(([lane, f]) => Object.entries(f).map(([id, s]) => ({ lane, id, status: s })));
  const isOpen = s => !/^fixed|accepted-risk/.test(s);
  const out = {
    schema: 'peperun.release-e4/1',
    item: 'closeout-e4/release-review',
    commit,
    commitMeaning: 'Tested base (trunk with prepared-artifacts, native-browser and assembled-recovery landed) plus this item\'s audit/harness/handoff edits listed in fileManifest.',
    reviewer: {
      who: 'closeout-e4 release-review worker (an AI coding agent of the IdentityMD network)',
      independent: false,
      externalAudit: false,
      authorshipConflicts: [
        'This worker edited tools/check.mjs (vendored solc for forge lanes; bounded node --test step) and reviews runs of that harness.',
        'test/audit-contracts and the audit report harnesses were authored by earlier workers of the same network; the reviewed source was not authored by this worker.',
        'Network review is not an external audit.',
      ],
    },
    constants: { pricesIMD: { entry: 1, skin: 5, royal: 10 }, split: { jackpot: 50, sink: 25, developer: 25 }, sink: '0x000000000000000000000000000000000000dEaD', developer: '0x83027AD9d0D5374335086c539dADD1db983441B0', sinkDisclosure: 'Sink transfers remove tokens from circulation; IMD totalSupply is unchanged (fork-verified).', settlement: 'Sunday 20:00 UTC; highest verified score takes the full pot; lower entry ID wins ties; no winner rolls over', skins: 20, royal: 'one extra life, weekly expiry' },
    fileManifest: Object.fromEntries(manifestPaths().map(p => [p, sha256(read(p))])),
    contracts: Object.fromEntries(Object.entries(deploy.contracts).map(([n, c]) => [n, { runtimeKeccak256: c.runtimeBytecodeKeccak256, creationKeccak256: c.creationBytecodeKeccak256 }])),
    lanes: {
      offline: { status: 'FAIL', command: 'node tools/check.mjs', exit: 1, durationSeconds: 277, bounded: true, log: `${EV}/offline.log`, failedSteps: ['docs/operations/check.mjs'], nodeTests: { pass: 215, fail: 0, skipped: 0 }, note: 'Exited on its own; no transport hang. The only failure is the episode-3 operations gate, retained: its pins bind the episode-3 browser snapshot which could not be re-probed here.' },
      fork: { status: 'PASS', command: 'IMD_FORK_RPC=<rpc> SWAP_FORK_RPC_URL=https://ethereum-rpc.publicnode.com node tools/check.mjs --lane fork', exit: 0, log: `${EV}/fork.log`, ...FORK, rpcHistorical: 'https://eth.drpc.org', rpcNote: 'https://ethereum-rpc.publicnode.com was tried first: it refuses historical state (archive token required), so historical suites used eth.drpc.org; the swap fork at latest block passed on publicnode.', suites: ['RunArcadeForkTest', 'RunArcadeIntegrationForkTest', 'ContractAuditForkTest', 'swap fork'] },
      pocs: { status: 'PASS', meaning: 'Collusion (F-01), withholding (F-02) and seed-opening (F-03) PoCs still reproduce, so the findings stay open.', tests: ['test_POC_F01_CollusionArbitraryWinner', 'test_POC_F01_CeilingTieGoesToEarlierColluder', 'test_POC_F02_WithholdingBestScoreLowerWins', 'test_POC_F02_WithholdAllForcesRollover', 'test_POC_F02_LateDeliveredSignaturesRejected', 'test_POC_F03_SeedOpeningNeverCheckedOnChain', 'test_POC_F03_ResaltedKnownSeedAccepted', 'testFork_POC_RealIMD_PurchasesCollusionSettlement'] },
      composition: { status: 'PASS', command: 'node test/assembled-recovery/check.mjs', scope: 'CR-ASSEMBLY faults at composition boundaries (offline local EVM + SQLite); not live infrastructure' },
      browser: { status: 'NOT RUN', log: `${EV}/browser-attempt.log`, reason: 'Chromium, Firefox and WebKit downloaded but none can launch on this host (libglib-2.0.so.0 and other system libraries missing). BR-04/BR-05 not re-reproduced by this review; native-browser target evidence (Chromium emulated touch, Firefox mock audio) is unverified here.', emulation: 'NOT RUN', realWallets: 'NOT RUN', physicalDevices: 'NOT RUN', humanListening: 'NOT RUN' },
      sepolia: { status: 'NOT RUN', reason: 'No Sepolia deployment or receipts exist.' },
      publication: { status: 'NOT PUBLISHED', url: 'https://peperun.imd.site/', observed: 'HTTP 404 (see browser-attempt.log)' },
    },
    findings: {
      fixedThisEpisode: ['CR-10'],
      verifiedThisEpisode: ['CR-10', 'CR-ASSEMBLY (offline composition boundaries)'],
      open: all.filter(f => isOpen(f.status)).map(f => `${f.lane}:${f.id}`),
      releaseBlocking: ['F-01', 'F-02', 'F-03', 'SR-01', 'SR-02', 'SR-03', 'SR-04', 'BR-04', 'BR-05'],
    },
    freeCandidateReady: false,
    freeCandidateReasons: ['Browser lane NOT RUN on this host: BR-04/BR-05 fixes are not independently re-reproduced.', 'Offline aggregate retains the episode-3 operations gate failure.', 'IP/distribution grants for media are not recorded.'],
    published: false,
    paidRelease: false,
    deploymentPrepared: false,
    deploymentArtifactsCurrent: true,
    deploymentNote: 'Compiled artifacts and wallet pins match current source (CR-10 fixed), but no deployer, operators, Sepolia receipts or approvals exist. Nothing was deployed or published by this item.',
    prerequisites: [...Object.entries(readiness.roles).filter(([, r]) => !r.approved).map(([k]) => `operator:${k}`), 'external-audit', 'legal-eligibility', 'ip-rights (media distribution grants)', 'sepolia-receipts', 'hosting entitlement for peperun.imd.site', 'fix F-01/F-02/F-03 and SR blockers'],
    siteOrder: {
      target: 'https://peperun.imd.site',
      build: 'node tools/build-site.mjs',
      manifestSha256: sha256(read('dist/SHA256SUMS')),
      fileCount: sums.length,
      bytes: null,
      uploadOrder: order,
      orderRule: 'Static assets first (path order), then index.html, then SHA256SUMS last so a partial upload never advertises a complete manifest.',
      acceptance: 'Published only when every path is fetched over HTTPS and its bytes match the sha256 here.',
      cost: { incremental: 'one IdentityMD site-publication unit, only if the purchased site job 9b0e19e1-070e-4cbb-9958-1d394c25efb7 entitlement cannot publish', priorSpendUSD: 12.261505, quoteConfirmed: false, charged: false, disclosure: 'No order placed by this item; requester approval required.' },
    },
  };
  out.siteOrder.bytes = null;
  writeFileSync(join(ROOT, 'docs/operations/release-e4.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('wrote docs/operations/release-e4.json');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
