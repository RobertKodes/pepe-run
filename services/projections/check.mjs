#!/usr/bin/env node
// Offline. All fixture databases stay inside the disposable repository test/scratch tree.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
const run = spawnSync(process.execPath, ['--test', 'services/projections/test/projections.test.mjs',
  'services/projections/test/terminal.test.mjs', 'services/projections/test/api.test.mjs',
  'shared/achievements/test/rules.test.mjs'], { cwd: root, stdio: 'inherit' });
if (run.error) console.error(run.error.message);
process.exitCode = run.status ?? 1;
