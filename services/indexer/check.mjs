// node services/indexer/check.mjs — offline indexer suite (no network, no credentials, no deployment).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const files = ['abi', 'rpc', 'indexer', 'store-integration'].map(n => fileURLToPath(new URL(`./test/${n}.test.mjs`, import.meta.url)));
const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], { stdio: 'inherit' });
if (r.error) throw r.error;
process.exitCode = r.status ?? 1;
