#!/usr/bin/env node
// Target check "prepared-artifacts" (closeout-e4): the prepared deployment artifacts and the browser
// pins are regenerated from the current sources and settings with the vendored, upstream-pinned solc,
// and they reproduce offline. It closes CR-10/SR-11 by evidence; it edits no Solidity, broadcasts nothing,
// and reads no key. Exits non-zero on any failure; a missing compiler or forge is a failure, never a skip.
//   node test/artifact-refresh/check.mjs
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, cpSync, rmSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rel, ROOT, SOLC, SOURCES, SETTINGS, findSolc, vendoredSolc, hexKeccak, fileSha256, SINK, DEV, MAINNET_IMD, PRICES_IMD } from '../../script/lib.mjs';
import { keccak256 } from '../../backend/protocol/hashing.mjs';

let passed = 0; let failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 12).join('\n     ')}`); }
};
const json = (p) => JSON.parse(readFileSync(rel(p), 'utf8'));
const sha = (b) => '0x' + createHash('sha256').update(b).digest('hex');
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
const tail = (r) => ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-8).join('\n');

const A = json('deployments/compiled/RunArcade.json');
const V = json('deployments/compiled/RunVerifier.json');
const STD = json('deployments/compiled/standard-json-input.json');
const MAN = json('deployments/manifest.json');
const { PINNED } = await import(new URL('../../web/js/chain/pinned.mjs', import.meta.url));

// ------------------------------------------------------------ vendored compiler provenance
t('vendored solc: compressed file, licence and upstream identity match the pins', () => {
  const v = SOLC.vendored;
  assert.equal(v.path, 'script/vendor/solc/solc-linux-amd64-v0.8.26+commit.8a97fa7a.br');
  const packed = readFileSync(rel(v.path));
  assert.equal(sha(packed), v.sha256, 'compressed sha256');
  assert.equal(sha(readFileSync(rel(v.licence))), v.licenceSha256, 'licence sha256');
  assert.match(readFileSync(rel(v.licence), 'utf8'), /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
  const raw = brotliDecompressSync(packed);
  assert.equal(raw.length, SOLC.linuxAmd64.bytes, 'size');
  assert.equal(sha(raw), '0xd5f23436f443edb85d8e76906d12f0a86ce0490e7663a9e608efeb7a93f149ef', 'upstream sha256 (list.json)');
  assert.equal(keccak256(raw), '0x9d138fc8bb5c20b4aaaa3a868d16eb897584ce8536a5c3a466d718e47ccbafb7', 'upstream keccak256 (list.json)');
  assert.equal(SOLC.linuxAmd64.sha256, sha(raw)); assert.equal(SOLC.linuxAmd64.keccak256, keccak256(raw));
  const readme = readFileSync(rel('script/vendor/solc/README.md'), 'utf8');
  for (const h of [v.sha256, v.licenceSha256, SOLC.linuxAmd64.sha256, SOLC.linuxAmd64.keccak256]) assert.ok(readme.includes(h.slice(2)), `vendor README lacks ${h}`);
  for (const f of readdirSync(rel('script/vendor'), { recursive: true })) assert.ok(!String(f).split(path.sep).includes('.git'), 'nested .git under script/vendor');
});
t('no git submodule or gitlink is tracked', () => {
  const r = run('git', ['ls-files', '-s']);
  if (r.status !== 0) { console.log('     (git unavailable here: submodule scan relies on the vendor tree scan above)'); return; }
  assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('160000')).length, 0);
  assert.ok(!r.stdout.split('\n').some((l) => l.endsWith('\t.gitmodules')), '.gitmodules tracked');
});

let solc = null;
t('pinned solc resolves offline to the vendored copy, version and sha256 exact', () => {
  assert.equal(process.platform === 'linux' && process.arch === 'x64', true, 'this check reproduces on linux x64 (the vendored upstream binary); elsewhere set SOLC and run script/check.mjs');
  solc = vendoredSolc();
  assert.ok(solc, 'vendored solc unavailable');
  const found = findSolc({ download: false });
  assert.equal(found.source, 'vendored'); assert.equal(found.path, solc.path);
  const r = run(solc.path, ['--version']);
  assert.equal(r.status, 0); assert.ok(r.stdout.includes(SOLC.longVersion), r.stdout);
  assert.equal(sha(readFileSync(solc.path)), SOLC.linuxAmd64.sha256);
});

// ------------------------------------------------------------ regeneration scripts
t('node script/build.mjs --check: committed artifacts + manifest equal a fresh vendored-solc build', () => {
  const r = run(process.execPath, [rel('script/build.mjs'), '--check']);
  assert.equal(r.status, 0, tail(r));
});
t('node web/js/chain/build-pinned.mjs --check: browser pins equal the artifacts', () => {
  const r = run(process.execPath, [rel('web/js/chain/build-pinned.mjs'), '--check']);
  assert.equal(r.status, 0, tail(r));
});
t('node script/check.mjs passes with fresh-compile and forge comparison actually run', () => {
  const r = run(process.execPath, [rel('script/check.mjs')]);
  assert.equal(r.status, 0, tail(r));
  assert.ok(!/NOT RUN fresh-compile|NOT RUN forge/.test(r.stdout), 'a compiler/forge comparison was skipped:\n' + r.stdout.split('\n').filter((l) => /NOT RUN/.test(l)).join('\n'));
  for (const name of ['committed artifacts byte-identical to a fresh build', 'forge build (root foundry.toml) bytecode equals artifacts', 'artifacts were built from the current sources, settings and rules (offline)']) {
    assert.ok(r.stdout.includes(`ok   ${name}`), `missing passing line: ${name}`);
  }
});
t('node web/js/chain/check.mjs (chain client checks) passes', () => {
  const r = run(process.execPath, [rel('web/js/chain/check.mjs')]);
  assert.equal(r.status, 0, tail(r));
});

// ------------------------------------------------------------ independent recompile of the committed standard JSON
let fresh = null;
t('committed standard-json-input recompiles to the committed creation/runtime code (verifier identity)', () => {
  assert.ok(solc, 'no compiler');
  assert.deepEqual(Object.keys(STD.sources), [...SOURCES]);
  for (const s of SOURCES) assert.equal(STD.sources[s].content, readFileSync(rel(s), 'utf8'), `${s} content`);
  assert.deepEqual(STD.settings, JSON.parse(JSON.stringify(SETTINGS)));
  const input = { ...STD, settings: { ...STD.settings, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences', 'evm.methodIdentifiers'], '': ['ast'] } } } };
  const r = spawnSync(solc.path, ['--standard-json'], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 256 << 20 });
  assert.equal(r.status, 0, r.stderr);
  fresh = JSON.parse(r.stdout);
  assert.deepEqual((fresh.errors || []).filter((e) => e.severity === 'error'), []);
  for (const [art, file] of [[V, 'src/RunVerifier.sol'], [A, 'src/RunArcade.sol']]) {
    const c = fresh.contracts[file][art.contractName];
    assert.equal('0x' + c.evm.bytecode.object, art.creationBytecode, `${art.contractName} creation`);
    assert.equal('0x' + c.evm.deployedBytecode.object, art.runtimeBytecode, `${art.contractName} runtime`);
    assert.deepEqual(c.abi, art.abi, `${art.contractName} abi`);
    assert.deepEqual(c.evm.methodIdentifiers, art.methodIdentifiers, `${art.contractName} selectors`);
    assert.deepEqual(c.evm.deployedBytecode.immutableReferences || {}, art.immutableReferences, `${art.contractName} immutableReferences`);
    assert.equal(art.standardJsonInputSha256, sha(Buffer.from(JSON.stringify({ language: 'Solidity', sources: STD.sources, settings: SETTINGS }))));
    assert.equal(art.compiler.solc, SOLC.longVersion); assert.equal(art.compiler.solcBinarySha256, SOLC.linuxAmd64.sha256);
  }
});
t('immutable offsets: names resolved from the compiler AST equal the browser pins', () => {
  assert.ok(fresh, 'no fresh compile');
  const names = {};
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.nodeType === 'VariableDeclaration' && n.mutability === 'immutable') names[n.id] = n.name;
    for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v);
  };
  walk(fresh.sources['src/RunArcade.sol'].ast);
  const fromAst = {};
  for (const [id, refs] of Object.entries(A.immutableReferences)) {
    assert.ok(names[id], `immutable id ${id} has no AST declaration`);
    fromAst[names[id]] = refs.map((x) => { assert.equal(x.length, 32); return x.start; });
  }
  assert.deepEqual(PINNED.RunArcade.immutables, fromAst);
  assert.deepEqual(Object.keys(V.immutableReferences || {}), []);
  for (const [id, refs] of Object.entries(A.immutableReferences)) assert.deepEqual(MAN.contracts.RunArcade.immutableOffsets[id], refs.map((x) => x.start));
});

// ------------------------------------------------------------ fresh Forge build in an isolated export
t('fresh forge build of an export (src + root foundry.toml) equals the artifacts', () => {
  assert.ok(solc, 'no compiler');
  const v = run('forge', ['--version']);
  assert.equal(v.status, 0, 'forge unavailable: the Forge comparison cannot be skipped');
  const dir = mkdtempSync(path.join(tmpdir(), 'peperun-forge-'));
  try {
    cpSync(rel('foundry.toml'), path.join(dir, 'foundry.toml'));
    cpSync(rel('src'), path.join(dir, 'src'), { recursive: true });
    const r = run('forge', ['build', '--offline', '--use', solc.path, '--root', dir, '--contracts', 'src', '--out', path.join(dir, 'out'), '--cache-path', path.join(dir, 'cache')], { cwd: dir });
    assert.equal(r.status, 0, tail(r));
    for (const art of [V, A]) {
      const f = JSON.parse(readFileSync(path.join(dir, 'out', `${art.contractName}.sol`, `${art.contractName}.json`), 'utf8'));
      assert.equal(f.bytecode.object, art.creationBytecode, `${art.contractName} creation (forge)`);
      assert.equal(f.deployedBytecode.object, art.runtimeBytecode, `${art.contractName} runtime (forge)`);
      const canon = (x) => (Array.isArray(x) ? `[${x.map(canon).join(',')}]` : x && typeof x === 'object' ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canon(x[k])}`).join(',')}}` : JSON.stringify(x));
      const norm = (abi) => abi.map(canon).sort();
      assert.deepEqual(norm(f.abi), norm(art.abi), `${art.contractName} abi (forge, order-insensitive)`);
    }
    console.log(`     ${v.stdout.split('\n')[0]}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------ manifest, constructor and pins identity
t('manifest: hashes, sizes, constructor schema and verifier settings match the artifacts', () => {
  for (const s of SOURCES) assert.equal(MAN.sources[s], fileSha256(s));
  for (const art of [V, A]) {
    const m = MAN.contracts[art.contractName];
    assert.equal(m.creationBytecodeKeccak256, hexKeccak(art.creationBytecode)); assert.equal(m.runtimeBytecodeKeccak256, hexKeccak(art.runtimeBytecode));
    assert.equal(m.creationBytes, (art.creationBytecode.length - 2) / 2); assert.equal(m.runtimeBytes, (art.runtimeBytecode.length - 2) / 2);
    assert.ok(m.runtimeBytes <= 24576 && m.creationBytes <= 49152, 'EIP-170/3860');
    assert.deepEqual(m.constructor, art.constructor.inputs);
    assert.equal(art.constructor.payable, false);
  }
  assert.deepEqual(A.constructor.inputs.map((i) => `${i.name}:${i.type}`), ['verifier:address', 'admissionAuthority:address', 'scoreAuthority:address', 'replayVerifier:address', 'token:address']);
  assert.deepEqual(V.constructor.inputs, []);
  assert.deepEqual(MAN.deployOrder, ['RunVerifier', 'RunArcade']);
  const vf = MAN.verification;
  assert.equal(vf.compilerVersion, `v${SOLC.longVersion}`); assert.deepEqual(vf.optimizer, { enabled: true, runs: 200 });
  assert.equal(vf.evmVersion, 'cancun'); assert.equal(vf.viaIR, false); assert.equal(vf.standardJsonInputSha256, A.standardJsonInputSha256);
  assert.equal(MAN.compiler.vendored.sha256, SOLC.vendored.sha256); assert.equal(MAN.compiler.solcBinaryKeccak256, SOLC.linuxAmd64.keccak256);
});
t('browser pins carry the current source, bytecode, selector and rules identity', () => {
  assert.equal(PINNED.chainId, 1); assert.equal(PINNED.compiler, SOLC.longVersion);
  assert.equal(PINNED.standardJsonInputSha256, A.standardJsonInputSha256);
  assert.deepEqual(PINNED.sources, MAN.sources);
  assert.equal(PINNED.rulesHash, MAN.rules.rulesHash);
  for (const art of [V, A]) {
    assert.equal(PINNED[art.contractName].runtimeBytecodeKeccak256, art.runtimeBytecodeKeccak256);
    assert.equal(PINNED[art.contractName].runtimeBytes, (art.runtimeBytecode.length - 2) / 2);
    assert.deepEqual(PINNED[art.contractName].methodIdentifiers, art.methodIdentifiers);
  }
  assert.ok(MAN.sources['src/RunArcade.sol'].startsWith('0xb345572c'), 'pins follow the audited RunArcade b345572c (CR-10)');
});

// ------------------------------------------------------------ economics and chain descriptors untouched
t('economics constants present in the compiled source; no admin surface in the ABI', () => {
  const src = readFileSync(rel('src/RunArcade.sol'), 'utf8');
  for (const a of [SINK, DEV, MAINNET_IMD]) assert.ok(src.includes(a), `src lacks ${a}`);
  assert.deepEqual(PRICES_IMD, { entry: 1, skin: 5, royal: 10 });
  for (const art of [A, V]) for (const f of art.abi.filter((x) => x.type === 'function')) assert.ok(!/owner|withdraw|upgrade|pause|setPrice|setFee|rescue|sweep|grant|mint/i.test(f.name), `suspicious ${f.name}`);
});
t('chain descriptors keep operators/addresses unset, Sepolia unverified, no broadcast', () => {
  for (const id of [1, 11155111]) {
    const c = json(`deployments/chain-${id}.json`);
    assert.equal(c.chainId, id); assert.equal(c.broadcastByDefault, false);
    assert.equal(c.rpcEndpoint, null); assert.equal(c.deployer, null);
    for (const k of ['admissionAuthority', 'scoreAuthority', 'replayVerifier']) { assert.equal(c.roles[k], null); assert.equal(c.operators[k], null); }
    for (const k of Object.keys(c.requires)) assert.equal(c.requires[k], null, `${id} requires.${k}`);
    assert.equal(c.deployed.RunVerifier, null); assert.equal(c.deployed.RunArcade, null);
    assert.equal(c.token.address, id === 1 ? MAINNET_IMD : null);
  }
  const ev = json('deployments/evidence/sepolia-rehearsal.json');
  assert.equal(ev.status, 'not-run');
  assert.ok(Object.values(ev.transactions || {}).every((x) => x === null), 'Sepolia evidence must stay empty');
  if (existsSync(rel('broadcast'))) assert.ok(!statSync(rel('broadcast')).isDirectory() || readdirSync(rel('broadcast')).length === 0, 'broadcast/ present');
});

// ------------------------------------------------------------ evidence document
t('docs/deployment.md records the exact tested hashes and reproduction commands', () => {
  const doc = readFileSync(rel('docs/deployment.md'), 'utf8');
  const need = [
    SOLC.longVersion, SOLC.linuxAmd64.sha256, SOLC.linuxAmd64.keccak256, SOLC.vendored.sha256, A.standardJsonInputSha256,
    ...SOURCES.map((s) => MAN.sources[s]),
    ...[V, A].flatMap((a) => [a.creationBytecodeKeccak256, a.runtimeBytecodeKeccak256]),
    MAN.rules.rulesHash, sha(readFileSync(rel('web/js/chain/pinned.mjs'))),
    'node script/build.mjs --check', 'node web/js/chain/build-pinned.mjs --check', 'node script/check.mjs', 'node web/js/chain/check.mjs', 'node test/artifact-refresh/check.mjs',
    'CR-10', 'SR-11',
  ];
  for (const s of need) assert.ok(doc.includes(s), `docs/deployment.md lacks ${s}`);
  assert.ok(/not deployed/i.test(doc));
});

console.log(`\n${passed} passed, ${failed} failed. Network: not used (vendored compiler). Live Sepolia/mainnet: NOT RUN (no deployment exists; none is claimed).`);
process.exit(failed ? 1 : 0);
