import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { listen } from '../verifier/transport.mjs';
import { createRoleProcess } from './role.mjs';

const [role, file, ...extra] = process.argv.slice(2);
const stop = new AbortController();
let built, server;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
try {
  if (!file || extra.length) throw new Error('Role file required');
  built = createRoleProcess(role, JSON.parse(await readFile(file, 'utf8')));
  if (!Number.isSafeInteger(built.pollMs) || built.pollMs < 100 || built.pollMs > 60000) {
    throw new Error('Invalid poll interval');
  }
  server = await listen(async request => {
    const out = await built.handle(request);
    return { ...out, headers: { ...out.headers, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } };
  }, built.bind);
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 1000;
  server.setTimeout(10000, socket => socket.destroy());
  console.log(JSON.stringify({ role, status: 'serving', signer: built.address }));
  while (!stop.signal.aborted) {
    try { await built.step(); } catch { console.error(JSON.stringify({ role, status: 'poll-unavailable' })); }
    if (!stop.signal.aborted) await pause(built.pollMs, null, { signal: stop.signal }).catch(() => {});
  }
} catch {
  console.error('Role startup failed. Use a private config for exactly one role.');
  process.exitCode = 1;
} finally {
  if (server) {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
  await built?.close();
}
