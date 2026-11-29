#!/usr/bin/env node
// Offline checker for docs/review/e5-contracts/report.json. Needs only Node.js and the repository:
// no forge, network or install. It verifies that the report is bound to the current bytes of every
// reviewed source, artifact and upstream evidence file, that compiler settings and fresh artifact
// hashes agree with the committed build, that every finding, property and lane is backed by a
// recorded passing test or named evidence, and that the gates follow from the findings and lanes.
// Exit 0 means the report is valid and current. It is NOT launch or security approval.
import { readFileSync } from 'node:fs';
import {
  ROOT, REPORT, SUITE, BOUND_FILES, EVIDENCE_FILES, SEVERITIES, CLOSED, abs, exists, sha256File, readJson,
  keccakHex, foundryDefault, lineText, deriveGates,
} from '../../../test/review-e5-contracts/lib.mjs';
import { renderMarkdown } from '../../../test/review-e5-contracts/render.mjs';

const failures = [];
let passed = 0;
const ok = (cond, msg) => { if (cond) passed++; else failures.push(msg); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

if (!exists(REPORT)) { console.error(`missing ${REPORT}`); process.exit(1); }
const r = readJson(REPORT);
ok(r.schema === 'peperun.e5-contract-review/1', 'schema');
ok(/^[0-9a-f]{40}$/.test(r.startingCommit ?? ''), 'startingCommit');

// 1. source, artifact and tool hashes
ok(same(Object.keys(r.hashes).sort(), [...BOUND_FILES].sort()), 'hashes cover exactly the bound files');
for (const p of BOUND_FILES) ok(exists(p) && r.hashes[p] === sha256File(p), `stale or missing hash: ${p}`);
ok(same(Object.keys(r.evidenceHashes).sort(), [...EVIDENCE_FILES].sort()), 'evidenceHashes cover the evidence files');
for (const p of EVIDENCE_FILES) ok(exists(p) && r.evidenceHashes[p] === sha256File(p), `stale or missing evidence: ${p}`);

// 2. compiler settings: report == foundry.toml == manifest verification == forge-resolved
const toml = foundryDefault(readFileSync(abs('foundry.toml'), 'utf8'));
const manifest = readJson('deployments/manifest.json');
const mv = manifest.verification;
const c = r.compiler;
ok(same(c.foundryToml, toml), 'compiler.foundryToml matches foundry.toml');
ok(c.solc === '0.8.26+commit.8a97fa7a' && toml.solc === '0.8.26' && mv.compilerVersion === 'v' + c.solc
  && manifest.compiler.solc === c.solc, 'solc version agrees');
ok(toml.optimizer === true && mv.optimizer.enabled === true && toml.optimizer_runs === mv.optimizer.runs, 'optimizer agrees');
ok(toml.evm_version === mv.evmVersion, 'evm version agrees');
ok(toml.bytecode_hash === mv.metadata.bytecodeHash && toml.cbor_metadata === mv.metadata.appendCBOR && mv.viaIR === false,
  'metadata settings agree');
ok(same(c.manifestVerification, { compilerVersion: mv.compilerVersion, optimizer: mv.optimizer, evmVersion: mv.evmVersion,
  viaIR: mv.viaIR, metadata: mv.metadata }), 'recorded manifest verification is current');
ok(c.resolved.optimizer === toml.optimizer && c.resolved.optimizer_runs === toml.optimizer_runs
  && c.resolved.evm_version?.toLowerCase() === toml.evm_version && c.resolved.via_ir === false, 'forge-resolved settings agree');

// 3. fresh artifact hashes == committed artifacts == manifest, and committed fields are honest
for (const name of ['RunVerifier', 'RunArcade']) {
  const f = r.freshArtifacts[name];
  const a = readJson(`deployments/compiled/${name}.json`);
  ok(f && f.matchesCommittedArtifact === true && f.matchesManifest === true, `${name}: fresh build matched`);
  ok(keccakHex(a.creationBytecode) === a.creationBytecodeKeccak256 && keccakHex(a.runtimeBytecode) === a.runtimeBytecodeKeccak256,
    `${name}: committed artifact keccak fields recompute`);
  ok(f.creationBytecodeKeccak256 === a.creationBytecodeKeccak256 && f.runtimeBytecodeKeccak256 === a.runtimeBytecodeKeccak256,
    `${name}: fresh == committed`);
  ok(f.creationBytecodeKeccak256 === manifest.contracts[name].creationBytecodeKeccak256
    && f.runtimeBytecodeKeccak256 === manifest.contracts[name].runtimeBytecodeKeccak256, `${name}: fresh == manifest`);
  ok(f.runtimeBytes === (a.runtimeBytecode.length - 2) / 2 && f.runtimeBytes <= 24576, `${name}: size and EIP-170`);
  ok(a.sourceHashes && Object.entries(a.sourceHashes).every(([p, h]) => String(h.sha256 ?? h).replace(/^0x/, '') === sha256File(p)),
    `${name}: artifact source hashes current`);
}

// 4. tests recorded == tests in the suite, counts consistent, all pass
const suite = readFileSync(abs(SUITE), 'utf8');
const declared = [...suite.matchAll(/function (test\w*)\(/g)].map((m) => m[1]).sort();
ok(same(Object.keys(r.tests).sort(), declared), 'recorded tests == suite tests');
const vals = Object.values(r.tests);
ok(r.counts.total === vals.length && r.counts.pass === vals.filter((t) => t.status === 'pass').length
  && r.counts.fail === vals.filter((t) => t.status === 'fail').length && r.counts.skip === vals.filter((t) => t.status === 'skip').length,
  'counts consistent');
ok(r.counts.fail === 0 && r.counts.skip === 0 && r.counts.total >= 20, 'suite complete and green');
for (const [n, t] of Object.entries(r.tests)) if (n.startsWith('testFuzz')) ok(t.fuzzRuns >= 256, `${n} fuzz runs`);

// 5. properties required by the brief
const needProps = ['economics', 'authority', 'pause', 'reentrancy', 'conservation', 'ties', 'rollover', 'sunday-timing', 'skins-royal'];
ok(same(r.properties.map((p) => p.id), needProps), 'all required properties present');
for (const p of r.properties) {
  const pass = p.tests.length > 0 && p.tests.every((n) => r.tests[n]?.status === 'pass');
  ok(p.status === (pass ? 'pass' : 'fail'), `property ${p.id} status consistent`);
}

// 6. findings
const ids = r.findings.map((f) => f.id);
ok(new Set(ids).size === ids.length, 'unique finding ids');
for (const need of ['F-01', 'F-02', 'F-03', 'CR-03', 'SYS-D1']) ok(ids.includes(need), `finding ${need} re-derived`);
for (const f of r.findings) {
  ok(SEVERITIES.includes(f.severity), `${f.id} severity`);
  ok(typeof f.description === 'string' && f.description.length > 20 && typeof f.closureEvidence === 'string' && f.closureEvidence.length > 3,
    `${f.id} description and closure evidence`);
  ok(Array.isArray(f.location) && f.location.length > 0, `${f.id} location`);
  for (const l of f.location) ok(exists(l.file) && (lineText(l.file, l.line) ?? '').includes(l.snippet), `${f.id} location ${l.file}:${l.line}`);
  ok(f.reproduction.length > 0, `${f.id} reproduction`);
  for (const rep of f.reproduction) {
    if (/^test/.test(rep)) ok(r.tests[rep]?.status === 'pass', `${f.id} reproduction ${rep} passed`);
    else if (/^docs\/|^test\//.test(rep)) ok(exists(rep), `${f.id} evidence ${rep}`);
  }
  if (CLOSED.has(f.status)) ok(!f.reproduction.some((t) => t.startsWith('test_POC_')), `${f.id} closed but PoC still passes`);
}
const lane = Object.fromEntries(r.lanes.map((l) => [l.id, l]));
for (const need of ['fresh-build', 'review-suite', 'abi-surface', 'forge-lint', 'slither']) ok(lane[need]?.required === true, `required lane ${need}`);
const sys = r.findings.find((f) => f.id === 'SYS-D1');
if (lane.slither?.status !== 'pass') ok(sys && sys.status === 'unverified', 'SYS-D1 stays unverified without a Slither run');
ok(lane['review-suite'].status === (r.counts.fail === 0 && r.counts.total > 0 ? 'pass' : 'fail'), 'suite lane consistent');
ok(lane['fresh-build'].status === (Object.values(r.freshArtifacts).every((a) => a.matchesCommittedArtifact && a.matchesManifest) ? 'pass' : 'fail'),
  'fresh-build lane consistent');
const lintDiag = r.staticAnalysis.forgeLint.diagnostics;
ok(lane['forge-lint'].diagnostics === lintDiag.length && lintDiag.every((d) => r.staticAnalysis.forgeLint.triage[d.lint]),
  'every lint diagnostic triaged');
for (const d of lintDiag) ok(d.file && d.line && lineText(d.file, d.line) !== null, `lint location ${d.file}:${d.line}`);

// 7. ABI surface and ranking path, recomputed from the committed ABI and source
const abi = readJson('deployments/compiled/RunArcade.json').abi;
const sc = abi.filter((x) => x.type === 'function' && !['view', 'pure'].includes(x.stateMutability)).map((x) => x.name).sort();
ok(same(sc, lane['abi-surface'].stateChanging) && lane['abi-surface'].status === 'pass', 'state-changing ABI surface');
const src = readFileSync(abs('src/RunArcade.sol'), 'utf8');
const ownerFns = [...src.matchAll(/function (\w+)\([^)]*\)[^{]*onlyOwner/g)].map((m) => m[1]).sort();
ok(same(ownerFns, ['configureRoles', 'setPurchasesPaused']), 'owner powers are exactly configureRoles and setPurchasesPaused');
ok(!/selfdestruct|delegatecall|\.transfer\(\s*address|function withdraw/i.test(src.replace(/\/\/.*$/gm, '')), 'no withdrawal/destruct/delegatecall');
ok((src.match(/purchasesPaused\)/g) || []).length === 1 && /if \(purchasesPaused\) revert PurchasesPaused\(\);/.test(src), 'pause read only in purchase');
const writers = [...src.matchAll(/bestEntryId\s*=(?!=)/g)].length;
ok(writers === r.rankingPath.measurements.bestEntryIdWriters && writers === 1, 'single ranking writer');
ok(/VERIFIER\.verifyScore\(s, SCORE_AUTHORITY, REPLAY_VERIFIER/.test(src) && r.rankingPath.exists === false,
  'ranking requires both signers; no signer-independent path');
ok(same(manifest.deployOrder, ['RunVerifier', 'RunArcade']) && same(r.rankingPath.measurements.manifestDeployOrder, manifest.deployOrder),
  'deploy order is the reviewed pair');

// 8. evidence review
const mainnet = readJson('docs/review/e5-mainnet/report.json');
const proto = readJson('docs/review/e5-protocol/report.json');
ok(r.evidenceReview.protocolEnvelope.gate === proto.gates.protocol, 'protocol gate as recorded');
ok(r.evidenceReview.imdFork.status === mainnet.fork.status && same(r.evidenceReview.imdFork.pin, mainnet.fork.pin), 'fork evidence as recorded');
const forkCurrent = Object.entries(mainnet.sha256).filter(([p]) => p.startsWith('src/') || p.startsWith('deployments/'))
  .every(([p, h]) => sha256File(p) === h);
ok(r.evidenceReview.imdFork.sourceHashesMatchCurrent === forkCurrent, 'fork source binding recomputed');
const lr = r.evidenceReview.liveRead;
if (lr.status === 'pass') ok(lr.blockHashMatches && lr.imdRuntimeMatchesForkReport && lr.decimals === 18 && lr.pinnedBlock === mainnet.fork.pin.number, 'live read consistent');
ok(['fixture', 'fork', 'live'].every((k) => typeof r.evidenceClasses[k] === 'string'), 'evidence classes distinguished');

// 9. gates follow from findings, lanes and approvals
const g = deriveGates(r);
ok(same(g, r.gates), 'gates recompute');
const openMaterial = r.findings.some((f) => ['Critical', 'High', 'Medium'].includes(f.severity) && !CLOSED.has(f.status));
const missingLane = r.lanes.some((l) => l.required && l.status !== 'pass');
if (openMaterial || missingLane) ok(r.gates.contracts === 'hold', 'open material flaw or missing lane forces hold');
ok(r.gates.launch === 'hold' || (r.gates.contracts === 'pass' && r.approvals.every((a) => a.status === 'granted')), 'launch needs contracts pass and approvals');
ok(r.paidAdmission === 'closed', 'paid admission closed');
ok(/not launch approval/i.test(r.authorship) && /not independent/i.test(r.authorship), 'authorship limits stated');

// 10. rendering and hygiene
ok(exists('docs/review/e5-contracts/REPORT.md') && readFileSync(abs('docs/review/e5-contracts/REPORT.md'), 'utf8') === renderMarkdown(r),
  'REPORT.md matches report.json');
const text = JSON.stringify(r);
ok(!text.includes(ROOT) && !/\/home\/|\/Users\/|\/tmp\/|192\.88\./.test(text), 'no host paths or private endpoints recorded');

if (failures.length) {
  console.error(`e5 contract report INVALID: ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`e5 contract report valid: ${passed} checks passed; suite ${r.counts.pass}/${r.counts.total}; ` +
  `gates.contracts=${r.gates.contracts}; gates.launch=${r.gates.launch}; paid admission ${r.paidAdmission}.`);
console.log(`contracts hold reasons: ${r.gates.contractsReasons.join('; ') || 'none'}`);
console.log('Report validity is not launch approval.');
