// Combine one-engine runs when browser engines require different Playwright versions.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [output, ...directories] = process.argv.slice(2);
assert.ok(output && directories.length >= 2, 'Usage: node test/browser-review/merge.mjs OUTPUT INPUT INPUT [INPUT...]');
const sources = await Promise.all(directories.map(async directory => ({
  directory,
  report: JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')),
})));
const latest = sources.reduce((a, b) => a.report.reviewedAt > b.report.reviewedAt ? a : b).report;
for (const { report } of sources) {
  for (const field of ['schema', 'sourceCommit', 'manifestSha256', 'independence', 'releaseApproved', 'outstanding']) {
    assert.deepEqual(report[field], latest[field], 'Cannot merge different ' + field);
  }
  assert.equal(report.publication.status, latest.publication.status);
  assert.deepEqual(report.publication.resources, latest.publication.resources,
    'Publication observations differ. Preserve both source reports and rerun before making a combined report.');
}

const evidence = new Map();
for (const { directory, report } of sources) {
  for (const proof of report.evidence) {
    assert.match(proof.file, /^(chromium|firefox|webkit)-(desktop|portrait|landscape|renderer)\.png$/);
    assert.ok(!evidence.has(proof.file), 'Repeated evidence file ' + proof.file);
    const bytes = await readFile(join(directory, proof.file));
    assert.equal(bytes.length, proof.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), proof.sha256);
    evidence.set(proof.file, bytes);
  }
}
const combined = { ...latest };
for (const field of ['engines', 'checks', 'metrics', 'evidence']) combined[field] = sources.flatMap(({ report }) => report[field]);
assert.equal(new Set(combined.engines.map(engine => engine.name)).size, combined.engines.length, 'Overlapping engine reports');
combined.probeExitCode = sources.some(({ report }) => report.probeExitCode !== 0) ? 1 : 0;
await mkdir(output, { recursive: true });
for (const [file, bytes] of evidence) await writeFile(join(output, file), bytes);
await writeFile(join(output, 'report.json'), JSON.stringify(combined, null, 2) + '\n');
console.log('Merged evidence for ' + combined.engines.map(e => e.name).join(', ') + '. Browser probe exit code: ' + combined.probeExitCode);
