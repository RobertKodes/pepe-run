#!/usr/bin/env node
// Target check "artifact-parity" (e5-final-recovery): the committed deployment records for the two
// production contracts, RunVerifier() then RunArcade(verifier, owner_, IMD), equal a fresh offline Forge
// build with the root foundry.toml, and the browser pins equal those records. Negative cases prove the
// comparison rejects an edited source, stale bytecode, a wrong constructor or immutable mapping and a third
// deployable contract. Fixture evidence only: it edits no Solidity on disk, broadcasts nothing, reads no
// key and uses no network. A missing forge is a failure, never a skip.
//   node test/artifact-refresh/check.mjs
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, cpSync, rmSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rel, ROOT, hexKeccak, fileSha256, SINK, DEV, MAINNET_IMD, PRICES_IMD } from '../../script/lib.mjs';
import { compile, generate, validate, compare, sourceClosure, RECORD_PATHS, DEPLOY_ORDER, EXPERIMENTAL } from '../../script/build.mjs';

let passed = 0; let failed = 0;
const t = (name, fn) => {
  const t0 = Date.now();
  try { fn(); passed++; console.log(`ok   ${name} (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.stack || e.message).split('\n').slice(0, 12).join('\n     ')}`); }
};
const text = (p) => readFileSync(rel(p), 'utf8');
const json = (p) => JSON.parse(text(p));
const sha = (b) => '0x' + createHash('sha256').update(b).digest('hex');
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
const tail = (r) => ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-8).join('\n');
const clone = (x) => JSON.parse(JSON.stringify(x));
const out = (x) => JSON.stringify(x, null, 2) + '\n';

const committed = Object.fromEntries(RECORD_PATHS.map((p) => [p, text(p)]));
const A = json('deployments/compiled/RunArcade.json');
const V = json('deployments/compiled/RunVerifier.json');
const STD = json('deployments/compiled/standard-json-input.json');
const MAN = json('deployments/manifest.json');
const { PINNED } = await import(new URL('../../web/js/chain/pinned.mjs', import.meta.url));
const ARCADE_SRC = text('src/RunArcade.sol');

// Record set with JSON edits applied; returns path -> text.
const mutate = (edits) => {
  const files = { ...committed };
  for (const [p, fn] of Object.entries(edits)) { const v = JSON.parse(files[p]); fn(v); files[p] = out(v); }
  return files;
};
// Run build-pinned --check against a record set in an isolated copy of web/js/chain.
const pinnedCheck = (files) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'peperun-pins-'));
  try {
    cpSync(rel('web/js/chain'), path.join(dir, 'web/js/chain'), { recursive: true });
    for (const [p, c] of Object.entries(files)) { mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); writeFileSync(path.join(dir, p), c); }
    return spawnSync(process.execPath, [path.join(dir, 'web/js/chain/build-pinned.mjs'), '--check'], { cwd: dir, encoding: 'utf8' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

// ------------------------------------------------------------ toolchain and repository hygiene
let forgeVersion = '';
t('forge is available (the fresh comparison cannot be skipped); compiler equals the foundry.toml pin', () => {
  const v = run('forge', ['--version']);
  assert.equal(v.status, 0, 'forge unavailable');
  forgeVersion = v.stdout.split('\n')[0];
  const pin = text('foundry.toml').match(/^solc\s*=\s*"([^"]+)"/m)[1];
  assert.ok(A.compiler.solc.startsWith(`${pin}+commit.`), `artifact compiler ${A.compiler.solc} vs foundry.toml solc ${pin}`);
  assert.equal(V.compiler.solc, A.compiler.solc);
  assert.equal(MAN.verification.compilerVersion, `v${A.compiler.solc}`);
  console.log(`     ${forgeVersion}; solc ${A.compiler.solc}`);
});
t('no git submodule, gitlink or nested .git is tracked', () => {
  const r = run('git', ['ls-files', '-s']);
  assert.equal(r.status, 0, 'git unavailable');
  assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('160000')).length, 0, 'gitlink tracked');
  assert.ok(!r.stdout.split('\n').some((l) => l.endsWith('\t.gitmodules')), '.gitmodules tracked');
  for (const d of ['script', 'deployments', 'docs/abi', 'web/js/chain', 'test/artifact-refresh']) {
    for (const f of readdirSync(rel(d), { recursive: true })) assert.ok(!String(f).split(path.sep).includes('.git'), `nested .git under ${d}`);
  }
});

// ------------------------------------------------------------ regeneration scripts (as shipped)
t('node script/check-artifacts.mjs: committed records equal a fresh Forge build', () => {
  const r = run(process.execPath, [rel('script/check-artifacts.mjs')]);
  assert.equal(r.status, 0, tail(r));
  for (const p of RECORD_PATHS) assert.ok(r.stdout.includes(`PASS ${p}`), `no PASS line for ${p}`);
});
t('node web/js/chain/build-pinned.mjs --check: browser pins equal the artifacts', () => {
  const r = run(process.execPath, [rel('web/js/chain/build-pinned.mjs'), '--check']);
  assert.equal(r.status, 0, tail(r));
});

// ------------------------------------------------------------ fresh compile, in-process
let fresh = null; let freshFiles = null;
t('fresh compile of the production import closure: all six records byte-identical', () => {
  fresh = compile();
  freshFiles = generate();
  assert.deepEqual(Object.keys(freshFiles).sort(), [...RECORD_PATHS].sort());
  const { passed: p, failures } = compare(freshFiles);
  assert.deepEqual(failures, []); assert.equal(p, RECORD_PATHS.length);
  assert.deepEqual(validate(committed), []);
});
t('Standard JSON: closure sources only, content equals disk, settings equal the fresh Forge input', () => {
  assert.deepEqual(Object.keys(STD).sort(), ['language', 'settings', 'sources']);
  assert.deepEqual(Object.keys(STD.sources).sort(), ['src/RunArcade.sol', 'src/RunVerifier.sol', 'src/arcade/IArcadeToken.sol']);
  assert.deepEqual(Object.keys(STD.sources).sort(), sourceClosure());
  for (const [p, { content }] of Object.entries(STD.sources)) assert.equal(content, text(p), `${p} content`);
  assert.deepEqual(STD.settings, fresh.input.settings);
  const s = STD.settings;
  assert.deepEqual(s.optimizer, { enabled: true, runs: 200 }); assert.equal(s.evmVersion, 'cancun'); assert.equal(s.viaIR, false);
  assert.deepEqual(s.metadata, { useLiteralContent: false, bytecodeHash: 'none', appendCBOR: false });
  assert.deepEqual(s.remappings ?? [], []);
  assert.equal(MAN.verification.standardJsonInputSha256, sha(Buffer.from(committed['deployments/compiled/standard-json-input.json'])));
  for (const a of [A, V]) assert.equal(a.standardJsonInputSha256, MAN.verification.standardJsonInputSha256);
});
t('committed Standard JSON sources rebuilt alone reproduce the committed creation/runtime bytecode and ABI', () => {
  const info = compile({ overrides: Object.fromEntries(Object.entries(STD.sources).map(([p, { content }]) => [p, content])) });
  for (const [art, file] of [[V, 'src/RunVerifier.sol'], [A, 'src/RunArcade.sol']]) {
    const c = info.output.contracts[file][art.contractName];
    assert.equal('0x' + c.evm.bytecode.object, art.creationBytecode, `${art.contractName} creation`);
    assert.equal('0x' + c.evm.deployedBytecode.object, art.runtimeBytecode, `${art.contractName} runtime`);
    assert.deepEqual(c.abi, art.abi); assert.deepEqual(c.evm.methodIdentifiers, art.methodIdentifiers);
    assert.deepEqual(c.evm.deployedBytecode.immutableReferences || {}, art.immutableReferences);
  }
  assert.deepEqual(json('docs/abi/RunArcade.json'), A.abi); assert.deepEqual(json('docs/abi/RunVerifier.json'), V.abi);
});
t('whole-tree forge build (root foundry.toml, LiveInputs included) yields the same two bytecodes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'peperun-tree-'));
  try {
    cpSync(rel('foundry.toml'), path.join(dir, 'foundry.toml'));
    cpSync(rel('src'), path.join(dir, 'src'), { recursive: true });
    const r = run('forge', ['build', '--offline'], { cwd: dir });
    assert.equal(r.status, 0, tail(r));
    for (const art of [V, A]) {
      const f = JSON.parse(readFileSync(path.join(dir, 'out', `${art.contractName}.sol`, `${art.contractName}.json`), 'utf8'));
      assert.equal(f.bytecode.object, art.creationBytecode, `${art.contractName} creation (whole tree)`);
      assert.equal(f.deployedBytecode.object, art.runtimeBytecode, `${art.contractName} runtime (whole tree)`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------ constructor and immutables from the AST
t('constructor RunArcade(verifier, owner_, token) and immutable assignments resolved independently from the AST', () => {
  assert.ok(fresh, 'no fresh compile');
  const unit = fresh.output.sources['src/RunArcade.sol'].ast;
  const contract = unit.nodes.find((n) => n.nodeType === 'ContractDefinition' && n.name === 'RunArcade');
  const decl = Object.fromEntries(contract.nodes.filter((n) => n.mutability === 'immutable').map((n) => [n.id, n.name]));
  const ctor = contract.nodes.find((n) => n.kind === 'constructor');
  const params = ctor.parameters.parameters.map((p) => [p.id, p.name, p.typeDescriptions.typeString]);
  assert.deepEqual(params.map(([, n, ty]) => `${n}:${ty}`), ['verifier:contract RunVerifier', 'owner_:address', 'token:contract IArcadeToken']);
  const assigned = {};
  for (const st of ctor.body.statements) {
    const e = st.expression;
    if (e?.nodeType === 'Assignment' && decl[e.leftHandSide.referencedDeclaration]) {
      const p = params.find(([id]) => id === e.rightHandSide.referencedDeclaration);
      assigned[decl[e.leftHandSide.referencedDeclaration]] = p ? p[1] : `computed:${e.rightHandSide.nodeType}`;
    }
  }
  assert.deepEqual(assigned, { VERIFIER: 'verifier', owner: 'owner_', IMD: 'token', GENESIS_EPOCH: 'computed:FunctionCall' });
  const byName = {};
  for (const [id, refs] of Object.entries(A.immutableReferences)) {
    assert.ok(decl[id], `immutable id ${id} has no RunArcade declaration`);
    byName[decl[id]] = refs.map((x) => { assert.equal(x.length, 32); return x.start; });
    assert.deepEqual(MAN.contracts.RunArcade.immutableOffsets[id], byName[decl[id]]);
  }
  assert.deepEqual(PINNED.RunArcade.immutables, byName);
  assert.deepEqual(Object.fromEntries(Object.entries(A.immutableReferencesByName).map(([n, r]) => [n, r.map((x) => x.start)])), byName);
  assert.deepEqual(MAN.contracts.RunArcade.immutableParameters, { VERIFIER: 'verifier', owner: 'owner_', IMD: 'token', GENESIS_EPOCH: null });
  assert.deepEqual(V.immutableReferences, {}); assert.deepEqual(V.constructor.inputs, []);
  assert.deepEqual(MAN.contracts.RunArcade.constructorArguments, ['$contract:RunVerifier', '$owner', MAINNET_IMD]);
  assert.deepEqual(MAN.contracts.RunVerifier.constructorArguments, []);
});

// ------------------------------------------------------------ manifest scope: exactly two deployable contracts
t('manifest: exactly RunVerifier then RunArcade deployable; LiveInputs experimental and outside deployOrder', () => {
  assert.deepEqual(MAN.deployOrder, ['RunVerifier', 'RunArcade']); assert.deepEqual(DEPLOY_ORDER, MAN.deployOrder);
  assert.deepEqual(Object.keys(MAN.contracts), MAN.deployOrder);
  assert.deepEqual(MAN.verification.contracts, { RunVerifier: 'src/RunVerifier.sol:RunVerifier', RunArcade: 'src/RunArcade.sol:RunArcade' });
  assert.ok(MAN.experimental.includes('src/replay/LiveInputs.sol')); assert.deepEqual(MAN.experimental, [...EXPERIMENTAL]);
  assert.ok(existsSync(rel('src/replay/LiveInputs.sol')), 'LiveInputs source kept');
  assert.ok(!JSON.stringify(MAN.deployOrder).includes('LiveInputs'));
  for (const p of EXPERIMENTAL) { assert.ok(!(p in MAN.sources)); assert.ok(!(p in STD.sources)); }
  for (const p of Object.keys(MAN.sources)) assert.equal(MAN.sources[p], fileSha256(p), `${p} hash`);
  for (const a of [A, V]) for (const [p, h] of Object.entries(a.sourceHashes)) assert.equal(h.sha256, fileSha256(p));
  for (const a of [V, A]) {
    const m = MAN.contracts[a.contractName];
    assert.equal(m.creationBytecodeKeccak256, hexKeccak(a.creationBytecode)); assert.equal(m.runtimeBytecodeKeccak256, hexKeccak(a.runtimeBytecode));
    assert.ok(m.runtimeBytes <= 24576 && m.creationBytes + 96 <= 49152, 'EIP-170/3860');
  }
  assert.equal(MAN.rules.rulesVersion, 'peperun-physics/2');
});
t('browser pins carry the current source, bytecode, selector and rules identity', () => {
  assert.equal(PINNED.chainId, 1); assert.equal(PINNED.compiler, A.compiler.solc);
  assert.equal(PINNED.standardJsonInputSha256, MAN.verification.standardJsonInputSha256);
  assert.deepEqual(PINNED.sources, MAN.sources); assert.equal(PINNED.rulesHash, MAN.rules.rulesHash);
  for (const a of [V, A]) {
    assert.equal(PINNED[a.contractName].runtimeBytecodeKeccak256, a.runtimeBytecodeKeccak256);
    assert.equal(PINNED[a.contractName].runtimeBytes, (a.runtimeBytecode.length - 2) / 2);
    assert.deepEqual(PINNED[a.contractName].methodIdentifiers, a.methodIdentifiers);
  }
});

// ------------------------------------------------------------ owner restrictions, economics, production nulls
t('owner powers are only configureRoles (once) and setPurchasesPaused; economics fixed in source', () => {
  const mutating = A.abi.filter((x) => x.type === 'function' && !['view', 'pure'].includes(x.stateMutability)).map((x) => x.name).sort();
  assert.deepEqual(mutating, ['_deliverExact', 'absorbDonations', 'claim', 'configureRoles', 'purchase', 'setPurchasesPaused', 'settle', 'submitScore']);
  for (const a of [A, V]) for (const f of a.abi.filter((x) => x.type === 'function')) assert.ok(!/withdraw|upgrade|setPrice|setFee|setDev|rescue|sweep|grant|mint|setWinner|setOwner|transferOwnership/i.test(f.name), `admin surface ${f.name}`);
  const guarded = [...ARCADE_SRC.matchAll(/function\s+(\w+)\([^)]*\)[^{;]*\bonlyOwner\b/g)].map((m) => m[1]).sort();
  assert.deepEqual(guarded, ['configureRoles', 'setPurchasesPaused']);
  assert.match(ARCADE_SRC, /if \(rolesConfigured\) revert RolesAlreadyConfigured\(\);/);
  assert.match(ARCADE_SRC, /function _deliverExact\(address winner, uint256 amount\) external \{\s*if \(msg\.sender != address\(this\)\)/);
  for (const a of [SINK, DEV, MAINNET_IMD]) assert.ok(ARCADE_SRC.includes(a), `src lacks ${a}`);
  assert.deepEqual(PRICES_IMD, { entry: 1, skin: 5, royal: 10 });
  for (const re of [/ACTION_ENTRY\) return UNIT;/, /ACTION_SKIN\) return 5 \* UNIT;/, /ACTION_ROYAL\) return 10 \* UNIT;/, /jackpot = price \/ 2;/, /sunk = price \/ 4;/, /developer = price \/ 4;/, /SKU_PERMANENT_LAST = 20;/]) assert.match(ARCADE_SRC, re);
});
t('chain descriptors keep owner/operators/addresses unset and no broadcast; paid admission closed', () => {
  for (const id of [1, 11155111]) {
    const c = json(`deployments/chain-${id}.json`);
    assert.equal(c.chainId, id); assert.equal(c.broadcastByDefault, false);
    assert.equal(c.rpcEndpoint, null); assert.equal(c.deployer, null); assert.equal(c.owner ?? null, null);
    for (const k of ['admissionAuthority', 'scoreAuthority', 'replayVerifier']) { assert.equal(c.roles[k], null); assert.equal(c.operators[k], null); }
    for (const k of Object.keys(c.requires)) assert.equal(c.requires[k], null, `${id} requires.${k}`);
    assert.deepEqual(c.deployed, { RunVerifier: null, RunArcade: null });
    assert.equal(c.token.address, id === 1 ? MAINNET_IMD : null);
  }
  const ev = json('deployments/evidence/sepolia-rehearsal.json');
  assert.equal(ev.status, 'not-run'); assert.ok(Object.values(ev.transactions || {}).every((x) => x === null));
  if (existsSync(rel('broadcast'))) assert.ok(!statSync(rel('broadcast')).isDirectory() || readdirSync(rel('broadcast')).length === 0, 'broadcast/ present');
});

// ------------------------------------------------------------ negative checks: the comparison must reject
t('NEG edited source (comment only): source hashes, Standard JSON and manifest go stale', () => {
  const files = generate({ overrides: { 'src/RunArcade.sol': ARCADE_SRC + '\n// edited\n' } });
  const stale = compare(files).failures.map((f) => f.path).sort();
  assert.deepEqual(stale, ['deployments/compiled/RunArcade.json', 'deployments/compiled/RunVerifier.json', 'deployments/compiled/standard-json-input.json', 'deployments/manifest.json']);
  assert.notEqual(JSON.parse(files['deployments/manifest.json']).sources['src/RunArcade.sol'], MAN.sources['src/RunArcade.sol']);
});
t('NEG edited source (code): creation bytecode changes and the records go stale', () => {
  const edited = ARCADE_SRC.replace('GENESIS_EPOCH = epochOf(block.timestamp);', 'GENESIS_EPOCH = epochOf(block.timestamp) + 1;');
  assert.notEqual(edited, ARCADE_SRC, 'edit anchor missing');
  const files = generate({ overrides: { 'src/RunArcade.sol': edited } });
  const m = JSON.parse(files['deployments/manifest.json']);
  assert.notEqual(m.contracts.RunArcade.creationBytecodeKeccak256, MAN.contracts.RunArcade.creationBytecodeKeccak256);
  assert.ok(compare(files).failures.some((f) => f.path === 'deployments/compiled/RunArcade.json'));
});
t('NEG stale bytecode: a flipped runtime byte is rejected by validate, the fresh compare and build-pinned', () => {
  const flip = (hex, at) => hex.slice(0, at) + (hex[at] === 'f' ? '0' : 'f') + hex.slice(at + 1);
  const at = 2 + 2 * 40; // byte 40, before the first immutable slot
  assert.ok(Object.values(A.immutableReferences).flat().every((r) => r.start > 41));
  const files = mutate({ 'deployments/compiled/RunArcade.json': (a) => { a.runtimeBytecode = flip(a.runtimeBytecode, at); } });
  assert.ok(validate(files).some((p) => /runtime bytecode hash mismatch/.test(p)), validate(files).join('\n'));
  assert.ok(compare(freshFiles, (p) => files[p]).failures.some((f) => f.path === 'deployments/compiled/RunArcade.json'));
  assert.notEqual(pinnedCheck(files).status, 0);
  // Self-consistent stale record (hashes recomputed everywhere) passes validate but not the fresh compile.
  const consistent = mutate({
    'deployments/compiled/RunArcade.json': (a) => { a.runtimeBytecode = flip(a.runtimeBytecode, at); a.runtimeBytecodeKeccak256 = hexKeccak(a.runtimeBytecode); },
    'deployments/manifest.json': (m) => { m.contracts.RunArcade.runtimeBytecodeKeccak256 = hexKeccak(flip(A.runtimeBytecode, at)); },
  });
  assert.deepEqual(validate(consistent), []);
  assert.ok(compare(freshFiles, (p) => consistent[p]).failures.length >= 2);
  const r = pinnedCheck(consistent); assert.notEqual(r.status, 0, 'pins must not match a stale runtime');
});
t('NEG wrong constructor mapping: reordered/renamed inputs and swapped arguments are rejected', () => {
  const swapped = mutate({ 'deployments/manifest.json': (m) => { const c = m.contracts.RunArcade.constructorArguments; [c[1], c[2]] = [c[2], c[1]]; } });
  assert.ok(validate(swapped).some((p) => /constructorArguments/.test(p)));
  const fiveArg = mutate({
    'deployments/compiled/RunArcade.json': (a) => { a.constructor.inputs = ['verifier', 'admissionAuthority', 'scoreAuthority', 'replayVerifier', 'token'].map((name) => ({ name, type: 'address', internalType: 'address' })); },
    'deployments/manifest.json': (m) => { m.contracts.RunArcade.constructor = JSON.parse(committed['deployments/compiled/RunArcade.json']).constructor.inputs; },
  });
  assert.ok(validate(fiveArg).some((p) => /constructor inputs/.test(p)));
  const reordered = ARCADE_SRC.replace('constructor(RunVerifier verifier, address owner_, IArcadeToken token)', 'constructor(address owner_, RunVerifier verifier, IArcadeToken token)');
  assert.notEqual(reordered, ARCADE_SRC);
  assert.throws(() => generate({ overrides: { 'src/RunArcade.sol': reordered } }), /constructor changed/);
  const misassigned = ARCADE_SRC.replace('owner = owner_;', 'owner = address(token);');
  assert.notEqual(misassigned, ARCADE_SRC);
  assert.throws(() => generate({ overrides: { 'src/RunArcade.sol': misassigned } }), /immutable mapping changed|InvalidOwner|constructor/);
});
t('NEG wrong immutable mapping: swapped names or offsets are rejected', () => {
  const names = mutate({ 'deployments/compiled/RunArcade.json': (a) => { const r = a.immutableReferencesByName; [r.IMD, r.VERIFIER] = [r.VERIFIER, r.IMD]; } });
  assert.ok(compare(freshFiles, (p) => names[p]).failures.some((f) => f.path === 'deployments/compiled/RunArcade.json'));
  assert.notEqual(pinnedCheck(names).status, 0, 'pins must not accept swapped immutable names');
  const offsets = mutate({ 'deployments/manifest.json': (m) => { const o = m.contracts.RunArcade.immutableOffsets; const k = Object.keys(o)[0]; o[k] = [...o[k].slice(1), o[k][0] + 1]; } });
  assert.ok(validate(offsets).some((p) => /immutableOffsets/.test(p)));
  assert.notEqual(pinnedCheck(offsets).status, 0);
  const params = mutate({ 'deployments/manifest.json': (m) => { m.contracts.RunArcade.immutableParameters.IMD = 'verifier'; } });
  assert.ok(validate(params).some((p) => /parameter mapping/.test(p)));
});
t('NEG third manifest deployment: LiveInputs in deployOrder/contracts or the Standard JSON is rejected', () => {
  const third = mutate({ 'deployments/manifest.json': (m) => {
    m.deployOrder.push('LiveInputs');
    m.contracts.LiveInputs = { ...clone(m.contracts.RunVerifier), constructorArguments: ['$contract:RunArcade'] };
    m.verification.contracts.LiveInputs = 'src/replay/LiveInputs.sol:LiveInputs';
  } });
  const problems = validate(third);
  for (const re of [/deployOrder must be exactly/, /manifest.contracts must list exactly/, /verification.contracts/]) assert.ok(problems.some((p) => re.test(p)), `missing ${re}`);
  assert.ok(compare(freshFiles, (p) => third[p]).failures.some((f) => f.path === 'deployments/manifest.json'));
  const order = mutate({ 'deployments/manifest.json': (m) => { m.deployOrder.reverse(); } });
  assert.ok(validate(order).some((p) => /deployOrder/.test(p)));
  const std = mutate({ 'deployments/compiled/standard-json-input.json': (s) => { s.sources['src/replay/LiveInputs.sol'] = { content: text('src/replay/LiveInputs.sol') }; } });
  assert.ok(validate(std).some((p) => /experimental/.test(p)));
});

// ------------------------------------------------------------ evidence document
t('docs/deployment.md records the exact tested hashes and current reproduction commands', () => {
  const doc = text('docs/deployment.md');
  const need = [
    A.compiler.solc, MAN.verification.standardJsonInputSha256,
    ...Object.values(MAN.sources),
    ...[V, A].flatMap((a) => [a.creationBytecodeKeccak256, a.runtimeBytecodeKeccak256]),
    MAN.rules.rulesHash, sha(readFileSync(rel('web/js/chain/pinned.mjs'))),
    'node script/build.mjs --check', 'node script/check-artifacts.mjs', 'node web/js/chain/build-pinned.mjs --check', 'node test/artifact-refresh/check.mjs',
    'LiveInputs', 'CR-10', 'SR-11',
  ];
  for (const s of need) assert.ok(doc.includes(s), `docs/deployment.md lacks ${s}`);
  assert.ok(/not deployed/i.test(doc));
  assert.ok(!/vendored solc|script\/vendor\/solc/i.test(doc), 'doc must not describe the retired vendored compiler as current');
});

console.log(`\n${passed} passed, ${failed} failed, 0 skipped. Evidence: fixture (local offline Forge build). Fork: NOT RUN. Live Sepolia/mainnet: NOT RUN (no deployment exists; none is claimed).`);
process.exit(failed ? 1 : 0);
