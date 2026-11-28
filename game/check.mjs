#!/usr/bin/env node
// Rules target check. No expected values are generated here; every failure is fatal.
// Source/config stay untouched. Compiler downloads and all Foundry outputs go to test/scratch.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SCRATCH = 'test/scratch/rules-check';
const SOLC_VERSION = '0.8.26';
const SOLC_SHA256 = 'd5f23436f443edb85d8e76906d12f0a86ce0490e7663a9e608efeb7a93f149ef';
const SOLC_URL = 'https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.26+commit.8a97fa7a';
const results = [];
function run(name, command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 << 20 });
  const output = (result.stdout ?? '') + (result.stderr ?? '');
  const ok = result.status === 0;
  results.push({ name, ok });
  console.log(`${name}: ${ok ? 'PASS' : 'FAIL'}`);
  if (ok) console.log(output.split('\n').filter(line => /^ℹ (tests|pass|fail|skipped)|^Suite result|tests passed|^# min jump/.test(line)).join('\n'));
  else console.log(result.error?.message ?? output.slice(-12000));
  return ok;
}
if (!existsSync('foundry.toml') || !existsSync('game/engine.mjs')) { console.error('Run node game/check.mjs from the repository root.'); process.exit(2); }
if (Number(process.versions.node.split('.')[0]) < 22) { console.error('Node >= 22 required.'); process.exit(2); }
mkdirSync(SCRATCH, { recursive: true });
const tests = dir => readdirSync(dir).filter(file => file.endsWith('.test.mjs')).sort().map(file => join(dir, file));
run('determinism, geometry, replay security, migration and protocol', process.execPath, ['--test', ...tests('game/test'), ...tests('backend/protocol/test')]);

const versionOf = command => {
  const r = spawnSync(command, ['--version'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.includes(`Version: ${SOLC_VERSION}+`);
};
function findSolc() {
  const cached = join(SCRATCH, `solc-${SOLC_VERSION}`);
  const candidates = [process.env.SOLC_PATH, cached, join(homedir(), '.svm', SOLC_VERSION, `solc-${SOLC_VERSION}`), 'test/scratch/solc/solc-0.8.26'].filter(Boolean);
  for (const file of candidates) if (existsSync(file) && versionOf(file)) return file;
  if (versionOf('solc')) return 'solc';
  if (process.platform !== 'linux' || process.arch !== 'x64') return null;
  // curl honors the contributor proxy. No shell interpolation, no root config writes.
  const download = spawnSync('curl', ['--fail', '--silent', '--show-error', '--max-time', '45', SOLC_URL], { maxBuffer: 32 << 20 });
  if (download.status !== 0 || createHash('sha256').update(download.stdout ?? '').digest('hex') !== SOLC_SHA256) return null;
  writeFileSync(cached, download.stdout); chmodSync(cached, 0o755);
  return versionOf(cached) ? cached : null;
}
const solc = findSolc();
if (!solc) { results.push({ name: 'Solidity vectors', ok: false }); console.error('FAIL: solc 0.8.26 unavailable; supply SOLC_PATH.'); }
else run('Solidity vectors, domain separation, signature validation and fuzzing', 'forge', ['test', '--offline', '--use', solc, '--match-path', 'test/RunVerifier.t.sol', '--out', join(SCRATCH, 'out'), '--cache-path', join(SCRATCH, 'cache')]);
const failed = results.filter(r => !r.ok);
console.log(`rules check: ${results.length - failed.length}/${results.length} steps passed${failed.length ? '; failed: ' + failed.map(r => r.name).join(', ') : ''}`);
process.exit(failed.length ? 1 : 0);
