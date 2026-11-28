// Contract re-review check (episode 3, repair-e3 contracts-retest).
// Validates docs/audit/contracts/report.json against the CURRENT sources, compiler output, prepared
// deployment artifacts and recorded evidence, and re-runs every committed offline executable suite.
// Exit status 0 means only "the review evidence is current and consistent". It is NEVER a release
// approval: the RELEASE VERDICT is printed separately and stays FAIL while any blocking finding is open.
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { keccak_256 } from '../../../backend/protocol/vendor/noble-hashes-1.8.0/sha3.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HERE = 'docs/audit/contracts';
const TEST_FILE = 'test/audit-contracts/ContractAudit.t.sol';
const LANDED_TEST = 'test/arcade/RunArcade.t.sol';
let failures = 0;
const ok = (m) => console.log(`ok   ${m}`);
const bad = (m) => { failures += 1; console.log(`FAIL ${m}`); };
const expect = (cond, m) => (cond ? ok(m) : bad(m));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const sha256 = (p) => createHash('sha256').update(readFileSync(join(ROOT, p))).digest('hex');
const keccakHex = (hex) => '0x' + Buffer.from(keccak_256(Buffer.from(hex.replace(/^0x/, ''), 'hex'))).toString('hex');
const strip0x = (h) => String(h ?? '').replace(/^0x/, '').toLowerCase();

function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  if (r.error) return { status: 127, out: String(r.error.message) };
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
// forge runs in an isolated copy (outside the repository) holding only foundry.toml, src/ and the two audited
// test directories: other targets' test files changing at the same time cannot break this compile, and
// nothing (cache/, out/, a solc download) is ever written inside the repository.
const WS = mkdtempSync(join(tmpdir(), 'peperun-contract-audit-'));
process.on('exit', () => { try { rmSync(WS, { recursive: true, force: true }); } catch {} });
for (const p of ['foundry.toml', 'src', 'lib', 'remappings.txt', 'test/audit-contracts', 'test/arcade']) {
  if (existsSync(join(ROOT, p))) cpSync(join(ROOT, p), join(WS, p), { recursive: true });
}
function runIn(cwd, cmd, args, env = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  if (r.error) return { status: 127, out: String(r.error.message) };
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
let forgeEnv = {};
const forge = (args, env = {}) => runIn(WS, 'forge', args, { ...forgeEnv, ...env });
{
  // foundry.toml pins solc 0.8.26 with offline = true: when that compiler is not cached on this machine, let forge
  // install it into its own compiler cache (never the repository) and retry once.
  let b = forge(['build']);
  if (b.status !== 0 && /solc|svm|compiler|offline/i.test(b.out)) {
    console.log('info offline build failed; retrying once with FOUNDRY_OFFLINE=false so forge can install solc 0.8.26 into its own cache');
    b = forge(['build'], { FOUNDRY_OFFLINE: 'false' });
  }
  expect(b.status === 0, `forge build of src/ + audited tests in an isolated copy${b.status ? `: ${b.out.slice(-1500)}` : ''}`);
  console.log(`info ${run('forge', ['--version']).out.split('\n')[0]}`);
}
const summary = (out) => out.split('\n').filter((l) => /\[(PASS|FAIL)|Suite result/.test(l)).join('\n');

// ------------------------------------------------------------------ report structure
const report = JSON.parse(read(`${HERE}/report.json`));
expect(report.schema === 'peperun.contract-review/2', 'report schema peperun.contract-review/2');
expect(report.episode === 3, 'report is the episode-3 re-review');
const md = existsSync(join(ROOT, HERE, 'report.md')) ? read(`${HERE}/report.md`) : '';
expect(md.length > 0, 'report.md present');
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const STATUSES = ['open', 'open-mitigated-offchain', 'partially-fixed', 'fixed', 'accepted-risk-disclosure'];
const findings = report.findings ?? [];
const ids = new Set(findings.map((f) => f.id));
const required = [...Array.from({ length: 16 }, (_, i) => `F-${String(i).padStart(2, '0')}`), ...Array.from({ length: 10 }, (_, i) => `CR-${String(i + 1).padStart(2, '0')}`)];
for (const id of required) expect(ids.has(id), `finding ${id} has a current status`);
expect(ids.size === findings.length, 'finding IDs unique');
const testSrc = read(TEST_FILE);
const CHECKS = new Set(['check:prepared-bytecode', 'check:landed-fork-keys', 'check:landed-offline-suite']);
for (const f of findings) {
  const where = `finding ${f.id}`;
  if (!SEVERITIES.includes(f.severity) || !STATUSES.includes(f.status)) bad(`${where} severity/status`);
  if (!f.title || !f.detail || !f.recommendation) bad(`${where} title/detail/recommendation`);
  if (!f.episode2Status) bad(`${where} lacks its historical episode-2 status`);
  if (!Array.isArray(f.tests) || f.tests.length === 0) bad(`${where} has no reproducible test or check`);
  for (const t of f.tests ?? []) {
    if (t.startsWith('check:')) { if (!CHECKS.has(t)) bad(`${where} unknown check ${t}`); continue; }
    if (!new RegExp(`function ${t}\\(`).test(testSrc)) bad(`${where} test ${t} missing from ${TEST_FILE}`);
  }
  // A fixed finding must be backed by a negative regression, never by a still-passing exploit PoC.
  if (f.status === 'fixed' && (f.tests ?? []).some((t) => /^test(Fork)?_POC_/.test(t) && !(f.regressionOnFork ?? []).includes(t))) bad(`${where} is "fixed" but cites an exploit PoC`);
  if (['open', 'partially-fixed', 'open-mitigated-offchain'].includes(f.status) && f.severity !== 'info' && !(f.tests ?? []).some((t) => /POC|check:/.test(t))) bad(`${where} is open without a reproducing PoC`);
  if (!md.includes(f.id)) bad(`${where} absent from report.md`);
}
ok(`${findings.length} findings structurally checked`);
for (const old of ['test_POC_CR01_UnpinnedVerifierAcceptsUnsignedScores', 'test_POC_CR04_SeedCommitmentReuseAccepted']) {
  expect(!new RegExp(`function ${old}\\(`).test(testSrc), `fixed exploit ${old} removed from the live suite (it no longer reproduces)`);
}

// ------------------------------------------------------------------ historical episode-2 evidence is preserved
for (const [p, h] of Object.entries(report.history?.files ?? {})) expect(existsSync(join(ROOT, p)) && sha256(p) === h, `historical ${p} unchanged`);
expect(Object.keys(report.history?.files ?? {}).length >= 7, 'episode-2 report, check, suite and evidence all preserved');
const hist = existsSync(join(ROOT, HERE, 'history/episode-2/ContractAudit.t.sol.txt')) ? read(`${HERE}/history/episode-2/ContractAudit.t.sol.txt`) : '';
expect(/function test_POC_CR01_UnpinnedVerifierAcceptsUnsignedScores\(/.test(hist) && /function test_POC_CR04_SeedCommitmentReuseAccepted\(/.test(hist), 'converted CR-01/CR-04 exploit PoCs kept verbatim in history');

// ------------------------------------------------------------------ authorship / independence / verdict
const rv = report.reviewer ?? {};
expect(rv.independent === false && /not (an )?independent/i.test(rv.statement ?? ''), 'reviewer does not claim independence');
expect(Array.isArray(rv.conflicts) && rv.conflicts.length >= 2, 'authorship conflicts disclosed');
expect(rv.externalAuditRequired === true, 'external third-party audit still required');
const blocking = findings.filter((f) => !['fixed', 'accepted-risk-disclosure'].includes(f.status) && ['critical', 'high', 'medium'].includes(f.severity));
const verdict = report.verdict?.release;
expect(verdict === 'FAIL' || verdict === 'PASS', 'release verdict is PASS or FAIL');
if (blocking.length > 0) expect(verdict === 'FAIL', `release verdict FAIL while ${blocking.length} blocking findings remain`);
expect(report.verdict?.paidPlayEnabled === false, 'paid play stays closed');
expect(!/release verdict[^\n]{0,20}\bPASS\b/i.test(md) || verdict === 'PASS', 'report.md does not claim a release PASS');
const ss = report.scoreSecurityReview ?? {};
expect(ss.closesF01 === false && ss.closesF02 === false && ss.closesF03 === false, 'score-security-path experiment is not counted as closing F-01/F-02/F-03');
for (const id of ['F-01', 'F-02']) expect(findings.find((f) => f.id === id)?.status === 'open', `${id} remains open (no contract change removes signer discretion)`);
expect(Array.isArray(report.missingInputs) && report.missingInputs.length > 0, 'missing inputs listed');
expect(Array.isArray(report.untested) && report.untested.length > 0, 'untested cases listed');

// ------------------------------------------------------------------ audited sources are the current sources
const sources = report.audited?.sources ?? {};
expect(Object.keys(sources).length === 3, 'three audited source files');
for (const [p, h] of Object.entries(sources)) {
  expect(existsSync(join(ROOT, p)) && sha256(p) === h, `audited ${p} sha256 ${h.slice(0, 12)}… is current (otherwise the review is stale)`);
  expect(md.includes(h.slice(0, 16)), `report.md binds ${p} to ${h.slice(0, 16)}`);
}

// ------------------------------------------------------------------ compiler output: ABI, bytecode, no backdoor opcodes
const FORBIDDEN = { 0xf0: 'CREATE', 0xf2: 'CALLCODE', 0xf4: 'DELEGATECALL', 0xf5: 'CREATE2', 0xff: 'SELFDESTRUCT' };
function opcodes(hex) {
  const b = Buffer.from(strip0x(hex), 'hex');
  const found = new Set();
  for (let i = 0; i < b.length; i += 1) {
    const op = b[i];
    if (op >= 0x60 && op <= 0x7f) { i += op - 0x5f; continue; }
    if (FORBIDDEN[op]) found.add(FORBIDDEN[op]);
  }
  return [...found];
}
const live = {};
for (const name of ['RunVerifier', 'RunArcade']) {
  const exp = report.audited.contracts[name];
  const abiRun = forge(['inspect', name, 'abi', '--json']);
  const rtRun = forge(['inspect', name, 'deployedBytecode']);
  const crRun = forge(['inspect', name, 'bytecode']);
  if (abiRun.status || rtRun.status || crRun.status) { bad(`forge inspect ${name}: ${(abiRun.out + rtRun.out + crRun.out).slice(-400)}`); continue; }
  const abi = JSON.parse(abiRun.out.slice(abiRun.out.indexOf('[')));
  const sig = (x) => `${x.name}(${x.inputs.map(function t(i) { return i.type.startsWith('tuple') ? `(${i.components.map(t).join(',')})${i.type.slice(5)}` : i.type; }).join(',')})`;
  const fns = abi.filter((x) => x.type === 'function');
  const mutating = fns.filter((x) => !['view', 'pure'].includes(x.stateMutability)).map(sig).sort();
  expect(JSON.stringify(mutating) === JSON.stringify([...exp.mutatingFunctions].sort()), `${name} state-changing ABI is exactly [${exp.mutatingFunctions.join(', ')}]`);
  expect(fns.length === exp.functionCount, `${name} function count ${fns.length} == ${exp.functionCount}`);
  expect(!fns.some((x) => x.stateMutability === 'payable'), `${name} has no payable function`);
  const ctor = abi.find((x) => x.type === 'constructor');
  expect(JSON.stringify((ctor?.inputs ?? []).map((i) => `${i.type} ${i.name}`)) === JSON.stringify(exp.constructor), `${name} constructor ABI ${JSON.stringify(exp.constructor)}`);
  const rt = rtRun.out.trim().split(/\s+/).pop();
  const cr = crRun.out.trim().split(/\s+/).pop();
  live[name] = { runtime: keccakHex(rt), creation: keccakHex(cr) };
  expect(live[name].runtime === exp.runtimeKeccak256 && live[name].creation === exp.creationKeccak256, `${name} compiled from current source: runtime ${live[name].runtime.slice(0, 14)}… creation ${live[name].creation.slice(0, 14)}… match report`);
  const ops = opcodes(rt);
  expect(ops.length === 0, `${name} runtime has no ${Object.values(FORBIDDEN).join('/')} (found: ${ops.join(',') || 'none'})`);
}

// ------------------------------------------------------------------ prepared deployment artifacts vs source (stale hashes rejected)
const manifest = JSON.parse(read('deployments/manifest.json'));
const stale = [];
for (const [p, h] of Object.entries(sources)) if (strip0x(manifest.sources?.[p]) !== h) stale.push(`manifest.sources[${p}]=${strip0x(manifest.sources?.[p]).slice(0, 12)}… != ${h.slice(0, 12)}…`);
for (const name of Object.keys(live)) {
  const m = manifest.contracts?.[name] ?? {};
  if (m.runtimeBytecodeKeccak256 !== live[name].runtime) stale.push(`manifest.${name}.runtime=${String(m.runtimeBytecodeKeccak256).slice(0, 14)}…`);
  if (m.creationBytecodeKeccak256 !== live[name].creation) stale.push(`manifest.${name}.creation=${String(m.creationBytecodeKeccak256).slice(0, 14)}…`);
  const art = JSON.parse(read(`deployments/compiled/${name}.json`));
  const artText = JSON.stringify(art);
  if (!artText.includes(live[name].runtime)) stale.push(`deployments/compiled/${name}.json lacks current runtime hash`);
}
const pinned = read('web/js/chain/pinned.mjs');
if (!pinned.includes(strip0x(live.RunArcade?.runtime ?? 'x')) ) stale.push('web/js/chain/pinned.mjs does not pin the current RunArcade runtime');
const liveStatus = stale.length === 0 ? 'current' : 'stale';
console.log(`info prepared artifacts are ${liveStatus.toUpperCase()}${stale.length ? `: ${stale.join('; ')}` : ''}`);
expect(report.preparedArtifacts?.status === liveStatus, `report.preparedArtifacts.status "${report.preparedArtifacts?.status}" matches live state "${liveStatus}" (re-review required otherwise)`);
const cr10 = findings.find((f) => f.id === 'CR-10');
if (liveStatus === 'stale') expect(cr10 && cr10.status === 'open' && blocking.includes(cr10), 'CR-10 (stale prepared artifacts) is open and release-blocking');

// ------------------------------------------------------------------ recorded evidence (hash-pinned) and its content
for (const [p, h] of Object.entries(report.evidence?.files ?? {})) expect(existsSync(join(ROOT, p)) && sha256(p) === h, `evidence ${p} sha256 pinned`);
const E3 = `${HERE}/evidence/episode-3`;
const forkLog = read(`${E3}/fork-audit-run.txt`);
const f = report.fork;
for (const needle of ['[PASS] testFork_POC_RealIMD_PurchasesCollusionSettlement()', `fork.block: ${f.block}`, `fork.blockhash(n-1): ${f.parentHash}`,
  `start.totalSupply: ${f.totalSupply}`, `afterPurchases.totalSupply: ${f.totalSupply}`, `afterSettle.totalSupply: ${f.totalSupply}`,
  `start.sink: ${f.sinkBefore}`, `afterPurchases.sink: ${f.sinkAfter}`, 'afterSettle.mallory: 8500000000000000000',
  'cr01.permissiveVerifierRejected: 1', 'cr02.labelKeys.codeLength: 0', 'cr02.addr(0xA11CE).codeLength: 23', '1 passed; 0 failed; 0 skipped']) {
  expect(forkLog.includes(needle), `fork evidence contains "${needle}"`);
}
expect(BigInt(f.sinkAfter) - BigInt(f.sinkBefore) === 4250000000000000000n, 'fork sink delta is exactly 25% of 17 IMD');
const chain = read(`${E3}/chain-reads.txt`);
for (const needle of [`blockHash: ${f.blockHash}`, `parentHash: ${f.parentHash}`, `imdCodehash: ${f.imdCodehash}`, `totalSupply@${f.block}: ${f.totalSupply}`, 'chainId: 1', 'code(addr(0xA11CE)=0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7)@26511406: 0xef0100']) {
  expect(chain.includes(needle), `chain reads contain "${needle.slice(0, 70)}"`);
}
const landedFork = read(`${E3}/fork-landed-test-run.txt`);
expect(/\[PASS\] testFork\w*\(/.test(landedFork) && /0 failed; 0 skipped/.test(landedFork), 'landed RunArcadeForkTest passes on the real-IMD fork (CR-02 repaired)');
const bc = read(`${E3}/bytecode-verification.txt`);
expect(bc.includes(`forge.RunArcade.runtimeKeccak256 ${report.audited.contracts.RunArcade.runtimeKeccak256}`) && (liveStatus === 'current' || /STALE: deployments\/manifest\.json[\s\S]*exit: 1/.test(bc)), 'bytecode-verification evidence matches current compile and records script/build.mjs --check');

// ------------------------------------------------------------------ CR-02 static check of the landed fork fixture
const landed = read(LANDED_TEST);
const forkPart = landed.slice(landed.indexOf('contract RunArcadeForkTest'));
expect(forkPart.length > 100 && /keccak256\("peperun\.fork\.cr02\./.test(forkPart) && /code\.length == 0/.test(forkPart), 'landed fork fixture uses label-derived keys asserted code-free (EIP-7702 repair)');

// ------------------------------------------------------------------ re-run every committed offline executable suite
const passed = new Set();
const suites = [
  ['audit PoC/regression suite', ['test', '--offline', '--match-path', TEST_FILE, '--match-contract', '^ContractAuditPoC$']],
  ['audit invariant suite', ['test', '--offline', '--match-path', TEST_FILE, '--match-contract', '^ContractAuditInvariant$']],
  ['landed ledger suite (cross-check, authored by contract-boundary)', ['test', '--offline', '--match-path', LANDED_TEST, '--no-match-contract', 'Fork']],
];
for (const [label, args] of suites) {
  const r = forge(args);
  console.log(summary(r.out));
  const m = [...r.out.matchAll(/Suite result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) skipped/g)];
  expect(r.status === 0 && m.length > 0 && m.every((x) => x[1] === 'ok' && x[3] === '0' && x[4] === '0') && m.some((x) => Number(x[2]) > 0), `${label}: all passed, 0 failed, 0 skipped`);
  for (const x of r.out.matchAll(/\[PASS\] (\w+)/g)) passed.add(x[1]);
}
expect(passed.has('invariant_SplitExact') && passed.has('invariant_BackedAndConserved'), 'economic invariants executed and held');
if (passed.size > 0) passed.add('check:landed-offline-suite');
passed.add('check:prepared-bytecode');
passed.add('check:landed-fork-keys');
for (const fd of findings) for (const t of fd.tests ?? []) if (!t.startsWith('testFork_') && !passed.has(t)) bad(`${fd.id}: ${t} did not pass in this run`);

// ------------------------------------------------------------------ fork: re-run only when an archive RPC is provided
if (process.env.IMD_FORK_RPC) {
  const r = forge(['test', '--match-path', TEST_FILE, '--match-contract', '^ContractAuditForkTest$', '-vv'], { FOUNDRY_OFFLINE: 'false' });
  console.log(summary(r.out));
  expect(r.status === 0 && r.out.includes(`afterSettle.totalSupply: ${f.totalSupply}`) && r.out.includes(`fork.blockhash(n-1): ${f.parentHash}`), 'FORK re-run matches recorded evidence');
} else {
  console.log(`FORK: NOT RUN in this invocation (no IMD_FORK_RPC). Recorded run: ${E3}/fork-audit-run.txt at block ${f.block}.`);
}

console.log(`\nRELEASE VERDICT: ${verdict} — paid play closed (${blocking.length} blocking findings open: ${blocking.map((x) => `${x.id}/${x.severity}`).join(', ') || 'none'})`);
console.log('This exit status reports evidence validity only; it is not release approval and not an independent audit.');
console.log(failures === 0 ? 'REVIEW EVIDENCE: VALID' : `REVIEW EVIDENCE: INVALID (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
