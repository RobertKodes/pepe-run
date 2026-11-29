import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [runDir, browserFile, browserExit] = process.argv.slice(2);
assert.ok(runDir && browserFile && ['0', '1'].includes(browserExit), 'Supply scratch log directory, browser JSON and browser exit code');
const output = 'docs/review/e5-game';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();

const lanes = [];
function lane(id, command, logFile, mode, optionalSkip = 0) {
  const text = read(join(runDir, logFile + '.log')).replaceAll(process.cwd() + '/', '');
  const lines = text.split('\n');
  const passLines = lines.filter(line => /^PASS |^ok\s/.test(line));
  const tapCount = key => Number(new RegExp('^# ' + key + ' (\\d+)$', 'm').exec(text)?.[1] || 0);
  const forgeCounts = /: (\d+) tests passed, (\d+) failed, (\d+) skipped/.exec(text);
  const summary = /^(\d+) passed, (\d+) failed(?:, (\d+) skipped)?/m.exec(text);
  let counts;
  if (mode === 'tap') counts = [tapCount('pass'), tapCount('fail'), tapCount('skipped')];
  if (mode === 'scenario') counts = [passLines.filter(line => !line.startsWith('PASS site:') && /^PASS /.test(line)).length + tapCount('pass'), tapCount('fail'), tapCount('skipped')];
  if (mode === 'summary') counts = summary?.slice(1).map(value => Number(value || 0));
  if (mode === 'forge') counts = forgeCounts?.slice(1).map(Number);
  if (mode === 'pins') counts = [/^pinned\.mjs matches/m.test(text) ? 1 : 0, 0, 0];
  assert.ok(counts && counts[0] > 0 && counts[1] === 0, id + ' must have passing evidence');
  const [pass, fail, skip] = counts;
  const observations = lines.filter(line => /^(PASS |\[PASS\]|ok\s|# (pass|fail|skipped|duration_ms)|\d+ passed,|Ran \d+ test suite|MAINNET FORK NOT RUN|pinned\.mjs matches)/.test(line));
  lanes.push({ id, class: 'fixture', command, exitCode: 0, pass, fail, skip: skip + optionalSkip, observations });
}
lane('artifacts', 'node script/check-artifacts.mjs', 'artifacts.retry', 'summary');
lane('refresh', 'node test/artifact-refresh/check.mjs', 'refresh.retry', 'summary');
lane('pins', 'node web/js/chain/build-pinned.mjs --check', 'pins', 'pins');
lane('lifecycle', 'node test/integration/check.mjs', 'lifecycle', 'scenario', 1);
lane('recovery', 'node test/assembled-recovery/check.mjs', 'recovery', 'scenario');
lane('assembly', 'node --test services/main/test/assembly.test.mjs', 'assembly', 'tap');
lane('physics', 'node --test game/test/engine.test.mjs game/test/reachability.test.mjs game/test/replay.test.mjs web/tests/practice.test.mjs', 'game', 'tap');
lane('app', 'node web/tests/app/check.mjs', 'ui', 'summary');
lane('projections', 'node --test services/projections/test/launch-events.test.mjs', 'projections', 'tap');
const forge = 'forge test --offline --out test/scratch/e5-game/forge-out --cache-path test/scratch/e5-game/forge-cache --match-test ';
lane('royal', forge + 'testRoyalWeeklyNoStackingSnapshot', 'royal', 'forge');
lane('tie', forge + 'testTieLowerEntryWinsRegardlessOfOrder', 'tie', 'forge');

const browser = json(browserFile);
browser.command = 'node test/review-e5-game/browser.mjs <playwright-core/index.mjs> <chromium> <scratch/browser.json>';
browser.exitCode = Number(browserExit);
browser.pass = browser.checks.filter(c => c.status === 'pass').length;
browser.fail = browser.checks.filter(c => c.status === 'fail').length;
browser.skip = browser.checks.filter(c => c.status === 'not-run').length;
assert.equal(browser.exitCode, Number(browser.fail > 0));
const browserCheck = id => browser.checks.find(check => check.id === id);

const scope = [
  'game', 'media', 'web', 'services', 'backend', 'shared', 'src', 'deployments', 'script', 'tools',
  'foundry.toml', 'docs/abi', 'docs/deployment.md', 'docs/operations/readiness.json',
  'docs/review/e5-contracts/report.json', 'docs/review/e5-services/report.json',
  'docs/review/e5-mainnet/report.json', 'docs/review/e5-protocol/report.json',
  'docs/review/e5-checks/report.json', 'test/artifact-refresh', 'test/integration',
  'test/assembled-recovery', 'test/browser-review', 'test/arcade/RunArcade.t.sol',
];
const sourcePaths = [...new Set([
  ...git('ls-files', '--', ...scope).split('\n'),
  'test/review-e5-game/browser.mjs', 'test/review-e5-game/report.mjs',
])].sort();
const sourceHashes = Object.fromEntries(sourcePaths.map(path => [path, sha(readFileSync(path))]));
const buildManifest = read('dist/SHA256SUMS');
assert.equal(sha(buildManifest), browser.buildSha256);
function source(path, excerpt) {
  const line = read(path).split('\n').findIndex(line => line.includes(excerpt)) + 1;
  assert.ok(line && sourceHashes[path], path + ' ' + excerpt);
  return { path, line, excerpt };
}

const refs = {
  engine: source('game/engine.mjs', "RULES_VERSION = 'peperun-physics/2'"),
  app: source('web/js/app/ui.mjs', 'async function loadBoards()'),
  profile: source('web/js/app/ui.mjs', "textContent = records ? 'Practice best:"),
  media: source('test/browser-review/gameplay.mjs', 'Run music did not emit playing'),
  hitbox: source('game/test/engine.test.mjs', 'Classic and all 20 skins'),
  adapter: source('web/js/chain/provider.mjs', 'SUPPORTED_WALLETS'),
  reconnect: source('web/tests/native/lifecycle.mjs', 'assert.equal(reconnects, 1)'),
  purchase: source('test/integration/lifecycle.mjs', '[-cost, cost / 2n, cost / 4n, cost / 4n]'),
  inventory: source('test/integration/lifecycle.mjs', 'assert.deepEqual(retained.data.data.skins, [0, 7]'),
  royal: source('test/arcade/RunArcade.t.sol', 'function testRoyalWeeklyNoStackingSnapshot'),
  rank: source('test/integration/lifecycle.mjs', 'assert.equal(leaderboard.data.data.items[0].distanceMeters'),
  tracker: source('services/projections/index.mjs', 'sinkTotal: (this.#get'),
  trackerUi: source('web/index.html', 'id="disc-split"'),
  swap: source('web/index.html', 'name="peperun-swap-policy" content=""'),
  closed: source('docs/operations/readiness.json', '"enabled": false'),
};
const rows = [];
function feature(id, status, observed, evidence, ...sources) {
  rows.push({ id, status, observed, evidence, sources });
}
function native(id, ids, observed, ...sources) {
  const checks = ids.map(browserCheck);
  const status = checks.some(c => c?.status === 'fail') ? 'failing' : checks.every(c => c?.status === 'pass') ? 'fresh browser' : 'not-run';
  feature(id, status, observed, ids.filter(browserCheck).map(id => 'browser:' + id), ...sources);
}
const practice = ['practice-desktop', 'practice-portrait', 'practice-landscape'];
native('free-practice', practice, 'Mounted build, input and local run lifecycle, best and ranking survive reload; verified ranking remains empty.', refs.engine);
native('keyboard-jump-duck', ['practice-desktop', 'reconnect-keyboard'], 'Trusted Space and ArrowDown edges; practice and mounted runtime adapter.', refs.reconnect);
native('touch-jump-duck', practice.slice(1), 'Chromium touch emulation: native tap jump and CDP hold/release duck in both viewports.', refs.engine);
native('reconnect-rotation', ['reconnect-keyboard', 'reconnect-portrait'], 'Mounted controls and shipped paid client talk to actual runtime behind isolated credentials and routed WS; verify generation, ACKs, orientation and one Royal revival.', refs.reconnect);
native('difficulty-distance', practice, 'Fresh mounted distance and sampled physics/2 speed progression. Integer score integration and speed cap also covered in physics suite.', refs.engine);
native('graphics-terminal', ['practice-terminal-animation', ...practice], 'Existing media and canvas, 912×208 logical clip and terminal atlas draws; physical-device appearance remains untested.', refs.engine);
native('music', ['practice-game-over-music', ...practice], 'Native playing events and cue scheduling, opt-in and mute, plus rotated audio clock in reconnect fixture. Audibility requires listening.', refs.media);
native('metamask-adapter', ['adapter-io.metamask'], 'Injected EIP-6963 provider; discovery without prompting, wrong network, explicit switch, disconnect, no signing or transfer.', refs.adapter);
native('rabby-adapter', ['adapter-io.rabby'], 'Injected EIP-6963 provider; same exercised flow as MetaMask.', refs.adapter);
feature('metamask-extension', 'not-run', 'Actual MetaMask extension, prompts and wallet authorization require an extension-backed run.', [], refs.adapter);
feature('rabby-extension', 'not-run', 'Actual Rabby extension, prompts and wallet authorization require an extension-backed run.', [], refs.adapter);
feature('payment-split', 'working fixture', '1/5/10 IMD; each local EVM purchase checked against the pinned recipients at 50/25/25. Suite checked 4 IMD sink, 4 IMD developer and unchanged 30 IMD supply.', ['fixture:lifecycle','fixture:refresh'], refs.purchase);
feature('skin-shop-hitboxes', 'working fixture', 'UI offers 20 permanent skins for 5 IMD. Classic and all 20 have identical standing and ducking collision geometry.', ['fixture:app','fixture:physics'], refs.hitbox);
feature('permanent-wallet-inventory', 'working fixture', 'Finalized ownership restores [0,7] after restart and survives Royal expiration in assembled SQLite/EVM lifecycle.', ['fixture:lifecycle'], refs.inventory);
feature('weekly-royal', 'working fixture', '10 IMD, one save per eligible run, no stacking by purchase, expires at epoch transition; first lethal contact uses the life and second is terminal.', ['fixture:royal','fixture:lifecycle','fixture:physics'], refs.royal);
native('practice-achievements-profile', practice, 'Local achievement unlock and displayed local/unverified distance profile.', refs.profile);
feature('paid-achievements-profile', 'working fixture', 'Assembled API returns finalized Royal revive achievement; UI consumes wallet inventory, run history and achievements. Public wallet profile/service untested.', ['fixture:lifecycle'], refs.app);
feature('verified-leaderboard', 'working fixture', 'Assembled API asserts finalized ranking matches replayed wallet and distance; no configured public projection.', ['fixture:lifecycle'], refs.rank);
feature('weekly-settlement', 'working fixture', 'Local 8 IMD full payout, 1 IMD rollover during pause and tie goes to lower entry ID. Sunday 20:00 UTC calendar checked by UI suite.', ['fixture:lifecycle','fixture:tie','fixture:app'], refs.rank);
feature('sink-totals-api', 'working fixture', '4 IMD sink credit for 16 IMD paid; separate canonical launch-status projection tests 0.25 IMD from one entry across restart without duplication.', ['fixture:lifecycle','fixture:projections'], refs.tracker);
feature('sink-tracker-ui', 'failing', 'Shipped panel explains the sink split, but board and wallet loaders do not request or render the deployment-specific launch-status sinkTotal.', ['finding:GR-02'], refs.trackerUi, refs.app, refs.tracker);
feature('swap-configured-status', 'failing', 'Policy meta is blank and both quote and execute remain disabled. Connected adapter checks show no published swap policy. No router, quote, simulation or transaction as live evidence.', ['finding:GR-03','browser:adapter-io.metamask','browser:adapter-io.rabby'], refs.swap);
native('paid-closed-default', practice.concat('adapter-io.metamask','adapter-io.rabby'), 'All 22 paid controls disabled in shipped build, including after wallet connection; API refusal tested in lifecycle.', refs.closed);
feature('published-site', browser.publication.status === 'FAIL' ? 'failing' : browser.publication.status === 'PASS' ? 'live' : 'not-run',
  'Read-only HTTPS check of candidate bytes on peperun.imd.site.', ['publication'], refs.closed);
feature('physical-devices', 'not-run', 'No physical iOS Safari or Android Chrome device exercised.', [], refs.engine);
feature('listening', 'not-run', 'No human audio listening or device interruption exercise.', [], refs.media);
feature('public-paid-services', 'not-run', 'Current descriptor is undeployed. No public backend, real independent operators, funded settlement, paid rehearsal or paid purchase tested.', [], refs.closed);
native('mounted-browser-assembly', ['mounted-assembly'], 'Legacy assembled browser harness stopped before reaching the page. Current-source API lifecycle and isolated browser runtime are separate passing lanes.',
  source('test/browser-review/assembled-fixture.mjs', '[verifier, auth.address, score.address, replay.address, MAINNET_IMD]'),
  source('test/integration/lifecycle.mjs', '[verifier, deployer.address, MAINNET_IMD]'));

const findings = [
  { id: 'GR-01', status: 'open', severity: 'high', gate: 'paid', title: 'Public candidate unavailable',
    evidence: ['publication'], detail: 'HTTPS returned 404 (No such site) for the page and 404 for the manifest and entry module. No public free-play candidate verified.' },
  { id: 'GR-02', status: 'open', severity: 'medium', gate: 'integration', title: 'Sink totals are missing from the mounted UI',
    evidence: ['fixture:projections'], detail: 'The backend exposes a deployment-scoped sinkTotal in launch-status. The mounted SPA displays only the split disclosure and has no launch-status loader or sink total field.' },
  { id: 'GR-03', status: 'open', severity: 'medium', gate: 'integration', title: 'IMD swap has no published policy',
    evidence: ['browser:adapter-io.metamask', 'browser:adapter-io.rabby'], detail: 'The default build has no swap policy, so both controls are disabled. An externally approved route and live evidence are outstanding.' },
  { id: 'GR-04', status: 'open', severity: 'high', gate: 'paid', title: 'Paid services and approval gates remain on hold',
    evidence: ['upstream:contracts', 'upstream:services', 'upstream:protocol'], detail: 'No security, infrastructure or legal approval. Separate keys in a fixture do not demonstrate independent custody, censorship resistance, bot prevention or a live backend.' },
  { id: 'GR-05', status: 'open', severity: 'medium', gate: 'integration', title: 'Legacy full-stack browser harness cannot construct current RunArcade',
    evidence: ['browser:mounted-assembly', 'fixture:lifecycle'], detail: 'The browser fixture sends five constructor arguments from the retired role-in-constructor design, reverting on current bytecode. Current API lifecycle passes with three arguments followed by one-time role configuration. This failed harness leaves the browser-to-assembled paid path untested.' },
  { id: 'GR-06', status: 'open', severity: 'medium', gate: 'paid', title: 'Real wallet extensions, physical devices and listening untested',
    evidence: ['browser:practice-portrait', 'browser:adapter-io.rabby'], detail: 'Headless Chromium generates trusted events and reports media playing, but phone hardware, actual extensions and human listening require their own evidence.' },
];
const upstream = {};
for (const name of ['contracts', 'services', 'mainnet', 'protocol', 'checks']) {
  const path = 'docs/review/e5-' + name + '/report.json';
  const data = json(path);
  upstream[name] = { path, sha256: sourceHashes[path], gates: data.gates ?? null };
}
const fork = json(upstream.mainnet.path).fork;
const report = {
  schema: 'peperun-e5-game-review/1',
  target: 'game-review',
  batch: 'e5-final-recovery',
  startingCommit: git('rev-parse', 'HEAD'),
  property: 'Review the same current physics/2 build through browser, artifact and local lifecycle checks while default paid admission remains closed.',
  authorship: 'Separate game-review contributor in the same goal job. No production changes or external audit sign-off.',
  gates: { integration: 'hold', paid: 'hold', paidAdmission: 'closed' },
  approvals: { security: 'absent', infrastructure: 'absent', legal: 'absent' },
  sourceHashes,
  buildManifest,
  browser,
  lanes,
  upstream,
  fork: { freshRun: false, upstream: 'mainnet', status: fork.status, chainId: fork.chainId, block: fork.pin.number, blockHash: fork.pin.hash, pass: fork.pass, fail: fork.fail, skip: fork.skip },
  live: { publication: 'browser.publication', paid: 'not-run' },
  economics: {
    rules: 'peperun-physics/2', permanentSkins: 20, royalLives: 1,
    pricesImd: { entry: 1, skin: 5, royal: 10 }, splitBps: { jackpot: 5000, sink: 2500, developer: 2500 },
    token: '0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7',
    sink: '0x000000000000000000000000000000000000dEaD',
    developer: '0x83027AD9d0D5374335086c539dADD1db983441B0',
  },
  features: rows,
  findings,
  upstreamBlockers: {
    contract: ['F-01', 'F-02', 'F-03', 'CR-03', 'SYS-D1', 'PE-01'],
    service: ['SR-01','SR-02','SR-03','SR-04','SR-05','SR-07','SR-10','SR-11','SR-12','SR-13','SR-14','SR-16','SR-17','SR-18'],
  },
  costs: { spendIncurred: false, deployments: 0, paidProvisioning: false },
};
writeFileSync(join(output, 'report.json'), JSON.stringify({ ...report, digest: sha(JSON.stringify(report)) }, null, 2) + '\n');
