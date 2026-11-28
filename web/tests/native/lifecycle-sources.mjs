import { readFile } from 'node:fs/promises';
import { publicInputs } from '../../../tools/site-graph.mjs';
import { sha256 } from './source.mjs';
// Bind the repair and its proof to source bytes. Other release targets own the
// runtime/contracts; their evolving pins are checked by their respective suites.
export async function lifecycleSources() {
  const paths = [...publicInputs.filter(p => /^(media|game)\//.test(p)), 'web/js/render.mjs', 'web/js/storage.mjs', 'web/js/hud.mjs', 'web/js/app/ui.mjs', 'web/js/controls.mjs', 'web/js/main.mjs', 'web/js/session.mjs', 'web/js/audio.mjs',
    'web/tests/native/check.mjs', 'web/tests/session/check.mjs', 'web/tests/session/harness.mjs', 'web/tests/native/lifecycle.mjs', 'web/tests/native/lifecycle-run.mjs', 'web/tests/native/lifecycle-sources.mjs'];
  return Object.fromEntries(await Promise.all(paths.map(async p => [p, sha256(await readFile(p))])));
}
