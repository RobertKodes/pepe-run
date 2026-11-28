import { spawnSync } from 'node:child_process';

function runForge(args) {
  const result = spawnSync('forge', args, { encoding: 'utf8', env: process.env });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.error) throw result.error;
  return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

// The fork contract intentionally fails without IMD_FORK_RPC, so it is never included
// in the offline success result and a skipped fork can never be reported as a pass.
const offline = runForge(['test', '--offline', '--match-contract', '^RunArcadeTest$', '-vv']);
if (offline.status !== 0) process.exit(offline.status);
console.log('OFFLINE: PASSED (RunArcadeTest; 0 skipped expected)');

if (!process.env.IMD_FORK_RPC) {
  console.log('FORK: NOT RUN — IMD_FORK_RPC is required; this is not a fork success.');
  process.exit(0);
}

const fork = runForge(['test', '--match-contract', '^RunArcadeForkTest$', '-vv']);
if (fork.status !== 0) process.exit(fork.status);
if (/\b[1-9]\d* skipped\b/i.test(fork.output) || /\[SKIP/i.test(fork.output) || !/\b1 passed\b/.test(fork.output)) {
  console.error('FORK: FAILED — a skipped fork is not an accepted fork result.');
  process.exit(1);
}
console.log('FORK: PASSED (pinned mainnet conformance)');
