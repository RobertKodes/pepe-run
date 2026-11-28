import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesIn, snapshot } from '../../test/browser-review/pins.mjs';
import { REHEARSAL_STEPS } from '../../script/config.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = path => readFileSync(join(root, path));
const json = path => JSON.parse(read(path));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function verifyHashes(pins) {
  assert.ok(Object.keys(pins).length > 0);
  for (const [path, expected] of Object.entries(pins)) {
    assert.equal(hash(read(path)), expected, `Stale evidence or source: ${path}`);
  }
}

const readiness = json('docs/operations/readiness.json');
const triage = json('docs/audit/triage/index.json');
const execution = json('docs/operations/execution.json');
const audit = name => json(`docs/audit/${name}/report.json`);
const contracts = audit('contracts');
const system = audit('system');
const score = audit('score-security');
const browser = audit('browser');
const canonical = json('docs/canonical-recovery/evidence.json');
const pins = json('docs/audit/browser/source-manifest.json');

verifyHashes(triage.evidenceSha256);
verifyHashes(contracts.audited.sources);
verifyHashes(system.pinnedSources);
verifyHashes(score.sourceSha256);
verifyHashes(canonical.sourceHashes);
verifyHashes(contracts.history.files);

for (const [name, findings] of Object.entries({
  contracts: contracts.findings,
  system: system.findings,
  browser: browser.findings,
  'score-security': score.openFindings,
})) {
  assert.deepEqual(triage.findings[name], Object.fromEntries(findings.map(f => [
    f.id, f.status ?? f.state ?? 'open',
  ])), `Finding dispositions no longer match ${name}`);
}
assert.deepEqual(triage.findings.canonicalRecovery, Object.fromEntries([
  ...canonical.fixedFindings.map(finding => [finding.id, 'fixed-at-component-boundary']),
  ...canonical.openFindings.map(finding => [finding.id, 'open']),
]));
assert.equal(triage.status, 'open');
assert.equal(contracts.verdict.release, 'FAIL');
assert.equal(system.paidRelease, false);
assert.equal(score.paidEligible, false);
assert.equal(browser.freeBuildReady, false);
assert.equal(browser.paidRelease, false);
assert.equal(browser.releaseApproved, false);

const release = readiness.freeSite;
assert.equal(release.status, 'blocked');
assert.equal(release.published, false);
assert.equal(release.candidate.sourceCommit, browser.sourceCommit);
assert.equal(release.candidate.manifestSha256, browser.manifestSha256);
assert.equal(release.candidate.manifest, 'docs/audit/browser/SHA256SUMS');
for (const key of ['sourceCommit', 'manifestSha256', 'manifest']) {
  assert.equal(execution.publication[key], release.candidate[key]);
}
assert.equal(execution.publication.published, false);
assert.deepEqual(execution.findings, triage.findings);
verifyHashes(execution.changedSourceSha256);
for (const command of ['node tools/check.mjs', 'node tools/check.mjs --lane fork',
  'node tools/check.mjs --lane browser --driver <scratch playwright-core entry>',
  'node tools/check.mjs --lane sepolia']) {
  const lane = execution.commands.find(entry => entry.command === command);
  assert.ok(lane && (lane.exitCode === null || Number.isInteger(lane.exitCode)), `Missing outcome for ${command}`);
}
assert.equal(readiness.hosting.domain, 'peperun.imd.site');
assert.deepEqual(release.blockers, ['BR-04', 'BR-10', 'BR-11', 'public-ip-rights', 'hosting-dns-tls', 'human-listening']);
assert.deepEqual(readiness.paidRelease, {
  status: 'blocked', enabled: false,
  blockers: ['F-01', 'F-02', 'F-03', 'CR-10', 'BR-05', 'CR-ASSEMBLY', 'system-residuals',
    'external-audit', 'infrastructure', 'independent-operators', 'fork', 'sepolia', 'legal-eligibility', 'ip-rights'],
});
assert.deepEqual(readiness.lanes, {
  offline: 'failed-deployment-check', fork: 'solidity-passed-swap-unverified',
  browser: 'failed-recorded-cases', sepolia: 'not-run',
});

function assertUnset(record, keys) {
  for (const key of keys) assert.equal(record[key], null, `${key} must remain unset`);
}

assert.equal(readiness.chain.chainId, 1);
assert.equal(readiness.chain.sepoliaChainId, 11155111);
assert.equal(readiness.chain.sepoliaRequired, true);
assertUnset(readiness.chain, ['deployment', 'deploymentEvidence', 'sepoliaToken', 'sepoliaTokenDesignation']);
assertUnset(readiness.hosting, ['provider', 'dnsEvidence', 'tlsEvidence', 'publishedManifest', 'rollbackManifest']);
assertUnset(readiness.eligibilityPolicy, ['age', 'locations', 'sanctions', 'provider', 'version']);
assertUnset(readiness.infrastructure, ['database', 'encryptedStorage', 'restoreEvidence', 'custody', 'rpcQuorum', 'keeperFunding']);
for (const name of ['deployer', 'hostDomainController', 'apiHostOperator', 'databaseOperator', 'rpcProviderA',
  'rpcProviderB', 'admissionSigner', 'scoreSigner', 'replayVerifier', 'witnessOperator', 'settlementSigner',
  'custodyProvider', 'eligibilityProvider', 'marketOperator']) {
  const role = readiness.roles[name];
  assertUnset(role, ['operator', 'address', 'evidence']);
  assert.equal(role.approved, false);
}
for (const name of ['securityAudit', 'infrastructure', 'legalEligibility', 'ipRights', 'termsPrivacy', 'sepoliaRehearsal']) {
  const { status, ...evidence } = readiness.approvals[name];
  assert.equal(status, name === 'sepoliaRehearsal' ? 'unverified' : 'unapproved');
  assertUnset(evidence, ['reference', ...Object.keys(evidence)]);
}
for (const id of [1, 11155111]) {
  const config = json(`deployments/chain-${id}.json`);
  assert.equal(config.chainId, id);
  assert.equal(config.broadcastByDefault, false);
  assertUnset(config, ['rpcEndpoint', 'deployer']);
  assertUnset(config.deployed, ['RunArcade', 'RunVerifier']);
  assertUnset(config.roles, ['admissionAuthority', 'scoreAuthority', 'replayVerifier']);
  assertUnset(config.operators, Object.keys(config.roles));
  assertUnset(config.requires, ['securityAudit', 'infrastructure', 'legalEligibility', 'ipRights']);
  if (id === 11155111) assertUnset(config.token, ['address', 'designatedBy']);
  else assertUnset(config.requires, ['sepoliaRehearsal']);
}
const rehearsal = json('deployments/evidence/sepolia-rehearsal.json');
assert.equal(rehearsal.chainId, 11155111);
assert.equal(rehearsal.status, 'not-run');
assert.equal(rehearsal.fromFork, false);
assertUnset(rehearsal.contracts, ['RunArcade', 'RunVerifier']);
assertUnset(rehearsal.transactions, REHEARSAL_STEPS);
const prepared = json('deployments/manifest.json');
assert.equal(contracts.preparedArtifacts.status, 'stale');
assert.notEqual(prepared.sources['src/RunArcade.sol'], '0x' + contracts.audited.sources['src/RunArcade.sol']);
assert.equal(triage.findings.system['SR-11'], 'open');

// The audit checker pins tools/check.mjs too. Validate the entire current audited
// tree with exactly one pinned orchestration change, then run the original
// checker with the old orchestration bytes in an isolated evidence snapshot.
const orchestration = 'tools/check.mjs';
const currentPins = pins.files.map(file => file.path === orchestration
  ? { ...file, bytes: read(orchestration).length, sha256: triage.evidenceSha256[orchestration] }
  : file);
assert.deepEqual(await snapshot(root), currentPins, 'Browser audited file set or content changed');

// Keep the source snapshot outside Foundry's recursive test/ input tree.
const cache = join(root, 'cache');
mkdirSync(cache, { recursive: true });
const reviewed = mkdtempSync(join(cache, 'operations-review-'));
try {
  const archive = await filesIn(root, 'docs/audit/browser/episode-2');
  for (const path of [...pins.files.map(file => file.path), ...archive]) {
    const dest = join(reviewed, path);
    mkdirSync(dirname(dest), { recursive: true });
    const source = path === orchestration ? 'docs/operations/browser-audited-check.mjs.txt' : path;
    copyFileSync(join(root, source), dest);
  }
  execFileSync(process.execPath, ['docs/audit/browser/check.mjs', 'docs/audit/browser', reviewed],
    { cwd: root, stdio: 'inherit' });
} finally {
  rmSync(reviewed, { recursive: true, force: true });
}

execFileSync(process.execPath, ['tools/build-site.mjs'], { cwd: root, stdio: 'inherit' });
assert.deepEqual(read('dist/SHA256SUMS'), read('docs/audit/browser/SHA256SUMS'), 'Rebuilt site drifted');
assert.equal(hash(read('dist/SHA256SUMS')), release.candidate.manifestSha256);
for (const path of ['dist/index.html', 'dist/web/index.html']) {
  const html = read(path).toString('utf8');
  for (const name of ['peperun-api', 'peperun-swap-policy']) {
    assert.match(html, new RegExp(`<meta name="${name}" content="">`));
  }
}
const publicConfig = json('dist/deployments/chain-1.json');
assertUnset(publicConfig.roles, ['admissionAuthority', 'scoreAuthority', 'replayVerifier']);
assertUnset(publicConfig.deployed, ['RunArcade', 'RunVerifier']);
console.log('PASS operations handoff evidence. Free-site publication and paid play remain blocked.');
