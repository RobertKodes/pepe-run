import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const commands = [
  ['--test', '--test-reporter=spec', 'test/canonical-recovery/recovery.test.mjs'],
  ['services/indexer/check.mjs'], ['backend/store/check.mjs'], ['backend/admission/check.mjs'],
  ['services/projections/check.mjs'], ['services/settlement/check.mjs'],
];
for (const args of commands) {
  console.log(`\n$ node ${args.join(' ')}`);
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.status !== 0) { process.exitCode = r.status ?? 1; break; }
}
if (!process.exitCode) console.log('canonical-recovery: PASS; real SQLite sinks, simulated adversarial RPC chain. No live-chain or release approval.');
