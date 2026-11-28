#!/usr/bin/env node
// Self-contained target check. It does not require credentials, a chain connection, or production evidence.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (!existsSync('backend/admission/index.mjs') || !existsSync('backend/protocol/index.mjs')) {
  console.error('run from repository root after the protocol target has landed'); process.exit(2);
}
const result = spawnSync(process.execPath, ['--test', 'backend/admission/test/admission.test.mjs'], { encoding: 'utf8', maxBuffer: 16 << 20 });
process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '');
if (result.error) { console.error(result.error.message); process.exit(1); }
process.exit(result.status ?? 1);
