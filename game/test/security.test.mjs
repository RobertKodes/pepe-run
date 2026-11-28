import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as E from '../engine.mjs';
import * as P from '../../backend/protocol/index.mjs';
import { engineForVersion, replayVersioned, LEGACY_RULES_VERSION } from '../versions.mjs';
import { validateInputs } from '../replay-codec.mjs';
const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const vectors = json('../../backend/protocol/vectors.json');
const seed = vectors.seed.seed;
const clone = x => JSON.parse(JSON.stringify(x));

test('F1: full 256-bit seed is the keyed PRF input, all upper 224 bits affect eight visible obstacles', () => {
  const reference = E.generateCourse(seed, 200000).slice(0, 8);
  assert.equal(reference.length, 8);
  for (let bit = 32n; bit < 256n; bit++) {
    const other = '0x' + (BigInt(seed) ^ (1n << bit)).toString(16).padStart(64, '0');
    assert.equal(BigInt(seed) & 0xffffffffn, BigInt(other) & 0xffffffffn);
    assert.notEqual(E.courseBlockHex(seed, 0), E.courseBlockHex(other, 0), `key bit ${bit}`);
    assert.notDeepEqual(reference, E.generateCourse(other, 200000).slice(0, 8), `course bit ${bit}`);
  }
  for (let bit = 0n; bit < 32n; bit++) {
    const other = '0x' + (BigInt(seed) ^ (1n << bit)).toString(16).padStart(64, '0');
    assert.notEqual(E.courseBlockHex(seed, 0), E.courseBlockHex(other, 0));
  }
  for (const c of vectors.course) {
    assert.deepEqual(E.generateCourse(c.seed, 200000).slice(0, 8), c.firstEight);
    for (const draw of c.draws) {
      assert.equal(E.courseBlockHex(c.seed, draw.counter), draw.block);
      assert.equal(E.courseDraw(c.seed, draw.counter), draw.uint32);
      assert.equal(draw.block, P.keccak256(P.abiEncode(['bytes32', 'bytes32', 'uint256'], [P.keccakText('PEPE_RUN_COURSE_PRF_V2'), c.seed, draw.counter])));
    }
  }
  assert.notEqual(E.courseBlockHex(seed, 0), E.courseBlockHex(seed, 1));
  for (const bad of [-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => E.courseBlockHex(seed, bad));
  for (const bad of [1, '1', seed.toUpperCase(), seed.slice(0, -2), null, 1n]) assert.throws(() => E.createPaidRun(bad));
  assert.equal(E.createPaidRun(seed).seed, seed);
  assert.equal(E.createRun(1).seed, E.practiceSeed(1));
});

test('E-03/04: canonical RLE, strict masks, length bounds before allocation, no unbounded maxTicks', () => {
  for (const text of ['0:1,0:1', '0:01', '0:+1', '1:1.0', '1:1e2', '0:0', '4:1', '0:1,', ',0:1', '0:1\n', ' 0:1', '0:1\u0000', '0:999999', '0:1000000', '0:1,'.repeat(E.MAX_RUN_TICKS + 1)]) assert.throws(() => E.decodeInputs(text), text.slice(0, 24));
  for (const value of [undefined, null, 5, [], {}]) assert.throws(() => E.decodeInputs(value));
  for (const limit of [-1, -0, NaN, Infinity, '100', 1.5, E.MAX_RUN_TICKS + 1]) assert.throws(() => E.decodeInputs('', limit));
  assert.equal(E.decodeInputs(`0:${E.MAX_RUN_TICKS}`).length, E.MAX_RUN_TICKS);
  assert.throws(() => E.decodeInputs('0:2', 1));
  const all = Uint8Array.from({ length: E.MAX_RUN_TICKS }, (_, i) => i % 4);
  const text = E.encodeInputs(all);
  assert.equal(text.length, E.MAX_REPLAY_BYTES);
  assert.deepEqual(E.decodeInputs(text), all);
  assert.throws(() => E.encodeInputs(new Uint8Array(E.MAX_RUN_TICKS + 1)));
  for (const bad of [[4], [-1], [NaN], [1.5], [-0], ['1'], new Array(2), { length: 1, 0: 0 }, new Int8Array([0])]) {
    assert.throws(() => E.encodeInputs(bad)); assert.throws(() => E.replay(seed, false, bad));
  }
  assert.throws(() => E.replay(seed, false, [...new Uint8Array(1000), 7]), 'all masks validated even after death');
  for (let n = 0; n < 250; n++) {
    const masks = Uint8Array.from({ length: n }, (_, i) => (i * 7 + n) % 4);
    assert.deepEqual(E.decodeInputs(E.encodeInputs(masks)), masks);
  }
  assert.throws(() => E.generateCourse(seed, Infinity));
  assert.throws(() => validateInputs(new Uint8Array(E.MAX_RUN_TICKS + 1)));
});

test('E-05: every checkpoint field is exact, typed, bounded and internally consistent', () => {
  let state = E.createPaidRun(seed, true);
  const inputs = [];
  while (state.alive) {
    const mask = state.tick < 120 ? state.tick % 4 : 0;
    inputs.push(mask); state = E.stepRun(state, mask);
    assert.equal(E.serializeState(E.deserializeState(E.serializeState(state))), E.serializeState(state));
  }
  for (const key of E.STATE_KEYS) {
    const missing = clone(state); delete missing[key];
    assert.throws(() => E.deserializeState(JSON.stringify(missing)), `missing ${key}`);
    for (const bad of [null, [], {}, 'wrong', Infinity, 2 ** 53]) {
      if (key === 'obstacles' && Array.isArray(bad)) continue; // empty list is bounded but must be replay-checked
      const changed = clone(state); changed[key] = bad;
      assert.throws(() => E.deserializeState(JSON.stringify(changed)), `${key}=${String(bad)}`);
    }
  }
  const mutations = [
    x => { x.extra = 1; }, x => { x.livesLeft = 2; }, x => { x.savedAtTick = x.tick + 1; },
    x => { x.distanceRem = 60; }, x => { x.rngState++; }, x => { x.prevButtons = 4; },
    x => { x.yQ8 = 1; }, x => { x.tick = E.MAX_RUN_TICKS + 1; }, x => { x.heightPx = -0; },
    x => { x.obstacles = Array(17).fill(x.obstacles[0]); },
    x => { x.obstacles[0].widthPx++; }, x => { x.obstacles[0].xMm++; },
    x => { x.obstacles[0].extra = true; }, x => { x.obstacles[0].kind = 'constructor'; },
    x => { x.obstacles[0].id = x.nextObstacleId; }, x => { x.obstacles[0].gapTicks = 1; },
    x => { x.obstacles[0].xPx = 1.5; }, x => { x.seed = 1; },
  ];
  for (const mutation of mutations) {
    const changed = clone(state); mutation(changed);
    assert.throws(() => E.validateState(changed), String(mutation));
    assert.throws(() => E.stepRun(changed, 0), String(mutation));
  }
  for (const bad of [null, 'null', '[]', 'false', '{}', E.serializeState(state) + ' '.repeat(E.MAX_CHECKPOINT_BYTES)]) assert.throws(() => E.deserializeState(bad));
  assert.throws(() => E.deserializeState(E.serializeState(state).replace('"livesLeft":0', '"livesLeft":1,"livesLeft":0')));
  assert.throws(() => E.deserializeState(E.serializeState(state).replace('"livesLeft":0', '"livesLeft":0e0')));
  assert.equal(E.serializeState(E.deserializeState(JSON.stringify(state, null, 2))), E.serializeState(state));
  assert.throws(() => E.stepRun(state, -0));
  let accessed = false;
  const getter = clone(state); Object.defineProperty(getter, 'tick', { get() { accessed = true; return 1; } });
  assert.throws(() => E.validateState(getter)); assert.equal(accessed, false);
  assert.ok(Object.isFrozen(state) && Object.isFrozen(state.obstacles) && Object.isFrozen(state.obstacles[0]));
  assert.throws(() => { state.livesLeft = 99; });
  assert.equal(E.serializeState(E.verifyCheckpoint(seed, true, inputs, state)), E.serializeState(state));
});

test('E-06: plausible forged checkpoints cannot become a replay initial state or authorize a score', () => {
  const inputs = new Uint8Array(100);
  const original = E.replay(seed, false, inputs).state;
  assert.equal(E.serializeState(E.verifyCheckpoint(seed, false, inputs, original)), E.serializeState(original));
  const forged = clone(original); forged.distanceMm++; forged.speedMmPerSec = E.speedAt(forged.distanceMm);
  for (const ob of forged.obstacles) { ob.xMm = ob.worldMm - forged.distanceMm; ob.xPx = Math.floor(ob.xMm / E.MM_PER_PX); }
  assert.doesNotThrow(() => E.validateState(forged));
  assert.throws(() => E.verifyCheckpoint(seed, false, inputs, forged), /replay mismatch/);
  const forgedSeed = clone(original); forgedSeed.seed = E.practiceSeed(99);
  assert.throws(() => E.verifyCheckpoint(seed, false, inputs, forgedSeed), /replay mismatch/);
  const forgedRoyal = clone(original); forgedRoyal.royal = true; forgedRoyal.livesLeft = 1;
  assert.throws(() => E.verifyCheckpoint(seed, false, inputs, forgedRoyal), /replay mismatch/);
  assert.throws(() => E.replay(forged, false, inputs));
  const dead = E.replay(seed, false, new Uint8Array(1000));
  assert.ok(dead.trailingInputs > 0);
  assert.throws(() => E.verifyCheckpoint(seed, false, new Uint8Array(1000), dead.state), /replay mismatch/);
});

test('explicit archive migration: every unchanged v1 fixture and checkpoint still verifies', () => {
  const archive = json('../fixtures/replays-v1.json');
  const engine = engineForVersion(archive.rulesVersion);
  assert.equal(archive.rulesVersion, LEGACY_RULES_VERSION);
  for (const f of archive.fixtures) {
    const masks = E.decodeInputs(f.inputs);
    let state = engine.createRun(f.seed, f.royal);
    const checkpoints = new Map(f.checkpoints.map(c => [c.tick, c.hash]));
    assert.equal(engine.hashState(state), checkpoints.get(0));
    for (const mask of masks) { state = engine.stepRun(state, mask); if (checkpoints.has(state.tick)) assert.equal(engine.hashState(state), checkpoints.get(state.tick)); }
    assert.equal(engine.hashState(state), f.expected.finalHash);
    const result = replayVersioned({ rulesVersion: archive.rulesVersion, seed: f.seed, royal: f.royal, inputs: f.inputs });
    assert.equal(engine.hashState(result.state), f.expected.finalHash); assert.equal(result.trailingInputs, 0);
    assert.notEqual(E.hashState(E.replay(f.seed, f.royal, masks).state), f.expected.finalHash);
    assert.throws(() => E.deserializeState(engine.serializeState(state)));
    assert.throws(() => E.stepRun(state, 0));
  }
  assert.throws(() => engineForVersion(undefined));
  assert.throws(() => replayVersioned({ seed: 1, royal: false, inputs: '0:1' }));
});

test('rules manifest hashes the current engine and its complete browser import closure', () => {
  const manifest = json('../rules-manifest.json');
  const root = new URL('../../', import.meta.url);
  assert.equal(P.sha256Hex(readFileSync(new URL('game/engine.mjs', root))), manifest.engineSha256);
  for (const [path, hash] of Object.entries(manifest.dependencies)) assert.equal(P.sha256Hex(readFileSync(new URL(path, root))), hash, path);
  const walked = new Set();
  const walk = path => {
    if (walked.has(path)) return; walked.add(path);
    const file = new URL(path, root), source = readFileSync(file, 'utf8');
    assert.ok(!/from ['"]node:|import\s*\(/.test(source), `browser dependency ${path}`);
    for (const m of source.matchAll(/(?:import|export)[^;]*?from\s*['"]([^'"]+)['"]/g)) walk(new URL(m[1], file).href.slice(root.href.length));
  };
  walk('game/engine.mjs'); walked.delete('game/engine.mjs');
  assert.deepEqual([...walked].sort(), Object.keys(manifest.dependencies).sort());
  assert.equal(P.rulesHash(manifest), manifest.rulesHash); assert.equal(P.RULES_HASH, manifest.rulesHash);
  const legacy = manifest.legacy;
  assert.equal(legacy.engineSha256, '0x74dc0e15dc83284b3d7a518866137be0deb1015e67d6fb42357e5fdeb8602485');
  assert.equal(legacy.fixturesSha256, '0xca60a8cf61c7cc96977abea757cdaeeadbcd750b3a33ac25e92b248741c44e00');
  assert.equal(P.sha256Hex(readFileSync(new URL('game/legacy/engine-v1.mjs', root))), legacy.engineSha256);
  assert.equal(P.sha256Hex(readFileSync(new URL('game/fixtures/replays-v1.json', root))), legacy.fixturesSha256);
  assert.equal(P.legacyRulesHashV1(legacy), legacy.rulesHash);
  assert.notEqual(manifest.rulesHash, legacy.rulesHash);
  for (const path of ['docs/protocol.md', 'docs/verification.md', 'src/RunVerifier.sol', 'test/RunVerifier.t.sol']) assert.ok(readFileSync(new URL(path, root), 'utf8').includes(manifest.rulesHash), `${path} must publish current hash`);
});
