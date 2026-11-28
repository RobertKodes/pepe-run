import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';

const local = file => new URL(file, import.meta.url);
const reportBytes = await readFile(local('report.json'));
assert.ok(reportBytes.length <= 128_000, 'Report size limit');
const report = JSON.parse(reportBytes);
const markdown = await readFile(local('report.md'), 'utf8');
const states = ['PASS', 'FAIL', 'NOT TESTED'];
const engines = ['chromium', 'firefox', 'webkit'];
const profiles = ['desktop', 'portrait', 'landscape'];
const statuses = entries => {
  assert.ok(Array.isArray(entries) && entries.length > 0 && entries.length <= 90);
  for (const entry of entries) assert.ok(states.includes(entry.status), 'Unrecognized status');
};
const keyed = (entries, key) => {
  const map = new Map(entries.map(entry => [key(entry), entry]));
  assert.equal(map.size, entries.length, 'Duplicate record');
  return map;
};
const measured = (value, message) => assert.ok(Number.isFinite(value) && value >= 0, message);
const timestamp = value => assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
const sha = value => assert.match(value, /^[0-9a-f]{64}$/);
const named = (entries, ids) => ids.forEach(id => assert.ok(entries.has(id), 'Missing ' + id));

assert.equal(report.schema, 'peperun.browser-review/1');
assert.equal(report.releaseApproved, false, 'An evidence structure check grants no release approval');
assert.match(report.sourceCommit, /^[0-9a-f]{40}$/);
assert.ok(markdown.includes(report.sourceCommit));
sha(report.manifestSha256);
timestamp(report.reviewedAt);
assert.ok(typeof report.independence === 'string' && report.independence.length >= 60);

statuses(report.engines);
const byEngine = keyed(report.engines, e => e.name);
assert.deepEqual([...byEngine.keys()].sort(), engines);
for (const e of byEngine.values()) {
  assert.match(e.driverVersion, /^\d+\.\d+\.\d+/);
  if (e.status === 'PASS') assert.match(e.version, /^\d+\.\d+/);
  else assert.ok(e.reason?.length);
}

statuses(report.checks);
const byCheck = keyed(report.checks, c => c.context + '/' + c.id);
for (const c of byCheck.values()) {
  assert.match(c.id, /^[a-z][a-z-]+$/);
  assert.ok(c.observed, 'Missing observation');
  if (c.status === 'PASS') assert.ok(['object', 'string'].includes(typeof c.observed));
  if (c.status !== 'PASS') {
    assert.ok(typeof c.observed === 'string' && c.observed.length <= 650);
    assert.ok(markdown.includes(c.id), 'Markdown omits ' + c.id);
  }
}
for (const e of report.engines.filter(e => e.status === 'PASS')) {
  named(byCheck, [
    ...profiles.map(p => e.name + '-' + p + '/practice'),
    ...['keyboard-accessibility', 'csp', 'practice-terminal-animation', 'practice-game-over-music'].map(id => e.name + '-desktop/' + id),
    e.name + '/renderer-fixtures', e.name + '/royal-revive-audio',
  ]);
}
if (byEngine.get('chromium').status === 'PASS') {
  named(byCheck, [
    'configured-projections', 'wallet-reject-switch-gate', 'configured-shop-royal', 'swap-client-policy',
    'configured-swap', 'paid-fixture-start', 'paid-fixture-gameplay', 'wallet-account-change', 'configured-shop-purchases',
    'wallet-disconnect-inventory', 'configured-transport', 'projection-staleness', 'leaderboard-api-contract',
  ].map(id => 'chromium-fixture/' + id));
}

const diagnostics = ['consoleWarnings', 'consoleErrors', 'pageErrors', 'requestFailures', 'httpErrors', 'audioRequests'];
const byMetric = keyed(report.metrics, m => m.context);
for (const check of report.checks.filter(c => c.id === 'practice')) {
  const metric = byMetric.get(check.context);
  assert.ok(metric, 'Missing browser diagnostics for ' + check.context);
  for (const key of diagnostics) {
    assert.ok(Array.isArray(metric.diagnostics[key]) && metric.diagnostics[key].length <= 25);
    assert.ok(metric.diagnostics[key].every(value => typeof value === 'string' && value.length <= 380));
  }
  if (check.status === 'PASS' || metric.frameTimes) {
    assert.equal(metric.geometry.aheadPx, 800);
    assert.deepEqual(metric.geometry.visible, [912, 208]);
    for (const key of ['frames', 'fps', 'p95Ms', 'p99Ms', 'avgMs', 'longFrames', 'ticksPerFrame', 'droppedMs']) {
      measured(metric.frameTimes[key], key);
    }
    assert.ok(metric.frameTimes.frames > 0 && metric.frameTimes.longFrames <= metric.frameTimes.frames);
  }
}

const { publication } = report;
assert.ok(states.includes(publication.status));
assert.equal(publication.url, 'https://peperun.imd.site/');
timestamp(publication.checkedAt);
assert.ok(publication.resources.length <= 72);
const resources = keyed(publication.resources, resource => resource.path);
named(resources, ['/', '/SHA256SUMS', '/web/js/main.mjs']);
for (const resource of resources.values()) {
  assert.match(resource.path, /^\/[a-zA-Z0-9_./-]*$/);
  assert.equal(typeof resource.match, 'boolean');
  if (resource.httpStatus !== undefined) assert.ok(Number.isInteger(resource.httpStatus) && resource.httpStatus >= 100 && resource.httpStatus <= 599);
  if (resource.sha256 !== undefined) sha(resource.sha256);
  if (resource.match) assert.equal(resource.httpStatus, 200);
}
const expectedPublication = publication.resources.every(r => r.match) ? 'PASS'
  : publication.resources.some(r => r.httpStatus !== undefined && !r.match) ? 'FAIL' : 'NOT TESTED';
assert.equal(publication.status, expectedPublication);
const incompleteProbe = publication.status !== 'PASS' || [...report.engines, ...report.checks].some(r => r.status !== 'PASS');
assert.equal(report.probeExitCode, incompleteProbe ? 1 : 0);
if (publication.status === 'PASS') assert.ok(publication.resources.length > 3, 'Publication match requires actual asset bytes');

statuses(report.outstanding);
const outstanding = keyed(report.outstanding, r => r.id);
named(outstanding, ['physical-ios', 'physical-android', 'listening', 'hosted-build', 'production-wallet-paid']);
for (const item of outstanding.values()) {
  assert.ok(item.needs?.length > 25);
  assert.ok(markdown.includes(item.id), 'Markdown omits ' + item.id);
}
for (const id of ['physical-ios', 'physical-android', 'listening', 'production-wallet-paid']) {
  assert.equal(outstanding.get(id).status, 'NOT TESTED', 'This run collected only headless browser and fixture evidence');
}
assert.equal(outstanding.get('hosted-build').status, publication.status);

const evidenceFiles = await readdir(local('evidence/'));
const byEvidence = keyed(report.evidence, e => e.file);
assert.deepEqual([...byEvidence.keys()].sort(), evidenceFiles.sort());
assert.ok(report.evidence.length > 0 && report.evidence.length <= 12);
for (const proof of report.evidence) {
  assert.match(proof.file, /^(chromium|firefox|webkit)-(desktop|portrait|landscape|renderer)\.png$/);
  const url = local('evidence/' + proof.file);
  assert.ok((await lstat(url)).isFile(), 'Evidence must be a regular file');
  const png = await readFile(url);
  assert.ok(png.length < 300_000 && png.length >= 100);
  assert.equal(png.length, proof.bytes);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  for (const offset of [16, 20]) assert.ok(png.readUInt32BE(offset) > 0 && png.readUInt32BE(offset) <= 3000);
  assert.equal(createHash('sha256').update(png).digest('hex'), proof.sha256);
}
for (const check of report.checks.filter(c => c.status === 'PASS' && (c.id === 'practice' || c.id === 'renderer-fixtures'))) {
  assert.ok(byEvidence.has(check.context + (check.id === 'practice' ? '.png' : '-renderer.png')), 'Missing screenshot for ' + check.context);
}
assert.ok(report.evidence.reduce((sum, e) => sum + e.bytes, 0) < 2 * 1024 * 1024);

const failures = [...report.checks, ...report.engines].filter(c => c.status === 'FAIL').length + Number(publication.status === 'FAIL');
const pending = report.outstanding.filter(c => c.status === 'NOT TESTED').length +
  report.engines.filter(c => c.status === 'NOT TESTED').length + report.checks.filter(c => c.status === 'NOT TESTED').length;
console.log('PASS report and evidence structure (' + report.evidence.length + ' PNGs).');
console.log('Recorded ' + failures + ' failed checks and ' + pending + ' untested items. Release approved: false.');
