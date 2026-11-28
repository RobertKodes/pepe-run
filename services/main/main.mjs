import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT } from '../../tools/common.mjs';
import { createApplication } from './application.mjs';
import { createServer } from './server.mjs';

let application, transport;
try {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, port: { type: 'string', default: '8080' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('node services/main/main.mjs [--port=8080] [--config=/private/peperun-main.json]');
  } else {
    const port = Number(values.port);
    if (!/^\d{1,5}$/.test(values.port) || port > 65535) throw new Error('Invalid port');
    const config = values.config ? JSON.parse(await readFile(values.config, 'utf8')) : {};
    const publicRoot = join(ROOT, 'dist');
    application = await createApplication(config, {
      publicRoot, onFault: (component, code) => console.error(JSON.stringify({ component, code })),
    });
    transport = await createServer({ application, publicRoot });
    const address = await transport.listen({ port });
    application.start();
    console.log(JSON.stringify({ url: `http://127.0.0.1:${address.port}/`, missingPaidSettings: application.missing }));
    const stop = async () => {
      try { await transport.close(); } finally { await application.close(); }
    };
    let stopping;
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      stopping ??= stop().catch(() => { console.error('Composition shutdown failed'); process.exitCode = 1; });
    });
  }
} catch (error) {
  await transport?.close();
  await application?.close();
  // Exception texts from JSON, filesystem, URLs and configuration may contain credentials.
  console.error('Composition startup failed. Check the build, bind and documented private settings.');
  process.exitCode = 1;
}
