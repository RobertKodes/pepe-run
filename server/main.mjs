#!/usr/bin/env node
// PEPE RUN arcade server. One process serves the built site and the game API.
//
//   node server/main.mjs --dev        local test chain with a funded test wallet (no real network, no real money)
//   node server/main.mjs              production: reads the settings below from the environment
//
// Environment (production):
//   PEPERUN_RPC_URL          Ethereum mainnet JSON-RPC endpoint
//   PEPERUN_ARCADE           deployed RunArcade address
//   PEPERUN_ADMISSION_KEY    private key of the on-chain ADMISSION_AUTHORITY
//   PEPERUN_SCORE_KEY        private key of the on-chain SCORE_AUTHORITY
//   PEPERUN_REPLAY_KEY       private key of the on-chain REPLAY_VERIFIER
//   PEPERUN_RELAY_KEY        optional: funded key that relays scores and settles weeks (pays gas)
//   PEPERUN_DEPLOYMENT_BLOCK block the arcade was deployed in (start of the event index)
//   PEPERUN_DATA             private state file (default ./data/arcade.json; keep it outside the site)
//   PEPERUN_ORIGIN           optional: site origin allowed to call the API from another host
//   PEPERUN_TRUST_PROXY=1    use X-Forwarded-For for rate limits (only behind your own proxy)
//   PORT                     listening port (default 8080)
// Without PEPERUN_ARCADE the server runs the free practice site and the practice ranking only.
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT } from '../tools/common.mjs';
import { createStaticHandler } from '../tools/static-server.mjs';
import { keyFromHex } from './keys.mjs';
import { createChain, httpRpc } from './chain.mjs';
import { createStore } from './store.mjs';
import { createArcade, ApiError, PRACTICE_BOARD_SIZE } from './arcade.mjs';
import { createHttp } from './http.mjs';
import { createDevChain } from './dev-chain.mjs';
import { replay, scoreOf, decodeInputs } from '../game/engine.mjs';

const log = (event, detail = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...detail }));
const { values: args } = parseArgs({ options: { dev: { type: 'boolean', default: false }, port: { type: 'string' } } });
const env = process.env;
const port = Number(args.port ?? env.PORT ?? 8080);
const publicRoot = join(ROOT, 'dist');

/** Practice-only ranking used when no contract is configured. */
function practiceOnly(store) {
  return {
    board: () => store.data.practice.map(({ name, meters, ticks, at }, i) => ({ rank: i + 1, name, meters, ticks, at })),
    submit({ seed, inputs, name }) {
      if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32) throw new ApiError('INVALID_SEED');
      name = typeof name === 'string' ? name.trim() : '';
      if (!/^[A-Za-z0-9 _.-]{2,16}$/.test(name)) throw new ApiError('INVALID_NAME');
      let masks; try { masks = decodeInputs(inputs, 60 * 60 * 30); } catch { throw new ApiError('INVALID_REPLAY'); }
      const result = replay(seed, false, masks);
      if (result.trailingInputs !== 0 || result.state.alive) throw new ApiError('RUN_NOT_FINISHED');
      const row = { id: seed + ':' + inputs.length + ':' + result.ticks, name, meters: scoreOf(result.state).distanceM, ticks: result.ticks, at: Date.now() };
      const board = store.data.practice;
      if (!board.some((r) => r.id === row.id)) { board.push(row); board.sort((a, b) => b.meters - a.meters || a.at - b.at); board.length = Math.min(board.length, PRACTICE_BOARD_SIZE); store.save(); }
      return { rank: board.findIndex((r) => r.id === row.id) + 1, meters: row.meters };
    },
  };
}

async function main() {
  const staticHandler = await createStaticHandler(publicRoot);
  let arcade = null, dev = null, store;

  if (args.dev) {
    dev = await createDevChain();
    store = createStore(null); // in memory: the test chain is new on every start
    const chain = createChain({ rpc: dev.evm.rpc, arcade: dev.arcade });
    arcade = createArcade({ chain, store, keys: dev.keys, reorgDepth: 0, confirmations: 1, log });
    log('dev-chain', { arcade: dev.arcade, verifier: dev.verifier, testWallet: dev.wallet, note: 'local test chain, test IMD only' });
  } else {
    const dataFile = resolve(env.PEPERUN_DATA ?? join(ROOT, 'data', 'arcade.json'));
    if (dataFile.startsWith(resolve(publicRoot))) throw new Error('PEPERUN_DATA must be outside the site directory');
    store = createStore(dataFile);
    if (env.PEPERUN_ARCADE) {
      for (const name of ['PEPERUN_RPC_URL', 'PEPERUN_ADMISSION_KEY', 'PEPERUN_SCORE_KEY', 'PEPERUN_REPLAY_KEY']) if (!env[name]) throw new Error(`${name} is required when PEPERUN_ARCADE is set`);
      const keys = {
        admission: keyFromHex(env.PEPERUN_ADMISSION_KEY), score: keyFromHex(env.PEPERUN_SCORE_KEY), replay: keyFromHex(env.PEPERUN_REPLAY_KEY),
        relay: env.PEPERUN_RELAY_KEY ? keyFromHex(env.PEPERUN_RELAY_KEY) : null,
      };
      const chain = createChain({ rpc: httpRpc(env.PEPERUN_RPC_URL), arcade: env.PEPERUN_ARCADE });
      arcade = createArcade({ chain, store, keys, deploymentBlock: Number(env.PEPERUN_DEPLOYMENT_BLOCK ?? 0), log });
    }
  }

  if (arcade) {
    const info = await arcade.init();
    log('arcade-ready', { rulesHash: info.rulesHash, roles: info.roles });
    const loop = async () => {
      try { await arcade.sync(); await arcade.keeper(); } catch (error) { log('sync-failed', { message: String(error?.message ?? error).slice(0, 200) }); }
    };
    await loop();
    setInterval(loop, args.dev ? 2000 : 12_000).unref();
  } else log('practice-only', { note: 'PEPERUN_ARCADE is not set: paid play is off' });

  const server = createHttp({ arcade, practice: practiceOnly(store), staticHandler, allowedOrigin: env.PEPERUN_ORIGIN ?? null,
    trustProxy: env.PEPERUN_TRUST_PROXY === '1', dev: dev && { rpc: dev.rpc, wallet: dev.wallet }, log });
  server.listen(port, args.dev ? '127.0.0.1' : '0.0.0.0', () => log('listening', { url: `http://127.0.0.1:${port}/`, mode: args.dev ? 'dev' : arcade ? 'paid' : 'practice' }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { dev?.close(); server.close(() => process.exit(0)); });
}

main().catch((error) => { console.error('Startup failed: ' + (error?.message ?? error)); process.exitCode = 1; });
