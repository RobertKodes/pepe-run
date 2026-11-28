import { isHex, fail, RULES_HASH, keccak256 } from '../../backend/protocol/index.mjs';
import { decodeEntry, decodeLog, decodeSingle, decodeWeek, encodeCall, EVENTS, TOPICS } from '../indexer/abi.mjs';
import { JsonRpcClient, ProviderQuorum, parseQty } from '../indexer/rpc.mjs';
import { createChainEvidence } from '../verifier/chain.mjs';
import { quantity, selector, uint } from './codec.mjs';

const field = (name, type) => async (chain, head) =>
  decodeSingle(type, await chain.view(selector(name + '()'), head));

export class SettlementChain {
  constructor({ chainId, arcade, verifier, arcadeCodeHash, verifierCodeHash, rpc, fetchImpl }) {
    if (![1, 11155111].includes(chainId) || ![arcade, verifier].every(a => isHex(a, 20) && BigInt(a)) ||
        arcade.toLowerCase() === verifier.toLowerCase() ||
        ![arcadeCodeHash, verifierCodeHash].every(h => isHex(h, 32) && BigInt(h)) || rpc?.length !== 2 ||
        new URL(rpc[0].url).hostname === new URL(rpc[1].url).hostname) fail('CHAIN_CONFIG');
    this.chainId = chainId;
    this.arcade = arcade.toLowerCase();
    this.verifier = verifier.toLowerCase();
    this.arcadeCodeHash = arcadeCodeHash.toLowerCase();
    this.verifierCodeHash = verifierCodeHash.toLowerCase();
    this.providers = rpc.map(p => new JsonRpcClient({ name: p.name, url: p.url, fetchImpl }));
    this.quorum = new ProviderQuorum(this.providers, { chainId });
    this.evidence = createChainEvidence({ quorum: this.quorum, arcade: this.arcade });
  }

  async view(data, head, to = this.arcade) { return this.quorum.call(to, data, head.hash); }
  async entry(id, head) { return decodeEntry(await this.view(encodeCall('entryOf', ['uint256'], [id]), head)); }
  async week(epoch, head) { return decodeWeek(await this.view(encodeCall('weekOf', ['uint256'], [epoch]), head)); }
  async end(epoch, head) {
    return Number(decodeSingle('uint256', await this.view(selector('epochEnd(uint256)') + BigInt(epoch).toString(16).padStart(64, '0'), head)));
  }
  async next(head) { return field('nextUnsettledEpoch', 'uint256')(this, head); }

  async unpaid(winner, head) {
    return decodeSingle('uint256', await this.view(encodeCall('unpaid', ['address'], [winner]), head));
  }

  async contractIdentity(head) {
    const [code, verifierCode, verifier, rules, verifierRules] = await Promise.all([
      this.quorum.code(this.arcade, head.hash), this.quorum.code(this.verifier, head.hash),
      field('VERIFIER', 'address')(this, head), field('RULES_HASH', 'bytes32')(this, head),
      this.view(selector('RULES_HASH()'), head, this.verifier).then(x => decodeSingle('bytes32', x)),
    ]);
    if (code === '0x' || verifierCode === '0x' || keccak256(code) !== this.arcadeCodeHash ||
        keccak256(verifierCode) !== this.verifierCodeHash || verifier !== this.verifier || rules !== RULES_HASH ||
        verifierRules !== RULES_HASH) fail('CONTRACT_IDENTITY');
  }

  async identity(head) {
    const [, authority, replay, admission] = await Promise.all([
      this.contractIdentity(head),
      field('SCORE_AUTHORITY', 'address')(this, head), field('REPLAY_VERIFIER', 'address')(this, head),
      field('ADMISSION_AUTHORITY', 'address')(this, head),
    ]);
    if (![authority, replay, admission].every(a => BigInt(a)) ||
        new Set([authority, replay, admission]).size !== 3) fail('CONTRACT_IDENTITY');
    return { authority, replay, admission };
  }

  async *deferredWinners(fromBlock, toBlock) {
    for await (const log of this.logs(fromBlock, toBlock, [EVENTS.PayoutDeferred.topic0])) {
      const { name, args } = decodeLog(log) ?? {};
      if (name !== 'PayoutDeferred' || !BigInt(args.amount) ||
          (await this.quorum.blockByNumber(log.blockNumber)).hash !== log.blockHash) fail('DEFERRAL_LOG_MISMATCH');
      yield args.winner;
    }
  }

  async heads() {
    await this.quorum.verifyChain();
    const [a, b] = await Promise.all(this.providers.map(p => p.request('eth_getBlockByNumber', ['latest', false])));
    const [latest, finalized] = await Promise.all([
      this.quorum.blockByNumber(Math.min(parseQty(a?.number), parseQty(b?.number))),
      this.quorum.finalizedHead(),
    ]);
    if (latest.number < finalized.number || latest.timestamp < finalized.timestamp) fail('RPC_HEAD_ORDER');
    if ((await this.quorum.blockByNumber(finalized.number)).hash !== finalized.hash) fail('RPC_HEAD_ORDER');
    return { latest, finalized };
  }

  async simulate(data, from, head) {
    const tx = { to: this.arcade, from, data };
    const block = { blockHash: head.hash, requireCanonical: true };
    const results = await Promise.all(this.providers.map(p => p.request('eth_call', [tx, block])));
    if (results[0] !== results[1]) fail('SIMULATION_DISAGREEMENT');
    return results[0];
  }

  async signerCode(from, head) { return this.quorum.code(from, head.hash); }

  async nonce(from, head) {
    const block = { blockHash: head.hash, requireCanonical: true };
    const [a, b] = await Promise.all(this.providers.map(async p => uint(await p.request('eth_getTransactionCount', [from, block]))));
    if (a !== b) fail('NONCE_DISAGREEMENT');
    return a;
  }

  async hasUnknownPending(from, nonce) {
    const counts = await Promise.all(this.providers.map(async p => uint(await p.request('eth_getTransactionCount', [from, 'pending']))));
    return counts.some(count => count > nonce);
  }

  async pricing(from, to, data, head, previous, limits) {
    const tx = { from, to, data };
    const p = this.providers[0];
    const [gas, block, tip, balance] = await Promise.all([
      p.request('eth_estimateGas', [tx, quantity(head.number)]).then(uint),
      p.request('eth_getBlockByHash', [head.hash, false]),
      p.request('eth_maxPriorityFeePerGas').then(uint),
      p.request('eth_getBalance', [from, { blockHash: head.hash, requireCanonical: true }]).then(uint),
    ]);
    const bump = n => BigInt(n) * 9n / 8n + 1n;
    const latestTip = tip > 0n ? tip : 1n;
    const max = (a, b) => a > b ? a : b;
    const priority = previous ? max(bump(previous.tip), latestTip) : latestTip;
    const market = 2n * uint(block?.baseFeePerGas) + priority;
    const fee = previous ? max(bump(previous.fee), market) : market;
    const padded = (gas * 120n + 99n) / 100n;
    if (!gas || padded > limits.gas || fee > limits.fee || balance < padded * fee) fail('FUNDING_OR_FEE_CAP');
    return { gas: padded, fee, tip: priority };
  }

  async send(attempt) {
    const results = await Promise.allSettled(this.providers.map(async p => {
      if (await p.request('eth_sendRawTransaction', [attempt.raw]) !== attempt.hash) fail('TX_HASH_MISMATCH');
    }));
    if (results.some(r => r.reason?.code === 'TX_HASH_MISMATCH')) fail('TX_HASH_MISMATCH');
    if (results.every(r => r.status === 'rejected')) fail('BROADCAST_UNCONFIRMED');
  }

  async receipt(attempt, heads) {
    const responses = await Promise.all(this.providers.map(p => p.request('eth_getTransactionReceipt', [attempt.hash])));
    if (!responses.every(Boolean)) return null;
    const r = await this.quorum.receipt(attempt.hash);
    if (r.transactionHash !== attempt.hash || r.to !== attempt.to || ![0, 1].includes(r.status)) fail('RECEIPT_IDENTITY');
    if (r.blockNumber > heads.latest.number) return null;
    const block = await this.quorum.blockByNumber(r.blockNumber);
    if (block.hash !== r.blockHash) return null;
    if (r.logs.some(l => l.blockHash !== r.blockHash || l.blockNumber !== r.blockNumber ||
        l.transactionHash !== r.transactionHash)) fail('RECEIPT_LOG_IDENTITY');
    const tx = await this.quorum.transaction(attempt.hash);
    if (tx.blockHash !== r.blockHash || tx.hash !== attempt.hash || tx.from !== attempt.from ||
        tx.to !== attempt.to || tx.input !== attempt.data) fail('TRANSACTION_IDENTITY');
    return { ...r, timestamp: block.timestamp, finalized: r.blockNumber <= heads.finalized.number };
  }

  async *logs(fromBlock, toBlock, topics, quorum = this.quorum) {
    if (fromBlock > toBlock) return;
    const logs = await quorum.logs({ address: this.arcade, topics, fromBlock, toBlock });
    if (logs) { yield* logs; return; }
    const mid = Math.floor((fromBlock + toBlock) / 2);
    yield* this.logs(fromBlock, mid, topics, quorum);
    yield* this.logs(mid + 1, toBlock, topics, quorum);
  }

  async scoreOutcome(score, head) {
    const entry = await this.entry(BigInt(score.sessionId), head);
    if (!entry.scored) return null;
    let found;
    // Use the same quorum normalization and range splitting with an entry-ID topic filter.
    const providers = this.providers.map(p => ({ name: p.name, request(method, [filter]) {
      return p.request(method, [{ ...filter, topics: [...filter.topics, score.sessionId] }]);
    } }));
    const quorum = new ProviderQuorum(providers, { chainId: this.chainId });
    for await (const log of this.logs(Number(entry.entryBlock), head.number, [EVENTS.ScoreRecorded.topic0], quorum)) {
      const { args } = decodeLog(log);
      if (found || !this.matchesScore(args, score) || (await this.quorum.blockByNumber(log.blockNumber)).hash !== log.blockHash)
        fail('SCORE_EVENT_MISMATCH');
      found = log;
    }
    if (!found) fail('SCORE_EVENT_MISSING');
    const marginSeconds = Number(score.expiry) + 1 - (await this.quorum.blockByNumber(found.blockNumber)).timestamp;
    if (marginSeconds <= 0) fail('SCORE_EVENT_LATE');
    return { hash: found.transactionHash, blockHash: found.blockHash, blockNumber: found.blockNumber, marginSeconds };
  }

  matchesScore(args, score) {
    return args.entryId === BigInt(score.sessionId).toString() && args.wallet === score.wallet &&
      args.epoch === score.epoch && args.distanceMeters === score.distanceMeters && args.replayHash === score.replayHash;
  }

  async verifyOutcome(job, receipt) {
    const events = receipt.logs.filter(l => l.address === this.arcade).map(l => ({ ...l, decoded: decodeLog(l) }));
    if (job.kind === 'score') {
      const scores = events.filter(l => l.decoded?.name === 'ScoreRecorded');
      if (scores.length !== 1 || !this.matchesScore(scores[0].decoded.args, job.score)) fail('SCORE_EVENT_MISMATCH');
      const block = await this.quorum.blockByNumber(receipt.blockNumber);
      const entry = await this.entry(BigInt(job.score.sessionId), block);
      if (block.hash !== receipt.blockHash || !entry.scored || entry.wallet !== job.score.wallet ||
          entry.epoch !== job.score.epoch || !await this.canonicalLog(block, scores[0])) fail('SCORE_STATE_MISMATCH');
      const marginSeconds = job.deadline - receipt.timestamp;
      if (marginSeconds <= 0) fail('SCORE_EVENT_LATE');
      return { marginSeconds };
    }
    if (job.kind === 'claim') {
      const claims = events.filter(l => l.decoded?.name === 'PayoutClaimed');
      const block = await this.quorum.blockByNumber(receipt.blockNumber);
      if (claims.length !== 1 || claims[0].decoded.args.winner !== job.winner ||
          !BigInt(claims[0].decoded.args.amount) || block.hash !== receipt.blockHash ||
          !await this.canonicalLog(block, claims[0])) fail('CLAIM_EVENT_MISMATCH');
      return claims[0].decoded.args;
    }
    const settlements = events.filter(l => ['WeekSettled', 'JackpotRolledOver'].includes(l.decoded?.name));
    if (settlements.length !== 1) fail('SETTLEMENT_EVENT_MISSING');
    const event = settlements[0];
    const { name, args } = event.decoded;
    const epoch = args.epoch ?? args.fromEpoch;
    const parent = await this.quorum.blockByNumber(receipt.blockNumber - 1);
    const block = await this.quorum.blockByNumber(receipt.blockNumber);
    if (block.hash !== receipt.blockHash || block.parentHash !== parent.hash ||
        BigInt(epoch) < BigInt(job.epoch) || receipt.timestamp < await this.end(epoch, block))
      fail('SETTLEMENT_BLOCK_MISMATCH');
    const [before, after, initial, next] = await Promise.all([
      this.week(epoch, parent), this.week(epoch, block), this.next(parent), this.next(block),
    ]);
    let expected = BigInt(initial);
    let pot = BigInt(before.pot);
    let best = BigInt(before.bestEntryId);
    let meters = BigInt(before.bestMeters);
    const blockLogs = [];
    for await (const log of this.logs(block.number, block.number, TOPICS)) {
      if (log.blockHash !== block.hash) fail('SETTLEMENT_BLOCK_MISMATCH');
      blockLogs.push(log);
    }
    for (const log of blockLogs) {
      if (log.logIndex >= event.logIndex) break;
      const d = decodeLog(log);
      if (d.name === 'WeekSettled' || d.name === 'JackpotRolledOver') {
        if (BigInt(d.args.epoch ?? d.args.fromEpoch) !== expected) fail('SETTLEMENT_ORDER');
        expected++;
        if (d.args.toEpoch === epoch) pot += BigInt(d.args.amount);
      }
      if (d.args.epoch !== epoch) continue;
      if (d.name === 'Distributed') pot += BigInt(d.args.jackpot);
      if (d.name === 'DonationAbsorbed') pot += BigInt(d.args.amount);
      if (d.name === 'ScoreRecorded') {
        const id = BigInt(d.args.entryId), distance = BigInt(d.args.distanceMeters);
        if (!best || distance > meters || (distance === meters && id < best)) {
          best = id;
          meters = distance;
        }
      }
    }
    if (expected !== BigInt(epoch) || before.settled || !after.settled || after.pot !== '0' ||
        BigInt(next) <= expected || BigInt(after.bestEntryId) !== best || BigInt(after.bestMeters) !== meters ||
        BigInt(args.amount) !== pot) fail('SETTLEMENT_STATE_MISMATCH');
    if (best) {
      const winner = await this.entry(best, block);
      if (name !== 'WeekSettled' || BigInt(args.winnerEntryId) !== best ||
          args.winner !== winner.wallet || !winner.scored || winner.epoch !== epoch) fail('SETTLEMENT_WINNER_MISMATCH');
    } else {
      if (name !== 'JackpotRolledOver' || BigInt(args.toEpoch) !== expected + 1n) fail('SETTLEMENT_ROLLOVER_MISMATCH');
      await this.verifyRollover(args.toEpoch, parent, block, blockLogs);
    }
    if (blockLogs.some(log => this.sameLog(log, event))) return { event: name, ...args };
    fail('SETTLEMENT_LOG_MISSING');
  }

  async verifyRollover(epoch, parent, block, logs) {
    const [before, after] = await Promise.all([this.week(epoch, parent), this.week(epoch, block)]);
    let pot = BigInt(before.pot);
    let settled = before.settled;
    for (const log of logs) {
      const { name, args } = decodeLog(log);
      if (name === 'JackpotRolledOver' && args.toEpoch === epoch) pot += BigInt(args.amount);
      if (name === 'Distributed' && args.epoch === epoch) pot += BigInt(args.jackpot);
      if (name === 'DonationAbsorbed' && args.epoch === epoch) pot += BigInt(args.amount);
      if ((name === 'WeekSettled' && args.epoch === epoch) || (name === 'JackpotRolledOver' && args.fromEpoch === epoch)) {
        if (settled || pot !== BigInt(args.amount)) fail('SETTLEMENT_ROLLOVER_MISMATCH');
        pot = 0n;
        settled = true;
      }
    }
    if (pot !== BigInt(after.pot) || settled !== after.settled) fail('SETTLEMENT_ROLLOVER_MISMATCH');
  }

  sameLog(log, target) {
    return log.logIndex === target.logIndex && log.blockHash === target.blockHash &&
      log.transactionHash === target.transactionHash && log.data === target.data &&
      JSON.stringify(log.topics) === JSON.stringify(target.topics);
  }

  async canonicalLog(block, target) {
    for await (const log of this.logs(block.number, block.number, [target.topics[0]])) {
      if (this.sameLog(log, target)) return true;
    }
    return false;
  }
}
