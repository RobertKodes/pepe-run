// Read-only validation of recorded evidence. Reproduction is a separate step.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = path => readFileSync(join(root, path));
const json = path => JSON.parse(read(path));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = value => /^[0-9a-f]{64}$/.test(value ?? '');
const list = (text) => text.split(' ');
const safePath = path => /^[\w.+/-]+$/.test(path) && path.split('/').every(part => part && !part.startsWith('.'));
const index = items => {
  const map = new Map(items.map(item => [item.id, item]));
  assert.equal(map.size, items.length, 'Duplicate evidence ID');
  return map;
};
const required = (items, keys) => keys.forEach(key => assert.ok(items.has(key), 'Missing ' + key));
const sum = (items, key) => [...items].reduce((total, item) => total + item[key], 0);
const validCounts = row => ['pass', 'fail', 'skip'].every(key => Number.isSafeInteger(row[key]) && row[key] >= 0);

function validate({ digest, ...report }) {
  assert.equal(digest, sha(JSON.stringify(report)), 'Report digest');
  assert.equal(report.schema, 'peperun-e5-game-review/1');
  assert.equal(report.target, 'game-review');
  assert.equal(report.batch, 'e5-final-recovery');
  assert.match(report.startingCommit, /^[0-9a-f]{40}$/);
  const { sourceHashes, buildManifest, browser, gates } = report;
  for (const [path, hash] of Object.entries(sourceHashes)) {
    assert.ok(safePath(path) && hex(hash), 'Invalid binding ' + path);
    assert.equal(sha(read(path)), hash, 'Changed source ' + path);
  }
  required(new Map(Object.entries(sourceHashes)), list(
    'game/engine.mjs media/characters/characters.png media/music/run.ogg web/index.html web/js/main.mjs web/js/app/ui.mjs src/RunArcade.sol src/RunVerifier.sol deployments/manifest.json deployments/chain-1.json test/integration/lifecycle.mjs test/review-e5-game/browser.mjs test/review-e5-game/report.mjs docs/operations/readiness.json',
  ));
  assert.equal(sha(buildManifest), browser.buildSha256, 'Browser build SHA256');
  const buildFiles = new Map();
  for (const line of buildManifest.trimEnd().split('\n')) {
    const [hash, path] = line.split('  ');
    assert.ok(hex(hash) && safePath(path) && !buildFiles.has(path));
    buildFiles.set(path, hash);
    if (!['index.html', 'deployments/chain-1.json'].includes(path)) assert.equal(hash, sourceHashes[path], 'Build source mismatch ' + path);
  }
  assert.equal(buildFiles.size, browser.publicFiles);
  required(buildFiles, list('index.html web/index.html web/js/main.mjs game/engine.mjs media/music/run.ogg deployments/chain-1.json'));
  const html = read('web/index.html').toString()
    .replaceAll(/((?:src|href|content)=")\.\.\/(media|deployments)\//g, '$1$2/')
    .replaceAll(/((?:src|href)=")(css|js)\//g, '$1web/$2/');
  assert.equal(buildFiles.get('index.html'), sha(html), 'Generated root page');
  const descriptor = json('deployments/chain-1.json');
  assert.ok(Object.values(descriptor.deployed).every(value => value === null));
  assert.ok(Object.values(descriptor.roles).every(value => value === null));
  const { schema, chainId, token, roles, deployed } = descriptor;
  const publicDescriptor = { schema, chainId, token: { address: token.address }, roles, deployed: { RunArcade: deployed.RunArcade, RunVerifier: deployed.RunVerifier } };
  assert.equal(buildFiles.get('deployments/chain-1.json'), sha(JSON.stringify(publicDescriptor, null, 2) + '\n'));

  const lanes = index(report.lanes);
  required(lanes, list('artifacts refresh pins lifecycle recovery assembly physics app projections royal tie'));
  for (const lane of lanes.values()) {
    assert.ok(validCounts(lane) && lane.class === 'fixture' && lane.pass > 0 && lane.fail === 0 && lane.exitCode === 0);
    assert.ok(lane.command && lane.observations.length > 0, lane.id);
  }
  const checks = index(browser.checks);
  assert.ok(validCounts(browser));
  assert.equal(browser.browser.name, 'Chromium');
  assert.equal(browser.browser.headless, true);
  assert.ok(browser.browser.version && browser.observedAt && browser.command);
  for (const [status, key] of [['pass', 'pass'], ['fail', 'fail'], ['not-run', 'skip']]) {
    assert.equal(browser[key], browser.checks.filter(check => check.status === status).length);
  }
  assert.equal(browser.pass + browser.fail + browser.skip, checks.size);
  assert.equal(browser.exitCode, Number(browser.fail > 0));
  required(checks, list('practice-desktop practice-portrait practice-landscape practice-terminal-animation practice-game-over-music reconnect-keyboard reconnect-portrait adapter-io.metamask adapter-io.rabby mounted-assembly'));
  for (const check of checks.values()) {
    if (check.status === 'pass') assert.ok(check.observed, check.id);
    else assert.ok(check.detail, check.id);
  }
  for (const mode of ['desktop', 'portrait', 'landscape']) {
    const check = checks.get('practice-' + mode);
    if (check.status !== 'pass') continue;
    assert.equal(check.observed.paidControlsDisabled, 22);
    assert.equal(check.observed.run.alive, false);
    assert.ok(check.observed.run.meters > 0 && check.observed.run.tick > 0);
    assert.equal(check.observed.speedMmPerSec.rules, 'peperun-physics/2');
  }
  for (const rdns of ['io.metamask', 'io.rabby']) {
    const check = checks.get('adapter-' + rdns);
    if (check.status !== 'pass') continue;
    assert.equal(check.observed.adapter, 'injected EIP-6963 provider');
    assert.equal(check.observed.paidControlsDisabled, 22);
    assert.match(check.observed.policy, /no published swap policy/i);
  }
  const publication = browser.publication;
  assert.equal(publication.url, 'https://peperun.imd.site/');
  assert.ok(publication.checkedAt);
  const resources = new Map(publication.resources.map(resource => [resource.path, resource]));
  required(resources, ['/', '/SHA256SUMS', '/web/js/main.mjs']);
  for (const { path, httpStatus, sha256, match } of resources.values()) {
    const expected = path === '/SHA256SUMS' ? browser.buildSha256 : buildFiles.get(path === '/' ? 'index.html' : path.slice(1));
    assert.ok(expected, path);
    assert.equal(match, httpStatus === 200 && sha256 === expected, path);
  }
  const publicationStatus = [...resources.values()].every(r => r.match) && resources.size === buildFiles.size + 1 ? 'PASS'
    : [...resources.values()].some(r => r.httpStatus !== undefined && !r.match) ? 'FAIL' : 'NOT TESTED';
  assert.equal(publication.status, publicationStatus);

  for (const name of list('contracts services mainnet protocol checks')) {
    const upstream = report.upstream[name];
    const path = 'docs/review/e5-' + name + '/report.json';
    assert.equal(upstream.path, path);
    assert.equal(upstream.sha256, sourceHashes[path]);
    assert.deepEqual(upstream.gates, json(path).gates ?? null);
  }
  const upstreamFork = json(report.upstream.mainnet.path).fork;
  assert.deepEqual(report.fork, {
    freshRun: false, upstream: 'mainnet', status: upstreamFork.status, chainId: upstreamFork.chainId,
    block: upstreamFork.pin.number, blockHash: upstreamFork.pin.hash,
    pass: upstreamFork.pass, fail: upstreamFork.fail, skip: upstreamFork.skip,
  });

  const findings = index(report.findings);
  const features = index(report.features);
  required(findings, list('GR-01 GR-02 GR-03 GR-04 GR-05 GR-06'));
  required(features, list(
    'free-practice keyboard-jump-duck touch-jump-duck reconnect-rotation difficulty-distance graphics-terminal music metamask-adapter rabby-adapter metamask-extension rabby-extension payment-split skin-shop-hitboxes permanent-wallet-inventory weekly-royal practice-achievements-profile paid-achievements-profile verified-leaderboard weekly-settlement sink-totals-api sink-tracker-ui swap-configured-status paid-closed-default published-site physical-devices listening public-paid-services mounted-browser-assembly',
  ));
  function evidence(ref, allowFinding = true) {
    if (ref === 'publication') return { status: publicationStatus };
    const [kind, id] = ref.split(':');
    const target = kind === 'fixture' ? lanes.get(id)
      : kind === 'browser' ? checks.get(id)
      : kind === 'upstream' ? report.upstream[id]
      : kind === 'finding' && allowFinding ? findings.get(id) : null;
    assert.ok(target, 'Unresolved evidence ' + ref);
    return target;
  }
  for (const finding of findings.values()) {
    assert.ok(/^GR-\d{2}$/.test(finding.id) && finding.title && finding.detail && finding.evidence.length);
    assert.ok(['open', 'closed'].includes(finding.status));
    assert.ok(['paid', 'integration'].includes(finding.gate));
    finding.evidence.forEach(ref => evidence(ref, false));
  }
  for (const feature of features.values()) {
    assert.ok(feature.observed && feature.sources.length, feature.id);
    for (const { path, line, excerpt } of feature.sources) {
      assert.ok(sourceHashes[path] && Number.isSafeInteger(line) && line > 0 && excerpt);
      assert.ok(read(path).toString().split('\n')[line - 1]?.includes(excerpt), path + ':' + line);
    }
    const refs = feature.evidence.map(ref => evidence(ref));
    switch (feature.status) {
      case 'working fixture':
        assert.ok(refs.some(ref => ref.class === 'fixture' && ref.exitCode === 0), feature.id);
        break;
      case 'fresh browser':
        assert.ok(refs.length && refs.every(ref => ref.status === 'pass'), feature.id);
        break;
      case 'live':
        assert.ok(feature.id === 'published-site' && publicationStatus === 'PASS', feature.id);
        break;
      case 'failing':
        assert.ok(refs.some(ref => ['FAIL', 'fail', 'open'].includes(ref.status)), feature.id);
        break;
      case 'not-run':
        assert.ok(refs.every(ref => ['not-run', 'NOT TESTED'].includes(ref.status)), feature.id);
        break;
      default:
        assert.fail('Unknown feature status ' + feature.status);
    }
  }
  for (const id of list('metamask-extension rabby-extension physical-devices listening public-paid-services')) {
    assert.equal(features.get(id).status, 'not-run');
  }
  for (const gate of ['integration', 'paid']) {
    assert.ok(['hold', 'pass'].includes(gates[gate]));
    if (report.findings.some(finding => finding.gate === gate && finding.status === 'open')) assert.equal(gates[gate], 'hold');
  }
  if (browser.fail || report.features.some(feature => feature.status === 'failing' && feature.id !== 'published-site')) assert.equal(gates.integration, 'hold');
  assert.deepEqual(report.approvals, { security: 'absent', infrastructure: 'absent', legal: 'absent' });
  assert.equal(json('docs/operations/readiness.json').paidRelease.enabled, false);
  assert.equal(gates.paid, 'hold');
  assert.equal(gates.paidAdmission, 'closed');
  assert.equal(report.live.paid, 'not-run');

  console.log('e5-game fixture: ' + sum(lanes.values(), 'pass') + ' pass, ' + sum(lanes.values(), 'fail') + ' fail, ' + sum(lanes.values(), 'skip') + ' skip');
  console.log('e5-game Chromium: ' + browser.pass + ' pass, ' + browser.fail + ' fail, ' + browser.skip + ' skip; live publication: ' + publicationStatus);
  console.log('gates: integration=' + gates.integration + ' paid=' + gates.paid + ' paidAdmission=' + gates.paidAdmission);
  console.log('PASS ' + features.size + ' feature records, ' + findings.size + ' findings and ' + Object.keys(sourceHashes).length + ' source bindings');
}

try {
  validate(json('docs/review/e5-game/report.json'));
} catch (error) {
  console.error('FAIL e5-game review: ' + error.message);
  process.exitCode = 1;
}
