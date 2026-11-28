// Offline acceptance check; no configuration, credentials, installs or external services required.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const root = 'services/api/vendor/ws-8.23.1';
const manifest = JSON.parse(readFileSync('services/api/vendor/sha256.json', 'utf8'));
const files = {};
function inspect(dir, prefix = '') {
  for (const name of readdirSync(dir)) {
    const path = dir + '/' + name, relative = prefix + name, stat = lstatSync(path);
    assert.equal(stat.isSymbolicLink(), false, 'no vendored symlinks');
    if (stat.isDirectory()) inspect(path, relative + '/');
    else { assert.ok(stat.isFile()); files[relative] = createHash('sha256').update(readFileSync(path)).digest('hex'); }
  }
}
inspect(root);
assert.deepEqual(files, manifest, 'vendored ws bytes match the pinned release');
console.log('Verified 19 pinned ws 8.23.1 files (offline).');
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-timeout=30000',
  'services/api/test/handler.test.mjs', 'services/api/test/transport.test.mjs'], { stdio: 'inherit' });
if (result.error) console.error('API check could not start:', result.error.code);
process.exitCode = result.status ?? 1;
