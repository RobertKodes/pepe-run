// Local test chain for development and demos: the real compiled contracts in an in-process EVM, a stand-in
// IMD token and one pre-funded test wallet. Nothing here touches a real network and no real key is involved.
import { randomBytes } from 'node:crypto';
import { localChain } from '../test/integration/local-chain.mjs';
import { encodeCall } from '../web/js/chain/abi.mjs';
import { signTransaction } from '../services/settlement/codec.mjs';
import { MAINNET_IMD } from '../services/indexer/abi.mjs';
import { personalMessageDigest } from '../backend/admission/secp256k1.mjs';
import { keyFromHex } from './keys.mjs';

const newKey = () => keyFromHex('0x' + randomBytes(32).toString('hex'));
const UNIT = 10n ** 18n;

export async function createDevChain({ now = () => Math.floor(Date.now() / 1000), blockSeconds = 4, players = 1 } = {}) {
  const evm = await localChain(now());
  const keys = { deployer: newKey(), admission: newKey(), score: newKey(), replay: newKey(), relay: newKey() };
  const wallets = Array.from({ length: players }, newKey);
  for (const k of [keys.deployer, keys.relay, ...wallets]) await evm.fund(k);
  const verifier = (await evm.deploy(keys.deployer, 'RunVerifier')).contractAddress;
  const arcade = (await evm.deploy(keys.deployer, 'RunArcade', [verifier, keys.deployer.address, MAINNET_IMD])).contractAddress;
  await evm.tx(keys.deployer, arcade, encodeCall('configureRoles(address,address,address)', ['address', 'address', 'address'],
    [keys.admission.address, keys.score.address, keys.replay.address]));
  for (const w of wallets) await evm.mint(keys.deployer, w.address, 500n * UNIT);

  // Keep producing blocks so chain time follows the wall clock.
  const tipTime = async () => Number(BigInt((await evm.rpc('eth_getBlockByNumber', ['latest', false])).timestamp));
  let mining = false;
  const timer = setInterval(async () => {
    if (mining) return;
    mining = true;
    try { await evm.advance(Math.max(now(), (await tipTime()) + 1)); } catch { /* next tick retries */ } finally { mining = false; }
  }, blockSeconds * 1000);
  timer.unref?.();

  const byAddress = new Map(wallets.map((w) => [w.address, w]));
  /** Wallet-style JSON-RPC for the browser's test wallet: accounts are unlocked, everything else is the EVM. */
  async function rpc(method, params = []) {
    try {
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return wallets.map((w) => w.address);
        case 'wallet_switchEthereumChain': return null;
        case 'eth_sendTransaction': {
          const [tx] = params;
          const signer = byAddress.get(String(tx?.from).toLowerCase());
          if (!signer) throw new Error('unknown test account');
          const nonce = BigInt(await evm.rpc('eth_getTransactionCount', [signer.address, 'latest']));
          const { raw } = await signTransaction({ chainId: 1, nonce, tip: 10n ** 9n, fee: 10n ** 10n, gas: 8_000_000n, to: tx.to, data: tx.data ?? '0x' }, signer);
          return await evm.rpc('eth_sendRawTransaction', [raw]);
        }
        case 'personal_sign': {
          const signer = byAddress.get(String(params[1]).toLowerCase());
          if (!signer) throw new Error('unknown test account');
          return await signer.signDigest(personalMessageDigest(Buffer.from(String(params[0]).slice(2), 'hex').toString('utf8')));
        }
        default: return await evm.rpc(method, params);
      }
    } catch (error) { throw Object.assign(new Error(error.message), { dev: true }); }
  }
  return {
    evm, keys, wallets, arcade, verifier, token: MAINNET_IMD, rpc,
    wallet: wallets[0].address,
    close() { clearInterval(timer); },
  };
}
