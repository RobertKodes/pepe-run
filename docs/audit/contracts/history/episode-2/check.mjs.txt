// Contract-review check: validates docs/audit/contracts/report.json against the current source,
// ABI, bytecode and recorded evidence, and re-runs the committed offline PoCs.
// Exit 0 means "the review is well-evidenced and current". It NEVER means release PASS:
// the release verdict is printed separately and is FAIL while any blocking finding is open.
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { keccak_256 } from '../../../backend/protocol/vendor/noble-hashes-1.8.0/sha3.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HERE = join(ROOT, 'docs', 'audit', 'contracts');
const TEST_FILE = 'test/audit-contracts/ContractAudit.t.sol';
let failures = 0;
const ok = (m) => console.log(`ok   ${m}`);
const bad = (m) => { failures += 1; console.log(`FAIL ${m}`); };
const expect = (cond, m) => (cond ? ok(m) : bad(m));
const sha256 = (p) => createHash('sha256').update(readFileSync(join(ROOT, p))).digest('hex');
const keccakHex = (hex) => '0x' + Buffer.from(keccak_256(Buffer.from(hex.replace(/^0x/, ''), 'hex'))).toString('hex');

function forge(args) {
  const r = spawnSync('forge', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) return { status: 127, out: String(r.error.message) };
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

// ------------------------------------------------------------------ report structure
const report = JSON.parse(readFileSync(join(HERE, 'report.json'), 'utf8'));
expect(report.schema === 'peperun.contract-review/1', 'report schema');
expect(existsSync(join(HERE, 'report.md')), 'report.md present');
const md = existsSync(join(HERE, 'report.md')) ? readFileSync(join(HERE, 'report.md'), 'utf8') : '';
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const STATUSES = ['open', 'open-mitigated-offchain', 'partially-fixed', 'fixed', 'accepted-risk-disclosure'];
const findings = report.findings ?? [];
const ids = new Set(findings.map((f) => f.id));
for (let i = 0; i <= 15; i += 1) expect(ids.has(`F-${String(i).padStart(2, '0')}`), `original finding F-${String(i).padStart(2, '0')} has a status`);
expect(ids.size === findings.length, 'finding IDs unique');
const testSrc = readFileSync(join(ROOT, TEST_FILE), 'utf8');
for (const f of findings) {
  const where = `finding ${f.id}`;
  if (!SEVERITIES.includes(f.severity) || !STATUSES.includes(f.status)) bad(`${where} severity/status`);
  if (!f.title || !f.detail || !f.recommendation) bad(`${where} title/detail/recommendation`);
  if (!Array.isArray(f.tests) || f.tests.length === 0) bad(`${where} has no reproducible test`);
  for (const t of f.tests ?? []) if (!new RegExp(`function ${t}\\(`).test(testSrc)) bad(`${where} test ${t} missing from ${TEST_FILE}`);
  if (!md.includes(f.id)) bad(`${where} absent from report.md`);
}
ok(`${findings.length} findings structurally checked`);

// ------------------------------------------------------------------ verdict cannot be laundered
const blocking = findings.filter((f) => f.status !== 'fixed' && f.status !== 'accepted-risk-disclosure' && ['critical', 'high', 'medium'].includes(f.severity));
const verdict = report.verdict?.release;
expect(verdict === 'FAIL' || verdict === 'PASS', 'release verdict is PASS or FAIL');
if (blocking.length > 0) expect(verdict === 'FAIL', `release verdict FAIL while ${blocking.length} blocking findings remain (${blocking.map((f) => f.id).join(', ')})`);
expect(!/release[^\n]{0,40}\bPASS\b/i.test(md) || verdict === 'PASS', 'report.md does not claim a release PASS');
expect(Array.isArray(report.missingInputs) && report.missingInputs.length > 0, 'missing inputs listed');
expect(typeof report.reviewer?.independence === 'string' && report.reviewer.independence.length > 40, 'reviewer independence / authorship conflict disclosed');
expect(Array.isArray(report.untested) && report.untested.length > 0, 'untested areas listed');

// ------------------------------------------------------------------ audited sources are the current sources
for (const [path, hash] of Object.entries(report.audited?.sources ?? {})) {
  expect(existsSync(join(ROOT, path)) && sha256(path) === hash, `audited source ${path} sha256 ${hash.slice(0, 12)}… is current (stale review otherwise)`);
}
expect(Object.keys(report.audited?.sources ?? {}).length === 3, 'three audited source files');
const manifest = JSON.parse(readFileSync(join(ROOT, 'deployments', 'manifest.json'), 'utf8'));
for (const [path, hash] of Object.entries(report.audited.sources)) expect((manifest.sources?.[path] ?? '').replace(/^0x/, '') === hash, `deployment manifest pins same ${path}`);

// ------------------------------------------------------------------ ABI / bytecode / no backdoor opcodes
const FORBIDDEN = { 0xf0: 'CREATE', 0xf2: 'CALLCODE', 0xf4: 'DELEGATECALL', 0xf5: 'CREATE2', 0xff: 'SELFDESTRUCT' };
function opcodes(hex) {
  const b = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  const found = new Set();
  for (let i = 0; i < b.length; i += 1) {
    const op = b[i];
    if (op >= 0x60 && op <= 0x7f) { i += op - 0x5f; continue; }
    if (FORBIDDEN[op]) found.add(FORBIDDEN[op]);
  }
  return [...found];
}
for (const name of ['RunVerifier', 'RunArcade']) {
  const exp = report.audited.contracts[name];
  const abiRun = forge(['inspect', name, 'abi', '--json']);
  const codeRun = forge(['inspect', name, 'deployedBytecode']);
  if (abiRun.status !== 0 || codeRun.status !== 0) { bad(`forge inspect ${name}: ${abiRun.out.slice(-300)}${codeRun.out.slice(-300)}`); continue; }
  const abi = JSON.parse(abiRun.out.slice(abiRun.out.indexOf('[')));
  const sig = (x) => `${x.name}(${x.inputs.map(function t(i) { return i.type.startsWith('tuple') ? `(${i.components.map(t).join(',')})${i.type.slice(5)}` : i.type; }).join(',')})`;
  const fns = abi.filter((x) => x.type === 'function');
  const mutating = fns.filter((x) => !['view', 'pure'].includes(x.stateMutability)).map(sig).sort();
  expect(JSON.stringify(mutating) === JSON.stringify([...exp.mutatingFunctions].sort()), `${name} state-changing ABI is exactly [${exp.mutatingFunctions.join(', ')}]`);
  expect(fns.length === exp.functionCount, `${name} function count ${exp.functionCount}`);
  expect(!fns.some((x) => x.stateMutability === 'payable'), `${name} has no payable function`);
  const ctor = abi.find((x) => x.type === 'constructor');
  expect(JSON.stringify((ctor?.inputs ?? []).map((i) => `${i.type} ${i.name}`)) === JSON.stringify(exp.constructor), `${name} constructor ABI ${JSON.stringify(exp.constructor)}`);
  const code = codeRun.out.trim().split(/\s+/).pop();
  const rk = keccakHex(code);
  expect(rk === exp.runtimeKeccak256 && rk === manifest.contracts[name].runtimeBytecodeKeccak256, `${name} runtime keccak ${rk.slice(0, 14)}… matches report and deployment manifest`);
  const ops = opcodes(code);
  expect(ops.length === 0, `${name} runtime has no ${Object.values(FORBIDDEN).join('/')} (found: ${ops.join(',') || 'none'})`);
}

// ------------------------------------------------------------------ recorded evidence
for (const [path, hash] of Object.entries(report.evidence?.files ?? {})) expect(existsSync(join(ROOT, path)) && sha256(path) === hash, `evidence ${path} sha256 unchanged`);
const forkLog = readFileSync(join(HERE, 'evidence', 'fork-audit-run.txt'), 'utf8');
for (const needle of ['[PASS] testFork_POC_RealIMD_PurchasesCollusionSettlement()', 'fork.block: 26511406', 'afterPurchases.totalSupply: 4215874631149000000000000', 'afterSettle.totalSupply: 4215874631149000000000000', 'afterSettle.mallory: 8500000000000000000', '0 failed; 0 skipped']) {
  expect(forkLog.includes(needle), `fork evidence contains "${needle}"`);
}
const chain = readFileSync(join(HERE, 'evidence', 'chain-reads.txt'), 'utf8');
expect(chain.includes(report.fork.blockHash) && chain.includes(report.fork.imdCodehash), 'chain reads record pinned block hash and IMD codehash');
expect(readFileSync(join(HERE, 'evidence', 'fork-landed-test-run.txt'), 'utf8').includes('[FAIL: InvalidRoles()]'), 'landed RunArcadeForkTest failure is recorded, not hidden');

// ------------------------------------------------------------------ re-run committed offline PoCs
const run = forge(['test', '--offline', '--match-path', TEST_FILE, '--match-contract', '^ContractAuditPoC$']);
process.stdout.write(run.out.split('\n').filter((l) => /\[(PASS|FAIL)|Suite result/.test(l)).join('\n') + '\n');
expect(run.status === 0 && /Suite result: ok\. \d+ passed; 0 failed; 0 skipped/.test(run.out), 'offline PoC/regression suite: all passed, 0 failed, 0 skipped');
const passed = new Set([...run.out.matchAll(/\[PASS\] (\w+)\(/g)].map((m) => m[1]));
for (const f of findings) for (const t of f.tests ?? []) if (!t.startsWith('testFork_') && !passed.has(t)) bad(`${f.id}: ${t} did not pass in this run`);
console.log('FORK: not re-run by this check (needs an archive RPC); recorded run in evidence/fork-audit-run.txt.');

console.log(`\nRELEASE VERDICT: ${verdict} (${blocking.length} blocking findings open: ${blocking.map((f) => `${f.id}/${f.severity}`).join(', ') || 'none'})`);
console.log(failures === 0 ? 'REVIEW EVIDENCE: VALID — this is evidence validity, not a release pass.' : `REVIEW EVIDENCE: INVALID (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
