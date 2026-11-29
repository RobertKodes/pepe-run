#!/usr/bin/env node
// Offline, read-only validator for the E5 service review (docs/review/e5-services/report.json).
//
// It executes nothing: no child process, no import of repository code, no network, no git, no environment or
// machine configuration. It only reads repository files, hashes them and compares them with the report.
//   1. integrity: schema, self digest, sha256 of every reviewed file, each source excerpt at its recorded line;
//   2. registry binding: every finding/control id and title occurs in the hash-bound registry
//      test/review-e5-services/findings.mjs;
//   3. recorded test results: every referenced review regression test exists by name in a hash-bound test file,
//      and the recorded run (produced by test/review-e5-services/report.mjs) passed it with the same file bytes;
//   4. gate policy: services/infrastructure stay "hold" while a material finding is unresolved or production
//      (live) evidence is missing; local drills never count as an operational backend or independent control;
//      paid admission stays closed unless both gates pass.
// Re-running the recorded tests is a separate, explicit step (see README.md); this validator never runs them.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const argAt = process.argv.indexOf('--report');
// --report <repository-relative path> validates another copy (used by test/review-e5-services/checker.test.mjs).
const REPORT = argAt > 0 ? process.argv[argAt + 1] : 'docs/review/e5-services/report.json';
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const MATERIAL = ['critical', 'high', 'medium'];
const CLASSES = ['fixture', 'static', 'record', 'fork', 'live'];
const REQUIRED_LANES = ['fence-backup', 'assembly', 'keeper', 'settlement', 'indexer', 'review-regressions'];
const REGISTRY = 'test/review-e5-services/findings.mjs';
const errors = [];
const expect = (cond, msg) => { if (!cond) errors.push(msg); return !!cond; };
const safe = p => typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !normalize(p).startsWith('..');
const sha = p => createHash('sha256').update(readFileSync(join(ROOT, p))).digest('hex');
const num = v => typeof v === 'number' && Number.isFinite(v);

if (!safe(REPORT)) { console.error('FAIL --report must be a repository-relative path'); process.exit(1); }
let report;
try { report = JSON.parse(readFileSync(join(ROOT, REPORT), 'utf8')); } catch (e) { console.error(`FAIL ${REPORT} unreadable: ${e.message}`); process.exit(1); }

// 1. integrity
expect(report.schema === 'peperun-e5-service-review/2', 'schema');
expect(report.target === 'service-review' && report.batch === 'e5-final-recovery', 'target/batch');
expect(/^[0-9a-f]{40}$/.test(report.startingCommit ?? ''), 'startingCommit');
expect(report.productionCodeChanged === false, 'productionCodeChanged must be false');
{
  const { digest, ...rest } = report;
  expect(digest === createHash('sha256').update(JSON.stringify(rest)).digest('hex'), 'report digest mismatch (report edited after generation)');
}
const hashes = report.sourceHashes && typeof report.sourceHashes === 'object' ? report.sourceHashes : {};
const current = {};
for (const [p, h] of Object.entries(hashes)) {
  if (!expect(safe(p) && existsSync(join(ROOT, p)), `source missing: ${p}`)) continue;
  current[p] = sha(p);
  expect(current[p] === h, `source changed since review: ${p} (rerun node test/review-e5-services/report.mjs and re-review)`);
}

// 2. registry binding (static text comparison; the registry is never imported here)
const findings = Array.isArray(report.findings) ? report.findings : [];
const controls = Array.isArray(report.controls) ? report.controls : [];
expect(findings.length > 0, 'no findings recorded');
if (expect(REGISTRY in hashes, `registry not hashed: ${REGISTRY}`) && existsSync(join(ROOT, REGISTRY))) {
  const reg = readFileSync(join(ROOT, REGISTRY), 'utf8');
  const regIds = [...reg.matchAll(/\bid: '((?:SR|CTRL)-\d{2})'/g)].map(m => m[1]);
  expect(JSON.stringify(regIds) === JSON.stringify([...findings, ...controls].map(f => f.id)), 'finding/control ids differ from registry');
  for (const f of [...findings, ...controls]) {
    expect(typeof f.title === 'string' && reg.includes(f.title), `${f.id}: title not in registry`);
    if (f.severity) expect(reg.includes(`id: '${f.id}', severity: '${f.severity}'`), `${f.id}: severity differs from registry`);
  }
}

// 3. evidence and recorded test results
const run = report.reviewTests ?? {};
const runResults = run.results && typeof run.results === 'object' ? run.results : {};
const runFiles = run.fileHashes && typeof run.fileHashes === 'object' ? run.fileHashes : {};
expect(typeof run.command === 'string' && run.command.startsWith('node --test '), 'reviewTests.command');
expect(run.exitCode === 0 && run.fail === 0 && num(run.pass) && run.pass > 0, `reviewTests recorded exit ${run.exitCode}, fail ${run.fail}`);
expect(run.pass === Object.values(runResults).filter(v => v === 'pass').length, 'reviewTests.pass differs from per-test results');
for (const [f, h] of Object.entries(runFiles)) {
  expect(hashes[f] === h, `reviewTests ran different bytes of ${f} than were reviewed`);
  expect(run.command.includes(f), `reviewTests.command omits ${f}`);
}
let testRefs = 0;
function checkEvidence(owner, list) {
  if (!expect(Array.isArray(list) && list.length > 0, `${owner}: no evidence`)) return;
  expect(list.some(e => e.kind === 'test'), `${owner}: needs a reproducible test`);
  for (const e of list) {
    if (e.kind === 'test') {
      if (!expect(/^test\/review-e5-services\/[a-z-]+\.test\.mjs$/.test(e.file ?? '') && existsSync(join(ROOT, e.file)), `${owner}: bad test file`)) continue;
      expect(e.file in hashes && e.file in runFiles, `${owner}: test file not hash-bound: ${e.file}`);
      expect(readFileSync(join(ROOT, e.file), 'utf8').includes(`test('${e.name}'`), `${owner}: test not found: ${e.name}`);
      expect(e.result === 'pass' && runResults[e.name] === 'pass', `${owner}: recorded result ${e.result}/${runResults[e.name]} for ${e.name}`);
      testRefs++;
    } else if (e.kind === 'source') {
      if (!expect(safe(e.path) && existsSync(join(ROOT, e.path)), `${owner}: evidence path missing ${e.path}`)) continue;
      const line = readFileSync(join(ROOT, e.path), 'utf8').split('\n')[e.line - 1] ?? '';
      expect(Number.isSafeInteger(e.line) && typeof e.excerpt === 'string' && e.excerpt && line.includes(e.excerpt), `${owner}: excerpt not at ${e.path}:${e.line}`);
      expect(e.sha256 === hashes[e.path], `${owner}: evidence hash differs from sourceHashes for ${e.path}`);
    } else expect(false, `${owner}: unknown evidence kind ${e.kind}`);
  }
}
const ids = new Set();
for (const f of findings) {
  expect(/^SR-\d{2}$/.test(f.id) && !ids.has(f.id), `finding id ${f.id}`); ids.add(f.id);
  expect(SEVERITIES.includes(f.severity), `${f.id}: severity`);
  expect(f.material === MATERIAL.includes(f.severity), `${f.id}: material flag`);
  expect(['open', 'resolved', 'accepted'].includes(f.status), `${f.id}: status`);
  expect(!(f.material && f.status === 'accepted'), `${f.id}: a material finding cannot be accepted, only resolved`);
  expect(CLASSES.includes(f.class), `${f.id}: evidence class`);
  expect(typeof f.title === 'string' && f.title && typeof f.remediation === 'string' && f.owner, `${f.id}: title/owner/remediation`);
  checkEvidence(f.id, f.evidence);
}
for (const c of controls) { expect(c.status === 'holds', `${c.id}: control status`); checkEvidence(c.id, c.evidence); }

// lanes, measurements, disclosure
const lanes = Array.isArray(report.lanes) ? report.lanes : [];
for (const id of REQUIRED_LANES) expect(lanes.some(l => l.id === id), `required lane missing: ${id}`);
for (const l of lanes) {
  expect(typeof l.command === 'string' && CLASSES.includes(l.class) && Number.isInteger(l.exitCode), `lane ${l.id}: shape`);
  expect(num(l.tests) && num(l.pass) && num(l.fail) && num(l.durationMs), `lane ${l.id}: counts`);
  expect(l.class !== 'live', `lane ${l.id}: a local lane cannot be labelled live`);
}
expect(Array.isArray(report.lanesNotRun) && report.lanesNotRun.length > 0 && report.lanesNotRun.every(l => l.lane && l.reason), 'lanesNotRun must be disclosed');
const fx = report.measurements?.fixture ?? {};
for (const k of ['backupMs', 'restoreMs', 'verifyMs', 'fenceToRefusalMs', 'fenceOverheadUsPerStatement', 'stores']) expect(num(fx.review?.[k]), `measurement fixture.review.${k}`);
for (const k of ['dataLossIntervalMs', 'recoveryTimeMs', 'restoreMs', 'duplicateTransactions']) expect(num(fx.restoreDrill?.[k]), `measurement fixture.restoreDrill.${k}`);
expect(fx.restoreDrill?.duplicateTransactions === 0, 'restore drill must show zero duplicate transactions');
const live = report.measurements?.live ?? null;
const liveOk = live !== null && typeof live === 'object' && ['deployment', 'backendUrl', 'database', 'rpcProviders', 'signers', 'keeper']
  .every(k => live[k]) && /^https:\/\//.test(live.backendUrl);
expect(Array.isArray(report.operatorInputs) && report.operatorInputs.length > 0, 'operatorInputs');
expect(Array.isArray(report.authorship?.conflicts) && report.authorship.conflicts.length > 0, 'authorship conflicts must be recorded');
expect(typeof report.limitations?.bots === 'string' && typeof report.limitations?.censorship === 'string', 'bot/censorship limitations explicit');
for (const k of ['journalIngestion', 'seedRelease', 'signers']) expect(typeof report.traces?.[k] === 'string', `trace ${k}`);
expect(Array.isArray(report.traces?.unwired), 'unwired components listed');
for (const k of ['fixtureDurability', 'productionTenancy', 'custody', 'independentRpcs', 'fundedOperation']) expect(typeof report.distinctions?.[k] === 'string', `distinction ${k}`);
const policy = report.evidencePolicy ?? {};
if (!liveOk) {
  expect(policy.operationalBackend === false, 'local drills must not count as an operational backend');
  expect(policy.independentControlEstablished === false, 'independent control cannot be inferred from distinct addresses');
}

// 4. gates
const g = report.gates ?? {};
expect(['pass', 'hold'].includes(g.services) && ['pass', 'hold'].includes(g.infrastructure), 'gates must be pass|hold');
const unresolved = findings.filter(f => f.material && f.status !== 'resolved').map(f => f.id);
if (unresolved.length) expect(g.services === 'hold', `gates.services must be hold: unresolved material ${unresolved.join(',')}`);
if (!liveOk) {
  expect(g.services === 'hold', 'gates.services must be hold without production evidence');
  expect(g.infrastructure === 'hold', 'gates.infrastructure must be hold without production evidence');
}
if (lanes.some(l => l.exitCode !== 0)) expect(g.services === 'hold', 'a failing lane forces gates.services hold');
expect(g.paidAdmission === 'closed' || (g.services === 'pass' && g.infrastructure === 'pass'), 'paid admission must stay closed while a gate holds');

const high = findings.filter(f => f.severity === 'high').map(f => f.id);
console.log(`e5-services review: ${findings.length} findings (${unresolved.length} material unresolved; high: ${high.join(', ')}), ${controls.length} controls`);
console.log(`sources hashed: ${Object.keys(hashes).length}; lanes recorded: ${lanes.length} (${lanes.filter(l => l.exitCode === 0).length} exit 0); not run: ${report.lanesNotRun?.length ?? 0}`);
console.log(`recorded review tests: ${run.pass ?? 0} pass, ${run.fail ?? 0} fail, ${run.skip ?? 0} skip; ${testRefs} evidence references bound to hashed test files (validator executes nothing)`);
console.log(`gates: services=${g.services} infrastructure=${g.infrastructure} paidAdmission=${g.paidAdmission}; live evidence: ${liveOk ? 'present' : 'none'}`);
if (errors.length) {
  for (const e of errors.slice(0, 40)) console.error('FAIL ' + e);
  console.error(`FAIL ${errors.length} problem(s)`);
  process.exit(1);
}
console.log('PASS report integrity, evidence binding and hold policy');
