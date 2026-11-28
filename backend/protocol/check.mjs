#!/usr/bin/env node
// Target check for the paid-session protocol. Run from the repository root: node backend/protocol/check.mjs
// Prerequisites (declared): Node >= 22.13 (node:sqlite), Foundry `forge`, solc 0.8.26 (located offline, or
// fetched once from binaries.soliditylang.org into test/scratch and verified against a pinned sha256).
// All generated output goes to test/scratch/. Repository configuration (foundry.toml) is used unchanged.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SOLC_VERSION = '0.8.26';
const SOLC_SHA256 = 'd5f23436f443edb85d8e76906d12f0a86ce0490e7663a9e608efeb7a93f149ef'; // official list.json, linux-amd64
const SOLC_URL = 'https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.26+commit.8a97fa7a';
const SCRATCH = 'test/scratch/protocol-check';
const results = [];
const run = (name, cmd, args, env = {}) => {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 << 20 });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const ok = r.status === 0;
  results.push({ name, ok, ms: Date.now() - t0 });
  const summary = out.split('\n').filter(l => /^ℹ (tests|pass|fail)|Suite result|tests passed|^✖|\[FAIL|Error/.test(l)).join('\n');
  console.log(`== ${name}: ${ok ? 'PASS' : 'FAIL'} (${Date.now() - t0} ms)\n${ok ? summary : out.slice(-6000)}`);
  return ok;
};
if (!existsSync('foundry.toml') || !existsSync('game/engine.mjs')) { console.error('run from the repository root'); process.exit(2); }
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) { console.error(`Node >= 22.13 required, found ${process.version}`); process.exit(2); }
mkdirSync(SCRATCH, { recursive: true });

run('protocol vectors and unit tests', process.execPath, ['--test', 'backend/protocol/test/protocol.test.mjs']);
run('store tests incl. migration and restart', process.execPath, ['--test', 'backend/store/test/store.test.mjs', 'backend/store/test/migration.test.mjs']);

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const versionOf = (p) => { const r = spawnSync(p, ['--version'], { encoding: 'utf8' }); return r.status === 0 && r.stdout.includes(`Version: ${SOLC_VERSION}+`); };
async function findSolc() {
  const cached = join(SCRATCH, `solc-${SOLC_VERSION}`);
  const candidates = [process.env.SOLC_PATH, cached, join(homedir(), '.svm', SOLC_VERSION, `solc-${SOLC_VERSION}`),
    join(homedir(), '.foundry', 'svm', SOLC_VERSION, `solc-${SOLC_VERSION}`), 'test/scratch/solc/solc-0.8.26'].filter(Boolean);
  for (const c of candidates) if (existsSync(c) && versionOf(c)) return c;
  if (versionOf('solc')) return 'solc';
  if (process.platform !== 'linux' || process.arch !== 'x64') return null;
  try {
    const res = await fetch(SOLC_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (createHash('sha256').update(buf).digest('hex') !== SOLC_SHA256) throw new Error('solc sha256 mismatch');
    writeFileSync(cached, buf); chmodSync(cached, 0o755);
    return sha(cached) === SOLC_SHA256 && versionOf(cached) ? cached : null;
  } catch (e) { console.log(`solc download unavailable: ${e.message}`); return null; }
}
const solc = await findSolc();
if (!solc) { results.push({ name: 'foundry RunVerifier', ok: false }); console.log(`== foundry RunVerifier: FAIL prerequisite solc ${SOLC_VERSION} not found (set SOLC_PATH)`); }
else run('foundry RunVerifier', 'forge', ['test', '--offline', '--use', solc, '--match-path', 'test/RunVerifier.t.sol',
  '--out', join(SCRATCH, 'out'), '--cache-path', join(SCRATCH, 'cache')]);

const failed = results.filter(r => !r.ok);
console.log(`\nprotocol check: ${results.length - failed.length}/${results.length} steps passed${failed.length ? '; failed: ' + failed.map(f => f.name).join(', ') : ''}`);
process.exit(failed.length ? 1 : 0);
