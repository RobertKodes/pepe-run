// Negative tests for docs/review/e5-services/check.mjs: every tampered copy must be refused.
// The checker is a read-only validator (it executes nothing); each case asserts the specific refusal message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, read, scratch, cleanup, rel } from './lib.mjs';

const dir = scratch('checker');
test.after(() => cleanup(dir));
const base = () => JSON.parse(read('docs/review/e5-services/report.json'));
const seal = r => { delete r.digest; r.digest = createHash('sha256').update(JSON.stringify(r)).digest('hex'); return r; };
let n = 0;
function check(report) {
  const file = join(dir, `r${++n}.json`);
  writeFileSync(file, JSON.stringify(report));
  const r = spawnSync(process.execPath, ['docs/review/e5-services/check.mjs', '--report', rel(file)], { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}
const refused = (r, msg) => { assert.notEqual(r.code, 0); assert.match(r.out, msg); };

test('untampered copy passes', () => {
  const r = check(base());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /PASS report integrity/);
});
test('a recorded failing or missing review test is refused', () => {
  const r = base(); const name = r.findings[0].evidence[0].name; r.reviewTests.results[name] = 'fail';
  r.reviewTests.pass -= 1; r.reviewTests.fail = 1; r.reviewTests.exitCode = 1;
  const out = check(seal(r)); refused(out, /reviewTests recorded exit 1, fail 1/); refused(out, /recorded result pass\/fail/);
});
test('recorded results for different test-file bytes are refused', () => {
  const r = base(); const f = Object.keys(r.reviewTests.fileHashes)[0]; r.reviewTests.fileHashes[f] = 'f'.repeat(64);
  refused(check(seal(r)), /ran different bytes/);
});
test('a finding absent from the registry or with altered severity is refused', () => {
  const r = base(); r.findings[0].title = 'invented title'; r.findings[1].severity = 'low'; r.findings[1].material = false;
  const out = check(seal(r)); refused(out, /title not in registry/); refused(out, /severity differs from registry/);
});
test('a report path outside the repository is refused', () => {
  const p = spawnSync(process.execPath, ['docs/review/e5-services/check.mjs', '--report', '../outside.json'], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(p.status, 0); assert.match(p.stderr, /repository-relative/);
});
test('edited report without re-sealing fails the digest', () => {
  const r = base(); r.summary = 'all good'; refused(check(r), /report digest mismatch/);
});
test('services gate pass with unresolved material findings is refused', () => {
  const r = base(); r.gates.services = 'pass'; refused(check(seal(r)), /gates\.services must be hold: unresolved material/);
});
test('infrastructure pass without live evidence is refused, even with every finding resolved', () => {
  const r = base(); r.findings.forEach(f => { f.status = 'resolved'; }); r.gates.services = 'pass'; r.gates.infrastructure = 'pass'; r.gates.paidAdmission = 'open';
  refused(check(seal(r)), /must be hold without production evidence/);
});
test('counting local drills as an operational backend or inferring independent control is refused', () => {
  const r = base(); r.evidencePolicy.operationalBackend = true; r.evidencePolicy.independentControlEstablished = true;
  const out = check(seal(r)); refused(out, /operational backend/); refused(out, /independent control cannot be inferred/);
});
test('moving evidence to a wrong line, accepting a material finding or hiding not-run lanes is refused', () => {
  const r = base(); r.findings[0].evidence[1].line += 1; r.findings[1].status = 'accepted'; r.lanesNotRun = [];
  const out = check(seal(r));
  refused(out, /excerpt not at/); refused(out, /cannot be accepted/); refused(out, /lanesNotRun must be disclosed/);
});
test('a changed source hash is refused as stale review', () => {
  const r = base(); const k = Object.keys(r.sourceHashes)[0]; r.sourceHashes[k] = '0'.repeat(64);
  refused(check(seal(r)), /source changed since review/);
});
