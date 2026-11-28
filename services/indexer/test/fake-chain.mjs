// In-memory Ethereum JSON-RPC simulator for indexer tests. It models only what the indexer reads:
// blocks, finality, RunArcade logs, receipts, transactions, eth_call views and code. Test-only
// addresses are derived from labels so no real address is invented.
import { keccakText } from '../../../backend/protocol/hashing.mjs';
import { RULES_HASH } from '../../../backend/protocol/rules.mjs';
import { encodeLog, encodeWord, SELECTORS, MAINNET_IMD, SINK, DEV, ADMISSION_TUPLE, decodeWord, decodeLog } from '../abi.mjs';

export const label = (s) => keccakText(`indexer-test:${s}`);
export const testAddress = (s) => '0x' + label(s).slice(26);
const qty = (n) => '0x' + BigInt(n).toString(16);
const UNIT = 10n ** 18n;

export class FakeChain {
  constructor({ chainId = 1, deployBlock = 5, imd = MAINNET_IMD, baseTimestamp = 1_796_000_000 } = {}) {
    this.chainId = chainId; this.deployBlock = deployBlock; this.imd = imd; this.baseTimestamp = baseTimestamp;
    this.arcade = testAddress('arcade'); this.verifier = testAddress('verifier');
    this.blocks = []; this.salt = 0; this.finalized = 0; this.pending = []; this.txCounter = 0;
    this.overrides = {};
    this.mine(); // genesis
    while (this.blocks.length <= deployBlock) this.mine();
  }
  get head() { return this.blocks.length - 1; }
  mine(txs = this.pending.splice(0)) {
    const number = this.blocks.length, parentHash = number ? this.blocks[number - 1].hash : '0x' + '00'.repeat(32);
    const hash = label(`block:${number}:${this.salt}`);
    let logIndex = 0;
    const built = txs.map((t, txIndex) => ({ ...t, txIndex, logs: t.status === 0 ? [] : t.logs.map(l => ({ ...l, logIndex: logIndex++ })) }));
    this.blocks.push({ number, hash, parentHash, timestamp: this.baseTimestamp + number * 12, txs: built });
    return this.blocks[number];
  }
  mineN(n) { for (let i = 0; i < n; i++) this.mine(); }
  finalize(n = this.head) { this.finalized = n; }
  /** Replace every block from `n` up with a new branch of the same height (no transactions). */
  fork(n, { keepTxs = false } = {}) {
    const old = this.blocks.splice(n);
    this.salt++;
    for (const b of old) this.mine(keepTxs ? b.txs.map(({ txIndex, ...t }) => ({ ...t, logs: t.logs.map(({ logIndex, ...l }) => l) })) : []);
  }
  nowMs() { return (this.blocks[this.finalized].timestamp + 30) * 1000; }

  // ---------------------------------------------------------------- transactions
  #tx(from, to, input, logs, status = 1) {
    const hash = label(`tx:${this.txCounter++}`);
    this.pending.push({ hash, from, to, input, logs: logs.map(([name, args]) => (name === 'Transfer' ? args : { address: this.arcade, ...encodeLog(name, args) })), status });
    return hash;
  }
  purchase({ wallet, action, sku = 0, epoch, nonce, entryId = 0, royal = false, seedCommitment = label(`seed:${nonce}`), termsHash = label('terms'),
    policyHash = label('policy'), expiry = 1_900_000_000, rulesHash = RULES_HASH, price, distribution, viaContract = false, extraLogs = [] }) {
    const p = price ?? UNIT * ({ 1: 1n, 2: 5n, 3: 10n })[action];
    const admission = { wallet, action, sku, epoch, nonce, expiry, rulesHash, termsHash, policyHash, seedCommitment };
    const sig = '00'.repeat(65);
    const input = SELECTORS.purchase + ADMISSION_TUPLE.map(([t, n]) => encodeWord(t, admission[n])).join('') + encodeWord('uint256', 11 * 32)
      + encodeWord('uint256', 65) + sig.padEnd(192, '0');
    const sale = action === 1 ? ['EntryPurchased', { entryId, wallet, epoch, royal, price: p }]
      : action === 2 ? ['SkinPurchased', { wallet, sku, price: p }] : ['RoyalPurchased', { wallet, epoch, price: p }];
    const logs = [sale, ['AdmissionConsumed', { entryId, wallet, epoch, action, sku, nonce, seedCommitment, rulesHash, termsHash, policyHash }],
      ...[[wallet, this.arcade, p], [this.arcade, SINK, p / 4n], [this.arcade, DEV, p / 4n]].map(([from, to, amount]) =>
        ['Transfer', { address: this.imd, topics: [keccakText('Transfer(address,address,uint256)'), '0x' + encodeWord('address', from),
          '0x' + encodeWord('address', to)], data: '0x' + encodeWord('uint256', amount) }]),
      ['Distributed', distribution ?? { epoch, jackpot: p / 2n, burned: p / 4n, developer: p / 4n }], ...extraLogs];
    const hash = this.#tx(wallet, viaContract ? testAddress('relayer') : this.arcade, viaContract ? '0x12345678' : '0x' + input.slice(2), logs);
    return { hash, admission };
  }
  score({ entryId, wallet, epoch, distanceMeters, replayHash = label(`replay:${entryId}`) }) {
    return this.#tx(testAddress('relay'), this.arcade, '0x', [['ScoreRecorded', { entryId, wallet, epoch, distanceMeters, replayHash }]]);
  }
  settle({ epoch, winnerEntryId, winner, amount }) {
    return this.#tx(testAddress('relay'), this.arcade, '0x', [winnerEntryId
      ? ['WeekSettled', { epoch, winnerEntryId, winner, amount }] : ['JackpotRolledOver', { fromEpoch: epoch, toEpoch: BigInt(epoch) + 1n, amount }]]);
  }
  donation({ epoch, amount }) { return this.#tx(testAddress('relay'), this.arcade, '0x', [['DonationAbsorbed', { epoch, amount }]]); }
  configureRoles({ admissionAuthority, scoreAuthority, replayVerifier }) {
    return this.#tx(testAddress('owner'), this.arcade, '0x', [['RolesConfigured', { admissionAuthority, scoreAuthority, replayVerifier }]]);
  }
  setPurchasesPaused({ paused }) { return this.#tx(testAddress('owner'), this.arcade, '0x', [['PurchasesPausedSet', { paused }]]); }
  deferPayout({ epoch, winner, amount }) { return this.#tx(testAddress('relay'), this.arcade, '0x', [['PayoutDeferred', { epoch, winner, amount }]]); }
  claimPayout({ winner, amount }) { return this.#tx(testAddress('relay'), this.arcade, '0x', [['PayoutClaimed', { winner, amount }]]); }

  // ---------------------------------------------------------------- state
  #byHash(h) { const b = this.blocks.find(b => b.hash === h); if (!b) throw rpcErr(-32000, 'header not found'); return b; }
  #entries(upTo) {
    const m = new Map();
    for (const b of this.blocks.slice(0, upTo + 1)) for (const t of b.txs) {
      const sale = t.logs.find(l => l.topics[0] === encodeLog('EntryPurchased', { entryId: 1, wallet: SINK, epoch: 0, royal: false, price: 0 }).topics[0]);
      if (!sale) continue;
      const adm = t.logs.find(l => l.logIndex === sale.logIndex + 1);
      const w = adm.data.slice(2).match(/.{64}/g);
      m.set(BigInt(sale.topics[1]), { wallet: '0x' + sale.topics[2].slice(26), epoch: BigInt(sale.topics[3]), royal: sale.data.slice(2, 66).endsWith('1'),
        entryBlock: b.number, skin: BigInt('0x' + w[1]), seedCommitment: '0x' + w[3], rulesHash: '0x' + w[4] });
    }
    return m;
  }
  #call(to, data, blockNumber) {
    const sel = data.slice(0, 10), arg = data.slice(10);
    const word = (t, v) => '0x' + encodeWord(t, v);
    if (to === this.verifier && sel === SELECTORS.RULES_HASH) return word('bytes32', this.overrides.verifierRulesHash ?? RULES_HASH);
    if (to !== this.arcade || blockNumber < this.deployBlock) return '0x';
    const events = this.blocks.slice(0, blockNumber + 1).flatMap(b => b.txs.flatMap(t => t.logs.filter(l => l.address === this.arcade).map(decodeLog)));
    switch (sel) {
      case SELECTORS.IMD: return word('address', this.overrides.imd ?? this.imd);
      case SELECTORS.VERIFIER: return word('address', this.verifier);
      case SELECTORS.RULES_HASH: return word('bytes32', RULES_HASH);
      case SELECTORS.UNIT: return word('uint256', UNIT);
      case SELECTORS.SINK: return word('address', SINK);
      case SELECTORS.DEV: return word('address', DEV);
      case SELECTORS.lastEntryId: return word('uint256', [...this.#entries(blockNumber).keys()].at(-1) ?? 0n);
      case SELECTORS.liabilities: return word('uint256', events.reduce((sum, { name, args: a }) =>
        sum + (name === 'Distributed' ? BigInt(a.jackpot) : name === 'DonationAbsorbed' ? BigInt(a.amount) : name === 'WeekSettled' ? -BigInt(a.amount) : 0n), 0n));
      case SELECTORS.entryOf: {
        const e = this.#entries(blockNumber).get(BigInt(decodeWord('uint256', arg)));
        const z = '0x' + '00'.repeat(32);
        const v = e ?? { wallet: '0x' + '00'.repeat(20), epoch: 0, royal: false, entryBlock: 0, skin: 0, seedCommitment: z, rulesHash: z };
        const tamper = this.overrides.entryOf ?? (x => x);
        const t = tamper({ ...v });
        return '0x' + [encodeWord('address', t.wallet), encodeWord('uint64', t.epoch), encodeWord('bool', t.royal), encodeWord('bool', false),
          encodeWord('uint64', t.entryBlock), encodeWord('uint256', t.skin), encodeWord('bytes32', t.seedCommitment), encodeWord('bytes32', t.rulesHash)].join('');
      }
      case SELECTORS.skinMask: {
        const wallet = decodeWord('address', arg);
        return word('uint256', events.filter(e => e.name === 'SkinPurchased' && e.args.wallet === wallet)
          .reduce((mask, e) => mask | (1n << BigInt(e.args.sku)), 0n));
      }
      case SELECTORS.royalEpochPlusOne: {
        const wallet = decodeWord('address', arg);
        const last = events.filter(e => e.name === 'RoyalPurchased' && e.args.wallet === wallet).at(-1);
        return word('uint256', last ? BigInt(last.args.epoch) + 1n : 0n);
      }
      case SELECTORS.weekOf: {
        const epoch = decodeWord('uint256', arg);
        let pot = 0n, bestEntryId = 0n, bestMeters = 0n, settled = false;
        for (const { name, args: a } of events) {
          if (a.epoch === epoch) {
            if (name === 'Distributed') pot += BigInt(a.jackpot);
            if (name === 'DonationAbsorbed') pot += BigInt(a.amount);
            if (name === 'ScoreRecorded' && (!bestEntryId || BigInt(a.distanceMeters) > bestMeters ||
                (BigInt(a.distanceMeters) === bestMeters && BigInt(a.entryId) < bestEntryId))) {
              bestEntryId = BigInt(a.entryId); bestMeters = BigInt(a.distanceMeters);
            }
            if (name === 'WeekSettled') { pot = 0n; settled = true; }
          }
          if (name === 'JackpotRolledOver') {
            if (a.toEpoch === epoch) pot += BigInt(a.amount);
            if (a.fromEpoch === epoch) { pot = 0n; settled = true; }
          }
        }
        return '0x' + [encodeWord('uint256', pot), encodeWord('uint256', bestEntryId), encodeWord('uint256', bestMeters), encodeWord('bool', settled)].join('');
      }
      default: throw rpcErr(3, 'execution reverted');
    }
  }
  #rpcBlock(b) { return b && { number: qty(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: qty(b.timestamp), transactions: b.txs.map(t => t.hash) }; }
  #rpcLog(b, t, l) { return { address: l.address, blockNumber: qty(b.number), blockHash: b.hash, transactionHash: t.hash, transactionIndex: qty(t.txIndex), logIndex: qty(l.logIndex), topics: l.topics, data: l.data, removed: false }; }
  #findTx(h) { for (const b of this.blocks) for (const t of b.txs) if (t.hash === h) return [b, t]; return [null, null]; }

  handle(method, params) {
    switch (method) {
      case 'eth_chainId': return qty(this.chainId);
      case 'eth_getBlockByNumber': {
        const [tag] = params;
        const n = tag === 'finalized' ? this.finalized : tag === 'latest' ? this.head : Number(BigInt(tag));
        return this.#rpcBlock(this.blocks[n]) ?? null;
      }
      case 'eth_getCode': {
        const [a, { blockHash }] = params; const b = this.#byHash(blockHash);
        if (a === this.verifier) return '0x6001';
        return a === this.arcade && b.number >= this.deployBlock ? '0x6002' : '0x';
      }
      case 'eth_call': { const [{ to, data }, { blockHash }] = params; return this.#call(to, data, this.#byHash(blockHash).number); }
      case 'eth_getLogs': {
        const [{ address, topics, fromBlock, toBlock }] = params;
        const from = Number(BigInt(fromBlock)), to = Number(BigInt(toBlock));
        if (this.overrides.maxRange && to - from + 1 > this.overrides.maxRange) throw rpcErr(-32005, 'query returned more than 10000 results');
        const out = [];
        for (const b of this.blocks.slice(from, to + 1)) for (const t of b.txs) for (const l of t.logs) {
          if (l.address === address && topics[0].includes(l.topics[0])) out.push(this.#rpcLog(b, t, l));
        }
        return out;
      }
      case 'eth_getTransactionReceipt': {
        const [b, t] = this.#findTx(params[0]); if (!t) return null;
        return { transactionHash: t.hash, transactionIndex: qty(t.txIndex), blockHash: b.hash, blockNumber: qty(b.number), status: qty(t.status), to: t.to, logs: t.logs.map(l => this.#rpcLog(b, t, l)) };
      }
      case 'eth_getTransactionByHash': {
        const [b, t] = this.#findTx(params[0]); if (!t) return null;
        return { hash: t.hash, blockHash: b.hash, blockNumber: qty(b.number), from: t.from, to: t.to, input: t.input };
      }
      default: throw rpcErr(-32601, 'method not found');
    }
  }
  /** A provider view of this chain. `tamper(method, params, result)` may rewrite results per provider. */
  provider(name, { tamper, chainId } = {}) {
    const chain = this;
    return {
      name, calls: [],
      async request(method, params) {
        this.calls.push(method);
        if (method === 'eth_chainId' && chainId !== undefined) return qty(chainId);
        let r = chain.handle(method, structuredClone(params));
        if (tamper) r = tamper(method, params, structuredClone(r));
        return r;
      },
    };
  }
}
export function rpcErr(code, message) { const e = new Error(message); e.code = 'RPC_ERROR'; e.details = { code }; return e; }
export { UNIT };
