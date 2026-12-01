#!/usr/bin/env node
// Generate deployment records from a fresh offline Forge build of the two production contracts.
//   node script/build.mjs           regenerate the committed records
//   node script/build.mjs --check   compare the committed records with a fresh build (writes nothing)
//
// Only the import closure of RunVerifier and RunArcade is exported to the build directory, so the
// Standard JSON input submitted to Etherscan contains exactly the sources those two contracts compile
// from. Experimental sources (src/replay/LiveInputs.sol, PhysicsV2.sol) are never part of it and are
// never deployable: the manifest may list exactly RunVerifier then RunArcade.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rel, currentRulesHash, sourceRulesHash, hexKeccak, MAINNET_IMD } from './lib.mjs';
import { keccak256, sha256Hex } from '../backend/protocol/hashing.mjs';

export const PRODUCTION = Object.freeze({
  RunVerifier: 'src/RunVerifier.sol',
  RunArcade: 'src/RunArcade.sol',
});
export const DEPLOY_ORDER = Object.freeze(['RunVerifier', 'RunArcade']);
export const EXPERIMENTAL = Object.freeze(['src/replay/LiveInputs.sol', 'src/replay/PhysicsV2.sol']);

// Constructor ABI (name, type) and deployment argument template, in ABI order.
export const CONSTRUCTOR_ARGS = Object.freeze({
  RunVerifier: [],
  RunArcade: [
    { abiName: 'verifier', type: 'address', value: '$contract:RunVerifier' },
    { abiName: 'owner_', type: 'address', value: '$owner' },
    { abiName: 'token', type: 'address', value: MAINNET_IMD },
  ],
});
// Which constructor parameter each immutable is assigned from (null: computed in the constructor).
export const IMMUTABLE_SOURCES = Object.freeze({
  RunVerifier: {},
  RunArcade: { VERIFIER: 'verifier', owner: 'owner_', IMD: 'token', GENESIS_EPOCH: null },
});

export const RECORD_PATHS = Object.freeze([
  'deployments/compiled/standard-json-input.json',
  ...DEPLOY_ORDER.flatMap((n) => [`deployments/compiled/${n}.json`, `docs/abi/${n}.json`]),
  'deployments/manifest.json',
]);

const json = (value) => JSON.stringify(value, null, 2) + '\n';
const textSha256 = (text) => sha256Hex(Buffer.from(text));
const textKeccak = (text) => keccak256(Buffer.from(text));

/** Relative import closure of the production contracts. `read(path)` returns source text. */
export function sourceClosure(read = (p) => readFileSync(rel(p), 'utf8')) {
  const seen = new Set();
  const visit = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    const text = read(path);
    for (const m of text.matchAll(/^\s*import\s+(?:[^;]*?\s+from\s+)?["']([^"']+)["']\s*;/gm)) {
      const target = m[1];
      if (!target.startsWith('.')) throw new Error(`${path}: non-relative import ${target} (no remappings in production)`);
      visit(posix.normalize(posix.join(posix.dirname(path), target)));
    }
  };
  for (const path of Object.values(PRODUCTION)) visit(path);
  const list = [...seen].sort();
  for (const path of EXPERIMENTAL) if (list.includes(path)) throw new Error(`experimental ${path} reached the production closure`);
  return list;
}

/**
 * Fresh offline Forge build of the production closure with the root foundry.toml.
 * `overrides` replaces source text in the export (used by negative checks; never by the generator CLI).
 */
export function compile({ overrides = {} } = {}) {
  const read = (p) => (p in overrides ? overrides[p] : readFileSync(rel(p), 'utf8'));
  const closure = sourceClosure(read);
  const root = mkdtempSync(join(tmpdir(), 'peperun-forge-'));
  try {
    cpSync(rel('foundry.toml'), join(root, 'foundry.toml'));
    for (const path of closure) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), read(path));
    }
    const build = spawnSync('forge', ['build', '--offline', '--build-info', '--build-info-path', 'build-info'], {
      cwd: root, encoding: 'utf8', maxBuffer: 256 << 20,
    });
    // Without Foundry, compile the same closure directly with solc 0.8.26 and the committed Standard JSON
    // settings. This path reproduces the Forge bytecode byte for byte (checked against the committed records).
    if (build.error?.code === 'ENOENT') return compileWithSolc(closure, read);
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error(`Fresh Forge build failed:\n${build.stdout}${build.stderr}`);
    const dir = join(root, 'build-info');
    const files = readdirSync(dir).filter((path) => path.endsWith('.json'));
    assert.equal(files.length, 1, 'Expected one compilation unit for both contracts');
    const info = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    assert.deepEqual(Object.keys(info.input.sources).sort(), closure, 'Forge input differs from the import closure');
    return info;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function compileWithSolc(closure, read) {
  const { language, settings } = JSON.parse(readFileSync(rel('deployments/compiled/standard-json-input.json'), 'utf8'));
  const input = { language, sources: Object.fromEntries(closure.map((path) => [path, { content: read(path) }])), settings };
  const solc = process.env.SOLC_PATH || 'solc';
  const run = spawnSync(solc, ['--standard-json'], {
    input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 256 << 20, shell: process.platform === 'win32',
    env: { ...process.env, SOLC_VERSION: '0.8.26' },
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`solc failed:\n${run.stderr}`);
  const output = JSON.parse(run.stdout);
  const version = Object.values(output.contracts ?? {}).flatMap((c) => Object.values(c)).map((c) => JSON.parse(c.metadata).compiler.version)[0];
  if (!version?.startsWith('0.8.26+')) throw new Error(`solc 0.8.26 is required, found ${version}`);
  return { input, output };
}

/** Immutable AST id -> { name, contract, param } resolved from the compiler AST (constructor assignments). */
export function immutableMap(output) {
  const out = new Map();
  for (const source of Object.values(output.sources)) {
    for (const contract of source.ast.nodes.filter((node) => node.nodeType === 'ContractDefinition')) {
      const ids = new Map();
      for (const node of contract.nodes.filter((node) => node.mutability === 'immutable')) {
        ids.set(node.id, node.name);
        out.set(String(node.id), { name: node.name, contract: contract.name, param: null });
      }
      const ctor = contract.nodes.find((node) => node.nodeType === 'FunctionDefinition' && node.kind === 'constructor');
      if (!ctor) continue;
      const params = new Map(ctor.parameters.parameters.map((p) => [p.id, p.name]));
      for (const st of ctor.body.statements) {
        const e = st.expression;
        if (st.nodeType !== 'ExpressionStatement' || e?.nodeType !== 'Assignment' || e.operator !== '=') continue;
        const lhs = e.leftHandSide.referencedDeclaration;
        if (!ids.has(lhs)) continue;
        const rhs = e.rightHandSide.referencedDeclaration;
        out.get(String(lhs)).param = e.rightHandSide.nodeType === 'Identifier' && params.has(rhs) ? params.get(rhs) : null;
      }
    }
  }
  return out;
}

export function generate(opts = {}) {
  const { input, output } = compile(opts);
  const errors = (output.errors || []).filter((e) => e.severity === 'error');
  assert.deepEqual(errors, [], 'compiler errors');
  // Forge's build info also stores wrapper fields (base path, allow paths and version).
  // Only these three fields belong in Solidity Standard JSON.
  const standardInput = { language: input.language, sources: input.sources, settings: input.settings };
  const standardPath = 'deployments/compiled/standard-json-input.json';
  const standardText = json(standardInput);
  const standardJsonInputSha256 = textSha256(standardText);
  const sourceHashes = Object.fromEntries(Object.entries(input.sources).map(([path, { content }]) => [
    path, { sha256: textSha256(content), keccak256: textKeccak(content) },
  ]));
  const { optimizer, evmVersion, metadata, viaIR } = input.settings;
  const files = { [standardPath]: standardText };
  const summary = {};

  const { manifestRulesHash, ...rules } = currentRulesHash();
  const verifierRules = (input.sources['src/RunVerifier.sol'].content.match(/bytes32 public constant RULES_HASH = (0x[0-9a-fA-F]{64});/) || [])[1]?.toLowerCase();
  assert.equal(verifierRules, opts.overrides ? verifierRules : sourceRulesHash());
  assert.equal(rules.rulesHash, verifierRules, 'Engine and verifier rules hashes differ');
  assert.equal(rules.rulesHash, manifestRulesHash, 'Rules manifest is stale');

  const immutables = immutableMap(output);
  let solc;
  for (const name of DEPLOY_ORDER) {
    const path = PRODUCTION[name];
    const built = output.contracts[path][name];
    const version = JSON.parse(built.metadata).compiler.version;
    solc ??= version;
    assert.equal(version, solc, 'Contracts were built with different compilers');
    const { abi, evm } = built;
    const ctor = abi.find((entry) => entry.type === 'constructor');
    const inputs = ctor?.inputs ?? [];
    assert.deepEqual(inputs.map((entry) => [entry.name, entry.type]),
      CONSTRUCTOR_ARGS[name].map(({ abiName, type }) => [abiName, type]), `${name} constructor changed`);
    if (ctor) assert.equal(ctor.stateMutability, 'nonpayable');
    const creationBytecode = '0x' + evm.bytecode.object;
    const runtimeBytecode = '0x' + evm.deployedBytecode.object;
    assert.match(creationBytecode, /^0x(?:[a-f0-9]{2})+$/i, `${name} creation bytecode`);
    assert.match(runtimeBytecode, /^0x(?:[a-f0-9]{2})+$/i, `${name} runtime bytecode`);
    const immutableReferences = evm.deployedBytecode.immutableReferences ?? {};
    const immutableReferencesByName = Object.fromEntries(Object.entries(immutableReferences).map(([id, refs]) => {
      const m = immutables.get(id);
      assert(m && m.contract === name, `Missing immutable name for AST id ${id}`);
      return [m.name, refs];
    }));
    const immutableParams = Object.fromEntries(Object.entries(immutableReferences).map(([id]) => [immutables.get(id).name, immutables.get(id).param]));
    assert.deepEqual(immutableParams, IMMUTABLE_SOURCES[name], `${name} constructor/immutable mapping changed`);
    const creationBytecodeKeccak256 = hexKeccak(creationBytecode);
    const runtimeBytecodeKeccak256 = hexKeccak(runtimeBytecode);
    const creationBytes = (creationBytecode.length - 2) / 2;
    const runtimeBytes = (runtimeBytecode.length - 2) / 2;
    assert(runtimeBytes <= 24576, `${name} exceeds the runtime size limit`);
    assert(creationBytes + inputs.length * 32 <= 49152, `${name} exceeds the initcode size limit`);

    files[`deployments/compiled/${name}.json`] = json({
      schema: 'peperun.deployment-artifact/1',
      contractName: name,
      sourceFile: path,
      compiler: { solc, settings: { optimizer, evmVersion, metadata, viaIR } },
      standardJsonInputSha256,
      sourceHashes,
      constructor: { inputs, payable: false },
      abi,
      methodIdentifiers: evm.methodIdentifiers,
      creationBytecode,
      creationBytecodeKeccak256,
      runtimeBytecode,
      runtimeBytecodeKeccak256,
      immutableReferences,
      immutableReferencesByName,
    });
    files[`docs/abi/${name}.json`] = json(abi);
    summary[name] = {
      creationBytecodeKeccak256, runtimeBytecodeKeccak256, creationBytes, runtimeBytes,
      constructor: inputs,
      constructorArguments: CONSTRUCTOR_ARGS[name].map(({ value }) => value),
      immutableOffsets: Object.fromEntries(Object.entries(immutableReferences).map(([id, refs]) => [
        id, refs.map(({ start }) => start),
      ])),
      immutableParameters: immutableParams,
    };
  }

  files['deployments/manifest.json'] = json({
    schema: 'peperun.deployment-manifest/1',
    chainId: 1,
    deploymentAuthority: 'IdentityMD network deployer',
    deployOrder: [...DEPLOY_ORDER],
    experimental: [...EXPERIMENTAL],
    compiler: { solc, build: 'Forge with root foundry.toml (production import closure only)' },
    verification: {
      compilerVersion: `v${solc}`,
      optimizer, evmVersion, viaIR, metadata,
      licence: 'MIT',
      standardJsonInput: standardPath,
      standardJsonInputSha256,
      contracts: Object.fromEntries(DEPLOY_ORDER.map((name) => [name, `${PRODUCTION[name]}:${name}`])),
    },
    rules,
    sources: Object.fromEntries(Object.entries(sourceHashes).map(([path, hashes]) => [path, hashes.sha256])),
    contracts: summary,
  });
  const problems = validate(files);
  if (problems.length) throw new Error(`generated records are inconsistent:\n${problems.join('\n')}`);
  return files;
}

const readCommitted = (path) => (existsSync(rel(path)) ? readFileSync(rel(path), 'utf8') : undefined);

/**
 * Structural consistency of a record set (path -> text), without compiling: exactly two deployable
 * contracts in order, constructor schema and argument template, immutable offset/name/parameter mappings,
 * bytecode hashes, source hashes and the Standard JSON digest. Returns a list of problems.
 */
export function validate(files) {
  const problems = [];
  const check = (ok, msg) => { if (!ok) problems.push(msg); };
  let man, std; const art = {};
  try {
    man = JSON.parse(files['deployments/manifest.json']);
    std = JSON.parse(files['deployments/compiled/standard-json-input.json']);
    for (const n of DEPLOY_ORDER) art[n] = JSON.parse(files[`deployments/compiled/${n}.json`]);
  } catch (e) { return [`unreadable records: ${e.message}`]; }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check(same(man.deployOrder, DEPLOY_ORDER), `deployOrder must be exactly ${DEPLOY_ORDER.join(', ')}; got ${JSON.stringify(man.deployOrder)}`);
  check(same(Object.keys(man.contracts || {}), DEPLOY_ORDER), `manifest.contracts must list exactly ${DEPLOY_ORDER.join(', ')}; got ${JSON.stringify(Object.keys(man.contracts || {}))}`);
  check(same(Object.keys(man.verification?.contracts || {}), DEPLOY_ORDER), 'verification.contracts must list exactly the two deployable contracts');
  for (const p of EXPERIMENTAL) {
    check(!(p in (std.sources || {})), `experimental ${p} is in the Standard JSON input`);
    check(!(p in (man.sources || {})), `experimental ${p} is in manifest.sources`);
  }
  const stdSha = textSha256(files['deployments/compiled/standard-json-input.json']);
  check(man.verification?.standardJsonInputSha256 === stdSha, 'manifest standardJsonInputSha256 does not hash the Standard JSON bytes');
  check(same(Object.keys(man.sources || {}), Object.keys(std.sources || {})), 'manifest.sources differ from Standard JSON sources');
  for (const [p, { content } = {}] of Object.entries(std.sources || {})) check(man.sources?.[p] === textSha256(content ?? ''), `manifest source hash for ${p} does not hash the Standard JSON content`);
  for (const n of DEPLOY_ORDER) {
    const a = art[n]; const m = man.contracts?.[n];
    if (!m) continue;
    check(a.contractName === n && a.sourceFile === PRODUCTION[n], `${n}: artifact identity`);
    check(a.standardJsonInputSha256 === stdSha, `${n}: artifact standardJsonInputSha256 stale`);
    check(hexKeccak(a.creationBytecode) === a.creationBytecodeKeccak256 && m.creationBytecodeKeccak256 === a.creationBytecodeKeccak256, `${n}: creation bytecode hash mismatch`);
    check(hexKeccak(a.runtimeBytecode) === a.runtimeBytecodeKeccak256 && m.runtimeBytecodeKeccak256 === a.runtimeBytecodeKeccak256, `${n}: runtime bytecode hash mismatch`);
    check(m.creationBytes === (a.creationBytecode.length - 2) / 2 && m.runtimeBytes === (a.runtimeBytecode.length - 2) / 2, `${n}: byte sizes`);
    const expect = CONSTRUCTOR_ARGS[n];
    check(same(a.constructor?.inputs?.map((i) => [i.name, i.type]), expect.map((e) => [e.abiName, e.type])), `${n}: constructor inputs must be ${JSON.stringify(expect.map((e) => e.abiName))}`);
    check(same(m.constructor, a.constructor?.inputs), `${n}: manifest constructor differs from artifact`);
    check(same(m.constructorArguments, expect.map((e) => e.value)), `${n}: constructorArguments must be ${JSON.stringify(expect.map((e) => e.value))}`);
    const byId = a.immutableReferences || {}; const byName = a.immutableReferencesByName || {};
    check(same(Object.keys(byName).sort(), Object.keys(IMMUTABLE_SOURCES[n]).sort()), `${n}: immutables must be ${Object.keys(IMMUTABLE_SOURCES[n]).join(', ') || 'none'}`);
    check(same(m.immutableParameters, Object.fromEntries(Object.keys(byName).map((k) => [k, IMMUTABLE_SOURCES[n][k]]))), `${n}: immutable/constructor parameter mapping`);
    const offsets = (refs) => (refs || []).map((r) => r.start);
    check(same(Object.keys(m.immutableOffsets || {}).sort(), Object.keys(byId).sort()), `${n}: immutableOffsets ids`);
    for (const [id, refs] of Object.entries(byId)) {
      check(same(m.immutableOffsets?.[id], offsets(refs)), `${n}: immutableOffsets[${id}] differ from artifact`);
      check(refs.every((r) => r.length === 32 && /^0+$/.test(a.runtimeBytecode.slice(2 + r.start * 2, 2 + r.start * 2 + 64))), `${n}: immutable ${id} region not a zero word`);
    }
    const startsById = new Set(Object.values(byId).map((r) => JSON.stringify(offsets(r))));
    check(Object.values(byName).every((r) => startsById.has(JSON.stringify(offsets(r)))) && Object.keys(byName).length === Object.keys(byId).length, `${n}: immutableReferencesByName does not match immutableReferences`);
  }
  return problems;
}

/** Compare generated records with committed (or supplied) ones. Returns { passed, failures: [{path, kind}] }. */
export function compare(expected, read = readCommitted) {
  const failures = []; let passed = 0;
  for (const [path, contents] of Object.entries(expected)) {
    const actual = read(path);
    if (actual === contents) passed++;
    else failures.push({ path, kind: actual === undefined ? 'MISSING' : 'STALE' });
  }
  return { passed, failures };
}

export function run({ check }) {
  const files = generate();
  if (!check) {
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(rel(path)), { recursive: true });
      writeFileSync(rel(path), contents);
      console.log(`wrote ${path}`);
    }
    return;
  }
  const { passed, failures } = compare(files);
  for (const path of Object.keys(files)) {
    const f = failures.find((x) => x.path === path);
    if (f) console.error(`${f.kind} ${path}`); else console.log(`PASS ${path}`);
  }
  const committed = Object.fromEntries(RECORD_PATHS.map((p) => [p, readCommitted(p)]));
  const problems = validate(committed);
  for (const p of problems) console.error(`INVALID ${p}`);
  if (!problems.length) console.log('PASS committed records: two deployable contracts, constructor and immutable mappings consistent');
  console.log(`${passed + (problems.length ? 0 : 1)} passed, ${failures.length + problems.length} failed`);
  if (failures.length || problems.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ check: process.argv.includes('--check') });
}
