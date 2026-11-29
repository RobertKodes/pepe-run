// Target check: node test/protocol-envelope/check.mjs  (exit 0 = report and fixtures agree)
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { runSuite, sizes, derive, forgeAvailable } from './lib.mjs';

const root = new URL('../../', import.meta.url);
const read = p => readFileSync(new URL(p, root), 'utf8');
let checks = 0;
const ok = (cond, msg) => { assert(cond, msg); checks++; };
const near = (a, b, tol, msg) => ok(Math.abs(a - b) <= Math.max(1, b * tol), `${msg}: ${a} vs ${b}`);

// 1. generated transcript data is current and from the JS engine
const gen = spawnSync('node', ['test/protocol-envelope/gen.mjs', '--check'], { cwd: root, encoding: 'utf8' });
ok(gen.status === 0, 'EnvelopeData.sol is stale: ' + gen.stderr.slice(-300));

// 2. report shape and verdict rule
const report = JSON.parse(read('docs/review/e5-protocol/report.json'));
ok(report.schema === 'e5-protocol-envelope/1', 'schema');
ok(['feasible', 'blocked'].includes(report.gates?.protocol), 'gates.protocol is feasible or blocked');
ok(report.paidAdmission === 'closed', 'paid admission stays closed');
for (const k of ['fixture', 'fork', 'live']) ok(typeof report.evidenceClasses[k] === 'string', 'evidence class ' + k);
ok(report.evidenceClasses.fork === 'none' && report.evidenceClasses.live === 'none', 'no fork/live evidence is claimed');
ok(report.assumptions.length >= 5 && report.unresolvedDecisions.length >= 4, 'assumptions and decisions listed');
const need = ['F-02', 'F-01', 'F-03', 'missed-window', 'cross-entry', 'operator-checkpoint', 'CR-03'];
for (const id of need) ok(report.failureReproductions.some(f => f.id === id && f.class === 'fixture' && f.result), 'reproduction ' + id);
for (const id of ['F-01', 'F-02', 'F-03', 'CR-03']) ok(report.findings.some(f => f.id === id), 'finding ' + id);

// 3. arithmetic is recomputed from the measured values, never trusted
const m = report.measured;
const sz = { ...m.codeSizeBytes };
const cases = { fullReplay: m.replay, journal: m.journal };
const d = derive(cases, sz);
assert.deepEqual(d, report.extrapolated.derived, 'derived arithmetic differs from report');
checks++;
ok(m.replay.txs === 1688 && m.replay.chunkTicks === 256 && m.replay.genesisAnchored && m.replay.everyChunkCommitmentMatchesJsEngine, 'full 1688-chunk genesis-anchored replay');
ok(m.journal.windows === 120 && m.journal.signaturesSerial === 121, '120 serial windows plus seal');
ok(d.sensitivity.replayOnlyFloorAware.ethByGwei['1'] === +(m.replay.txGasFloorAwareTotal / 1e9).toFixed(6), '1 gwei arithmetic');
const feasible = d.cutoffShortfallSeconds <= 0 && sz.ArcadePlusReplay <= sz.eip170Limit && d.sizeHeadroom.journalFitsExtrapolated
  && report.unresolvedDecisions.length === 0;
ok((report.gates.protocol === 'feasible') === feasible, 'verdict follows the rule derived from measurements');

// 4. claims that must not be made
const text = JSON.stringify(report);
ok(report.botsAndSeedSecrecy.twoSignaturePathCensorshipResistant === false, 'two-signature path is not censorship resistant');
ok(/not evidence of a human/.test(report.botsAndSeedSecrecy.legalAutomatedReplayIsNotHuman), 'automated replay is not labelled human');
ok(!/(proves|prove|guarantees)[^.]{0,40}\bhuman\b/i.test(text), 'no human-proof claim');
ok(!/censorship[- ]resistant(?! )/.test(text.replace(/not censorship resistant/g, '')), 'no censorship-resistance claim');
ok(report.botsAndSeedSecrecy.reactivePilotSurvivesToCap === true && report.botsAndSeedSecrecy.pilotUsesSeed === false, 'bot limit evidence');

// 5. production sources and root configuration are untouched
const diff = spawnSync('git', ['diff', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
ok(!diff.some(f => /^(src|foundry\.toml|remappings\.txt|lib|\.github)(\/|$)/.test(f)), 'no production/config edits');
ok(!existsSync(new URL('test/protocol-envelope/.git', root)), 'no nested repository or submodule');

// 6. re-run the fixtures and compare with the report
let ran = 'skipped (forge not available): report arithmetic only';
if (forgeAvailable()) {
  const run = runSuite();
  ok(run.status === 0 && run.failed === 0 && run.passed >= 10, `forge suite: ${run.passed} passed ${run.failed} failed\n${run.tail}`);
  const c = run.cases, tol = 0.02;
  ok(c.fullReplay.txs === m.replay.txs && c.fullReplay.metres === m.replay.metres, 'replay shape');
  for (const k of ['execTotal', 'execMax', 'txGasStdTotal', 'txGasFloorAwareTotal', 'calldataTotal']) near(c.fullReplay[k], m.replay[k], tol, 'replay ' + k);
  for (const k of ['begin', 'windowMax', 'seal', 'txGasStdTotal']) near(c.journal[k], m.journal[k], tol, 'journal ' + k);
  const s2 = sizes();
  for (const k of ['RunArcade', 'RunVerifier', 'LiveInputs', 'ArcadePlusReplay', 'VerifierPlusPhysics']) near(s2[k], sz[k], 0.01, 'size ' + k);
  ok(c.operatorCheckpoint.forgedMetres > c.operatorCheckpoint.genuineMetres, 'forged checkpoint beats the genuine run');
  ok(c.collusion.crownedMetres > c.collusion.maxGenuineMetres, 'collusion exceeds reachable distance');
  ran = `forge suite ${run.passed} passed, ${run.failed} failed, ${run.skipped} skipped`;
}
console.log(`protocol-envelope check ok: ${checks} assertions; gates.protocol=${report.gates.protocol}; ${ran}`);
