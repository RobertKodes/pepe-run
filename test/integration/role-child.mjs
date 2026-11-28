import { randomBytes } from 'node:crypto';
import { createRoleProcess } from '../../services/main/role.mjs';
import { createPeerHandler } from '../../services/verifier/transport.mjs';
import { PREFIX } from '../../services/verifier/config.mjs';
import { testKey } from '../../services/settlement/check-chain.mjs';

const role = process.argv[2];
const prefix = PREFIX[role];
const key = testKey();
const secret = '0x' + randomBytes(32).toString('hex');
let now, built, outgoing = 0, signatures = 0;
const pending = new Map();
const realClock = Date.now;
Date.now = () => now ?? realClock();
const clock = () => Date.now();
const reply = (id, data) => process.send({ id, data });
const url = `https://${role}-private-signer.test`;
process.send({ ready: key.address });

process.on('message', async message => {
  if ('outgoing' in message) {
    const callbacks = pending.get(message.outgoing);
    pending.delete(message.outgoing);
    if (message.error) callbacks.reject(new Error(message.error));
    else callbacks.resolve(new Response(message.response.body, message.response));
    return;
  }
  now = message.now;
  try {
    if (message.operation === 'configure') {
      const { config, files } = message.data;
      Object.assign(config.verifierEnv, {
        [prefix + 'SIGNER_URL']: url,
        [prefix + 'SIGNER_PEER_ID']: 'fixture-kms',
        [prefix + 'SIGNER_SECRET_FILE']: 'local-signer-secret',
        [prefix + 'SIGNER_KEY_ID']: 'isolated-fixture-key',
        [prefix + 'SIGNER_ADDRESS']: key.address,
      });
      const signer = createPeerHandler({ selfId: 'fixture-kms', peers: { [config.verifierEnv[prefix + 'SELF_ID']]: secret },
        clock, routes: [
          { method: 'GET', path: /^\/v1\/health$/, peers: [config.verifierEnv[prefix + 'SELF_ID']],
            run: () => ({ ok: true, signer: key.address }) },
          { method: 'POST', path: /^\/v1\/sign$/, peers: [config.verifierEnv[prefix + 'SELF_ID']],
            run: async ({ body }) => { signatures++; return { signature: await key.signDigest(body.digest) }; } },
        ] });
      built = createRoleProcess(role, config, {
        clock, readFile: file => file === 'local-signer-secret' ? secret : files[file],
        async fetchImpl(target, init) {
          if (target.startsWith(url + '/')) {
            const out = await signer({ method: init.method, path: new URL(target).pathname, headers: init.headers, body: init.body });
            return new Response(out.body, out);
          }
          return new Promise((resolve, reject) => {
            const id = ++outgoing;
            pending.set(id, { resolve, reject });
            process.send({ outgoing: id, target, request: { method: init.method, headers: init.headers, body: init.body } });
          });
        },
      });
      reply(message.id, 'configured');
    } else if (message.operation === 'handle') reply(message.id, await built.handle(message.data));
    else if (message.operation === 'signatures') reply(message.id, signatures);
    else if (message.operation === 'step') reply(message.id, await built.step());
    else if (message.operation === 'close') { await built?.close(); reply(message.id, 'closed'); process.disconnect(); }
  } catch (error) {
    process.send({ id: message.id, error: error.stack });
  }
});
