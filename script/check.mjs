#!/usr/bin/env node
// Deployment-preparation check: schema, guards, encoding, rules hash, and artifact == build.
// Exits non-zero on any failure. Things it cannot run are printed as NOT RUN, never as passes.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rel, findSolc, assertSettingsMatchFoundry, fileSha256, fileKeccak, hexKeccak, SOURCES, SETTINGS, encodeConstructorArgs, toChecksum, isChecksummed, createAddress, currentRulesHash, sourceRulesHash, MAINNET_IMD, SINK, DEV, SOLC } from './lib.mjs';
import { loadConfig, validateConfig, validateEvidence, ROLE_KEYS, REHEARSAL_STEPS } from './config.mjs';
import { maskImmutables, initcode, arcadeArgs, commands } from './deploy.mjs';
import { verifyRehearsal, PURCHASE, SCORE, SETTLE } from './receipts.mjs';
import { OUTPUTS } from './build.mjs';
import { sha256Hex } from '../backend/protocol/hashing.mjs';

let failed = 0; let passed = 0;
const t = (name, fn) => { try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`); } };
const has = (cmd) => spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0;
const json = (p) => JSON.parse(readFileSync(rel(p), 'utf8'));
const rnd = () => toChecksum('0x' + randomBytes(20).toString('hex')); // in-memory test values only, never written

// ---------------------------------------------------------------- committed configuration
for (const id of [1, 11155111]) {
  t(`chain-${id}.json schema valid, nothing invented`, () => {
    const cfg = loadConfig(id); const v = validateConfig(cfg);
    assert.deepEqual(v.errors, []);
    assert.equal(v.ready, false, 'must not be ready without requester inputs');
    assert.equal(cfg.broadcastByDefault, false);
    for (const k of ROLE_KEYS) { assert.equal(cfg.roles[k], null); assert.equal(cfg.operators[k], null); }
    assert.equal(cfg.rpcEndpoint, null); assert.equal(cfg.deployer, null);
    assert.equal(cfg.deployed.RunVerifier, null); assert.equal(cfg.deployed.RunArcade, null);
    if (id === 1) assert.equal(cfg.token.address, MAINNET_IMD); else assert.equal(cfg.token.address, null);
  });
}
t('mainnet IMD in config equals constant in src/RunArcade.sol', () => {
  const m = readFileSync(rel('src/RunArcade.sol'), 'utf8').match(/MAINNET_IMD = (0x[0-9a-fA-F]{40})/);
  assert.equal(m[1], MAINNET_IMD); assert.ok(isChecksummed(MAINNET_IMD));
});
t('sepolia evidence template is empty and not-run', () => {
  const ev = json('deployments/evidence/sepolia-rehearsal.json'); const e = validateEvidence(ev);
  assert.deepEqual(e.errors, []); assert.equal(e.complete, false); assert.equal(ev.status, 'not-run');
  assert.deepEqual(e.missing.length, REHEARSAL_STEPS.length);
});

// ---------------------------------------------------------------- guards
const full = (id) => {
  const roles = Object.fromEntries(ROLE_KEYS.map((k) => [k, rnd()]));
  return {
    schema: 'peperun.deployment-config/1', chainId: id, network: id === 1 ? 'mainnet' : 'sepolia', broadcastByDefault: false,
    rpcEndpoint: 'https://rpc.example.org', deployer: rnd(),
    token: id === 1 ? { address: MAINNET_IMD } : { address: rnd(), designatedBy: 'requester message ref' },
    roles, operators: { admissionAuthority: 'Operator A', scoreAuthority: 'Operator B', replayVerifier: 'Operator C' },
    requires: { securityAudit: 'r', infrastructure: 'r', legalEligibility: 'r', ipRights: 'r', ...(id === 1 ? { sepoliaRehearsal: 'r' } : {}) },
    deployed: { RunVerifier: null, RunArcade: null },
  };
};
const rejects = (name, mutate, pattern, id = 11155111) => t(`guard rejects ${name}`, () => {
  const c = full(id); mutate(c); const v = validateConfig(c);
  assert.equal(v.ready, false); assert.ok(v.errors.some((e) => pattern.test(e)), `errors: ${JSON.stringify(v.errors)}`);
});
t('guard accepts a complete config with distinct independent roles', () => { for (const id of [1, 11155111]) { const v = validateConfig(full(id)); assert.deepEqual(v.errors, []); assert.ok(v.ready); } });
rejects('shared admission/score key', (c) => { c.roles.scoreAuthority = c.roles.admissionAuthority; }, /distinct/);
rejects('shared score/replay key', (c) => { c.roles.replayVerifier = c.roles.scoreAuthority; }, /distinct/);
rejects('same operator for two roles', (c) => { c.operators.replayVerifier = ' operator b '; }, /independently operated/);
rejects('deployer acting as signer', (c) => { c.deployer = c.roles.replayVerifier; }, /must not deploy/);
rejects('zero address role', (c) => { c.roles.admissionAuthority = '0x' + '0'.repeat(40); }, /zero address/);
rejects('sink as role', (c) => { c.roles.scoreAuthority = SINK; }, /sink|placeholder/);
rejects('developer wallet as role', (c) => { c.roles.scoreAuthority = DEV; }, /developer/);
rejects('anvil test key', (c) => { c.roles.replayVerifier = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'; }, /test key/);
rejects('vm.addr(1) test key', (c) => { c.deployer = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf'; }, /test key/);
rejects('repeated-digit placeholder', (c) => { c.roles.replayVerifier = '0x' + '1'.repeat(40); }, /placeholder/);
rejects('non-checksummed address', (c) => { c.roles.replayVerifier = c.roles.replayVerifier.toLowerCase(); }, /checksum/);
rejects('mainnet non-IMD token', (c) => { c.token.address = rnd(); }, /pinned IMD/, 1);
rejects('Sepolia using mainnet IMD address', (c) => { c.token.address = MAINNET_IMD; }, /mainnet IMD/);
rejects('broadcast by default', (c) => { c.broadcastByDefault = true; }, /broadcastByDefault/);
rejects('credential in RPC URL', (c) => { c.rpcEndpoint = 'https://x.example/v3/0123456789abcdef0123456789abcdef'; }, /credential/);
rejects('unknown keys', (c) => { c.privateKey = '0x1'; }, /unknown key privateKey/);
t('guard reports missing Sepolia rehearsal and token designation', () => {
  const c = full(1); c.requires.sepoliaRehearsal = null; assert.ok(validateConfig(c).missing.some((m) => /sepoliaRehearsal/.test(m)));
  const s = full(11155111); s.token.designatedBy = null; assert.ok(validateConfig(s).missing.some((m) => /designatedBy/.test(m)));
});
t('evidence guard rejects fork evidence and malformed hashes', () => {
  const tx = Object.fromEntries(REHEARSAL_STEPS.map((s) => [s, '0x' + randomBytes(32).toString('hex')]));
  assert.ok(validateEvidence({ schema: 'peperun.rehearsal-evidence/1', chainId: 11155111, fromFork: false, transactions: tx }).complete);
  assert.ok(!validateEvidence({ schema: 'peperun.rehearsal-evidence/1', chainId: 11155111, fromFork: true, transactions: tx }).complete);
  assert.ok(!validateEvidence({ schema: 'peperun.rehearsal-evidence/1', chainId: 11155111, fromFork: false, transactions: { ...tx, submitScore: '0x12' } }).complete);
});
t('Sepolia evidence rejects duplicate transaction hashes and wrong chain', () => {
  const transactions = Object.fromEntries(REHEARSAL_STEPS.map((step) => [step, '0x' + '12'.repeat(32)]));
  const e = validateEvidence({ schema: 'peperun.rehearsal-evidence/1', chainId: 1, fromFork: false, transactions });
  assert.ok(e.errors.some((error) => error.includes('duplicate hash')));
  assert.ok(e.errors.includes('chainId must be 11155111'));
});
t('deployment signing commands are valid Bash with guarded initcode', () => {
  const lines = commands(full(11155111));
  const shell = spawnSync('bash', ['-n'], { input: lines.join('\n'), encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  const sends = lines.filter((line) => line.includes('cast send'));
  assert.equal(sends.length, 2);
  assert.ok(sends.every((line) => line.includes('&& cast send') && line.endsWith('--create "$INITCODE"')));
});
t('deploy plan is blocked (exit 3) on both chains and never broadcasts', () => {
  for (const id of [11155111, 1]) {
    const r = spawnSync(process.execPath, [rel('script/deploy.mjs'), 'plan', '--chain', String(id)], { encoding: 'utf8' });
    assert.equal(r.status, 3, r.stderr); const o = JSON.parse(r.stdout);
    assert.equal(o.status, 'blocked'); assert.equal(o.broadcast, false);
    if (id === 1) assert.ok(o.blockers.some((b) => /Sepolia rehearsal/.test(b)));
  }
  const src = readFileSync(rel('script/deploy.mjs'), 'utf8') + readFileSync(rel('script/rehearse.mjs'), 'utf8');
  assert.ok(!/['"]--broadcast['"]|['"]--private-key['"]/.test(src), 'scripts must not broadcast or take keys');
});
t('rehearsals report explicit skipped status without inputs', () => {
  const env = { ...process.env }; delete env.IMD_FORK_RPC; delete env.RPC_URL;
  for (const m of ['fork', 'sepolia']) {
    const r = spawnSync(process.execPath, [rel('script/rehearse.mjs'), m], { encoding: 'utf8', env });
    const o = JSON.parse(r.stdout); assert.equal(o.status, 'skipped'); assert.equal(o.liveNetworkClaim, false); assert.equal(r.status, 0);
  }
});

// ---------------------------------------------------------------- encoding
t('EIP-55 checksum vectors', () => {
  assert.equal(toChecksum('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'), '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed');
  assert.equal(toChecksum(DEV.toLowerCase()), DEV); assert.equal(toChecksum(SINK.toLowerCase()), SINK);
});
t('CREATE address vector', () => assert.equal(createAddress('0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0', 0), '0xcd234A471b72ba2F1Ccf0A70FCABA648a5eeCD8d'));
t('constructor encoding: 5 static address words in declared order', () => {
  const a = [rnd(), rnd(), rnd(), rnd(), MAINNET_IMD]; const enc = encodeConstructorArgs(a);
  assert.equal(enc.length, 2 + 5 * 64);
  a.forEach((x, i) => assert.equal(enc.slice(2 + i * 64, 2 + (i + 1) * 64), '0'.repeat(24) + x.slice(2).toLowerCase()));
  if (has('cast')) {
    const r = spawnSync('cast', ['abi-encode', 'constructor(address,address,address,address,address)', ...a], { encoding: 'utf8' });
    assert.equal(r.stdout.trim(), enc);
  } else console.log('     (cast cross-check NOT RUN: cast unavailable)');
});
t('RunArcade initcode = creation bytecode ++ args; masking hides only immutables', () => {
  const c = full(11155111); const v = rnd(); const code = initcode('RunArcade', c, v);
  const A = json('deployments/compiled/RunArcade.json');
  assert.equal(code, A.creationBytecode + arcadeArgs(c, v).slice(2));
  assert.equal(initcode('RunVerifier', c), json('deployments/compiled/RunVerifier.json').creationBytecode);
  const refs = A.immutableReferences; const n = Object.values(refs).flat().length; assert.ok(n >= 8, `immutable refs ${n}`);
  const b = Buffer.from(A.runtimeBytecode.slice(2), 'hex'); const { start } = Object.values(refs)[0][0]; b[start] ^= 0xff;
  assert.equal(maskImmutables('0x' + b.toString('hex'), refs), maskImmutables(A.runtimeBytecode, refs));
  b[0] ^= 0xff; assert.notEqual(maskImmutables('0x' + b.toString('hex'), refs), maskImmutables(A.runtimeBytecode, refs));
});

t('rehearsal rejects successful creation receipts for different bytecode', () => {
  const cfg = full(11155111);
  const verifier = rnd();
  const hash = '0x' + 'ab'.repeat(32);
  const evidence = { contracts: { RunVerifier: verifier, RunArcade: rnd() }, transactions: { deployRunVerifier: hash } };
  const tx = { hash, from: cfg.deployer, to: null, input: '0x00' };
  const receipt = { status: '0x1', transactionHash: hash, to: null, contractAddress: verifier };
  assert.throws(() => verifyRehearsal(cfg, evidence, { deployRunVerifier: { tx, receipt } }, 100n), /RunVerifier/);
});
t('rehearsal wallet signatures match the compiled ABI', () => {
  const { abi } = json('deployments/compiled/RunArcade.json');
  const type = (item) => item.type === 'tuple' ? '(' + item.components.map(type).join(',') + ')' : item.type;
  for (const signature of [PURCHASE, SCORE, SETTLE]) {
    const name = signature.split('(')[0];
    const fn = abi.find((item) => item.type === 'function' && item.name === name);
    assert.equal(signature, `${name}(${fn.inputs.map(type).join(',')})`);
  }
});

// ---------------------------------------------------------------- rules hash + artifacts
t('rules hash recomputed from engine sources = RunVerifier.RULES_HASH = manifest', () => {
  const r = currentRulesHash(); assert.equal(r.rulesHash, sourceRulesHash()); assert.equal(r.rulesHash, r.manifestRulesHash);
  assert.equal(json('deployments/manifest.json').rules.rulesHash, r.rulesHash);
});
t('artifact ABI: constructor schema, no owner/withdraw/upgrade surface', () => {
  const A = json('deployments/compiled/RunArcade.json'); const V = json('deployments/compiled/RunVerifier.json');
  assert.deepEqual(A.constructor.inputs.map((i) => `${i.name}:${i.type}`), ['verifier:address', 'admissionAuthority:address', 'scoreAuthority:address', 'replayVerifier:address', 'token:address']);
  assert.deepEqual(V.constructor.inputs, []);
  for (const art of [A, V]) for (const f of art.abi.filter((x) => x.type === 'function')) assert.ok(!/owner|withdraw|upgrade|pause|setPrice|setFee|rescue|sweep|transferOwnership/i.test(f.name), `suspicious ${f.name}`);
  assert.ok(A.abi.some((f) => f.name === 'settle') && A.abi.some((f) => f.name === 'purchase'));
  for (const art of [A, V]) assert.equal(art.compiler.solc, SOLC.longVersion);
});
// Offline consistency: always runs, needs no compiler. Fails if any source, setting or recorded hash
// drifted from what the committed artifacts were built from.
t('artifacts were built from the current sources, settings and rules (offline)', () => {
  const A = json('deployments/compiled/RunArcade.json'); const V = json('deployments/compiled/RunVerifier.json');
  const input = json('deployments/compiled/standard-json-input.json'); const man = json('deployments/manifest.json');
  assertSettingsMatchFoundry();
  assert.deepEqual(Object.keys(input.sources), [...SOURCES]);
  for (const s of SOURCES) {
    assert.equal(input.sources[s].content, readFileSync(rel(s), 'utf8'), `standard-json-input ${s} is stale`);
    assert.equal(man.sources[s], fileSha256(s), `manifest sha256 of ${s} is stale`);
    for (const art of [A, V]) assert.deepEqual(art.sourceHashes[s], { sha256: fileSha256(s), keccak256: fileKeccak(s) }, `${art.contractName} source hash of ${s} is stale`);
  }
  assert.deepEqual(input.settings, JSON.parse(JSON.stringify(SETTINGS)));
  const inputSha = sha256Hex(Buffer.from(JSON.stringify({ language: 'Solidity', sources: Object.fromEntries(SOURCES.map((s) => [s, { content: readFileSync(rel(s), 'utf8') }])), settings: SETTINGS })));
  for (const art of [A, V]) {
    assert.equal(art.standardJsonInputSha256, inputSha, `${art.contractName} standardJsonInputSha256`);
    assert.equal(art.creationBytecodeKeccak256, hexKeccak(art.creationBytecode)); assert.equal(art.runtimeBytecodeKeccak256, hexKeccak(art.runtimeBytecode));
    assert.equal(man.contracts[art.contractName].creationBytecodeKeccak256, art.creationBytecodeKeccak256);
    assert.equal(man.contracts[art.contractName].runtimeBytecodeKeccak256, art.runtimeBytecodeKeccak256);
    assert.ok((art.runtimeBytecode.length - 2) / 2 <= 24576, 'EIP-170');
  }
  const r = currentRulesHash();
  assert.deepEqual({ rulesVersion: man.rules.rulesVersion, rulesHash: man.rules.rulesHash, engineSha256: man.rules.engineSha256, dependencies: man.rules.dependencies }, { rulesVersion: r.rulesVersion, rulesHash: r.rulesHash, engineSha256: r.engineSha256, dependencies: r.dependencies });
  assert.deepEqual(man.deployOrder, ['RunVerifier', 'RunArcade']);
});
let solc = null; let solcError = null;
try { solc = findSolc(); } catch (e) { solcError = e.message; }
if (solcError) { failed++; console.log(`FAIL pinned solc: ${solcError}`); }
else if (!solc) console.log(`NOT RUN fresh-compile comparison: solc ${SOLC.longVersion} not found (checked $SOLC, .cache/solc, ~/.svm, PATH) and download from binaries.soliditylang.org failed. Offline consistency above still ran; run with SOLC=/path/to/solc-${SOLC.version} or network to compare bytecode.`);
else {
  t(`solc binary sha256 pinned (${solc.path})`, () => { if (solc.path.includes('.cache/solc')) assert.equal(solc.sha256, SOLC.linuxAmd64.sha256); });
  t('committed artifacts byte-identical to a fresh build', () => {
    const r = spawnSync(process.execPath, [rel('script/build.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    for (const p of OUTPUTS) assert.ok(existsSync(rel(p)));
  });
  if (!has('forge')) console.log('NOT RUN forge cross-build (forge unavailable)');
  else {
    const r = spawnSync('forge', ['build', '--offline', '--use', solc.path, '--skip', 'test', '--skip', 'script'], { cwd: rel('.'), encoding: 'utf8' });
    if (r.status !== 0) console.log(`NOT RUN forge cross-build: forge build exited ${r.status} on this machine (${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ')}); the solc comparison above is authoritative`);
    else t('forge build (root foundry.toml) bytecode equals artifacts', () => {
      for (const n of ['RunVerifier', 'RunArcade']) {
        const f = json(`out/${n}.sol/${n}.json`); const a = json(`deployments/compiled/${n}.json`);
        assert.equal(f.bytecode.object, a.creationBytecode, `${n} creation`); assert.equal(f.deployedBytecode.object, a.runtimeBytecode, `${n} runtime`);
      }
    });
  }
}

// ---------------------------------------------------------------- docs
t('docs/deployment.md lists every absent input', () => {
  const doc = readFileSync(rel('docs/deployment.md'), 'utf8');
  for (const id of [1, 11155111]) for (const m of validateConfig(loadConfig(id)).missing) { const key = m.split(' ')[0]; assert.ok(doc.includes(key), `docs missing ${key}`); }
  for (const s of REHEARSAL_STEPS) assert.ok(doc.includes(s), `docs missing step ${s}`);
  assert.ok(/not deployed/i.test(doc) && /fork/i.test(doc));
});

console.log(`\n${passed} passed, ${failed} failed. Live Sepolia/mainnet: NOT RUN (no deployment exists; none is claimed).`);
process.exit(failed ? 1 : 0);
