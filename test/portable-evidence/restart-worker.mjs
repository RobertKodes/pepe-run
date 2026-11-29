// Separate process: reopen the SQLite file and export a sealed record with no other service running.
import { openStore, DOMAIN, scratchStorePath } from './fixture.mjs';
import { verifyExport } from '../../backend/store/portable-inputs.mjs';
const [given, id] = process.argv.slice(2);
const path = scratchStorePath(given); // only a fixture store under test/scratch; the parent owns its cleanup
const store = openStore(path);
let document;
try {
  document = store.exportRecord(id);
} finally {
  store.close();
}
const v = verifyExport(document, DOMAIN);
process.stdout.write(JSON.stringify({ document, verified: { opening: v.opening, finalTick: v.finalTick, windows: v.windows } }));
