#!/usr/bin/env node
// PEPE RUN arcade server. One process serves the built site, the game API and the operator setup page.
//
//   node server/main.mjs --dev        local test chain with a funded test wallet (no real network, no real money)
//   node server/main.mjs              production
//
// Production needs no settings to start: it serves free practice, creates its signing keys in
// secrets/keys.json on first start, and jackpot play is switched on from the password-protected page /setup
// (enable it once with: PEPERUN_ADMIN_NAME=... PEPERUN_ADMIN_PASSWORD=... node server/admin.mjs set-login).
//
// Optional environment:
//   PORT                     listening port (default 8080)
//   PEPERUN_RPC_URL, PEPERUN_ARCADE, PEPERUN_DEPLOYMENT_BLOCK   set the contract without the setup page
//   PEPERUN_ADMISSION_KEY, PEPERUN_SCORE_KEY, PEPERUN_REPLAY_KEY, PEPERUN_RELAY_KEY   keys from the environment
//   PEPERUN_DATA             private state file (default ./data/arcade.json; keep it outside the site)
//   PEPERUN_ORIGIN           site origin allowed to call the API from another host
//   PEPERUN_TRUST_PROXY=1    use X-Forwarded-For for rate limits (only behind your own proxy)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT } from '../tools/common.mjs';
import { createStaticHandler } from '../tools/static-server.mjs';
import { MAINNET_IMD } from '../web/js/chain/contract.mjs';
import { createChain, httpRpc } from './chain.mjs';
import { createStore } from './store.mjs';
import { createArcade, ApiError, PRACTICE_BOARD_SIZE } from './arcade.mjs';
import { createHttp } from './http.mjs';
import { createDevChain } from './dev-chain.mjs';
import { createAdmin } from './admin.mjs';
import { loadKeys, loadAdmin } from './secrets.mjs';
import { replay, scoreOf, decodeInputs } from '../game/engine.mjs';

const log = (event, detail = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...detail }));
const { values: args } = parseArgs({ options: { dev: { type: 'boolean', default: false }, port: { type: 'string' } } });
const env = process.env;
const port = Number(args.port ?? env.PORT ?? 8080);
const publicRoot = join(ROOT, 'dist');

/** Practice-only ranking used while no contract is configured. */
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
  const state = { arcade: null, descriptor: null, config: null, timer: null };
  let dev = null, store, keys, keysInfo = {};

  /** Bind the server to a deployed contract: verify keys against it, then start indexing and settling. */
  async function activate({ rpc, arcade: address, deploymentBlock, options = {} }) {
    const chain = createChain({ rpc, arcade: address });
    const arcade = createArcade({ chain, store, keys, deploymentBlock, log, ...options });
    const info = await arcade.init();
    const verifier = await chain.address('VERIFIER()');
    const loop = async () => {
      try { await arcade.sync(); await arcade.keeper(); } catch (error) { log('sync-failed', { message: String(error?.message ?? error).slice(0, 200) }); }
    };
    await loop();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(loop, dev ? 2000 : 12_000);
    state.timer.unref();
    state.arcade = arcade;
    state.descriptor = { schema: 'peperun.deployment-config/1', chainId: 1, token: { address: MAINNET_IMD }, roles: info.roles, deployed: { RunArcade: chain.arcade, RunVerifier: verifier } };
    log('arcade-ready', { arcade: chain.arcade, rulesHash: info.rulesHash, roles: info.roles });
  }

  if (args.dev) {
    dev = await createDevChain();
    store = createStore(null); // in memory: the test chain is new on every start
    keys = dev.keys;
    log('dev-chain', { arcade: dev.arcade, verifier: dev.verifier, testWallet: dev.wallet, note: 'local test chain, test IMD only' });
    await activate({ rpc: dev.evm.rpc, arcade: dev.arcade, deploymentBlock: 0, options: { reorgDepth: 0, confirmations: 1 } });
  } else {
    const dataFile = resolve(env.PEPERUN_DATA ?? join(ROOT, 'data', 'arcade.json'));
    if (dataFile.startsWith(resolve(publicRoot))) throw new Error('PEPERUN_DATA must be outside the site directory');
    store = createStore(dataFile);
    keysInfo = loadKeys({ file: join(ROOT, 'secrets', 'keys.json'), env });
    keys = keysInfo.keys;
    if (keysInfo.created) log('keys-created', { file: 'secrets/keys.json', note: 'Back this file up offline before the signer roles are set on-chain. It is the only copy.' });
    log('signers', { admissionAuthority: keys.admission.address, scoreAuthority: keys.score.address, replayVerifier: keys.replay.address, relay: keys.relay?.address ?? null });

    const configFile = join(dirname(dataFile), 'config.json');
    const fromEnv = env.PEPERUN_ARCADE ? { rpcUrl: env.PEPERUN_RPC_URL, arcade: env.PEPERUN_ARCADE, deploymentBlock: Number(env.PEPERUN_DEPLOYMENT_BLOCK ?? 0) } : null;
    if (fromEnv && !fromEnv.rpcUrl) throw new Error('PEPERUN_RPC_URL is required when PEPERUN_ARCADE is set');
    state.config = fromEnv ?? (existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : null);
    state.saveConfig = (config) => { mkdirSync(dirname(configFile), { recursive: true }); writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 }); state.config = config; };
    if (state.config) await activate({ rpc: httpRpc(state.config.rpcUrl), arcade: state.config.arcade, deploymentBlock: state.config.deploymentBlock });
    else log('practice-only', { note: 'No contract configured: jackpot play is off. Use /setup to switch it on.' });
  }

  const adminLogin = dev ? null : loadAdmin(join(ROOT, 'secrets', 'admin.json'));
  const admin = createAdmin({
    admin: adminLogin, keys, keysInfo,
    runtime: {
      live: () => !!state.arcade,
      config: () => state.config,
      async goLive(config) {
        await activate({ rpc: httpRpc(config.rpcUrl), arcade: config.arcade, deploymentBlock: config.deploymentBlock });
        state.saveConfig(config);
        log('went-live', { arcade: config.arcade, deploymentBlock: config.deploymentBlock });
      },
    },
  });
  if (!dev) log('setup-page', { enabled: admin.enabled, note: admin.enabled ? 'open /setup' : 'disabled: run "node server/admin.mjs set-login" to enable it' });

  const server = createHttp({ arcade: () => state.arcade, practice: practiceOnly(store), staticHandler, allowedOrigin: env.PEPERUN_ORIGIN ?? null,
    trustProxy: env.PEPERUN_TRUST_PROXY === '1', dev: dev && { rpc: dev.rpc, wallet: dev.wallet }, admin, deployment: () => state.descriptor, log });
  server.listen(port, args.dev ? '127.0.0.1' : '0.0.0.0', () => log('listening', { url: `http://127.0.0.1:${port}/`, mode: args.dev ? 'dev' : state.arcade ? 'paid' : 'practice' }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { dev?.close(); server.close(() => process.exit(0)); });
}

main().catch((error) => { console.error('Startup failed: ' + (error?.message ?? error)); process.exitCode = 1; });
