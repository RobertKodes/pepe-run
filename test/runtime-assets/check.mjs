// Offline check: media inputs match pinned source (0e222f40) and free site dist/SHA256SUMS (f74a1295),
// and the public graph in tools/site-graph.mjs resolves. Fixture-level evidence only; no network.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMIT, checkGraph, publicInputs, regularFile } from '../../tools/site-graph.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const parse = async name => new Map((await readFile(join(here, name), 'utf8')).split('\n').filter(Boolean)
  .map(line => { const [hash, file] = line.split(/\s+/); return [file, hash]; }));
const [source, site] = [await parse('source-SHA256SUMS'), await parse('site-SHA256SUMS')];
const media = publicInputs.filter(f => f.startsWith('media/'));
let mediaBytes = 0;
const errors = [];
for (const file of media) {
  const data = await regularFile(root, file);
  mediaBytes += data.length;
  const hash = createHash('sha256').update(data).digest('hex');
  if (source.get(file) !== hash) errors.push(`${file}: differs from pinned source ${source.get(file)}`);
  if (site.get(file) !== hash) errors.push(`${file}: differs from site SHA256SUMS ${site.get(file)}`);
}
for (const m of [source, site]) if (m.size !== media.length) errors.push(`manifest has ${m.size} entries, expected ${media.length}`);
let graph;
try { graph = await checkGraph(root); } catch (e) { errors.push(`graph: ${e.message}`); }
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(JSON.stringify({ mediaFiles: media.length, mediaBytes, graphFiles: graph.files, graphBytes: graph.bytes,
  limit: LIMIT, remaining: LIMIT - graph.bytes }));
console.log('runtime-assets ok');
