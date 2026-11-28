// Offline JSON-RPC fixture for check.mjs. It parses signed bytes and executes a small ledger model.
import assert from 'node:assert/strict';
import { getPublicKey, signAsync } from '../../backend/admission/vendor/noble-secp256k1-2.3.0/index.js';
import { recoverAddress } from '../../backend/admission/secp256k1.mjs';
import { randomBytes } from 'node:crypto';
import { keccak256, keccakText, epochWindow, RULES_HASH, SCORE_FIELDS, scoreDigest } from '../../backend/protocol/index.mjs';
import { decodeWord, encodeWord, encodeCall, encodeLog, ENTRY_TUPLE, WEEK_TUPLE } from '../indexer/abi.mjs';

export function testKey() {
  const key = randomBytes(32);
  const address = '0x' + keccak256(getPublicKey(key, false).subarray(1)).slice(-40);
  return { address, async signDigest(digest) {
    const sig = await signAsync(Buffer.from(digest.slice(2), 'hex'), key);
    return '0x' + sig.toCompactHex() + (sig.recovery + 27).toString(16);
  } };
}

const q = n => '0x' + BigInt(n).toString(16);
const word = n => encodeWord('uint256', n);
const call = name => keccakText(name).slice(0, 10);
const tuple = (fields, row) => '0x' + fields.map(([t, k]) => encodeWord(t, row[k])).join('');
const rawNumber = bytes => bytes.length ? BigInt('0x' + bytes.toString('hex')) : 0n;

function decodeType2(raw) {
  const bytes = Buffer.from(raw.slice(2), 'hex');
  assert.equal(bytes[0], 2);
  function item(at) {
    const prefix = bytes[at];
    if (prefix < 0x80) return { data: bytes.subarray(at, at + 1), end: at + 1 };
    const list = prefix >= 0xc0;
    const marker = prefix - (list ? 0xc0 : 0x80);
    let start = at + 1;
    let size = marker;
    if (marker > 55) {
      const len = marker - 55;
      size = Number(rawNumber(bytes.subarray(start, start + len)));
      start += len;
      assert.ok(size >= 56);
    }
    const end = start + size;
    assert.ok(end <= bytes.length);
    if (!list) return { data: bytes.subarray(start, end), end };
    const children = [];
    for (let cursor = start; cursor < end;) {
      const child = item(cursor);
      children.push({ ...child, encoded: bytes.subarray(cursor, child.end) });
      cursor = child.end;
    }
    return { data: children, end };
  }
  const decoded = item(1);
  assert.equal(decoded.end, bytes.length);
  assert.equal(decoded.data.length, 12);
  const [chainId, nonce, tip, fee, gas, to, value, input, access, parity, r, s] = decoded.data.map(x => x.data);
  for (const n of [chainId, nonce, tip, fee, gas, value, parity, r, s]) assert.notEqual(n[0], 0);
  assert.equal(access.length, 0);
  assert.equal(rawNumber(value), 0n);
  assert.ok(rawNumber(parity) <= 1n);
  const unsigned = Buffer.concat(decoded.data.slice(0, 9).map(x => x.encoded));
  const lenHex = unsigned.length.toString(16);
  const len = Buffer.from(lenHex.padStart(lenHex.length + lenHex.length % 2, '0'), 'hex');
  const prefix = unsigned.length < 56 ? Buffer.from([0xc0 + unsigned.length]) :
    Buffer.concat([Buffer.from([0xf7 + len.length]), len]);
  const digest = keccak256(Buffer.concat([Buffer.from([2]), prefix, unsigned]));
  const signature = '0x' + r.toString('hex').padStart(64, '0') + s.toString('hex').padStart(64, '0') +
    (27 + Number(rawNumber(parity))).toString(16);
  return { hash: keccak256(raw), from: recoverAddress(digest, signature), to: '0x' + to.toString('hex'),
    input: '0x' + input.toString('hex'), chainId: Number(rawNumber(chainId)), nonce: Number(rawNumber(nonce)),
    fee: rawNumber(fee), tip: rawNumber(tip), gas: rawNumber(gas) };
}

const SUBMIT = call('submitScore((address,bytes32,uint256,uint256,bool,bytes32,bytes32,bytes32,uint256),bytes,bytes)');
const SETTLE = call('settle()');
const CLAIM = call('claim(address)');
function decodeScore(input) {
  assert.equal(input.slice(0, 10), SUBMIT);
  const bytes = input.slice(10);
  const wordAt = i => bytes.slice(2 * i, 2 * i + 64);
  const score = Object.fromEntries(SCORE_FIELDS.map(([t, k], i) => [k, decodeWord(t, wordAt(i * 32))]));
  const signatureAt = i => {
    const offset = Number(BigInt('0x' + wordAt(i * 32)));
    assert.equal(offset, i === 9 ? 352 : 480);
    assert.equal(decodeWord('uint256', wordAt(offset)), '65');
    assert.match(bytes.slice(2 * (offset + 97), 2 * (offset + 128)), /^0{62}$/);
    return '0x' + bytes.slice(2 * (offset + 32), 2 * (offset + 97));
  };
  assert.equal(bytes.length, 608 * 2);
  return { score, authority: signatureAt(9), replay: signatureAt(10) };
}

const zero = '0x' + '00'.repeat(20);
const bytesZero = '0x' + '00'.repeat(32);
const virgin = () => ({ pot: '0', bestEntryId: '0', bestMeters: '0', settled: false });
export const arcadeCode = '0x6080';
export const verifierCode = '0x6081';

export class TestChain {
  constructor({ ledger, verifier, roles, sender, epoch, entryFixtureHash }) {
    Object.assign(this, { ledger, verifier, roles, sender, epoch, entryFixtureHash });
    this.chainId = 1;
    this.end = epochWindow(epoch).end;
    this.blocks = new Map();
    this.pool = new Map();
    this.receipts = new Map();
    this.latest = 1100;
    this.finalized = this.latest;
    this.sent = [];
    this.simulations = [];
    this.sendOutage = false;
    this.readOutage = false;
    this.suppressAck = false;
    this.branch = 0;
    this.base = 10n;
    this.payoutBlocked = false;
    this.claimSimulations = 0;
    this.balance = 10n ** 18n;
    this.rpcLogLimit = Infinity;
    this.state = { nonce: 0, next: epoch, weeks: { [epoch]: { ...virgin(), pot: '400' } }, entries: {}, unpaid: {}, purchasesPaused: false, rolesConfigured: true };
    this.blocks.set(this.latest, this.makeBlock(this.latest, this.end - 10, []));
  }

  hash(number) { return this.blocks.get(number)?.hash ?? this.entryFixtureHash(number); }
  makeBlock(number, timestamp, logs) {
    return { number, timestamp, logs, state: structuredClone(this.state),
      hash: number === 1100 ? this.entryFixtureHash(number) : keccakText(`block:${number}:${this.branch}:${timestamp}`),
      parentHash: this.hash(number - 1) };
  }

  addEntry(p, royal = false) {
    const { entryId, wallet, entryBlock, seedCommitment, nonce } = p;
    const entry = { wallet, epoch: String(this.epoch), royal, scored: false, entryBlock: String(entryBlock),
      skin: '0', seedCommitment, rulesHash: RULES_HASH };
    this.state.entries[entryId] = entry;
    const log = this.event('AdmissionConsumed', { entryId, wallet, epoch: entry.epoch, action: 1, sku: 0, nonce, seedCommitment,
      rulesHash: RULES_HASH, termsHash: keccakText('terms'), policyHash: keccakText('policy') }, entryBlock, 0, this.hash(entryBlock), keccakText('entry:' + entryId));
    this.blocks.set(entryBlock, { ...this.makeBlock(entryBlock, this.end - 1810, [log]), hash: this.hash(entryBlock) });
    this.blocks.get(this.latest).state = structuredClone(this.state);
  }

  event(name, args, blockNumber, logIndex, blockHash, transactionHash) {
    return { ...encodeLog(name, args), blockNumber: q(blockNumber), logIndex: q(logIndex),
      transactionIndex: q(logIndex), address: this.ledger, blockHash, transactionHash };
  }

  apply(input, state, timestamp) {
    const week = epoch => state.weeks[epoch] ??= virgin();
    if (input === '0x') return { result: '0x' };
    if (input.startsWith(CLAIM)) {
      const winner = decodeWord('address', input.slice(10));
      const amount = state.unpaid[winner];
      if (!BigInt(amount ?? 0) || this.payoutBlocked) throw new Error('claim unavailable');
      delete state.unpaid[winner];
      return { result: '0x' + word(amount), name: 'PayoutClaimed', args: { winner, amount } };
    }
    if (input === SETTLE) {
      const epoch = state.next;
      if (timestamp < epochWindow(epoch).end) throw new Error('open');
      const w = week(epoch);
      const amount = w.pot;
      w.pot = '0'; w.settled = true; state.next++;
      if (w.bestEntryId !== '0') {
        const winner = state.entries[w.bestEntryId].wallet;
        const out = { result: '0x' + word(epoch), name: 'WeekSettled', args: {
          epoch, winnerEntryId: w.bestEntryId, winner, amount } };
        if (this.payoutBlocked && BigInt(amount)) {
          state.unpaid[winner] = String(BigInt(state.unpaid[winner] ?? 0) + BigInt(amount));
          out.extra = { name: 'PayoutDeferred', args: { epoch, winner, amount } };
        }
        return out;
      }
      const next = week(epoch + 1);
      next.pot = (BigInt(next.pot) + BigInt(amount)).toString();
      return { result: '0x' + word(epoch), name: 'JackpotRolledOver', args: { fromEpoch: epoch, toEpoch: epoch + 1, amount } };
    }
    const { score, authority, replay } = decodeScore(input);
    const entryId = BigInt(score.sessionId).toString();
    const e = state.entries[entryId];
    assert.ok(e);
    if (e.scored || timestamp >= epochWindow(Number(e.epoch)).end || timestamp > Number(score.expiry)) throw new Error('closed or scored');
    for (const k of ['wallet', 'epoch', 'royal', 'seedCommitment', 'rulesHash']) assert.equal(score[k], e[k]);
    const digest = scoreDigest({ chainId: this.chainId, ledger: this.ledger }, score);
    assert.equal(recoverAddress(digest, authority), this.roles.authority.address);
    assert.equal(recoverAddress(digest, replay), this.roles.replay.address);
    e.scored = true;
    const w = week(e.epoch);
    const best = BigInt(w.bestEntryId), distance = BigInt(score.distanceMeters);
    if (!best || distance > BigInt(w.bestMeters) || (distance === BigInt(w.bestMeters) && BigInt(entryId) < best)) {
      w.bestEntryId = entryId; w.bestMeters = score.distanceMeters;
    }
    return { result: '0x', name: 'ScoreRecorded', args: { entryId, wallet: e.wallet, epoch: e.epoch,
      distanceMeters: score.distanceMeters, replayHash: score.replayHash } };
  }

  mine(timestamp, { tx, external = [], finalized = false, corrupt } = {}) {
    const n = ++this.latest;
    const records = [];
    const logs = [];
    const push = (input, hash) => {
      const out = this.apply(input, this.state, timestamp);
      const txLogs = [];
      for (const event of [out, out.extra].filter(item => item?.name)) {
        const log = this.event(event.name, corrupt?.(event.args) ?? event.args, n, logs.length,
          keccakText(`block:${n}:${this.branch}:${timestamp}`), hash);
        txLogs.push(log);
        logs.push(log);
      }
      return txLogs;
    };
    for (const input of external) push(input, keccakText('external:' + n + ':' + logs.length));
    if (tx) {
      assert.equal(tx.nonce, this.state.nonce++);
      let status = '0x1', txLogs = [];
      try { txLogs = push(tx.input, tx.hash); }
      catch (e) { if (e instanceof assert.AssertionError) throw e; status = '0x0'; }
      records.push({ hash: tx.hash, from: tx.from, to: tx.to, input: tx.input, status, logs: txLogs });
      this.pool.delete(tx.nonce);
    }
    const b = this.makeBlock(n, timestamp, logs);
    this.blocks.set(n, b);
    for (const r of records) this.receipts.set(r.hash, { ...r, transactionIndex: q(external.length), blockHash: b.hash, blockNumber: q(n), transactionHash: r.hash });
    if (finalized) this.finalized = n;
  }

  reorg() {
    assert.ok(this.latest > this.finalized);
    for (const [hash, receipt] of this.receipts) if (Number(receipt.blockNumber) === this.latest) this.receipts.delete(hash);
    this.blocks.delete(this.latest--);
    this.state = structuredClone(this.blocks.get(this.latest).state);
    this.branch++;
  }

  #block(tag) {
    if (tag === 'latest') return this.blocks.get(this.latest);
    if (tag === 'finalized') return this.blocks.get(this.finalized);
    if (typeof tag === 'object') {
      const match = [...this.blocks.values()].find(b => b.hash === tag.blockHash);
      if (!match) throw new Error('stale block');
      assert.equal(tag.requireCanonical, true);
      return match;
    }
    const n = Number(tag);
    return this.blocks.get(n) ?? { number: n, hash: this.hash(n), parentHash: this.hash(n - 1), timestamp: this.end - 1810, state: this.state };
  }

  async rpc(method, params) {
    const [x, y] = params;
    if (this.readOutage && method !== 'eth_sendRawTransaction') throw new Error('read outage');
    switch (method) {
      case 'eth_chainId': return q(this.chainId);
      case 'eth_getBlockByNumber': {
        const b = this.#block(x);
        return { ...b, number: q(b.number), timestamp: q(b.timestamp), state: undefined, logs: undefined };
      }
      case 'eth_getBlockByHash': return { hash: x, baseFeePerGas: q(this.base) };
      case 'eth_getCode': return x === this.ledger ? arcadeCode : x === this.verifier ? verifierCode : '0x';
      case 'eth_getTransactionCount': {
        if (y !== 'pending') return q(this.#block(y).state.nonce);
        let n = this.state.nonce;
        while (this.pool.has(n)) n++;
        return q(n);
      }
      case 'eth_getBalance': return q(this.balance);
      case 'eth_maxPriorityFeePerGas': return '0x2';
      case 'eth_estimateGas': return x.data === '0x' ? q(21000) : q(105000);
      case 'eth_getTransactionReceipt': return this.receipts.get(x) ?? null;
      case 'eth_getTransactionByHash': return this.receipts.get(x) ?? null;
      case 'eth_getLogs': {
        const lo = Number(x.fromBlock), hi = Number(x.toBlock);
        if (hi - lo > this.rpcLogLimit) throw new Error('range too large');
        return [...this.blocks.values()].flatMap(b => b.logs).filter(l => Number(l.blockNumber) >= lo &&
          Number(l.blockNumber) <= hi && x.topics[0].includes(l.topics[0]) && (!x.topics[1] || x.topics[1] === l.topics[1]));
      }
      case 'eth_call': {
        const b = this.#block(y);
        const { data } = x;
        if (x.from) {
          assert.equal(x.from, this.sender.address);
          this.simulations.push({ data, timestamp: b.timestamp });
          if (data.startsWith(CLAIM)) this.claimSimulations++;
          return this.apply(data, structuredClone(b.state), b.timestamp).result;
        }
        if (data === call('RULES_HASH()')) return RULES_HASH;
        if (data === call('VERIFIER()')) return '0x' + encodeWord('address', this.verifier);
        if (data === call('SCORE_AUTHORITY()')) return '0x' + encodeWord('address', b.state.rolesConfigured ? this.roles.authority.address : zero);
        if (data === call('REPLAY_VERIFIER()')) return '0x' + encodeWord('address', b.state.rolesConfigured ? this.roles.replay.address : zero);
        if (data === call('ADMISSION_AUTHORITY()')) return '0x' + encodeWord('address', b.state.rolesConfigured ? this.roles.admission.address : zero);
        if (data === call('nextUnsettledEpoch()')) return '0x' + word(b.state.next);
        if (data === call('rolesConfigured()')) return '0x' + word(Number(b.state.rolesConfigured));
        if (data === call('purchasesPaused()')) return '0x' + word(Number(b.state.purchasesPaused));
        if (data.startsWith(call('unpaid(address)'))) {
          return '0x' + word(b.state.unpaid[decodeWord('address', data.slice(10))] ?? 0);
        }
        const arg = BigInt('0x' + data.slice(10));
        if (data.startsWith(call('epochEnd(uint256)'))) return '0x' + word(epochWindow(Number(arg)).end);
        if (data === encodeCall('weekOf', ['uint256'], [arg])) return tuple(WEEK_TUPLE, b.state.weeks[arg] ?? virgin());
        if (data === encodeCall('entryOf', ['uint256'], [arg])) return tuple(ENTRY_TUPLE, b.state.entries[arg] ??
          { wallet: zero, epoch: '0', royal: false, scored: false, entryBlock: '0', skin: '0', seedCommitment: bytesZero, rulesHash: bytesZero });
        assert.fail('unknown eth_call');
      }
      case 'eth_sendRawTransaction': {
        if (this.sendOutage) throw new Error('send outage');
        const tx = decodeType2(x);
        assert.equal(tx.chainId, this.chainId);
        assert.equal(tx.from, this.sender.address);
        assert.ok(tx.gas >= 21000n && tx.fee >= tx.tip);
        const old = this.pool.get(tx.nonce);
        if (old && old.hash !== tx.hash && (tx.fee * 8n <= old.fee * 9n || tx.tip * 8n <= old.tip * 9n))
          throw new Error('replacement underpriced');
        this.pool.set(tx.nonce, tx);
        this.sent.push(tx);
        if (this.suppressAck) throw new Error('response lost');
        return tx.hash;
      }
      default: assert.fail(method);
    }
  }

  fetch = async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body);
    try { return Response.json({ jsonrpc: '2.0', id, result: await this.rpc(method, params) }); }
    catch (e) {
      if (e instanceof assert.AssertionError) throw e;
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture rejected request' } });
    }
  };
}
