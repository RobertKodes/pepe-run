#!/usr/bin/env node
// Regenerates docs/review/e5-contracts/report.json and REPORT.md from a fresh run.
//
//   node test/review-e5-contracts/gen.mjs [--shim] [--live]
//
// --shim  compile with test/review-e5-contracts/solcjs-shim.mjs (needs SOLJSON, see the shim) on hosts
//         without a native solc 0.8.26; output is byte-identical to native solc for this input.
// --live  also re-read the pinned chain-1 block and IMD runtime through IMD_READ_RPC (read-only).
//
// Needs forge. Writes only inside docs/review/e5-contracts and the OS temp directory. It never
// records host paths, environment or machine details.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ROOT, REPORT, SUITE, BOUND_FILES, EVIDENCE_FILES, abs, sha256File, readJson, keccakHex,
  foundryDefault, lineOf, deriveGates,
} from './lib.mjs';
import { renderMarkdown } from './render.mjs';

const args = new Set(process.argv.slice(2));
const useShim = args.has('--shim');
const live = args.has('--live');
const tmp = mkdtempSync(join(tmpdir(), 'e5-contracts-'));
const shim = abs('test/review-e5-contracts/solcjs-shim.mjs');
const commands = [];

function run(display, cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 << 20, timeout: 900_000, ...opts });
  commands.push({ command: display, exitCode: r.status });
  return r;
}
const forgeArgs = (extra) => [...extra, '--offline', ...(useShim ? ['--use', shim] : [])];
const shown = (s) => s + (useShim ? ' --use test/review-e5-contracts/solcjs-shim.mjs' : '');

try {
  // ---------------------------------------------------------------- versions and settings
  const forgeVersion = run('forge --version', 'forge', ['--version']).stdout.split('\n')[0].trim();
  const cfg = JSON.parse(run('forge config --json', 'forge', ['config', '--json']).stdout);
  const toml = foundryDefault(readFileSync(abs('foundry.toml'), 'utf8'));
  const manifest = readJson('deployments/manifest.json');
  const compiler = {
    solc: '0.8.26+commit.8a97fa7a',
    frontend: useShim ? 'soljson-v0.8.26+commit.8a97fa7a.js (sha256 db85e539…11cd6) via solcjs-shim' : 'native solc',
    forge: forgeVersion,
    resolved: {
      solc: cfg.solc ?? cfg.solc_version, evm_version: cfg.evm_version, optimizer: cfg.optimizer,
      optimizer_runs: cfg.optimizer_runs, via_ir: cfg.via_ir, bytecode_hash: cfg.bytecode_hash, cbor_metadata: cfg.cbor_metadata,
    },
    foundryToml: toml,
    manifestVerification: {
      compilerVersion: manifest.verification.compilerVersion, optimizer: manifest.verification.optimizer,
      evmVersion: manifest.verification.evmVersion, viaIR: manifest.verification.viaIR, metadata: manifest.verification.metadata,
    },
  };

  // ---------------------------------------------------------------- fresh artifacts
  const out = join(tmp, 'out');
  const b = run(shown('forge build --offline --out <tmp> src/RunArcade.sol src/RunVerifier.sol'), 'forge',
    forgeArgs(['build', '--out', out, '--cache-path', join(tmp, 'cache'), 'src/RunArcade.sol', 'src/RunVerifier.sol']));
  if (b.status !== 0) throw new Error('fresh build failed:\n' + (b.stderr || b.stdout).slice(-2000));
  const fresh = {};
  for (const name of ['RunVerifier', 'RunArcade']) {
    const o = JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), 'utf8'));
    const committed = readJson(`deployments/compiled/${name}.json`);
    const creation = o.bytecode.object;
    const runtime = o.deployedBytecode.object;
    fresh[name] = {
      creationBytecodeKeccak256: keccakHex(creation),
      runtimeBytecodeKeccak256: keccakHex(runtime),
      creationBytes: (creation.length - 2) / 2,
      runtimeBytes: (runtime.length - 2) / 2,
      abiSha256: sha256(JSON.stringify(o.abi)),
      matchesCommittedArtifact: creation === committed.creationBytecode && runtime === committed.runtimeBytecode,
      matchesManifest: keccakHex(creation) === manifest.contracts[name].creationBytecodeKeccak256
        && keccakHex(runtime) === manifest.contracts[name].runtimeBytecodeKeccak256,
    };
    if (name === 'RunArcade') fresh[name].abi = o.abi;
  }
  const abi = fresh.RunArcade.abi;
  delete fresh.RunArcade.abi;
  const stateChanging = abi.filter((x) => x.type === 'function' && !['view', 'pure'].includes(x.stateMutability)).map((x) => x.name).sort();

  // ---------------------------------------------------------------- review suite
  const t = run(shown(`forge test --offline --match-path ${SUITE} --json`), 'forge',
    forgeArgs(['test', '--match-path', SUITE, '--json', '--out', join(tmp, 'tout'), '--cache-path', join(tmp, 'tcache')]));
  const jsonLine = t.stdout.split('\n').find((l) => l.trim().startsWith('{'));
  if (!jsonLine) throw new Error('forge test produced no JSON:\n' + (t.stderr || t.stdout).slice(-2000));
  const suites = JSON.parse(jsonLine);
  const tests = {};
  for (const s of Object.values(suites)) {
    for (const [name, r] of Object.entries(s.test_results)) {
      tests[name.replace(/\(.*$/, '')] = {
        status: r.status === 'Success' ? 'pass' : r.status === 'Skipped' ? 'skip' : 'fail',
        ...(r.kind?.Fuzz ? { fuzzRuns: r.kind.Fuzz.runs, meanGas: r.kind.Fuzz.mean_gas } : {}),
        ...(r.kind?.Unit ? { gas: r.kind.Unit.gas } : {}),
      };
    }
  }
  const vals = Object.values(tests);
  const counts = { total: vals.length, pass: vals.filter((x) => x.status === 'pass').length,
    fail: vals.filter((x) => x.status === 'fail').length, skip: vals.filter((x) => x.status === 'skip').length };

  // ---------------------------------------------------------------- static analysis
  const lint = run(shown('forge lint --json src/RunArcade.sol src/RunVerifier.sol'), 'forge',
    forgeArgs(['lint', '--json', 'src/RunArcade.sol', 'src/RunVerifier.sol']));
  const diagnostics = [];
  for (const l of (lint.stdout + '\n' + lint.stderr).split('\n')) {
    if (!l.trim().startsWith('{')) continue;
    try {
      const j = JSON.parse(l);
      if (!j.code) continue;
      const sp = j.spans?.find((s) => s.is_primary) ?? j.spans?.[0];
      diagnostics.push({ lint: j.code.code ?? j.code, level: j.level, file: sp?.file_name, line: sp?.line_start });
    } catch { /* non-JSON line */ }
  }
  const TRIAGE = {
    'missing-zero-check': 'False positive: configureRoles rejects zero, SINK, DEV and code-bearing signers via _validSigner (test_AUTH_RoleValidation).',
    'reentrancy-no-eth': 'Guarded: every caller holds nonReentrant; token callbacks into each entry point revert Reentrancy and _deliverExact is self-only (test_REENT_TokenCallbacksCannotReenter).',
    'reentrancy-events': 'Event after external call under nonReentrant; ordering does not affect accounting. Indexers must read state on reorgs.',
    'block-timestamp': 'Intended: weekly epochs, cutoff and expiry are timestamp based; proposer skew of seconds only moves edge cases (test_TIME_*).',
    'unused-return': 'verifyAdmission/verifyScore revert on failure and only ever return true.',
    'unsafe-typecast': 'uint64(epoch) and uint64(block.number) cannot overflow for any reachable timestamp/height.',
  };
  const lintCounts = {};
  for (const d of diagnostics) lintCounts[`${d.lint}:${d.level}`] = (lintCounts[`${d.lint}:${d.level}`] ?? 0) + 1;
  const untriaged = [...new Set(diagnostics.map((d) => d.lint))].filter((k) => !TRIAGE[k]);
  const slither = run('slither --version', 'slither', ['--version']);
  const slitherAvailable = slither.status === 0;

  // ---------------------------------------------------------------- live re-read (optional)
  const mainnet = readJson('docs/review/e5-mainnet/report.json');
  let liveRead = { status: 'not-run', note: 'Run gen.mjs --live with IMD_READ_RPC set to re-read the pinned block.' };
  if (live && process.env.IMD_READ_RPC) {
    const rpc = (method, params) => {
      const r = spawnSync('curl', ['-sS', '--max-time', '30', '-H', 'content-type: application/json', '--data',
        JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), process.env.IMD_READ_RPC], { encoding: 'utf8' });
      const j = JSON.parse(r.stdout);
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    };
    const pin = mainnet.fork.pin;
    const tag = '0x' + pin.number.toString(16);
    const blk = rpc('eth_getBlockByNumber', [tag, false]);
    const code = rpc('eth_getCode', ['0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7', tag]);
    const dec = rpc('eth_call', [{ to: '0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7', data: '0x313ce567' }, tag]);
    const head = rpc('eth_blockNumber', []);
    const codeHead = rpc('eth_getCode', ['0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7', head]);
    liveRead = {
      status: 'pass', chainId: 1, source: 'https://ethereum-rpc.publicnode.com (read-only JSON-RPC)',
      pinnedBlock: pin.number, blockHashMatches: blk.hash === pin.hash, timestampMatches: Number(blk.timestamp) === pin.timestamp,
      imdRuntimeKeccakAtPin: keccakHex(code), imdRuntimeMatchesForkReport: keccakHex(code) === mainnet.fork.observed.runtimeKeccak,
      decimals: Number(BigInt(dec)), headBlock: Number(BigInt(head)), imdRuntimeUnchangedAtHead: keccakHex(codeHead) === keccakHex(code),
    };
    if (!liveRead.blockHashMatches || !liveRead.imdRuntimeMatchesForkReport || liveRead.decimals !== 18) liveRead.status = 'fail';
  }

  // ---------------------------------------------------------------- evidence review
  const proto = readJson('docs/review/e5-protocol/report.json');
  const checks = readJson('docs/review/e5-checks/report.json');
  const evidenceReview = {
    protocolEnvelope: {
      path: 'docs/review/e5-protocol/report.json', class: 'fixture', gate: proto.gates?.protocol,
      summary: proto.verdictSummary,
      reading: 'Fixture-only (no fork/live). A genesis-anchored physics/2 replay is shown feasible in code size but costs ~1.68B gas over 1688 txs, needs a seed custodian and a 8784 s cutoff; it is not part of the deployed pair. It does not provide a usable signer-independent ranking path.',
    },
    imdFork: {
      path: 'docs/review/e5-mainnet/report.json', class: 'fork', status: mainnet.fork.status, pin: mainnet.fork.pin,
      reading: 'Real-IMD fork exercises accounting, payout and pause on a local fork at the pinned block. Its own report states independent score verification was outside it, so it is not ranking evidence.',
      sourceHashesMatchCurrent: Object.entries(mainnet.sha256).filter(([p]) => p.startsWith('src/') || p.startsWith('deployments/'))
        .every(([p, h]) => sha256File(p) === h),
    },
    executionHarness: { path: 'docs/review/e5-checks/report.json', class: 'fixture', status: checks.status, counts: checks.counts },
    liveRead,
  };

  // ---------------------------------------------------------------- signer-independent ranking path
  const src = readFileSync(abs('src/RunArcade.sol'), 'utf8');
  const bestWriters = [...src.matchAll(/bestEntryId\s*=(?!=)/g)].length;
  const rankingPath = {
    exists: false,
    determination: 'No complete signer-independent ranking path exists in the deployed pair. The only writer of Week.bestEntryId is submitScore, which calls RunVerifier.verifyScore requiring ECDSA signatures from both SCORE_AUTHORITY and REPLAY_VERIFIER; RunArcade imports only RunVerifier and IArcadeToken, and the replay engines (src/replay/*) are experimental, outside deployOrder and unreferenced by the pair.',
    measurements: {
      bestEntryIdWriters: bestWriters,
      stateChangingFunctions: stateChanging,
      arcadeImports: [...src.matchAll(/^import .* from "(.*)";/gm)].map((m) => m[1]),
      manifestDeployOrder: manifest.deployOrder,
      manifestExperimental: manifest.experimental,
    },
    evidence: ['test_POC_F02_WithheldBestScoreHasNoIndependentPath', 'test_POC_F01_ColludingScoreKeysCrownFabricatedWinner', 'docs/review/e5-protocol/report.json'],
  };

  // ---------------------------------------------------------------- findings
  const loc = (file, needle) => ({ file, line: lineOf(file, needle), snippet: needle });
  const findings = [
    { id: 'F-01', title: 'Two score keys alone decide the winner (verifier collusion)', severity: 'High', status: 'open',
      location: [loc('src/RunArcade.sol', 'VERIFIER.verifyScore(s, SCORE_AUTHORITY'), loc('src/RunVerifier.sol', 'function verifyScore(')],
      reproduction: ['test_POC_F01_ColludingScoreKeysCrownFabricatedWinner'],
      description: 'An entry that never played receives MAX_SCORE_METERS with a zero replay hash, outranks an honest 4000 m score and is paid the whole pot. No replay, seed opening or input is checked on-chain.',
      closureEvidence: 'None. Requires an on-chain validity or challenge path (blocked per e5-protocol) or accepted, disclosed trust in independently custodied keys plus external approval.' },
    { id: 'F-02', title: 'Score withholding / censorship: no signer-independent ranking path', severity: 'High', status: 'open',
      location: [loc('src/RunArcade.sol', 'function submitScore(')],
      reproduction: ['test_POC_F02_WithheldBestScoreHasNoIndependentPath', 'test_POC_F02_WithholdAllForcesRollover'],
      description: 'If either signer withholds the best score, the player has no on-chain substitute (self-signed, duplicated or empty signatures revert) and a lower score wins; withholding every score forces rollover.',
      closureEvidence: 'None. See rankingPath.' },
    { id: 'F-03', title: 'Seed opening never checked on-chain; known secrets can be re-salted', severity: 'Medium', status: 'open',
      location: [loc('src/RunArcade.sol', 'if (seedCommitmentUsed[a.seedCommitment]) revert SeedCommitmentUsed();'), loc('src/RunVerifier.sol', 'function deriveSeed(')],
      reproduction: ['test_POC_F03_SeedOpeningNeverChecked'],
      description: 'The ledger stores an opaque commitment and never receives the secret or seed block hash. One secret re-committed under a new nonce yields a fresh commitment that the uniqueness check accepts, so the secret holder can reuse or pre-share a known course (bot advantage). Fixed in part: commitment uniqueness, rules hash and 129,600 m ceiling are enforced (test_AUTH_AdmissionBindings, test_TIES_ScoreCeiling).',
      closureEvidence: 'Partial only; opening remains off-chain.' },
    { id: 'CR-03', title: 'Entry cutoff shorter than a full physics/2 run', severity: 'Medium', status: 'open',
      location: [loc('src/RunArcade.sol', 'uint256 public constant ENTRY_CUTOFF_OFFSET')],
      reproduction: ['test_POC_CR03_LateEntryFullRunCannotBeScored'],
      description: 'Paid entries close 1,800 s before the Sunday 20:00 UTC close, but a full run lasts 432,000 / 60 = 7,200 s; a late paid entry cannot have a full-length run scored (ScoreAfterClose). Off-chain mitigation (refusing late admissions) is not enforced on-chain.',
      closureEvidence: 'None on-chain. e5-protocol estimates a 8,784 s cutoff; changing it is a product decision.' },
    { id: 'SYS-D1', title: 'Slither High reentrancy-balance (earlier system review)', severity: 'High', status: 'unverified',
      location: [loc('src/RunArcade.sol', 'function _transferExact(')],
      reproduction: ['slither . --exclude-informational --exclude-optimization --exclude-low --exclude-medium (unavailable here)'],
      description: 'The exact-delta checks now live in _transferExact (snapshot, external call, compare) under nonReentrant. Manual review and test_REENT_TokenCallbacksCannotReenter find no exploitable reentrancy, but the Slither lane that defined SYS-D1 could not run here, so whether the detector still fires is unknown.',
      closureEvidence: 'Not closed: needs a Slither run with 0 High results on these exact source hashes.' },
    { id: 'CR-E5-01', title: 'Roles are permanent; no signer rotation or revocation', severity: 'Low', status: 'acknowledged',
      location: [loc('src/RunArcade.sol', 'if (rolesConfigured) revert RolesAlreadyConfigured();')],
      reproduction: ['test_AUTH_OwnerPowersAreOnlyRolesOnceAndPause'],
      description: 'Owner-once roles satisfy "owner cannot change winners", but a compromised score key pair can never be replaced; pause stops purchases only, so the current and future pots remain exposed to F-01. Redeployment is the only remedy.',
      closureEvidence: 'Design trade-off required by the brief; disclose.' },
    { id: 'PE-01', title: 'Survivors of a full run tie at the same distance (from e5-protocol)', severity: 'Medium', status: 'open',
      location: [loc('src/RunArcade.sol', '|| (s.distanceMeters == w.bestMeters && entryId < w.bestEntryId)')],
      reproduction: ['test_TIES_HigherWinsEqualGoesToEarliestEntry', 'docs/review/e5-protocol/report.json'],
      description: 'Contract tie rule confirmed: equal distance goes to the earliest entry ID. Per e5-protocol, every 432,000-tick survivor scores 129,119 m, so ranking among survivors reduces to purchase order.',
      closureEvidence: 'Owned by the protocol/product decision; contract behaviour is as documented.' },
    { id: 'CR-E5-02', title: 'forge lint diagnostics', severity: 'Informational', status: 'closed',
      location: [loc('src/RunArcade.sol', 'function settle()')],
      reproduction: ['forge lint --json src/RunArcade.sol src/RunVerifier.sol'],
      description: `${diagnostics.length} warnings, none High; all triaged in staticAnalysis.triage.`,
      closureEvidence: 'Triage with linked tests; no source change needed.' },
  ];

  const properties = [
    { id: 'economics', claim: 'Prices 1/5/10 IMD; every purchase atomically splits 50% pot, 25% SINK, 25% DEV with unchanged supply, or reverts with all state restored.', tests: ['test_ECON_ExactPricesAndSplit', 'test_ECON_AtomicRevertOnBadTokenBehaviour'] },
    { id: 'authority', claim: 'Owner powers are configureRoles once and purchase pause; no withdrawal, price, fee, recipient, winner or grant function exists.', tests: ['test_AUTH_OwnerPowersAreOnlyRolesOnceAndPause', 'test_AUTH_RoleValidation', 'test_AUTH_AdmissionBindings', 'test_VER_ScoreNeedsBothDistinctRolesAndFreshExpiry'] },
    { id: 'pause', claim: 'Pause blocks every purchase action and nothing else.', tests: ['test_PAUSE_PurchaseOnlyNeverBlocksPayouts'] },
    { id: 'reentrancy', claim: 'Token callbacks cannot re-enter any entry point; _deliverExact is self-only.', tests: ['test_REENT_TokenCallbacksCannotReenter'] },
    { id: 'conservation', claim: 'liabilities == unsettled pots + unpaid == balance - unabsorbed donations after every action; payouts exact, failures become fully backed debt.', tests: ['test_CONS_ExactPayoutAndDebt', 'testFuzz_CONS_RandomSequence'] },
    { id: 'ties', claim: 'Strictly higher distance wins; equal distance goes to the earliest entry; one score per entry; 129,600 m ceiling.', tests: ['test_TIES_HigherWinsEqualGoesToEarliestEntry', 'test_TIES_ScoreCeiling'] },
    { id: 'rollover', claim: 'Weeks settle oldest-first, permissionlessly; no-winner pots roll into the next week.', tests: ['test_ROLLOVER_NoWinnerChainsForward', 'test_POC_F02_WithholdAllForcesRollover'] },
    { id: 'sunday-timing', claim: 'Weeks close Sunday 20:00 UTC; entries/Royal close 19:30; scores accepted until close; settlement from close.', tests: ['testFuzz_TIME_Sunday2000UtcBoundaries', 'test_TIME_CutoffScoreAndSettleEdges'] },
    { id: 'skins-royal', claim: '20 permanent wallet-bound skins; Royal non-stacking, expires weekly, snapshotted per entry.', tests: ['test_ROYAL_WeeklyNonStackingAndSkinsPersist'] },
  ];
  for (const p of properties) p.status = p.tests.every((n) => tests[n]?.status === 'pass') ? 'pass' : 'fail';

  const expectedStateChanging = ['_deliverExact', 'absorbDonations', 'claim', 'configureRoles', 'purchase', 'setPurchasesPaused', 'settle', 'submitScore'];
  const lanes = [
    { id: 'fresh-build', required: true, status: fresh.RunArcade.matchesCommittedArtifact && fresh.RunVerifier.matchesCommittedArtifact && fresh.RunArcade.matchesManifest && fresh.RunVerifier.matchesManifest ? 'pass' : 'fail' },
    { id: 'review-suite', required: true, status: counts.fail === 0 && counts.total > 0 ? 'pass' : 'fail', counts },
    { id: 'abi-surface', required: true, status: JSON.stringify(stateChanging) === JSON.stringify(expectedStateChanging) ? 'pass' : 'fail', stateChanging },
    { id: 'forge-lint', required: true, status: lint.status === 0 && untriaged.length === 0 && !diagnostics.some((d) => d.level === 'error') ? 'pass' : 'fail', diagnostics: diagnostics.length, untriaged },
    { id: 'slither', required: true, status: slitherAvailable ? 'not-run' : 'unavailable', note: slitherAvailable ? 'Installed but not wired.' : 'slither (Python) is not installed on this host and no Python runtime exists; SYS-D1 stays unverified.' },
    { id: 'fork-replay', required: false, status: 'not-rerun', note: 'Real-IMD fork evidence reviewed from docs/review/e5-mainnet (hash-bound), not re-executed here.' },
    { id: 'live-read', required: false, status: liveRead.status },
  ];

  const report = {
    schema: 'peperun.e5-contract-review/1',
    target: 'e5-final-recovery/contract-review',
    startingCommit: run('git rev-parse HEAD', 'git', ['rev-parse', 'HEAD']).stdout.trim(),
    generatedAt: new Date().toISOString(),
    scope: 'RunArcade + RunVerifier as committed; implementation not edited.',
    hashes: Object.fromEntries(BOUND_FILES.map((p) => [p, sha256File(p)])),
    evidenceHashes: Object.fromEntries(EVIDENCE_FILES.map((p) => [p, sha256File(p)])),
    compiler,
    freshArtifacts: fresh,
    tests, counts, properties, lanes,
    staticAnalysis: { forgeLint: { counts: lintCounts, diagnostics, triage: TRIAGE }, slither: { available: slitherAvailable } },
    rankingPath, evidenceReview, findings,
    evidenceClasses: {
      fixture: 'ContractReview.t.sol on a local EVM with a fault-injecting mock IMD (this target); forge lint; e5-protocol and e5-checks reports.',
      fork: 'docs/review/e5-mainnet real-IMD fork at the pinned block (reviewed, hash-bound, not re-executed).',
      live: live ? 'Read-only re-read of the pinned block and IMD runtime (liveRead). No transaction.' : 'none',
    },
    paidAdmission: 'closed',
    approvals: [
      { id: 'external-security-audit', status: 'absent' },
      { id: 'infrastructure-approval', status: 'absent' },
      { id: 'legal-approval', status: 'absent' },
    ],
    authorship: 'This review was written by an IdentityMD contributor worker (an AI agent) in the same goal job that produced the contracts and earlier audits; it is not independent of the builder organisation. Contributor review is evidence for the requester, never an external audit, security sign-off or legal approval. Report validity (check.mjs exit 0) is not launch approval.',
    preserved: 'physics/2 rules hash, original media, 20 cosmetic skins, non-stacking weekly Royal, 1/5/10 IMD prices, immutable 50/25/25 split and existing SINK/DEV recipients are unchanged; no deployment, asset or provisioning.',
    commands,
  };
  report.gates = deriveGates(report);
  writeFileSync(abs(REPORT), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(abs('docs/review/e5-contracts/REPORT.md'), renderMarkdown(report));
  console.log(`report written: ${counts.pass}/${counts.total} pass, contracts=${report.gates.contracts}, launch=${report.gates.launch}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}
