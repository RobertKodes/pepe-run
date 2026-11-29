import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../../', import.meta.url)));

const directory = 'test/mainnet-compat';
const suite = directory + '/Compatibility.t.sol';
const reportPath = 'docs/review/e5-mainnet/report.json';
const sources = ['src/RunVerifier.sol', 'src/RunArcade.sol', 'src/arcade/IArcadeToken.sol'];
const contracts = ['RunVerifier', 'RunArcade'];
const compiled = 'deployments/compiled';
const hashed = [
  ...sources, 'foundry.toml', ...contracts.map(name => `${compiled}/${name}.json`),
  compiled + '/standard-json-input.json', suite, directory + '/check.mjs',
];
const publicEndpoints = ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'];
const token = '0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7';
const balanceOfHolder = '0x70a082310000000000000000000000004e0fA57Bde726079356537E2F34d671E9F41ADbc';
const runtimeKeccak = '0x79a1ae149d27d4aae006d4dd75cb834222c9623799bbf34359428aaf66fec3bf';
const gasLabels = {
  'test_FixturePurchasesAndPayout()': ['deployVerifier', 'deployArcade', 'skin', 'royal', 'entry', 'settle', 'resumedEntry'],
  'test_FixtureDeferredPayoutAndRetryWhilePaused()': ['deployVerifier', 'deployArcade', 'entry', 'deferredSettle', 'claim'],
  'test_RealIMDPurchasesAndPayout()': ['deployVerifier', 'deployArcade', 'skin', 'royal', 'entry', 'settle', 'resumedEntry'],
};
const fixtureTests = Object.keys(gasLabels).slice(0, 2);
const forkTests = Object.keys(gasLabels).slice(2);
const properties = {
  purchaseImd: [
    { action: 'entry', payer: '-1', jackpot: '0.5', sink: '0.25', developer: '0.25' },
    { action: 'skin', payer: '-5', jackpot: '2.5', sink: '1.25', developer: '1.25' },
    { action: 'royal', payer: '-10', jackpot: '5', sink: '2.5', developer: '2.5' },
  ],
  ordinaryPayoutImd: '8',
  fixtureDeferredPayoutImd: '0.5',
  findings: {
    'CR-01': 'Candidate verifier runtime parity checked and the genuine pair configured successfully.',
    'CR-05': 'Ordinary payout exercised on the fork. Short-credit rollback and claim exercised in the fixture.',
    'F-01': 'Independent score verification was outside the accounting rehearsal.',
  },
};
const limitations = [
  'All contract execution was local. Live evidence consists of read-only RPC observations.',
  'Synthetic short-credit, deferral and retry evidence applies to the fixture only.',
  'Locally generated signatures exercise the score ABI and payout path. Replay correctness and verifier independence were outside this rehearsal.',
  'Gas measures local calls with test-specific state and access warmth. It excludes transaction intrinsic gas and is not a fee quote.',
  'Compatibility is scoped to the pinned IMD state and the hashed candidate. Paid admission stays closed.',
];

function json(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function hashes() {
  return Object.fromEntries(hashed.map(path => [
    path, createHash('sha256').update(readFileSync(path)).digest('hex'),
  ]));
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 240_000, ...options,
  });
}

function textOutput(result) {
  return [result.error?.message, result.stdout, result.stderr].filter(Boolean).join('\n');
}

// Fork diagnostics can include a full provider URL. Keep them off stdout and out of reports.
function forkFailure(result) {
  const output = textOutput(result);
  const categories = [
    [/missing trie node|state unavailable|historical state|pruned/i, 'historical state unavailable'],
    [/block not found|header not found/i, 'pinned block unavailable'],
    [/timed out|timeout/i, 'RPC request timed out'],
    [/connection refused|failed to connect|error sending request/i, 'RPC transport failed'],
    [/\b429\b|rate limit/i, 'RPC rate limited'],
    [/unauthorized|forbidden|HTTP status (?:403|401)\b/i, 'RPC access refused'],
  ];
  return categories.find(([pattern]) => pattern.test(output))?.[1];
}

function verifyArtifactParity(out, fileHashes) {
  const standardInput = json(compiled + '/standard-json-input.json');
  for (const path of sources) assert.equal(standardInput.sources[path].content, readFileSync(path, 'utf8'), path);
  for (const name of contracts) {
    const artifact = json(`${compiled}/${name}.json`);
    const local = json(`${out}/${name}.sol/${name}.json`);
    assert.equal(local.bytecode.object, artifact.creationBytecode, name + ' creation bytecode');
    assert.equal(local.deployedBytecode.object, artifact.runtimeBytecode, name + ' runtime template');
    for (const path of sources) assert.equal(artifact.sourceHashes[path].sha256, '0x' + fileHashes[path]);
    assert.equal(artifact.standardJsonInputSha256, '0x' + fileHashes[compiled + '/standard-json-input.json']);
  }
}

function measurements(output, contract, expected) {
  const suites = JSON.parse(output);
  assert.deepEqual(Object.keys(suites), [suite + ':' + contract]);
  const results = suites[suite + ':' + contract].test_results;
  assert.deepEqual(Object.keys(results).sort(), [...expected].sort());
  return Object.fromEntries(Object.entries(results).map(([name, test]) => {
    assert.equal(test.status, 'Success', name + ' did not pass');
    const calls = Object.fromEntries(test.decoded_logs.map(log => {
      const match = /^([A-Za-z]+): ([0-9]+)$/.exec(log);
      assert.ok(match, 'unexpected gas log');
      return [match[1], Number(match[2])];
    }));
    return [name, { testGas: test.kind.Unit.gas, callGas: calls }];
  }));
}

function checkGas(tests, expected) {
  assert.deepEqual(Object.keys(tests).sort(), [...expected].sort());
  for (const [name, { testGas, callGas }] of Object.entries(tests)) {
    assert.deepEqual(Object.keys(callGas).sort(), [...gasLabels[name]].sort());
    for (const gas of [testGas, ...Object.values(callGas)]) assert.ok(Number.isSafeInteger(gas) && gas > 0);
  }
}

function forge(out, contract, extra = [], env = process.env) {
  return run('forge', [
    'test', '--json', '-vv', '--offline', '--no-cache', '--out', out,
    '--match-path', suite, '--match-contract', '^' + contract + '$', ...extra,
  ], { env });
}

function rpc(endpoint, method, params) {
  // curl uses the transport's configured proxy and sends only this fixed set of read methods.
  const result = run('curl', [
    '--silent', '--show-error', '--max-time', '20', '-H', 'Content-Type: application/json',
    '--data', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), endpoint,
  ]);
  if (result.status !== 0) throw new RpcUnavailable(method, 'curl exit ' + (result.status ?? 'unavailable'));
  let reply;
  try { reply = JSON.parse(result.stdout); } catch {
    throw new RpcUnavailable(method, 'invalid JSON-RPC response');
  }
  if (reply?.result == null) {
    const code = Number.isInteger(reply?.error?.code) ? reply.error.code : 'missing result';
    throw new RpcUnavailable(method, 'JSON-RPC ' + code);
  }
  return reply.result;
}

class RpcUnavailable extends Error {
  constructor(stage, reason) {
    super(reason);
    this.stage = stage;
  }
}

function observe(endpoint, block) {
  const tag = '0x' + block.toString(16);
  assert.equal(BigInt(rpc(endpoint, 'eth_chainId', [])), 1n);
  const header = rpc(endpoint, 'eth_getBlockByNumber', [tag, false]);
  assert.equal(BigInt(header.number), BigInt(block));
  const pin = {
    number: block, hash: header.hash, parentHash: header.parentHash, timestamp: Number(BigInt(header.timestamp)),
  };
  const code = rpc(endpoint, 'eth_getCode', [token, tag]);
  assert.match(code, /^0x(?:[0-9a-f]{2})+$/i);
  const digest = run('cast', ['keccak', code]);
  assert.equal(digest.status, 0, 'cast keccak failed');
  const call = data => BigInt(rpc(endpoint, 'eth_call', [{ to: token, data }, tag]));
  const observed = {
    decimals: Number(call('0x313ce567')),
    supplyWei: call('0x18160ddd').toString(),
    fundingBalanceWei: call(balanceOfHolder).toString(),
    runtimeBytes: (code.length - 2) / 2,
    runtimeKeccak: digest.stdout.trim(),
  };
  return { pin, observed };
}

function rehearse(out, endpoint, block, expectedHash) {
  const source = publicEndpoints.includes(endpoint) ? endpoint : publicEndpoints[0];
  const transport = publicEndpoints.includes(endpoint) ? 'public' : 'assigned read-only RPC';
  const metadata = { chainId: 1, source, transport };
  let observation;
  try {
    observation = observe(endpoint, block);
  } catch (error) {
    if (!(error instanceof RpcUnavailable)) throw error;
    return {
      ...metadata, status: 'blocked', attemptedBlock: block, pin: null, observed: null,
      pass: 0, fail: 0, skip: 1, stage: error.stage, reason: error.message, tests: {},
    };
  }
  const { pin, observed } = observation;
  if (expectedHash) assert.equal(pin.hash, expectedHash, 'pinned block hash changed');
  assert.equal(observed.runtimeKeccak, runtimeKeccak, 'unexpected IMD bytecode');
  assert.equal(observed.decimals, 18);
  assert.ok(BigInt(observed.fundingBalanceWei) >= 20n * 10n ** 18n, 'pinned holder has insufficient IMD');
  const result = forge(out, 'IMDForkTest', [
    '--fork-url', endpoint, '--fork-block-number', String(block), '--no-storage-caching',
    '--fork-retries', '1', '--rpc-timeout', '20',
  ], {
    ...process.env,
    IMD_PIN_BLOCK: String(block), IMD_PIN_TIMESTAMP: String(pin.timestamp),
    IMD_PIN_PARENT: pin.parentHash, IMD_PIN_RUNTIME: observed.runtimeKeccak, IMD_PIN_SUPPLY: observed.supplyWei,
  });
  if (result.status !== 0) {
    const reason = forkFailure(result);
    if (reason) return {
      ...metadata, status: 'blocked', attemptedBlock: block, ...observation,
      pass: 0, fail: 0, skip: 1, stage: 'Forge RPC', reason, tests: {},
    };
    const failure = result.stdout.replaceAll(endpoint, '[RPC]').match(/"reason":"([^"\n]+)"/)?.[1];
    throw new Error('Fork execution failed (exit ' + result.status + ')' + (failure ? ': ' + failure : ''));
  }
  const tests = measurements(result.stdout, 'IMDForkTest', forkTests);
  assert.equal(rpc(endpoint, 'eth_getBlockByNumber', ['0x' + block.toString(16), false]).hash, pin.hash);
  return { ...metadata, status: 'passed', ...observation, pass: 1, fail: 0, skip: 0, tests };
}

function validate(report, fileHashes) {
  assert.equal(report.schema, 1);
  assert.match(report.startingCommit, /^[a-f0-9]{40}$/);
  assert.ok(Number.isFinite(Date.parse(report.recordedAt)));
  assert.match(report.forge, /^forge Version: /);
  assert.deepEqual(report.sha256, fileHashes);
  assert.deepEqual(report.properties, properties);
  assert.deepEqual(report.limitations, limitations);
  assert.equal(report.fixture.status, 'passed');
  assert.deepEqual([report.fixture.pass, report.fixture.fail, report.fixture.skip], [2, 0, 0]);
  checkGas(report.fixture.tests, fixtureTests);

  const fork = report.fork;
  assert.ok(['passed', 'blocked'].includes(fork.status));
  assert.equal(fork.chainId, 1);
  assert.ok(publicEndpoints.includes(fork.source));
  assert.ok(['public', 'assigned read-only RPC'].includes(fork.transport));
  if (fork.pin) {
    for (const key of ['hash', 'parentHash']) assert.match(fork.pin[key], /^0x[0-9a-f]{64}$/);
    for (const key of ['number', 'timestamp']) assert.ok(Number.isSafeInteger(fork.pin[key]) && fork.pin[key] > 0);
    const live = fork.observed;
    assert.equal(live.decimals, 18);
    assert.equal(live.runtimeKeccak, runtimeKeccak);
    assert.equal(live.runtimeBytes, 22990);
    assert.match(live.supplyWei, /^[1-9][0-9]+$/);
    assert.match(live.fundingBalanceWei, /^[1-9][0-9]+$/);
    assert.ok(BigInt(live.supplyWei) >= BigInt(live.fundingBalanceWei));
    assert.ok(BigInt(live.fundingBalanceWei) >= 20n * 10n ** 18n);
  } else {
    assert.equal(fork.pin, null);
    assert.equal(fork.observed, null);
  }
  if (fork.status === 'passed') {
    assert.ok(fork.pin);
    assert.deepEqual([fork.pass, fork.fail, fork.skip], [1, 0, 0]);
    assert.equal(fork.stage, undefined);
    assert.equal(fork.reason, undefined);
    checkGas(fork.tests, forkTests);
  } else {
    assert.deepEqual([fork.pass, fork.fail, fork.skip], [0, 0, 1]);
    assert.ok(Number.isSafeInteger(fork.attemptedBlock) && fork.attemptedBlock > 0);
    if (fork.pin) assert.equal(fork.attemptedBlock, fork.pin.number);
    assert.match(fork.stage, /^(eth_chainId|eth_getBlockByNumber|eth_getCode|eth_call|Forge RPC)$/);
    assert.match(fork.reason, /^(curl exit |invalid JSON-RPC response|JSON-RPC |historical state unavailable|pinned block unavailable|RPC )/);
    assert.deepEqual(fork.tests, {});
  }
}

const [mode, blockArg] = process.argv.slice(2);
assert.ok(['--offline', '--fork', '--record-fork'].includes(mode));
assert.equal(process.argv.length, mode === '--record-fork' ? 4 : 3);
mkdirSync('test/scratch', { recursive: true });
const out = mkdtempSync('test/scratch/e5-mainnet-');
try {
  const fileHashes = hashes();
  let report = mode === '--record-fork' ? null : json(reportPath);
  if (report) validate(report, fileHashes);
  const result = forge(out, 'IMDFixtureTest');
  assert.equal(result.status, 0, textOutput(result));
  const tests = measurements(result.stdout, 'IMDFixtureTest', fixtureTests);
  checkGas(tests, fixtureTests);
  verifyArtifactParity(out, fileHashes);
  const forgeVersion = run('forge', ['--version']).stdout.split('\n')[0];
  if (report?.forge === forgeVersion) assert.deepEqual(tests, report.fixture.tests, 'recorded fixture gas');
  console.log('Offline fixture: 2 passed, 0 failed, 0 skipped. Candidate bytecode matches committed artifacts.');
  if (mode !== '--offline') {
    const block = report ? (report.fork.pin?.number ?? report.fork.attemptedBlock) : Number(blockArg);
    assert.ok(Number.isSafeInteger(block) && block > 0, 'provide a pinned block number');
    const fork = rehearse(out, process.env.IMD_READ_RPC || report?.fork.source || publicEndpoints[0],
      block, report?.fork.pin?.hash);
    if (mode === '--record-fork') {
      report = {
        schema: 1, startingCommit: run('git', ['rev-parse', 'HEAD']).stdout.trim(),
        recordedAt: new Date().toISOString(), forge: forgeVersion,
        sha256: fileHashes, properties, fixture: { status: 'passed', pass: 2, fail: 0, skip: 0, tests }, fork, limitations,
      };
      validate(report, fileHashes);
      writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    }
    console.log(`Fork rehearsal: ${fork.status} (${fork.pass} passed, ${fork.fail} failed, ${fork.skip} skipped).`);
    if (fork.status === 'blocked') {
      console.log(`${fork.stage}: ${fork.reason} at block ${block}.`);
      process.exitCode = 2;
    } else {
      console.log(`Block ${block} ${fork.pin.hash}.`);
    }
  } else {
    console.log(`Recorded fork: ${report.fork.status} (${report.fork.pass} passed, ${report.fork.fail} failed, ${report.fork.skip} skipped). Offline check did not rerun it.`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
