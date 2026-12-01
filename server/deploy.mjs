#!/usr/bin/env node
// Deploy RunVerifier and RunArcade from the committed, reproducible bytecode and set the signer roles.
//
//   node server/deploy.mjs plan         print what would be sent (no network, no keys)
//   node server/deploy.mjs broadcast    send the three transactions (needs the environment below)
//
// Environment for broadcast:
//   PEPERUN_RPC_URL        JSON-RPC endpoint of the target chain (Ethereum mainnet)
//   PEPERUN_DEPLOYER_KEY   funded key that pays for deployment and becomes the contract owner
//                          (the owner can only pause new purchases; it cannot touch funds)
//   PEPERUN_ADMISSION_KEY, PEPERUN_SCORE_KEY, PEPERUN_REPLAY_KEY   from server/keygen.mjs
//   PEPERUN_CONFIRM=mainnet   required: these transactions are permanent and cost real ETH
import { readFileSync, writeFileSync } from 'node:fs';
import { encodeWord, keccakText } from '../backend/protocol/hashing.mjs';
import { signTransaction } from '../services/settlement/codec.mjs';
import { rel, MAINNET_IMD, toChecksum } from '../script/lib.mjs';
import { keyFromHex } from './keys.mjs';
import { httpRpc } from './chain.mjs';

const artifact = (name) => JSON.parse(readFileSync(rel(`deployments/compiled/${name}.json`), 'utf8'));
const GAS = Object.freeze({ RunVerifier: 1_200_000n, RunArcade: 4_500_000n, configureRoles: 250_000n });

/** Send the deployment. `rpc` is a JSON-RPC function; every step waits for its receipt. */
export async function deploy({ rpc, deployer, roles, token = MAINNET_IMD, log = () => {}, pollMs = 4000 }) {
  const chainId = Number(BigInt(await rpc('eth_chainId', [])));
  const wait = async (hash) => {
    for (;;) {
      const r = await rpc('eth_getTransactionReceipt', [hash]);
      if (r) { if (r.status !== '0x1') throw new Error('Transaction failed: ' + hash); return r; }
      await new Promise((res) => setTimeout(res, pollMs));
    }
  };
  const send = async (label, to, data, fallbackGas) => {
    const [nonce, block, tipRaw] = await Promise.all([
      rpc('eth_getTransactionCount', [deployer.address, 'latest']), rpc('eth_getBlockByNumber', ['latest', false]),
      rpc('eth_maxPriorityFeePerGas', []).catch(() => '0x3b9aca00'),
    ]);
    let gas = fallbackGas;
    try { gas = BigInt(await rpc('eth_estimateGas', [{ from: deployer.address, ...(to === '0x' ? {} : { to }), data }, 'latest'])) * 12n / 10n; } catch { /* fixed limit */ }
    const tip = BigInt(tipRaw), fee = BigInt(block.baseFeePerGas ?? '0x0') * 2n + tip;
    const { raw, hash } = await signTransaction({ chainId, nonce: BigInt(nonce), tip, fee, gas, to, data }, deployer);
    await rpc('eth_sendRawTransaction', [raw]);
    log(`${label}: sent ${hash}`);
    const receipt = await wait(hash);
    log(`${label}: confirmed in block ${Number(BigInt(receipt.blockNumber))}`);
    return receipt;
  };
  const verifier = (await send('RunVerifier', '0x', artifact('RunVerifier').creationBytecode, GAS.RunVerifier)).contractAddress;
  const args = [verifier, deployer.address, token].map((a) => encodeWord('address', a)).join('');
  const arcadeReceipt = await send('RunArcade', '0x', artifact('RunArcade').creationBytecode + args, GAS.RunArcade);
  const arcade = arcadeReceipt.contractAddress;
  const configure = keccakText('configureRoles(address,address,address)').slice(0, 10) +
    [roles.admissionAuthority, roles.scoreAuthority, roles.replayVerifier].map((a) => encodeWord('address', a)).join('');
  await send('configureRoles', arcade, configure, GAS.configureRoles);
  return { chainId, verifier, arcade, owner: deployer.address, token, roles, deploymentBlock: Number(BigInt(arcadeReceipt.blockNumber)) };
}

/** The public descriptor the site reads (deployments/chain-1.json). */
export function descriptor(result) {
  return {
    schema: 'peperun.deployment-config/1', chainId: result.chainId, network: 'mainnet',
    token: { address: result.token },
    roles: Object.fromEntries(Object.entries(result.roles).map(([k, v]) => [k, toChecksum(v)])),
    deployed: { RunVerifier: toChecksum(result.verifier), RunArcade: toChecksum(result.arcade) },
    owner: toChecksum(result.owner), deploymentBlock: result.deploymentBlock, manifest: 'deployments/manifest.json',
  };
}

async function main() {
  const command = process.argv[2];
  const env = process.env;
  if (command === 'plan') {
    console.log(['1. Deploy RunVerifier (no constructor arguments).',
      `2. Deploy RunArcade(verifier, owner = deployer, token = ${MAINNET_IMD}).`,
      '3. configureRoles(admission, score, replay): one time only, permanent.',
      'Then: write deployments/chain-1.json, rebuild the site, start the server with PEPERUN_ARCADE set.',
      'Estimated gas: about 5 million in total. Nothing is sent by "plan".'].join('\n'));
    return;
  }
  if (command !== 'broadcast') { console.error('Usage: node server/deploy.mjs plan | broadcast'); process.exitCode = 1; return; }
  for (const name of ['PEPERUN_RPC_URL', 'PEPERUN_DEPLOYER_KEY', 'PEPERUN_ADMISSION_KEY', 'PEPERUN_SCORE_KEY', 'PEPERUN_REPLAY_KEY']) if (!env[name]) throw new Error(name + ' is required');
  const rpc = httpRpc(env.PEPERUN_RPC_URL);
  const chainId = Number(BigInt(await rpc('eth_chainId', [])));
  if (chainId !== 1) throw new Error(`RPC is chain ${chainId}; this deploys to Ethereum mainnet (chain 1) only`);
  if (env.PEPERUN_CONFIRM !== 'mainnet') throw new Error('Set PEPERUN_CONFIRM=mainnet to send real, permanent mainnet transactions');
  const deployer = keyFromHex(env.PEPERUN_DEPLOYER_KEY);
  const roles = { admissionAuthority: keyFromHex(env.PEPERUN_ADMISSION_KEY).address, scoreAuthority: keyFromHex(env.PEPERUN_SCORE_KEY).address, replayVerifier: keyFromHex(env.PEPERUN_REPLAY_KEY).address };
  console.log('Deployer / owner: ' + deployer.address);
  console.log('Signer roles: ' + JSON.stringify(roles));
  const result = await deploy({ rpc, deployer, roles, log: (m) => console.log(m) });
  writeFileSync(rel('deployments/chain-1.json'), JSON.stringify(descriptor(result), null, 2) + '\n');
  console.log('\nDeployed. Wrote deployments/chain-1.json');
  console.log(`PEPERUN_ARCADE=${result.arcade}\nPEPERUN_DEPLOYMENT_BLOCK=${result.deploymentBlock}`);
}

if (import.meta.url === new URL(`file://${process.argv[1]?.replace(/\\/g, '/').replace(/^([A-Za-z]:)/, '/$1')}`).href) {
  main().catch((error) => { console.error('Deployment stopped: ' + (error?.message ?? error)); process.exitCode = 1; });
}
