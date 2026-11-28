// Regenerates web/js/chain/pinned.mjs from the landed, reproducible compile artifacts in deployments/.
// Usage (repository root): node web/js/chain/build-pinned.mjs [--check]
// The browser cannot read deployments/ directly, so the values it needs are pinned into a static module.
// check.mjs re-runs this in --check mode and fails if pinned.mjs drifts from the artifacts.
//
// Every mapping is derived from compiler data (deployment-artifact/1 format landed in episode 3):
//  - immutable names/offsets from `immutableReferencesByName`, cross-checked against the AST-id keyed
//    `immutableReferences` and the manifest's `immutableOffsets`;
//  - getter output types, event topics and error selectors from the compiled ABI;
//  - storage-backed state (roles, rolesConfigured, purchasesPaused) and compile-time constants are named here
//    but their types come from the ABI, so a later ABI (e.g. a verified-score revision) regenerates cleanly
//    and a removed/renamed getter fails the build instead of silently dropping a runtime check.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { keccak256, keccakText, selector } from './abi.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const read = p => JSON.parse(readFileSync(join(root, p), 'utf8'));
const arcade = read('deployments/compiled/RunArcade.json');
const verifier = read('deployments/compiled/RunVerifier.json');
const manifest = read('deployments/manifest.json');
const die = m => { throw new Error(`build-pinned: ${m}`); };

for (const a of [arcade, verifier]) {
  if (a.schema !== 'peperun.deployment-artifact/1') die(`${a.contractName}: unexpected artifact schema ${a.schema}`);
  if (keccak256(a.runtimeBytecode) !== a.runtimeBytecodeKeccak256) die(`${a.contractName}: runtimeBytecodeKeccak256 does not hash runtimeBytecode`);
  const m = manifest.contracts?.[a.contractName];
  if (!m || m.runtimeBytecodeKeccak256 !== a.runtimeBytecodeKeccak256 || m.runtimeBytes !== (a.runtimeBytecode.length - 2) / 2) die(`${a.contractName}: manifest disagrees with artifact`);
  if (a.standardJsonInputSha256 !== manifest.verification.standardJsonInputSha256) die(`${a.contractName}: standard-json input hash differs from manifest`);
  for (const [sig, id] of Object.entries(a.methodIdentifiers)) if (selector(sig) !== '0x' + id) die(`${a.contractName}: selector ${sig}`);
}

// ---------------------------------------------------------------- immutables (names from compiler data)
function immutablesOf(a) {
  const byId = a.immutableReferences ?? {}, byName = a.immutableReferencesByName ?? {};
  const ids = Object.keys(byId), names = Object.keys(byName);
  if (ids.length !== names.length) die(`${a.contractName}: immutableReferences/immutableReferencesByName count differ`);
  const startsOf = refs => refs.map(r => { if (r.length !== 32) die(`${a.contractName}: immutable length ${r.length}`); return r.start; });
  const idKey = s => JSON.stringify(s);
  const idByStarts = new Map(ids.map(id => [idKey(startsOf(byId[id])), id]));
  const offsets = manifest.contracts[a.contractName].immutableOffsets ?? {};
  if (Object.keys(offsets).length !== ids.length) die(`${a.contractName}: manifest immutableOffsets count differs`);
  const out = {}, runtime = a.runtimeBytecode.slice(2);
  for (const name of names) {
    const starts = startsOf(byName[name]);
    const id = idByStarts.get(idKey(starts));
    if (id === undefined) die(`${a.contractName}: immutable ${name} has no AST-id reference with the same offsets`);
    if (JSON.stringify(offsets[id]) !== JSON.stringify(starts)) die(`${a.contractName}: manifest offsets for ${name} (#${id}) differ`);
    for (const s of starts) if (!/^0+$/.test(runtime.slice(s * 2, s * 2 + 64))) die(`${a.contractName}: immutable ${name} region at ${s} is not zero in the artifact`);
    out[name] = starts;
  }
  return out;
}

// Output type of a zero-argument view getter, from the ABI. Missing getter => build fails.
function getterType(a, name) {
  const f = a.abi.find(x => x.type === 'function' && x.name === name && x.inputs.length === 0 && ['view', 'pure'].includes(x.stateMutability));
  if (!f || f.outputs.length !== 1) die(`${a.contractName}: no single-output view getter ${name}()`);
  return f.outputs[0].type;
}
const canonical = p => p.type.startsWith('tuple') ? `(${p.components.map(canonical).join(',')})${p.type.slice(5)}` : p.type;
const sigOf = x => `${x.name}(${x.inputs.map(canonical).join(',')})`;
function eventsOf(a) {
  const out = {};
  for (const e of a.abi.filter(x => x.type === 'event')) {
    if (out[e.name]) die(`${a.contractName}: overloaded event ${e.name}`);
    out[e.name] = { signature: sigOf(e), topic0: keccakText(sigOf(e)), indexed: e.inputs.map(i => !!i.indexed), inputs: e.inputs.map(i => [i.name, canonical(i)]) };
  }
  return out;
}
const errorsOf = a => Object.fromEntries(a.abi.filter(x => x.type === 'error').map(e => [e.name, { signature: sigOf(e), selector: selector(sigOf(e)) }]));

const immutables = immutablesOf(arcade);
if (Object.keys(immutablesOf(verifier)).length) die('RunVerifier unexpectedly has immutables');
// Every immutable must have a public getter so clients can compare the embedded word with it.
const immutableTypes = Object.fromEntries(Object.keys(immutables).map(n => [n, getterType(arcade, n)]));
for (const n of ['IMD', 'VERIFIER', 'owner']) if (immutableTypes[n] !== 'address') die(`RunArcade immutable ${n} missing or not address`);

// Compile-time constants: covered by the masked code hash, re-read through their getters as a cross-check.
const CONSTANTS = ['RULES_HASH', 'UNIT', 'SINK', 'DEV'];
// Storage-backed state: NOT covered by the code hash; must be read at a single block by every client.
const STORAGE = ['ADMISSION_AUTHORITY', 'SCORE_AUTHORITY', 'REPLAY_VERIFIER', 'rolesConfigured', 'purchasesPaused'];
const pick = (a, names) => Object.fromEntries(names.map(n => {
  if (immutables[n] && a === arcade) die(`${n} is an immutable, not ${names === STORAGE ? 'storage' : 'a constant'}`);
  return [n, getterType(a, n)];
}));
const constants = pick(arcade, CONSTANTS), storage = pick(arcade, STORAGE);
for (const n of ['ADMISSION_AUTHORITY', 'SCORE_AUTHORITY', 'REPLAY_VERIFIER']) if (storage[n] !== 'address') die(`${n} type`);
for (const n of ['rolesConfigured', 'purchasesPaused']) if (storage[n] !== 'bool') die(`${n} type`);

const pinned = {
  schema: 'peperun.web-chain-pins/2',
  chainId: 1,
  rulesVersion: manifest.rules.rulesVersion,
  rulesHash: manifest.rules.rulesHash,
  compiler: arcade.compiler.solc,
  standardJsonInputSha256: arcade.standardJsonInputSha256,
  sources: manifest.sources,
  RunArcade: {
    runtimeBytecodeKeccak256: arcade.runtimeBytecodeKeccak256,
    runtimeBytes: (arcade.runtimeBytecode.length - 2) / 2,
    immutables,
    immutableTypes,
    constants,
    storage,
    methodIdentifiers: arcade.methodIdentifiers,
    events: eventsOf(arcade),
    errors: errorsOf(arcade),
  },
  RunVerifier: {
    runtimeBytecodeKeccak256: verifier.runtimeBytecodeKeccak256,
    runtimeBytes: (verifier.runtimeBytecode.length - 2) / 2,
    constants: pick(verifier, ['RULES_HASH']),
    methodIdentifiers: verifier.methodIdentifiers,
    events: eventsOf(verifier),
    errors: errorsOf(verifier),
  },
};
const text = `// GENERATED by web/js/chain/build-pinned.mjs from deployments/compiled/*.json and deployments/manifest.json.\n` +
  `// Do not edit by hand. These pins identify the audited, reproducible RunArcade/RunVerifier build.\n` +
  `export const PINNED = Object.freeze(${JSON.stringify(pinned, null, 1)});\n`;

const target = join(here, 'pinned.mjs');
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== text) { console.error('pinned.mjs is out of date; run node web/js/chain/build-pinned.mjs'); process.exit(1); }
  console.log('pinned.mjs matches deployments/compiled artifacts');
} else { writeFileSync(target, text); console.log('wrote', target); }
