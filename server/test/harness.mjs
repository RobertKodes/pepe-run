// Shared fixture: the real compiled contracts in an in-process EVM, a funded player set and a running arcade core.
import { randomBytes } from 'node:crypto';
import { localChain } from '../../test/integration/local-chain.mjs';
import { encodeCall } from '../../web/js/chain/abi.mjs';
import { MAINNET_IMD } from '../../services/indexer/abi.mjs';
import { keyFromHex } from '../keys.mjs';
import { createChain, epochStart, epochOf, TOPIC } from '../chain.mjs';
import { createStore } from '../store.mjs';
import { createArcade } from '../arcade.mjs';

export const UNIT = 10n ** 18n;
export const SINK = '0x000000000000000000000000000000000000dead';
export const DEV = '0x83027ad9d0d5374335086c539dadd1db983441b0';
export const newKey = () => keyFromHex('0x' + randomBytes(32).toString('hex'));
export const hex32 = () => '0x' + randomBytes(32).toString('hex');

export async function world({ players = 2, storeFile = null, genesis } = {}) {
  // Start two days into a week so purchases are open and the close is reachable.
  const t0 = genesis ?? epochStart(epochOf(1_800_000_000)) + 2 * 86_400;
  const evm = await localChain(t0);
  const keys = { deployer: newKey(), admission: newKey(), score: newKey(), replay: newKey(), relay: newKey() };
  const wallets = Array.from({ length: players }, newKey);
  for (const k of [keys.deployer, keys.relay, ...wallets]) await evm.fund(k);
  const verifier = (await evm.deploy(keys.deployer, 'RunVerifier')).contractAddress;
  const arcadeAddress = (await evm.deploy(keys.deployer, 'RunArcade', [verifier, keys.deployer.address, MAINNET_IMD])).contractAddress;
  await evm.tx(keys.deployer, arcadeAddress, encodeCall('configureRoles(address,address,address)', ['address', 'address', 'address'],
    [keys.admission.address, keys.score.address, keys.replay.address]));
  for (const w of wallets) await evm.mint(keys.deployer, w.address, 1000n * UNIT);

  let clock = t0 * 1000;
  const chain = createChain({ rpc: evm.rpc, arcade: arcadeAddress });
  const store = createStore(storeFile);
  const arcade = createArcade({ chain, store, keys, now: () => clock, reorgDepth: 0, confirmations: 1 });
  await arcade.init();
  return {
    evm, keys, wallets, chain, store, arcade, arcadeAddress, verifier, t0,
    tick(seconds) { clock += seconds * 1000; },
    get clock() { return clock; },
    balance: (who) => evm.tokenRead('balanceOf', ['address'], [who]),
    /** Approve the exact price and send the purchase the way the site does. Returns the receipt. */
    async buy(wallet, quote) {
      await evm.approve(wallet, arcadeAddress, BigInt(quote.price));
      return evm.buy(wallet, arcadeAddress, quote);
    },
    /** Mine empty blocks (one second each). */
    async mine(n = 1) { for (let i = 0; i < n; i++) await evm.tx(keys.deployer, MAINNET_IMD, encodeCall('approve(address,uint256)', ['address', 'uint256'], [SINK, 0n])); },
  };
}

export function entryIdOf(receipt) {
  const topic = receipt.logs.find((l) => l.topics[0] === TOPIC.EntryPurchased);
  return BigInt(topic.topics[1]).toString();
}
