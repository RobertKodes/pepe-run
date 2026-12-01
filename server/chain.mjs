// Minimal Ethereum JSON-RPC access for the arcade server: contract reads, event logs and relayed transactions.
import { encodeWord, keccakText, isHex } from '../backend/protocol/hashing.mjs';
import { signTransaction, encodeScore, SETTLE } from '../services/settlement/codec.mjs';

export const EPOCH_ANCHOR = 331_200;
export const WEEK = 604_800;
export const ENTRY_CUTOFF_OFFSET = WEEK - 1_800;
export const epochOf = (t) => Math.floor((t - EPOCH_ANCHOR) / WEEK);
export const epochStart = (e) => EPOCH_ANCHOR + e * WEEK;
export const epochEnd = (e) => epochStart(e) + WEEK;
export const entryCutoff = (e) => epochStart(e) + ENTRY_CUTOFF_OFFSET;

const sel = (sig) => keccakText(sig).slice(0, 10);
const words = (data) => (data.length - 2) / 64 | 0;
const word = (data, i) => data.slice(2 + i * 64, 66 + i * 64);
const uintAt = (data, i) => BigInt('0x' + word(data, i));
const addrAt = (data, i) => '0x' + word(data, i).slice(24);
const q = (n) => '0x' + BigInt(n).toString(16);

export const TOPIC = Object.freeze({
  AdmissionConsumed: keccakText('AdmissionConsumed(uint256,address,uint256,uint8,uint256,uint256,bytes32,bytes32,bytes32,bytes32)'),
  EntryPurchased: keccakText('EntryPurchased(uint256,address,uint256,bool,uint256)'),
  SkinPurchased: keccakText('SkinPurchased(address,uint256,uint256)'),
  RoyalPurchased: keccakText('RoyalPurchased(address,uint256,uint256)'),
  Distributed: keccakText('Distributed(uint256,uint256,uint256,uint256)'),
  ScoreRecorded: keccakText('ScoreRecorded(uint256,address,uint256,uint256,bytes32)'),
  WeekSettled: keccakText('WeekSettled(uint256,uint256,address,uint256)'),
  JackpotRolledOver: keccakText('JackpotRolledOver(uint256,uint256,uint256)'),
  PayoutDeferred: keccakText('PayoutDeferred(uint256,address,uint256)'),
  PayoutClaimed: keccakText('PayoutClaimed(address,uint256)'),
});

/** JSON-RPC over HTTP(S). One retry on transport failure; RPC errors are thrown with their code. */
export function httpRpc(url, { fetch = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  let id = 0;
  return async function rpc(method, params = []) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error('RPC HTTP ' + res.status);
        const body = await res.json();
        if (body.error) throw Object.assign(new Error('RPC error ' + (body.error.code ?? '')), { rpc: true, code: body.error.code, data: body.error.data });
        return body.result;
      } catch (error) {
        lastError = error;
        if (error.rpc) throw error;
      }
    }
    throw lastError;
  };
}

export function createChain({ rpc, arcade, chainId = 1 }) {
  if (!isHex(arcade, 20)) throw new Error('arcade address required');
  arcade = arcade.toLowerCase();
  const call = (data, block = 'latest') => rpc('eth_call', [{ to: arcade, data }, block]);
  const read = async (sig, types = [], values = [], block) => call(sel(sig) + types.map((t, i) => encodeWord(t, values[i])).join(''), block);
  let sending = Promise.resolve();

  const api = {
    arcade, chainId,
    async head() {
      const b = await rpc('eth_getBlockByNumber', ['latest', false]);
      return { number: Number(BigInt(b.number)), timestamp: Number(BigInt(b.timestamp)), hash: b.hash, baseFee: b.baseFeePerGas ? BigInt(b.baseFeePerGas) : 0n };
    },
    async blockHash(number) {
      const b = await rpc('eth_getBlockByNumber', [q(number), false]);
      return b ? b.hash.toLowerCase() : null;
    },
    async rpcChainId() { return Number(BigInt(await rpc('eth_chainId', []))); },
    async code(address) { return rpc('eth_getCode', [address, 'latest']); },
    async address(sig) { return addrAt(await read(sig), 0); },
    async uint(sig, types, values) { return uintAt(await read(sig, types, values), 0); },
    async bytes32(sig) { return '0x' + word(await read(sig), 0); },
    async bool(sig, types, values) { return uintAt(await read(sig, types, values), 0) === 1n; },
    async entry(entryId) {
      const d = await read('entryOf(uint256)', ['uint256'], [entryId]);
      if (words(d) < 8) throw new Error('entryOf: short return');
      return {
        wallet: addrAt(d, 0), epoch: Number(uintAt(d, 1)), royal: uintAt(d, 2) === 1n, scored: uintAt(d, 3) === 1n,
        entryBlock: Number(uintAt(d, 4)), skin: Number(uintAt(d, 5)), seedCommitment: '0x' + word(d, 6), rulesHash: '0x' + word(d, 7),
      };
    },
    async week(epoch) {
      const d = await read('weekOf(uint256)', ['uint256'], [epoch]);
      return { pot: uintAt(d, 0), bestEntryId: uintAt(d, 1), bestMeters: uintAt(d, 2), settled: uintAt(d, 3) === 1n };
    },
    async logs(fromBlock, toBlock) {
      return rpc('eth_getLogs', [{ address: arcade, fromBlock: q(fromBlock), toBlock: q(toBlock), topics: [Object.values(TOPIC)] }]);
    },
    /** Sign and broadcast one transaction to the arcade from `signer`. Serialized so nonces never collide. */
    send(signer, data) {
      const run = sending.then(async () => {
        const from = signer.address;
        const [nonce, head, gasEstimate, tipRaw] = await Promise.all([
          rpc('eth_getTransactionCount', [from, 'pending']), api.head(),
          rpc('eth_estimateGas', [{ from, to: arcade, data }, 'latest']),
          rpc('eth_maxPriorityFeePerGas', []).catch(() => '0x3b9aca00'),
        ]);
        const tip = BigInt(tipRaw);
        const fee = head.baseFee * 2n + tip;
        const gas = BigInt(gasEstimate) * 13n / 10n + 20_000n;
        const { raw, hash } = await signTransaction({ chainId, nonce: BigInt(nonce), tip, fee, gas, to: arcade, data }, signer);
        await rpc('eth_sendRawTransaction', [raw]);
        return hash;
      });
      sending = run.catch(() => {});
      return run;
    },
    async receipt(hash) { return rpc('eth_getTransactionReceipt', [hash]); },
    async balance(address) { return BigInt(await rpc('eth_getBalance', [address, 'latest'])); },
  };
  return Object.freeze(api);
}

export const calldata = Object.freeze({ submitScore: encodeScore, settle: () => SETTLE });

/** Decode one arcade log into a plain event, or null for an unknown topic. */
export function decodeLog(log) {
  const [t0, t1, t2, t3] = log.topics;
  const d = log.data;
  const meta = { block: Number(BigInt(log.blockNumber)), tx: log.transactionHash, logIndex: Number(BigInt(log.logIndex ?? '0x0')) };
  const topicAddr = (t) => '0x' + t.slice(26).toLowerCase();
  const n = (t) => BigInt(t);
  switch (t0) {
    case TOPIC.AdmissionConsumed:
      return { ...meta, name: 'AdmissionConsumed', entryId: n(t1).toString(), wallet: topicAddr(t2), epoch: Number(n(t3)),
        action: Number(uintAt(d, 0)), sku: Number(uintAt(d, 1)), nonce: uintAt(d, 2).toString(), seedCommitment: '0x' + word(d, 3) };
    case TOPIC.EntryPurchased:
      return { ...meta, name: 'EntryPurchased', entryId: n(t1).toString(), wallet: topicAddr(t2), epoch: Number(n(t3)), royal: uintAt(d, 0) === 1n, price: uintAt(d, 1).toString() };
    case TOPIC.SkinPurchased:
      return { ...meta, name: 'SkinPurchased', wallet: topicAddr(t1), sku: Number(n(t2)), price: uintAt(d, 0).toString() };
    case TOPIC.RoyalPurchased:
      return { ...meta, name: 'RoyalPurchased', wallet: topicAddr(t1), epoch: Number(n(t2)), price: uintAt(d, 0).toString() };
    case TOPIC.Distributed:
      return { ...meta, name: 'Distributed', epoch: Number(n(t1)), jackpot: uintAt(d, 0).toString(), sunk: uintAt(d, 1).toString(), developer: uintAt(d, 2).toString() };
    case TOPIC.ScoreRecorded:
      return { ...meta, name: 'ScoreRecorded', entryId: n(t1).toString(), wallet: topicAddr(t2), epoch: Number(n(t3)), meters: Number(uintAt(d, 0)) };
    case TOPIC.WeekSettled:
      return { ...meta, name: 'WeekSettled', epoch: Number(n(t1)), winnerEntryId: n(t2).toString(), winner: topicAddr(t3), amount: uintAt(d, 0).toString() };
    case TOPIC.JackpotRolledOver:
      return { ...meta, name: 'JackpotRolledOver', epoch: Number(n(t1)), toEpoch: Number(n(t2)), amount: uintAt(d, 0).toString() };
    case TOPIC.PayoutDeferred:
      return { ...meta, name: 'PayoutDeferred', epoch: Number(n(t1)), winner: topicAddr(t2), amount: uintAt(d, 0).toString() };
    case TOPIC.PayoutClaimed:
      return { ...meta, name: 'PayoutClaimed', winner: topicAddr(t1), amount: uintAt(d, 0).toString() };
    default: return null;
  }
}
