import { createApi } from './index.mjs';
import { createApiServer } from './server.mjs';

// Explicit arguments only. The production composition constructs real services and calls
// createApiServer; this entry point intentionally provides free-play/readiness without credentials.
const args = process.argv.slice(2);
let port = 8080; const allowedOrigins = [];
for (const arg of args) {
  if (/^--port=\d{1,5}$/.test(arg)) port = Number(arg.slice(7));
  else if (arg.startsWith('--origin=https://')) allowedOrigins.push(arg.slice(9));
  else throw new Error('Use --port=PORT and --origin=https://approved-browser-origin');
}
if (port > 65535) throw new Error('Invalid port');
const app = createApiServer({ api: createApi({ allowedOrigins }) });
await app.listen({ port });
console.log('PEPE RUN API listening on loopback; paid services are unavailable.');
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close().then(() => process.exit(0)); });
