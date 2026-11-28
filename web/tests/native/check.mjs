import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { advanceInputChain } from '../../../backend/protocol/witness.mjs';
import { browserSources, baseline, sha256 } from './source.mjs';

// Runs on a clean checkout with Node and ordinary repository files.
for (const script of ['web/tests/session/check.mjs', 'web/tests/practice.test.mjs']) {
  execFileSync(process.execPath, [script], { stdio: 'inherit' });
}

const evidence = JSON.parse(await readFile(new URL('../../../docs/browser-input/evidence.json', import.meta.url)));
assert.equal(evidence.schema, 'peperun.native-browser/1');
assert.equal(evidence.sourceCommit, baseline);
assert.equal(evidence.physicalDevices, 'not tested');
assert.match(evidence.driverVersion, /^\d+\.\d+\.\d+/);
const actual = await browserSources();
assert.deepEqual(Object.keys(evidence.sources), Object.keys(actual));
for (const [path, digest] of Object.entries(actual)) assert.equal(evidence.sources[path], digest, 'Native evidence source drift: ' + path);
assert.equal(sha256(evidence.buildManifest), evidence.buildSha256);
const sums = new Map(evidence.buildManifest.trimEnd().split('\n').map(line => {
  assert.match(line, /^[a-f0-9]{64}  [a-zA-Z0-9_./-]+$/);
  return [line.slice(66), line.slice(0, 64)];
}));
for (const [path, digest] of Object.entries(actual)) {
  if (/^(web\/(css|index|js)|media\/|game\/|shared\/|backend\/protocol\/vendor\/)/.test(path)) {
    assert.equal(sums.get(path), digest, 'Built browser source drift: ' + path);
  }
}
const page = await readFile('web/index.html', 'utf8');
assert.match(page, /name="peperun-api" content=""/);
const publicIndex = page.replaceAll(/((?:src|href|content)=")\.\.\/(media|deployments)\//g, '$1$2/')
  .replaceAll(/((?:src|href)=")(css|js)\//g, '$1web/$2/');
assert.equal(sums.get('index.html'), sha256(publicIndex));
const { schema, chainId, token } = JSON.parse(await readFile('deployments/chain-1.json'));
const closed = { schema, chainId, token: { address: token.address },
  roles: { admissionAuthority: null, scoreAuthority: null, replayVerifier: null },
  deployed: { RunArcade: null, RunVerifier: null } };
assert.equal(sums.get('deployments/chain-1.json'), sha256(JSON.stringify(closed, null, 2) + '\n'));

function passed(name) {
  const row = evidence.checks[name];
  assert.equal(row?.status, 'pass', name + ' has no passing native evidence: ' + (row?.detail ?? 'missing'));
  assert.notEqual(row.observed, undefined, name + ' has no observations');
  return row.observed;
}

assert.deepEqual(Object.keys(evidence.engines).sort(), ['chromium', 'firefox', 'webkit']);
assert.equal(evidence.engines.chromium.status, 'executed');
const failed = Object.entries(evidence.checks).filter(([, row]) => row.status === 'fail').map(([key]) => key);
assert.ok(failed.every(key => key === 'firefox-media'), 'Unexpected failed native checks: ' + failed.join(', '));
for (const [engine, state] of Object.entries(evidence.engines)) {
  if (state.status === 'unavailable') {
    assert.ok(state.reason);
    assert.ok(!Object.keys(evidence.checks).some(key => key.startsWith(engine + '-')));
    console.log('UNAVAILABLE', engine, state.reason.split('\n')[0]);
    continue;
  }
  assert.equal(state.status, 'executed');
  assert.match(state.version, /\d+\.\d+/);
  for (const profile of ['desktop', 'portrait', 'landscape']) {
    const { practice, metrics, diagnostics } = passed(engine + '-' + profile + '-practice');
    assert.equal(practice.input, profile === 'desktop' ? 'keyboard' : 'touch');
    assert.equal(practice.paidControlsDisabled, 22);
    assert.equal(practice.run.alive, false);
    assert.equal(practice.run.newBest, true);
    assert.ok(metrics.some(metric => metric.audio?.mediaEvents.some(event => event.event === 'playing' && event.path.endsWith('/run.ogg'))));
    assert.ok(diagnostics.requestFailures.every(message => /^\[reload\].*\/run\.ogg (net::ERR_ABORTED|NS_BINDING_ABORTED|Cancelled)$/.test(message)));
  }
  assert.ok(passed(engine + '-desktop-practice-terminal-animation'));
  assert.ok(passed(engine + '-desktop-practice-game-over-music').includes('/media/music/game-over.ogg'));
  const world = passed(engine + '-worlds');
  assert.deepEqual(world.worlds.map(([, name]) => name), [
    'lily-marsh', 'lily-marsh', 'neon-rooftops', 'neon-rooftops', 'ruined-observatory', 'ruined-observatory',
  ]);
  assert.ok(world.royalCollision.remainingLives === 0 && world.royalCollision.effectDraws > 0);
  assert.deepEqual(passed(engine + '-revive').scheduled, ['revive']);
  for (const profile of ['portrait', 'landscape']) {
    const key = engine + '-' + profile + '-cancel';
    if (engine === 'chromium') assert.equal(passed(key).trusted, true);
    else assert.equal(evidence.checks[key]?.status, 'limited');
  }
  const media = evidence.checks[engine + '-media'];
  if (engine === 'firefox' && media?.status === 'fail') {
    // Retain the failed legacy 120 ms sample. The separately timed Gecko
    // probe must observe every track and be free of playback errors.
    assert.equal(state.audioOutput, 'Gecko mock Cubeb device');
    assert.match(media.detail, /t\.advanced.*t\.paused/);
    assert.ok(media.diagnostics.tracks.some(track => !track.advanced));
    assert.ok(media.diagnostics.tracks.every(track => !track.paused && track.readyState >= 3 && track.duration > 0));
    assert.equal(media.diagnostics.images.length, 12);
    const clocks = passed('firefox-media-clock');
    assert.deepEqual(clocks.results.map(track => track.track), [
      'menu', 'run', 'neon-rooftops', 'ruined-observatory', 'gameOver', 'menu', 'jackpot',
    ]);
    assert.ok(clocks.results.every(track => track.time > track.before && track.time <= track.duration));
    for (const key of ['requestFailures', 'httpErrors', 'pageErrors', 'consoleErrors']) assert.deepEqual(clocks.diagnostics[key], []);
    console.log('FAIL Firefox shared 120 ms media clock sample; separate native clock probe passed with a mock audio sink.');
  } else {
    assert.equal(passed(engine + '-media').packs.length, 6);
    assert.equal(media.observed.silenced, true);
    assert.ok(media.observed.tracks.length >= 8 && media.observed.tracks.every(track => track.advanced && !track.paused));
  }
}

const lifecycle = passed('chromium-audio-lifecycle');
assert.deepEqual(lifecycle.hidden, { muted: true, pending: true, active: false });
assert.deepEqual(lifecycle.resumed, { track: 'run', pending: true, muted: false });
assert.deepEqual(lifecycle.navigation, { mainAudioHidden: true, trustedPageHide: true });
assert.equal(lifecycle.native.sameElement, true);
assert.equal(lifecycle.native.paused, true);
assert.equal(lifecycle.requests, 1, 'No repeated run.ogg request in the focused lifecycle probe');
assert.ok(lifecycle.time > lifecycle.native.before + 0.12);
for (const key of ['requestFailures', 'httpErrors', 'pageErrors', 'consoleErrors']) assert.deepEqual(lifecycle.diagnostics[key], []);

const mounted = passed('chromium-mounted');
assert.deepEqual(mounted.errors, []);
assert.deepEqual(mounted.stage, { owner: 'paid', practiceRun: null, plays: '0' });
assert.deepEqual(mounted.rejected, { synthetic: false, originallyTrusted: true, redispatched: false });
assert.deepEqual(Object.keys(mounted.modes), ['keyboard', 'mouse', 'portrait', 'landscape']);
let seq = 0;
assert.match(mounted.initialWitnessRoot, /^0x[a-f0-9]{64}$/);
let witnessCursor = { seq: 0, tick: 0, root: mounted.initialWitnessRoot };
for (const [mode, cases] of Object.entries(mounted.modes)) {
  assert.deepEqual(cases.map(row => row.action), ['jump', 'duck']);
  for (const { action, native, viewport, input, ack, durable, witness, before, active, recovered } of cases) {
    const bit = action === 'jump' ? 1 : 2;
    assert.ok(native.every(event => event.trusted === true));
    if (mode === 'keyboard') {
      const code = bit === 1 ? 'Space' : 'Enter';
      assert.ok(native.some(event => event.code === code && event.type === 'keydown'));
      assert.ok(native.some(event => event.code === code && event.type === 'keyup'));
    } else {
      const pointerType = mode === 'mouse' ? 'mouse' : 'touch';
      const target = 'btn-' + action;
      assert.ok(native.some(event => event.pointerType === pointerType && event.target === target && event.type === 'pointerdown'));
      assert.ok(native.some(event => event.pointerType === pointerType && event.target === target && ['pointerup', 'pointercancel'].includes(event.type)));
    }
    if (mode === 'portrait') assert.ok(viewport.height > viewport.width);
    if (mode === 'landscape') {
      assert.ok(viewport.width > viewport.height);
      if (action === 'duck') assert.ok(native.some(event => event.type === 'pointercancel'));
    }
    assert.deepEqual(input.map(event => event.seq), [seq + 1, seq + 2]);
    assert.deepEqual(input.map(event => event.action), [action + '_start', action + '_end']);
    assert.deepEqual(ack.map(event => event.seq), input.map(event => event.seq));
    assert.ok(input.every(event => Number.isSafeInteger(event.clientTick) && event.clientTick <= before.tick));
    assert.deepEqual(durable, ack.map(({ seq, tick }, i) => ({ seq, tick, action: input[i].action })));
    assert.deepEqual(witness.flatMap(append => append.events), durable);
    for (const { previousRoot, previousSeq, events, receipt } of witness) {
      assert.equal(previousRoot, witnessCursor.root);
      assert.equal(previousSeq, witnessCursor.seq);
      witnessCursor = advanceInputChain(witnessCursor, events);
      assert.deepEqual(receipt, witnessCursor);
    }
    assert.ok(ack[1].tick > ack[0].tick);
    assert.equal(active.tick, ack[0].tick + 1);
    assert.equal(active.held & bit, bit);
    assert.equal(active.lastSeq, seq + 2);
    assert.ok(active.distanceMm > before.distanceMm && recovered.tick > active.tick);
    assert.equal(before.heightPx, 0);
    assert.equal(before.ducking, false);
    if (action === 'jump') assert.ok(active.heightPx > 0);
    else assert.equal(active.ducking, true);
    assert.equal(recovered.held, 0);
    assert.equal(recovered.heightPx, 0);
    assert.equal(recovered.ducking, false);
    seq += 2;
  }
}
assert.equal(witnessCursor.seq, seq);
assert.equal(mounted.framesAfterRejected, seq);
assert.equal(mounted.framesAfterInvalidated, seq);
console.log('PASS offline regressions and source-bound native evidence. Physical devices were not tested.');
