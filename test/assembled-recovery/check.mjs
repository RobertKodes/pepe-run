import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { lifecycle } from '../integration/lifecycle.mjs';
import { checkProofs } from './proofs.mjs';

await checkProofs();

await mkdir('test/scratch', { recursive: true });
const dir = await mkdtemp(resolve('test/scratch/assembled-recovery-'));
try {
  const publicRoot = join(dir, 'public');
  await mkdir(publicRoot);
  await lifecycle(dir, publicRoot, { recovery: true });
} finally {
  await rm(dir, { recursive: true, force: true });
}
