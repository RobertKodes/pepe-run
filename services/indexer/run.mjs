// Standalone indexer loop: node services/indexer/run.mjs [--once] [--interval-ms=12000]
// Reads operator settings from PEPERUN_INDEXER_* (see README). This runner has no store/admission sinks;
// deliveries stay durable in the outbox until a composition root constructs ChainIndexer with sinks.
import { ChainIndexer, configFromEnv } from './index.mjs';

const args = new Map(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const interval = Number(args.get('interval-ms') ?? 12_000);
if (!Number.isSafeInteger(interval) || interval < 1_000) { console.error('interval-ms must be >= 1000'); process.exit(2); }
let indexer;
try { indexer = new ChainIndexer({ config: configFromEnv() }); await indexer.start(); }
catch (e) { console.error(`indexer: ${e.code ?? 'ERROR'} ${e.message}`); process.exit(1); }
let stop = false;
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop = true; });
do {
  try { const r = await indexer.syncOnce(); console.log(JSON.stringify({ at: new Date().toISOString(), cursor: r.cursor.number, head: r.head.number, logs: r.logs, reorgs: r.reorgs.length, delivery: r.delivery })); }
  catch (e) {
    console.error(JSON.stringify({ at: new Date().toISOString(), error: e.code ?? 'ERROR', message: String(e.message).slice(0, 300) }));
    if (args.has('once')) process.exitCode = 1;
  }
  if (args.has('once')) break;
  await new Promise(r => setTimeout(r, interval));
} while (!stop);
indexer.close();
