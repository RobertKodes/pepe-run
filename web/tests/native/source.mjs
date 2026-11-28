import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { publicInputs } from '../../../tools/site-graph.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const baseline = 'a15bd2afe8cad8595a27e15d58a17b5156900ee3';

export async function browserSources() {
  const paths = new Set([
    ...publicInputs,
    'backend/protocol/witness.mjs', 'tools/build-site.mjs', 'tools/static-server.mjs',
    'web/tests/native/source.mjs', 'web/tests/native/run.mjs', 'web/tests/native/audio.mjs', 'web/tests/native/media-clock.mjs', 'web/tests/native/mounted.mjs',
    'test/browser-review/gameplay.mjs', 'test/browser-review/render-fixtures.mjs',
    'test/browser-review/assembled-fixture.mjs', 'test/browser-review/media.mjs',
  ]);
  // The production deployment descriptor is scrubbed by the public build.
  paths.delete('deployments/chain-1.json');
  return Object.fromEntries(await Promise.all([...paths].sort().map(async path => [path, sha256(await readFile(path))])));
}
