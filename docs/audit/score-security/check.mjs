import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { experiment } from '../../../test/score-security/experiment.mjs';

const read = filename => readFileSync(new URL(filename, import.meta.url), 'utf8');
const report = JSON.parse(read('./report.json'));
const manifest = JSON.parse(read('../../../game/rules-manifest.json'));
for (const [path, expected] of Object.entries({ 'game/engine.mjs': manifest.engineSha256, ...manifest.dependencies })) {
  const bytes = readFileSync(new URL(`../../../${path}`, import.meta.url));
  const actual = '0x' + createHash('sha256').update(bytes).digest('hex');
  assert.equal(actual, expected, `v2 source drift in ${path}`);
}
assert.equal(report.rulesHash, manifest.rulesHash);

const result = await experiment();
assert.equal(result.evidence.scoreSignatures, 0);
assert.equal(result.evidence.payloadReady, true);
assert.equal(result.evidence.timingProjectionEqual, true);
assert.equal(result.envelope.acceptedAfterFullMargin, false);
assert.equal(result.envelope.challengeFitsAllCurrentlyTimelyClaims, false);
assert.equal(result.feasibility, report.feasibility);
assert.equal(result.paidEligible, false);
assert.equal(report.paidEligible, false);
assert.deepEqual(report.openFindings.map(({ id }) => id),
  ['F-01', 'F-02', 'F-03', 'SR-01', 'SR-02', 'SR-03', 'SR-04']);
assert.deepEqual(report.fixedFindings, []);

console.log(JSON.stringify(result, null, 2));
console.log(`Score security check passed for ${result.vectors.length} v2 vectors and the witnessed terminal fixture.`);
console.log('Feasibility: native replay measured; authenticated timing, availability and deadline constraints reproduced; on-chain proof unmeasured.');
console.log('Paid eligibility: false.');
