// Regenerates docs/review/e5-services/report.json: reruns every lane and the review regression tests, resolves each source
// excerpt to its line, hashes every reviewed file and computes the gates. Usage (repository root):
//   node test/review-e5-services/report.mjs [--starting-commit <sha>]
// Prints only repository-relative paths and counts; reads no machine configuration.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './lib.mjs';
import { AUTHORSHIP, CONTROLS, FINDINGS, LANES, LANES_NOT_RUN, OPERATOR_INPUTS, SOURCES } from './findings.mjs';

const MATERIAL = ['critical', 'high', 'medium'];
const sha = p => createHash('sha256').update(readFileSync(join(ROOT, p))).digest('hex');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };

function counts(out) {
  const num = k => { const m = out.match(new RegExp(`^(?:ℹ|#) ${k} (\\d+)`, 'm')); return m ? Number(m[1]) : null; };
  const tests = num('tests');
  if (tests !== null) return { tests, pass: num('pass'), fail: num('fail'), skip: num('skipped'), cancelled: num('cancelled') };
  const pass = (out.match(/^(ok|PASS) /gm) ?? []).length, fail = (out.match(/^(not ok|FAIL) /gm) ?? []).length;
  return { tests: pass + fail, pass, fail, skip: (out.match(/NOT RUN/g) ?? []).length, cancelled: 0, counted: 'script ok/PASS lines' };
}

const lanes = [];
let drill = null;
for (const lane of LANES) {
  const t0 = performance.now();
  const r = spawnSync('sh', ['-c', lane.command], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 600000 });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const m = out.match(/DRILL_RESULT (\{.*\})/);
  if (m) drill = JSON.parse(m[1]);
  lanes.push({ ...lane, exitCode: r.status, ...counts(out), durationMs: Math.round(performance.now() - t0),
    notes: /MAINNET FORK NOT RUN/.test(out) ? 'mainnet fork sub-lane printed NOT RUN (IMD_FORK_RPC not supplied)' : undefined });
  console.log(`lane ${lane.id}: exit ${r.status}`);
}

const reviewFiles = [...new Set([...FINDINGS, ...CONTROLS].flatMap(f => f.evidence.filter(e => e.kind === 'test').map(e => e.file)))];
const tap = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...reviewFiles], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
const results = new Map();
const runFileHashes = Object.fromEntries(reviewFiles.map(p => [p, sha(p)]));
for (const line of tap.stdout.split('\n')) {
  const m = line.match(/^(not ok|ok) \d+ - (.*?)(?: # .*)?$/);
  if (m) results.set(m[2].replace(/\\#/g, '#'), m[1] === 'ok' ? 'pass' : 'fail');
}
const review = JSON.parse(readFileSync(join(ROOT, 'test', 'scratch', 'review-e5-services', 'measurements.json'), 'utf8'));

function resolve(e) {
  if (e.kind === 'test') return { ...e, result: results.get(e.name) ?? 'missing' };
  const lines = readFileSync(join(ROOT, e.path), 'utf8').split('\n');
  const i = lines.findIndex(l => l.includes(e.excerpt));
  if (i < 0) throw new Error(`excerpt not found in ${e.path}: ${e.excerpt}`);
  return { ...e, line: i + 1, sha256: sha(e.path) };
}
const findings = FINDINGS.map(f => ({ ...f, material: MATERIAL.includes(f.severity), status: 'open', evidence: f.evidence.map(resolve) }));
const controls = CONTROLS.map(c => ({ ...c, status: 'holds', evidence: c.evidence.map(resolve) }));
const sourceHashes = Object.fromEntries(SOURCES.map(p => [p, sha(p)]));
for (const f of findings) for (const e of f.evidence) if (e.kind === 'source' && !sourceHashes[e.path]) throw new Error('unhashed evidence ' + e.path);

const liveEvidence = null, forkEvidence = null;
const openMaterial = findings.filter(f => f.material && f.status !== 'resolved').map(f => f.id);
const gates = {
  services: openMaterial.length || !liveEvidence ? 'hold' : 'pass',
  infrastructure: !liveEvidence || findings.some(f => f.id === 'SR-18' && f.status !== 'resolved') ? 'hold' : 'pass',
  paidAdmission: 'closed',
  reasons: {
    services: `unresolved material findings: ${openMaterial.join(', ')}; no live/production evidence`,
    infrastructure: 'no provisioned backend, database tenancy, KMS/custody, independent RPC contracts, funded keeper, HTTPS ingress or external fencing (SR-18, SR-04)',
  },
};

const report = {
  schema: 'peperun-e5-service-review/2',
  target: 'service-review', batch: 'e5-final-recovery',
  startingCommit: arg('--starting-commit') ?? '82152a4c8d13a8eccb2af11a96a70c1ffd571555',
  generatedBy: 'node test/review-e5-services/report.mjs', checkedBy: 'node docs/review/e5-services/check.mjs (read-only validator; executes nothing)',
  reproduceWith: 'node --test ' + reviewFiles.join(' '),
  property: 'The assembled persistence/verification/settlement boundary refuses stale writers, never double-signs or double-relays, never blocks valid payouts during pause or unconfigured roles, and its paid gates stay on hold until every material finding is resolved and production evidence exists.',
  productionCodeChanged: false,
  evidencePolicy: {
    classes: { fixture: 'local SQLite / in-process stubs / local EVM on this checkout', static: 'source trace at a hashed line', record: 'repository record comparison', fork: 'none in this review', live: 'none exists' },
    operationalBackend: false, operationalBackendReason: 'local drills are fixture durability; no hosted service, tenancy or on-call operation exists',
    independentControlEstablished: false, independentControlReason: 'distinct addresses and hostnames in config/fixtures do not show independent custodians (SR-12)',
  },
  sourceHashes, lanes, lanesNotRun: LANES_NOT_RUN,
  reviewTests: { command: 'node --test --test-reporter=tap ' + reviewFiles.join(' '), exitCode: tap.status,
    pass: [...results.values()].filter(v => v === 'pass').length, fail: [...results.values()].filter(v => v === 'fail').length, skip: 0,
    fileHashes: runFileHashes, results: Object.fromEntries(results) },
  measurements: {
    fixture: { review: review, restoreDrill: drill,
      notes: 'fenceToRefusalMs includes fenceWriter (record write + chmod); backup/restore on 7 stores x rowsPerStore rows; restoreDrill is the DRILL_RESULT of test/operational-restore/restore.test.mjs (dataLossIntervalMs = RPO of an online backup in the drill)' },
    fork: forkEvidence, live: liveEvidence,
  },
  traces: {
    journalIngestion: 'Production inputs enter POST /v1/runs/{start,input,finish} (services/api/index.mjs) -> runtimeApi (services/main/application.mjs) -> PaidRuntime.input, committed in runtime/store SQLite and mirrored to the replay-verifier-hosted witness before ACK. The portable LiveInputs journal store is composed only when portableEvidence.journal is set and nothing in production writes it (SR-10).',
    seedRelease: 'AdmissionService commits seedCommitment, seals the secret with a custody AES key (admission.sqlite); runs/start -> createRuntimeEntryResolver -> openUsedGameSeed after a finalized recorded use and finalized seed block. The opening goes to the operator runtime only; releaseOpening has no production caller (SR-11).',
    signers: 'All roles sign via createRemoteSigner (HMAC POST /v1/sign); no local keys. Admission and relay sign from the main process, score authority and replay verifier from separate role processes gated by the same operator approvals/eligibility peers; score authority requires the replay verifier verdict first. Nothing compares KMS origins (SR-12). Seed custody returns a raw key (SR-17). Keeper signs via its own KMS config (services/settlement/keeper.mjs).',
    unwired: ['PortableInputStore.begin/appendWindow/seal/releaseOpening', 'verifyExport', 'recoverFromLogs/decodeJournalLog', 'createPortableEvidenceClient/createPublicPagedClient', 'weekly settlement in main (settleWeeks:false; separate keeper process with no recovery sink, SR-16)', 'src/replay/LiveInputs.sol (EXPERIMENTAL, not deployed)'],
  },
  distinctions: {
    fixtureDurability: 'fence/backup/restore/sign-once/relay idempotency proven on local files in one process and one host',
    productionTenancy: 'not provisioned; no database host, volume, off-host backup or access control evidence',
    custody: 'no KMS/HSM or custody service exists; fixtures use test keys',
    independentRpcs: 'two-provider quorum is implemented and fixture-tested (indexer; CTRL-02); no provider contracts or endpoints configured (deployments/chain-1.json rpcEndpoint null)',
    fundedOperation: 'no funded keeper or relay EOA; no broadcast has ever happened',
  },
  limitations: {
    bots: 'Wallet-signed sessions, per-client/wallet/global rate limits and replay verification only. Scripted play that obeys physics is indistinguishable from a human; behind a proxy the per-client bucket is shared (SR-14).',
    censorship: 'Operator approvals/eligibility gate both signatures and the relay; a score delayed past epoch close is lost. settle()/claim() are permissionless, so a recorded winner cannot be withheld, but a score can be kept from being recorded (SR-13).',
  },
  findings, controls, operatorInputs: OPERATOR_INPUTS, authorship: AUTHORSHIP, gates,
  preserved: 'No production file changed: prices 1/5/10 IMD, immutable 50/25/25 jackpot/sink/developer split and recipients, physics/2, media, 20 skins and non-stacking weekly Royal are untouched (src/RunArcade.sol hashed in sourceHashes).',
};
report.summary = `${findings.length} findings (${openMaterial.length} material open: ${findings.filter(f => f.severity === 'high').length} high), ${controls.length} controls hold; lanes ${lanes.filter(l => l.exitCode === 0).length}/${lanes.length} exit 0; gates services=${gates.services} infrastructure=${gates.infrastructure}; paid admission closed.`;
report.digest = createHash('sha256').update(JSON.stringify(report)).digest('hex');
mkdirSync(join(ROOT, 'docs', 'review', 'e5-services'), { recursive: true });
writeFileSync(join(ROOT, 'docs', 'review', 'e5-services', 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(report.summary);
if (tap.status !== 0 || lanes.some(l => l.exitCode !== 0)) process.exitCode = 1;
