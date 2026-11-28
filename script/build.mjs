#!/usr/bin/env node
// Generate deployment records from a fresh offline Forge build. Use --check to compare.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rel, currentRulesHash, sourceRulesHash, fileSha256, fileKeccak, hexKeccak, MAINNET_IMD } from './lib.mjs';
import { sha256Hex } from '../backend/protocol/hashing.mjs';

const contracts = {
  RunVerifier: 'src/RunVerifier.sol',
  RunArcade: 'src/RunArcade.sol',
};

const constructorArgs = {
  RunVerifier: [],
  RunArcade: [
    { abiName: 'verifier', value: '$contract:RunVerifier' },
    { abiName: 'owner_', value: '$owner' },
    { abiName: 'token', value: MAINNET_IMD },
  ],
};

const json = (value) => JSON.stringify(value, null, 2) + '\n';

function compile() {
  // Compile the production tree alone so test sources and caches cannot affect the input or AST ids.
  const root = mkdtempSync(join(tmpdir(), 'peperun-forge-'));
  try {
    for (const path of ['foundry.toml', 'src']) {
      cpSync(rel(path), join(root, path), { recursive: true });
    }
    const build = spawnSync('forge', ['build', '--offline', '--build-info', '--build-info-path', 'build-info'], {
      cwd: root,
      encoding: 'utf8',
    });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error(`Fresh Forge build failed:\n${build.stdout}${build.stderr}`);
    const dir = join(root, 'build-info');
    const files = readdirSync(dir).filter((path) => path.endsWith('.json'));
    assert.equal(files.length, 1, 'Expected one compilation unit for both contracts');
    return JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function generate() {
  const { input, output } = compile();
  // Forge's build info also stores wrapper fields (base path, allow paths and version).
  // Only these three fields belong in Solidity Standard JSON.
  const standardInput = { language: input.language, sources: input.sources, settings: input.settings };
  const standardPath = 'deployments/compiled/standard-json-input.json';
  const standardText = json(standardInput);
  const standardJsonInputSha256 = sha256Hex(Buffer.from(standardText));
  const sourceHashes = Object.fromEntries(Object.keys(input.sources).map((path) => [
    path, { sha256: fileSha256(path), keccak256: fileKeccak(path) },
  ]));
  const { optimizer, evmVersion, metadata, viaIR } = input.settings;
  const files = { [standardPath]: standardText };
  const summary = {};

  const { manifestRulesHash, ...rules } = currentRulesHash();
  assert.equal(rules.rulesHash, sourceRulesHash(), 'Engine and verifier rules hashes differ');
  assert.equal(rules.rulesHash, manifestRulesHash, 'Rules manifest is stale');

  const immutableNames = new Map();
  for (const source of Object.values(output.sources)) {
    for (const contract of source.ast.nodes.filter((node) => node.nodeType === 'ContractDefinition')) {
      for (const node of contract.nodes.filter((node) => node.mutability === 'immutable')) {
        immutableNames.set(String(node.id), node.name);
      }
    }
  }

  let solc;
  for (const [name, path] of Object.entries(contracts)) {
    const built = output.contracts[path][name];
    const version = JSON.parse(built.metadata).compiler.version;
    solc ??= version;
    assert.equal(version, solc, 'Contracts were built with different compilers');
    const { abi, evm } = built;
    const ctor = abi.find((entry) => entry.type === 'constructor');
    const inputs = ctor?.inputs ?? [];
    assert.deepEqual(inputs.map((entry) => [entry.name, entry.type]),
      constructorArgs[name].map(({ abiName }) => [abiName, 'address']), `${name} constructor changed`);
    if (ctor) assert.equal(ctor.stateMutability, 'nonpayable');
    const creationBytecode = '0x' + evm.bytecode.object;
    const runtimeBytecode = '0x' + evm.deployedBytecode.object;
    assert.match(creationBytecode, /^0x(?:[a-f0-9]{2})+$/i, `${name} creation bytecode`);
    assert.match(runtimeBytecode, /^0x(?:[a-f0-9]{2})+$/i, `${name} runtime bytecode`);
    const immutableReferences = evm.deployedBytecode.immutableReferences ?? {};
    const immutableReferencesByName = Object.fromEntries(Object.entries(immutableReferences).map(([id, refs]) => {
      assert(immutableNames.has(id), `Missing immutable name for AST id ${id}`);
      return [immutableNames.get(id), refs];
    }));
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
      constructorArguments: constructorArgs[name].map(({ value }) => value),
      immutableOffsets: Object.fromEntries(Object.entries(immutableReferences).map(([id, refs]) => [
        id, refs.map(({ start }) => start),
      ])),
    };
  }

  files['deployments/manifest.json'] = json({
    schema: 'peperun.deployment-manifest/1',
    chainId: 1,
    deploymentAuthority: 'IdentityMD network deployer',
    deployOrder: Object.keys(contracts),
    compiler: { solc, build: 'Forge with root foundry.toml' },
    verification: {
      compilerVersion: `v${solc}`,
      optimizer, evmVersion, viaIR, metadata,
      licence: 'MIT',
      standardJsonInput: standardPath,
      standardJsonInputSha256,
      contracts: Object.fromEntries(Object.entries(contracts).map(([name, path]) => [name, `${path}:${name}`])),
    },
    rules,
    sources: Object.fromEntries(Object.entries(sourceHashes).map(([path, hashes]) => [path, hashes.sha256])),
    contracts: summary,
  });
  return files;
}

export function run({ check }) {
  let failed = 0;
  const files = Object.entries(generate());
  for (const [path, contents] of files) {
    if (check) {
      let actual;
      try {
        actual = readFileSync(rel(path), 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (actual === contents) {
        console.log(`PASS ${path}`);
      } else {
        console.error(`${actual === undefined ? 'MISSING' : 'STALE'} ${path}`);
        failed++;
      }
    } else {
      mkdirSync(dirname(rel(path)), { recursive: true });
      writeFileSync(rel(path), contents);
      console.log(`wrote ${path}`);
    }
  }
  if (check) console.log(`${files.length - failed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ check: process.argv.includes('--check') });
}
