// Ethereum JSON-RPC client and two-provider agreement layer.
// Every chain fact the indexer acts on is read from both configured providers and must match exactly.
export class RpcError extends Error {
  constructor(code, message = code, details) { super(message); this.code = code; this.name = 'RpcError'; this.details = details; }
}
const fail = (code, msg, details) => { throw new RpcError(code, msg, details); };

const qty = (n) => '0x' + BigInt(n).toString(16);
export const parseQty = (v) => {
  if (typeof v !== 'string' || !/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(v)) fail('RPC_BAD_RESPONSE', 'quantity');
  const n = BigInt(v); if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail('RPC_BAD_RESPONSE', 'quantity range');
  return Number(n);
};
const hash32 = (v) => { if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(v)) fail('RPC_BAD_RESPONSE', 'hash'); return v.toLowerCase(); };
const addr = (v) => { if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) fail('RPC_BAD_RESPONSE', 'address'); return v.toLowerCase(); };
const data = (v) => { if (typeof v !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(v)) fail('RPC_BAD_RESPONSE', 'data'); return v.toLowerCase(); };

/**
 * Minimal JSON-RPC 2.0 over HTTPS. The URL may embed a provider key, so it never appears in errors,
 * logs or status; only `name` does.
 */
export class JsonRpcClient {
  #url; #fetch; #timeoutMs; #maxBytes; #id = 0; #headers;
  constructor({ name, url, timeoutMs = 10_000, maxResponseBytes = 16 * 1024 * 1024, headers = {}, fetchImpl = globalThis.fetch, allowInsecureHttp = false }) {
    if (typeof name !== 'string' || !/^[a-z0-9_-]{1,32}$/i.test(name)) fail('CONFIG_INVALID', 'provider name');
    let u; try { u = new URL(url); } catch { fail('CONFIG_INVALID', `provider ${name} url`); }
    if (u.protocol !== 'https:' && !(allowInsecureHttp && u.protocol === 'http:')) fail('CONFIG_INVALID', `provider ${name} must use https`);
    this.name = name; this.#url = u.toString(); this.#fetch = fetchImpl; this.#timeoutMs = timeoutMs; this.#maxBytes = maxResponseBytes; this.#headers = headers;
  }
  async request(method, params = []) {
    const id = ++this.#id;
    let res;
    try {
      res = await this.#fetch(this.#url, { method: 'POST', headers: { 'content-type': 'application/json', ...this.#headers },
        redirect: 'error', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch (e) { fail('RPC_UNAVAILABLE', `${this.name}: ${method} transport ${e?.name === 'TimeoutError' ? 'timeout' : 'failure'}`); }
    if (!res.ok) fail('RPC_UNAVAILABLE', `${this.name}: ${method} HTTP ${res.status}`);
    const declared = Number(res.headers?.get?.('content-length') ?? 0);
    if (declared > this.#maxBytes) fail('RPC_RESPONSE_TOO_LARGE', `${this.name}: ${method}`);
    let text;
    try { text = await readBounded(res, this.#maxBytes, `${this.name}: ${method}`); }
    catch (error) {
      if (error instanceof RpcError) throw error;
      fail('RPC_UNAVAILABLE', `${this.name}: ${method} response stream failed`);
    }
    let body; try { body = JSON.parse(text); } catch { fail('RPC_BAD_RESPONSE', `${this.name}: ${method} invalid JSON`); }
    if (!body || body.jsonrpc !== '2.0' || body.id !== id) fail('RPC_BAD_RESPONSE', `${this.name}: ${method} envelope`);
    if (body.error) fail('RPC_ERROR', `${this.name}: ${method} error ${Number(body.error.code) || ''}`.trim(), { code: Number(body.error.code) || null });
    if (!('result' in body)) fail('RPC_BAD_RESPONSE', `${this.name}: ${method} missing result`);
    return body.result;
  }
}
async function readBounded(res, max, label) {
  if (!res.body?.getReader) { const t = await res.text(); if (Buffer.byteLength(t) > max) fail('RPC_RESPONSE_TOO_LARGE', label); return t; }
  const reader = res.body.getReader(); const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); fail('RPC_RESPONSE_TOO_LARGE', label); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const normBlock = (b) => {
  if (!b || typeof b !== 'object') fail('RPC_BAD_RESPONSE', 'block missing');
  return { number: parseQty(b.number), hash: hash32(b.hash), parentHash: hash32(b.parentHash), timestamp: parseQty(b.timestamp) };
};
const normLog = (l) => {
  if (l.removed === true) fail('RPC_BAD_RESPONSE', 'removed log at finalized range');
  return { address: addr(l.address), blockNumber: parseQty(l.blockNumber), blockHash: hash32(l.blockHash), transactionHash: hash32(l.transactionHash),
    transactionIndex: parseQty(l.transactionIndex), logIndex: parseQty(l.logIndex), topics: (Array.isArray(l.topics) ? l.topics : fail('RPC_BAD_RESPONSE', 'topics')).map(hash32), data: data(l.data) };
};
const logId = (l) => `${l.blockHash}:${l.logIndex}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Two independent providers. A fact is returned only when both report it identically; otherwise
 * RPC_DISAGREEMENT is thrown and nothing downstream advances.
 */
export class ProviderQuorum {
  #providers; #chainId; #maxLogs;
  constructor(providers, { chainId = 1, maxLogsPerRequest = 2_000 } = {}) {
    if (!Array.isArray(providers) || providers.length !== 2 || providers[0] === providers[1]) fail('CONFIG_INVALID', 'exactly two distinct providers are required');
    if (providers[0].name === providers[1].name) fail('CONFIG_INVALID', 'provider names must differ');
    this.#providers = providers; this.#chainId = chainId; this.#maxLogs = maxLogsPerRequest;
  }
  get names() { return this.#providers.map(p => p.name); }
  async #both(method, params, normalize = (x) => x) {
    const results = await Promise.all(this.#providers.map(async p => normalize(await p.request(method, params), p.name)));
    if (!same(results[0], results[1])) fail('RPC_DISAGREEMENT', `${method}: ${this.names.join(' vs ')}`);
    return results[0];
  }
  async verifyChain() {
    const ids = await Promise.all(this.#providers.map(async p => parseQty(await p.request('eth_chainId', []))));
    for (const [i, id] of ids.entries()) if (id !== this.#chainId) fail('WRONG_CHAIN', `${this.#providers[i].name} reports chain ${id}, expected ${this.#chainId}`);
    return this.#chainId;
  }
  /** Highest finalized block both providers hold with the same hash. */
  async finalizedHead() {
    const heads = await Promise.all(this.#providers.map(async p => normBlock(await p.request('eth_getBlockByNumber', ['finalized', false]))));
    const n = Math.min(heads[0].number, heads[1].number);
    const at = heads.map(h => h.number === n ? h : null);
    for (let i = 0; i < 2; i++) if (!at[i]) at[i] = normBlock(await this.#providers[i].request('eth_getBlockByNumber', [qty(n), false]));
    if (at.some(b => b.number !== n)) fail('RPC_BAD_RESPONSE', 'unexpected finalized block number');
    if (!same(at[0], at[1])) fail('RPC_DISAGREEMENT', `finalized block ${n} hash differs between ${this.names.join(' and ')}`);
    return at[0];
  }
  async blockByNumber(n) {
    const block = await this.#both('eth_getBlockByNumber', [qty(n), false], normBlock);
    if (block.number !== n) fail('RPC_BAD_RESPONSE', 'unexpected block number');
    return block;
  }
  /** Independently agreed transaction manifest, including transactions with no Arcade logs. */
  async blockTransactions(n) {
    const block = await this.#both('eth_getBlockByNumber', [qty(n), false], b => {
      const header = normBlock(b);
      if (!Array.isArray(b.transactions)) fail('RPC_BAD_RESPONSE', 'block transaction manifest missing');
      const transactions = b.transactions.map(hash32);
      if (new Set(transactions).size !== transactions.length) fail('RPC_BAD_RESPONSE', 'duplicate block transaction');
      return { ...header, transactions };
    });
    if (block.number !== n) fail('RPC_BAD_RESPONSE', 'unexpected block number');
    return block;
  }
  /** Every receipt is checked, including indirect contract calls. This is provider agreement,
   * not a cryptographic proof of the transaction/receipt tries; see canonical-recovery docs. */
  async completeBlock(n) {
    const block = await this.blockTransactions(n);
    const logs = [];
    // Bound provider load while allowing the receipt audit to keep up with a busy chain.
    for (let start = 0; start < block.transactions.length; start += 8) {
      const receipts = await Promise.all(block.transactions.slice(start, start + 8).map(hash => this.receipt(hash)));
      for (const [offset, receipt] of receipts.entries()) {
        const i = start + offset, hash = block.transactions[i];
        if (receipt.transactionHash !== hash || receipt.transactionIndex !== i || receipt.blockNumber !== n ||
            receipt.blockHash !== block.hash || ![0, 1].includes(receipt.status) || (!receipt.status && receipt.logs.length)) {
          fail('RPC_BAD_RESPONSE', 'receipt does not match complete block');
        }
        for (const log of receipt.logs) {
          if (log.transactionHash !== hash || log.transactionIndex !== i || log.blockNumber !== n ||
              log.blockHash !== block.hash || log.logIndex !== logs.length) fail('RPC_BAD_RESPONSE', 'receipt log sequence');
          logs.push(log);
        }
      }
    }
    return { block, logs };
  }
  async code(address, blockHash) { return this.#both('eth_getCode', [address, { blockHash, requireCanonical: true }], data); }
  /** eth_call pinned by EIP-1898 to one canonical block hash on both providers. */
  async call(to, calldata, blockHash) {
    return this.#both('eth_call', [{ to, data: calldata }, { blockHash, requireCanonical: true }], data);
  }
  async receipt(txHash) {
    return this.#both('eth_getTransactionReceipt', [txHash], (r) => {
      if (!r) fail('RPC_BAD_RESPONSE', 'receipt missing');
      return { transactionHash: hash32(r.transactionHash), transactionIndex: parseQty(r.transactionIndex), blockHash: hash32(r.blockHash), blockNumber: parseQty(r.blockNumber), status: parseQty(r.status),
        to: r.to ? addr(r.to) : null, logs: (Array.isArray(r.logs) ? r.logs : fail('RPC_BAD_RESPONSE', 'receipt logs')).map(normLog) };
    });
  }
  async transaction(txHash) {
    return this.#both('eth_getTransactionByHash', [txHash], (t) => {
      if (!t) fail('RPC_BAD_RESPONSE', 'transaction missing');
      return { hash: hash32(t.hash), blockHash: hash32(t.blockHash), from: addr(t.from), to: t.to ? addr(t.to) : null, input: data(t.input) };
    });
  }
  /**
   * Logs for [from,to] from both providers. A provider that rejects the range or returns at least
   * maxLogsPerRequest logs is treated as possibly truncated: the range is split rather than trusted.
   * Returns null when the range must be split (caller halves it). Both providers must return the
   * identical, duplicate-free set.
   */
  async logs({ address, topics, fromBlock, toBlock }) {
    const params = [{ address, topics: [topics], fromBlock: qty(fromBlock), toBlock: qty(toBlock) }];
    const sets = [];
    for (const p of this.#providers) {
      let raw;
      try { raw = await p.request('eth_getLogs', params); }
      catch (e) {
        if (['RPC_ERROR', 'RPC_RESPONSE_TOO_LARGE'].includes(e.code) && fromBlock < toBlock) return null;
        throw e;
      }
      if (!Array.isArray(raw)) fail('RPC_BAD_RESPONSE', 'logs');
      if (raw.length >= this.#maxLogs && fromBlock < toBlock) return null;
      if (raw.length >= this.#maxLogs) fail('RPC_LOG_LIMIT', `single block ${fromBlock} exceeds ${this.#maxLogs} logs`);
      const seen = new Map();
      for (const l of raw.map(normLog)) {
        if (l.blockNumber < fromBlock || l.blockNumber > toBlock || l.address !== address.toLowerCase()) fail('RPC_BAD_RESPONSE', `${p.name}: log outside query`);
        const k = logId(l);
        if (seen.has(k)) { if (!same(seen.get(k), l)) fail('RPC_BAD_RESPONSE', `${p.name}: conflicting duplicate log`); continue; }
        seen.set(k, l);
      }
      sets.push([...seen.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex));
    }
    if (!same(sets[0], sets[1])) fail('RPC_DISAGREEMENT', `eth_getLogs ${fromBlock}-${toBlock}: ${this.names.join(' vs ')} returned different logs`);
    return sets[0];
  }
}
