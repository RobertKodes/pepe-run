import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const files = ['migration', 'store'].map(name =>
  fileURLToPath(new URL(`./test/${name}.test.mjs`, import.meta.url)));
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
