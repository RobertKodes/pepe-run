import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT, filesIn } from '../../tools/common.mjs';
import { checkGraph, LIMIT, publicOutputs } from '../../tools/site-graph.mjs';
import { createApplication } from '../../services/main/application.mjs';
import { createStaticHandler } from '../../tools/static-server.mjs';
import { staticResponse } from './static-response.mjs';
import { lifecycle } from './lifecycle.mjs';

const publicRoot = join(ROOT, 'dist');
const build = spawnSync(process.execPath, ['tools/build-site.mjs'], { cwd: ROOT, stdio: 'inherit', timeout: 20000 });
if (build.error) throw build.error;
assert.equal(build.status, 0, 'site build failed');
const { createRun, stepRun } = await import('../../dist/game/engine.mjs');
const source = await checkGraph(ROOT);
const built = await checkGraph(publicRoot, { built: true });
assert.ok(built.bytes + (await readFile(join(publicRoot, 'SHA256SUMS'))).length < LIMIT);
assert.equal(built.files, source.files + 1);
assert.deepEqual(await filesIn('dist', { rejectLinks: true }), ['SHA256SUMS', ...publicOutputs].sort().map(path => 'dist/' + path));
const deployed = JSON.parse(await readFile(join(publicRoot, 'deployments/chain-1.json'), 'utf8'));
assert.deepEqual(Object.keys(deployed), ['schema', 'chainId', 'token', 'roles', 'deployed']);
assert.ok(Object.values(deployed.deployed).every(value => value === null));

const application = await createApplication({}, { publicRoot });
const staticHandler = await createStaticHandler(publicRoot);
try {
  application.start();
  async function fetchSite(path, { headers = {} } = {}) {
    if (path.startsWith('/v1/')) {
      const result = await application.api.handle({ method: 'GET', path, headers, clientId: 'integration' });
      return new Response(result.body, result);
    }
    const result = await staticResponse(staticHandler, path, { headers });
    return new Response(result.body, result);
  }
  for (const path of publicOutputs) {
    const response = await fetchSite('/' + path);
    assert.equal(response.status, 200, path);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(publicRoot, path)));
  }
  const page = await fetchSite('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /base-uri 'none'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  await page.text();
  const range = await fetchSite('/media/music/run.ogg', { headers: { range: 'bytes=0-3' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'OggS');
  for (const path of ['/services/main/application.mjs', '/backend/store/index.mjs', '/backend/admission/custody.mjs',
    '/deployments/compiled/RunArcade.json', '/.git/config', '/test/integration/fixture-imd.json']) {
    const response = await fetchSite(path);
    assert.ok([403, 404].includes(response.status), path);
    await response.text();
  }
  const ready = await (await fetchSite('/v1/health')).json();
  assert.equal(ready.freePlay, true);
  assert.equal(ready.paidReady, false);
  const config = await (await fetchSite('/v1/config')).json();
  assert.equal(config.deployment, null);
  const free = await (await fetchSite('/v1/free-play')).json();
  assert.equal(free.enabled, true);
  assert.match(free.sinkDisclosure, /totalSupply remains unchanged/);
  const started = createRun(1234, false);
  let run = started;
  for (let i = 0; i < 60; i++) run = stepRun(run, 0);
  assert.ok(run.distanceMm > 0, 'built guest engine advances locally');
  console.log(`PASS source and built resource graph, HTTP media, security headers and null-config guest mode (${built.files} public files)`);
} finally {
  await application.close();
}

await mkdir(join(ROOT, 'test/scratch'), { recursive: true });
const dir = await mkdtemp(join(ROOT, 'test/scratch/integration-'));
try { await lifecycle(dir, publicRoot); }
finally { await rm(dir, { recursive: true, force: true }); }

const migrations = spawnSync(process.execPath, ['--test', 'backend/store/test/migration.test.mjs'],
  { cwd: ROOT, stdio: 'inherit', timeout: 20000 });
if (migrations.error) throw migrations.error;
assert.equal(migrations.status, 0, 'store migration tests failed');

if (process.env.IMD_FORK_RPC) {
  const fork = spawnSync('forge', ['test', '--no-storage-caching', '--match-contract', '^RunArcadeIntegrationForkTest$', '-vv'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  process.stdout.write(fork.stdout ?? '');
  process.stderr.write(fork.stderr ?? '');
  if (fork.error) throw fork.error;
  assert.equal(fork.status, 0, 'mainnet fork failed');
  assert.match(fork.stdout, /\[PASS\] testPinnedIMDPurchaseToSettlement/);
  console.log('PASS mainnet fork conformance (separate from local EVM evidence)');
} else {
  console.log('MAINNET FORK NOT RUN: supply IMD_FORK_RPC for the pinned historical conformance test.');
}
