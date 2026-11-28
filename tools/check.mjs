import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { cli, filesIn, ROOT } from './common.mjs';
import { vendoredSolc } from '../script/lib.mjs';

const checkName = /^check(?:[-_].+)?\.(?:mjs|js|cjs|py|sh)$/;
const forkContracts = '^(RunArcadeForkTest|RunArcadeIntegrationForkTest|ContractAuditForkTest)$';
const generated = new Set(['dist', 'out', 'cache', 'artifacts', '.cache']);
const transportCheck = 'test/evidence-transport/check.mjs';
const transportSuite = 'test/evidence-transport/transport.test.mjs';
const node = process.execPath;

function commandFor(file) {
  if (file === 'media/sfx/check.js') return [node, ['tools/run-commonjs.mjs', file]];
  if (extname(file) === '.py') return ['python3', [file]];
  if (extname(file) === '.sh') return ['sh', [file]];
  return [node, [file]];
}

function completeForge(output) {
  const suites = [...output.matchAll(/Suite result: ok\. (\d+) passed; 0 failed; 0 skipped/g)];
  return suites.length > 0 && suites.every(([, passed]) => Number(passed) > 0) &&
    !/\[SKIP|\b[1-9]\d* skipped\b/i.test(output);
}

// These suites can launch servers or child browsers. An inherited pipe must
// not keep the aggregate waiting after the step's deadline.
function timedRun(command, args, env, timeout) {
  return new Promise(resolve => {
    const group = process.platform !== 'win32';
    const child = spawn(command, args, { cwd: ROOT, env, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const finish = result => {
      clearTimeout(timer);
      resolve({ ...result, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') stderr += `\nCould not terminate timed-out step: ${error.code}\n`;
      }
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ status: 1, error: new Error(`deadline exceeded after ${timeout / 1000}s`) });
    }, timeout);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => finish({ status: 1, error }));
    child.once('close', (status, signal) => finish({ status, signal }));
  });
}

cli(async () => {
  const { values: { lane = 'offline', driver } } = parseArgs({
    options: { lane: { type: 'string' }, driver: { type: 'string' } },
  });
  if (!['offline', 'fork', 'browser', 'sepolia'].includes(lane) || (driver && lane !== 'browser')) {
    throw new Error('Usage: node tools/check.mjs [--lane offline|fork|browser|sepolia] [--driver /path/to/playwright-core/index.mjs]');
  }
  if (process.env.PEPERUN_AGGREGATE_CHECK_ACTIVE === '1') throw new Error('Recursive aggregate check invocation');

  const scratch = join(ROOT, 'test/scratch');
  mkdirSync(scratch, { recursive: true });
  // Foundry scans Solidity sources recursively under test/, including scratch.
  const cache = join(ROOT, 'cache');
  mkdirSync(cache, { recursive: true });
  const temp = mkdtempSync(join(cache, 'aggregate-'));
  process.once('exit', () => rmSync(temp, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: temp, PEPERUN_AGGREGATE_CHECK_ACTIVE: '1' };
  // Forge must not depend on a network solc install: pin the committed, upstream-hash-checked compiler.
  if (!env.FOUNDRY_SOLC) {
    try { const solc = vendoredSolc(); if (solc) env.FOUNDRY_SOLC = solc.path; } catch (error) { console.log(`vendored solc unavailable: ${error.message}`); }
  }
  if (lane === 'offline') {
    for (const key of ['IMD_FORK_RPC', 'SWAP_FORK_RPC_URL', 'RPC_URL', 'SEPOLIA_RPC_URL']) delete env[key];
  }
  let failures = 0;
  async function step(name, command, args, accepts = () => true, timeout) {
    console.log(`\nRunning ${name}`);
    const result = timeout
      ? await timedRun(command, args, env, timeout)
      : spawnSync(command, args, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const redact = (value = '') => {
      for (const key of ['IMD_FORK_RPC', 'SWAP_FORK_RPC_URL', 'RPC_URL', 'SEPOLIA_RPC_URL']) {
        if (env[key]) value = value.replaceAll(env[key], '[RPC endpoint]');
      }
      return value;
    };
    const out = redact(result.stdout ?? '');
    process.stdout.write(out);
    process.stderr.write(redact(result.stderr ?? ''));
    let passed = false;
    let evidenceError;
    if (result.status === 0) {
      try { passed = accepts(out); } catch (error) { evidenceError = error.message; }
    }
    if (!passed) failures++;
    const detail = evidenceError ?? result.error?.message ?? result.signal ??
      (result.status === 0 && !passed ? 'missing required execution evidence' : `exit ${result.status}`);
    console.log(`${passed ? 'PASS' : 'FAIL'} step ${name} (${redact(detail)})`);
    return passed;
  }
  function missing(name, reason) {
    failures++;
    console.log(`NOT RUN required step ${name} (${reason})`);
  }

  // Node's per-file output is useful while the longer game simulations run.
  async function nodeTests(files) {
    const name = 'Node functional and regression tests';
    const tests = files.filter(file => file.endsWith('.test.mjs') && file !== transportSuite);
    if (tests.length === 0) {
      missing(name, 'no test files discovered');
      return;
    }
    console.log(`\nRunning ${name}`);
    console.log(`Running ${tests.length} test files with node --test; ${transportSuite} runs in ${transportCheck}`);
    const args = ['--test', '--test-timeout=600000', '--test-force-exit', '--test-reporter=tap', ...tests.map(file => `./${file}`)];
    const child = spawn(node, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
    let tail = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      process.stdout.write(chunk);
      tail = (tail + chunk).slice(-8192);
    });
    // Bounded: a suite that leaves a server or socket open must not hold the aggregate forever.
    const status = await new Promise(resolve => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve('deadline exceeded after 1200s');
      }, 1_200_000);
      child.once('error', error => { clearTimeout(timer); resolve(error.message); });
      child.once('close', (code, signal) => { clearTimeout(timer); resolve(signal ?? code); });
    });
    const passed = status === 0 &&
      ['pass [1-9]\\d*', 'skipped 0', 'todo 0'].every(summary => new RegExp(`^# ${summary}$`, 'm').test(tail));
    if (!passed) failures++;
    console.log(`${passed ? 'PASS' : 'FAIL'} step ${name} (status ${status}; zero skips and todos required)`);
  }

  if (lane === 'offline') {
    const excluded = new Set(['tools/check.mjs', 'docs/audit/browser/check.mjs', 'docs/audit/browser/episode-2/check.mjs']);
    const files = await filesIn('.', { exclude: path => generated.has(path) });
    const checks = files.filter(file => checkName.test(basename(file)) && !excluded.has(file));
    if (!checks.includes(transportCheck) || !files.includes(transportSuite)) {
      missing('transport regressions', `both ${transportCheck} and ${transportSuite} required`);
    }
    console.log('Browser review evidence is checked by docs/operations/check.mjs against its audited snapshot. Episode 2 is historical.');
    for (const file of checks) {
      await step(file, ...commandFor(file), out => file !== 'script/check.mjs' ||
        !/(?:cast cross-check NOT RUN|NOT RUN (?:fresh-compile comparison|forge cross-build))/.test(out),
      file === transportCheck ? 960_000 : undefined);
    }
    await step('offline Forge', 'forge', ['test', '--offline', '--no-match-contract', forkContracts], completeForge);
    await nodeTests(files);
    console.log('Release lanes fork, browser and sepolia are outside the offline result.');
  }

  if (lane === 'fork') {
    if (!env.IMD_FORK_RPC) missing('arcade, integration and audit forks', 'IMD_FORK_RPC required');
    else {
      for (const name of ['RunArcadeForkTest', 'RunArcadeIntegrationForkTest', 'ContractAuditForkTest']) {
        await step(name, 'forge', ['test', '--no-storage-caching', '--match-contract', `^${name}$`, '-vv'],
          out => completeForge(out) && out.includes(`:${name}`), 180_000);
      }
    }
    if (!env.SWAP_FORK_RPC_URL) missing('swap fork', 'SWAP_FORK_RPC_URL and anvil required');
    else await step('swap fork', node, ['web/js/swap/check.mjs'], out => /^mainnet fork swap: PASS$/m.test(out), 420_000);
  }

  if (lane === 'browser') {
    if (!driver) missing('browser review', '--driver /path/to/playwright-core/index.mjs required');
    else if (await step('free-site build', node, ['tools/build-site.mjs'])) {
      const output = mkdtempSync(join(scratch, 'release-browser-'));
      await step('browser review (Chromium, Firefox, WebKit and published-byte probe)', node,
        ['test/browser-review/run.mjs', '--driver', driver, '--output', output], undefined, 600_000);
    }
  }

  if (lane === 'sepolia') {
    if (!env.RPC_URL) missing('Sepolia rehearsal verification', 'RPC_URL and finalized Sepolia receipts required');
    else await step('Sepolia rehearsal verification', node, ['script/rehearse.mjs', 'sepolia'], out => {
      const result = JSON.parse(out);
      return result.status === 'verified' && result.liveNetworkClaim === 'sepolia only';
    });
  }

  console.log(`\n${lane} lane complete: ${failures} failed or missing required step(s).`);
  process.exitCode = failures ? 1 : 0;
});
