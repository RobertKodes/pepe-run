import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { buildKeeper } from './application.mjs';

let keeper;
try {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('node services/settlement/keeper.mjs --config=/private/peperun-keeper.json');
  } else {
    if (!values.config) throw new TypeError('Missing keeper configuration');
    const config = JSON.parse(await readFile(values.config, 'utf8'));
    const intervalMs = config.intervalMs ?? 5000;
    keeper = buildKeeper({
      ...config, broadcast: config.broadcast === true, allowMainnet: config.allowMainnet === true,
      approveBroadcast: async () => config.broadcast === true,
    });
    const shutdown = new AbortController();
    const stop = () => shutdown.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await keeper.run({ signal: shutdown.signal, intervalMs,
        onError: code => console.error(JSON.stringify({ component: 'keeper', code })) });
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
} catch {
  console.error('Keeper startup failed. Check the documented private configuration.');
  process.exitCode = 1;
} finally {
  keeper?.close();
}
