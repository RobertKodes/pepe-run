// ETH -> IMD exact-output swap client (Uniswap v4 hookless native pool via the Universal Router).
// Every value shown to the user comes from the chain at a named block; nothing is cached or pinned as a price.
import { fail, isHex, keccak256, quantity, sameAddress, ChainError } from '../chain/abi.mjs';
import { CHAIN_ID, CONTRACTS, POOL_KEY, POOL_ID, IMD, IMD_DECIMALS, LIMITS } from './route.mjs';
import {
  poolId, quoteCalldata, decodeQuote, slot0Calldata, decodeSlot0, liquidityCalldata, abiDecode, encodeFn, SIG, EVENT,
  maxInput, validateRecipient, buildSwapCalldata, verifySwapCalldata,
} from './encode.mjs';

export const SWAP_DISCLOSURE = 'Swaps execute on Uniswap v4 (third-party contracts) at the live pool price. ETH you send above the '
  + 'final cost is refunded in the same transaction. PEPE RUN does not custody funds, set the price, or guarantee execution.';

const toQ = n => '0x' + n.toString(16);

/**
 * Explicit readiness/eligibility policy. Swaps are unavailable unless the operator publishes
 * {enabled:true, approvalRef:'<legal/eligibility approval id>'} and supplies an eligibility(account) check that
 * resolves {eligible:true}. There is no default policy.
 */
export function evaluatePolicy(policy) {
  const reasons = [];
  if (!policy || typeof policy !== 'object') return { ok: false, reasons: ['SWAP_POLICY_MISSING'] };
  if (policy.enabled !== true) reasons.push('SWAP_DISABLED');
  if (typeof policy.approvalRef !== 'string' || !/^[A-Za-z0-9._:/-]{3,128}$/.test(policy.approvalRef)) reasons.push('APPROVAL_MISSING');
  if (typeof policy.eligibility !== 'function') reasons.push('ELIGIBILITY_CHECK_MISSING');
  return { ok: reasons.length === 0, reasons };
}

/**
 * @param {object} o
 * @param {object} o.wallet  createWalletSession() from web/js/chain (state, assertCurrent, request)
 * @param {object} [o.policy] see evaluatePolicy
 * @param {Function} [o.now] ms clock
 */
export function createSwapClient({ wallet, policy, now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)),
  pollMs = 4000, receiptTimeoutMs = 15 * 60_000, onStep } = {}) {
  if (!wallet || typeof wallet.request !== 'function' || typeof wallet.assertCurrent !== 'function') fail('WALLET_REQUIRED');
  const rq = (m, p) => wallet.request(m, p);
  const step = (s, d) => { try { onStep?.(s, d); } catch {} };
  let verified = null; // {block}
  let lastQuoteId = 0;

  async function call(to, data, block) {
    const r = await rq('eth_call', [{ to, data }, block]);
    if (!isHex(r)) fail('RPC_BAD_RESPONSE', 'eth_call'); return r;
  }
  async function block(tag) {
    const b = await rq('eth_getBlockByNumber', [tag, false]);
    if (!b || !isHex(b.hash, 32)) fail('RPC_BAD_RESPONSE', 'block');
    return { number: quantity(b.number), hash: b.hash, timestamp: quantity(b.timestamp) };
  }

  async function readiness() {
    const reasons = [];
    const pol = evaluatePolicy(policy); reasons.push(...pol.reasons);
    const st = wallet.state?.();
    if (!st || st.status !== 'connected') reasons.push(st?.status === 'wrong-chain' ? 'WRONG_CHAIN' : 'WALLET_NOT_CONNECTED');
    else if (pol.ok) {
      try { const e = await policy.eligibility(st.account); if (!e || e.eligible !== true) reasons.push('NOT_ELIGIBLE'); }
      catch { reasons.push('ELIGIBILITY_UNAVAILABLE'); }
    }
    return Object.freeze({ available: reasons.length === 0, reasons: Object.freeze(reasons) });
  }
  async function assertReady() {
    const r = await readiness();
    if (!r.available) throw Object.assign(new ChainError('SWAP_UNAVAILABLE', r.reasons.join(',')), { reasons: r.reasons });
  }

  /** Verify chain id, runtime code of every contract touched, pool identity and live state at one block. */
  async function verifyRoute() {
    if (Number(quantity(await rq('eth_chainId'))) !== CHAIN_ID) fail('WRONG_CHAIN');
    if (poolId(POOL_KEY) !== POOL_ID) fail('POOL_ID_MISMATCH');
    const b = await block('latest');
    const tag = toQ(b.number);
    for (const [name, c] of Object.entries(CONTRACTS)) {
      const code = await rq('eth_getCode', [c.address, tag]);
      if (!isHex(code) || code.length <= 2) fail('ROUTE_CODE_MISSING', name);
      if (keccak256(code) !== c.codeHash) fail('ROUTE_CODE_MISMATCH', name);
    }
    const s = decodeSlot0(await call(CONTRACTS.stateView.address, slot0Calldata(POOL_ID), tag));
    if (s.sqrtPriceX96 === 0n) fail('POOL_NOT_INITIALIZED');
    if (s.lpFee !== BigInt(POOL_KEY.fee)) fail('POOL_FEE_MISMATCH');
    const [liquidity] = abiDecode(['uint128'], await call(CONTRACTS.stateView.address, liquidityCalldata(POOL_ID), tag));
    if (liquidity === 0n) fail('POOL_NO_LIQUIDITY');
    verified = { block: b };
    return Object.freeze({ block: b, slot0: s, liquidity, poolId: POOL_ID, router: CONTRACTS.router.address });
  }

  /**
   * Live exact-output quote. amountOut: IMD base units (bigint). maxEth: user's hard cap in wei (bigint, required).
   * Returns a frozen quote bound to account, wallet generation, block and expiry.
   */
  async function quote({ amountOut, maxEth, recipient, slippageBps = LIMITS.defaultSlippageBps, deadlineS = LIMITS.defaultDeadlineS } = {}) {
    await assertReady();
    const st = wallet.state(); const account = wallet.assertCurrent(st.generation);
    if (typeof amountOut !== 'bigint' || amountOut <= 0n || amountOut > LIMITS.maxAmountOut) fail('BAD_AMOUNT');
    if (typeof maxEth !== 'bigint' || maxEth <= 0n) fail('MAX_ETH_REQUIRED');
    if (!Number.isInteger(deadlineS) || deadlineS < LIMITS.minDeadlineS || deadlineS > LIMITS.maxDeadlineS) fail('BAD_DEADLINE');
    const to = validateRecipient(recipient ?? account, { router: CONTRACTS.router.address });
    if (!verified) await verifyRoute();
    const b = await block('latest'); const tag = toQ(b.number);
    const slot0 = decodeSlot0(await call(CONTRACTS.stateView.address, slot0Calldata(POOL_ID), tag));
    const { amountIn, gasEstimate } = decodeQuote(await call(CONTRACTS.quoter.address, quoteCalldata(amountOut), tag));
    const maxIn = maxInput(amountIn, slippageBps);
    if (maxIn > maxEth) fail('MAX_ETH_EXCEEDED', `${maxIn} > ${maxEth}`);
    wallet.assertCurrent(st.generation, account);
    return Object.freeze({
      id: ++lastQuoteId, live: true, account, generation: st.generation, chainId: CHAIN_ID,
      amountOut, amountIn, maxIn, maxEth, slippageBps, recipient: to, refundTo: account,
      deadline: b.timestamp + BigInt(deadlineS), block: Object.freeze(b), quotedAtMs: now(), expiresAtMs: now() + LIMITS.quoteTtlMs,
      sqrtPriceX96: slot0.sqrtPriceX96, protocolFee: slot0.protocolFee, lpFee: slot0.lpFee, gasEstimate,
      token: Object.freeze({ address: IMD, symbol: 'IMD', decimals: IMD_DECIMALS }), router: CONTRACTS.router.address, poolId: POOL_ID,
    });
  }

  /** UI label: a quote is only ever shown as live while fresh. */
  const quoteStatus = q => (q && q.live === true && now() <= q.expiresAtMs ? 'live' : 'stale');

  async function assertFresh(q) {
    if (!q || q.live !== true || q.chainId !== CHAIN_ID) fail('STALE_QUOTE', 'not a live quote');
    if (q.id !== lastQuoteId) fail('STALE_QUOTE', 'superseded');
    if (now() > q.expiresAtMs) fail('STALE_QUOTE', 'expired');
    wallet.assertCurrent(q.generation, q.account);
    const b = await block('latest');
    if (b.number < q.block.number || b.number - q.block.number > BigInt(LIMITS.maxQuoteBlockAge)) fail('STALE_QUOTE', 'block age');
    if (b.timestamp + 30n > q.deadline) fail('STALE_QUOTE', 'deadline too close');
    return b;
  }

  /** Simulate the complete router call from the account at latest; returns {tx, gas}. Throws SIMULATION_FAILED. */
  async function simulate(q) {
    const data = buildSwapCalldata(q);
    verifySwapCalldata(data, q);
    const tx = { from: q.account, to: CONTRACTS.router.address, value: toQ(q.maxIn), data };
    let ret;
    try { ret = await rq('eth_call', [tx, 'latest']); } catch (e) { fail('SIMULATION_FAILED', e?.code ?? String(e)); }
    if (ret !== '0x') fail('SIMULATION_FAILED', 'unexpected return data');
    let gas;
    try { gas = quantity(await rq('eth_estimateGas', [tx])); } catch (e) { fail('SIMULATION_FAILED', `estimateGas ${e?.code ?? e}`); }
    const re = decodeQuote(await call(CONTRACTS.quoter.address, quoteCalldata(q.amountOut), 'latest'));
    if (re.amountIn > q.maxIn) fail('SIMULATION_FAILED', 'price moved beyond maximum');
    const gasLimit = gas + gas * BigInt(LIMITS.gasHeadroomBps) / 10000n;
    const gasPrice = quantity(await rq('eth_gasPrice'));
    const bal = quantity(await rq('eth_getBalance', [q.account, 'latest']));
    if (bal < q.maxIn + gasLimit * gasPrice) fail('INSUFFICIENT_ETH');
    return { tx: Object.freeze({ ...tx, gas: toQ(gasLimit) }), gas, simulatedAmountIn: re.amountIn };
  }

  /** Check the mined receipt: exact IMD output to recipient from the PoolManager, Swap on the pinned pool, refund. */
  function verifyReceipt(receipt, q) {
    if (!receipt || receipt.status !== '0x1') fail('SWAP_REVERTED');
    if (!sameAddress(receipt.to, CONTRACTS.router.address) || !sameAddress(receipt.from, q.account)) fail('OUTPUT_MISMATCH', 'tx target');
    const pm = CONTRACTS.poolManager.address;
    const swaps = receipt.logs.filter(l => sameAddress(l.address, pm) && l.topics?.[0] === EVENT.Swap);
    if (swaps.length !== 1 || swaps[0].topics[1] !== POOL_ID || BigInt(swaps[0].topics[2]) !== BigInt(CONTRACTS.router.address)) fail('OUTPUT_MISMATCH', 'swap event');
    const [amount0, amount1] = abiDecode(['int128', 'int128', 'uint160', 'uint128', 'int24', 'uint24'], swaps[0].data);
    if (amount1 !== q.amountOut || amount0 >= 0n || -amount0 > q.maxIn) fail('OUTPUT_MISMATCH', 'swap amounts');
    const xfers = receipt.logs.filter(l => sameAddress(l.address, IMD) && l.topics?.[0] === EVENT.Transfer);
    if (xfers.length !== 1 || BigInt(xfers[0].topics[1]) !== BigInt(pm) || BigInt(xfers[0].topics[2]) !== BigInt(q.recipient)
      || BigInt(xfers[0].data) !== q.amountOut) fail('OUTPUT_MISMATCH', 'IMD transfer');
    const paid = -amount0;
    return Object.freeze({ amountOut: amount1, paid, refunded: q.maxIn - paid, blockNumber: quantity(receipt.blockNumber), blockHash: receipt.blockHash });
  }

  async function waitReceipt(hash) {
    const deadline = now() + receiptTimeoutMs;
    for (;;) {
      const r = await rq('eth_getTransactionReceipt', [hash]);
      if (r) { if (String(r.transactionHash).toLowerCase() !== hash.toLowerCase()) fail('RPC_BAD_RESPONSE', 'receipt'); return r; }
      if (now() > deadline) fail('SWAP_NOT_MINED', hash);
      await sleep(pollMs);
    }
  }

  /**
   * Full flow: readiness, freshness, simulation, explicit user confirmation, wallet submission, receipt verification.
   * confirm(details) must resolve true only after an explicit user action.
   */
  async function execute(q, { confirm } = {}) {
    if (typeof confirm !== 'function') fail('CONFIRM_REQUIRED');
    await assertReady();
    await assertFresh(q);
    step('simulate');
    const sim = await simulate(q);
    const ok = await confirm(Object.freeze({
      kind: 'swap', amountOut: q.amountOut, maxEth: q.maxIn, quotedEth: q.amountIn, slippageBps: q.slippageBps,
      deadline: q.deadline, recipient: q.recipient, refundTo: q.refundTo, router: q.router, poolId: q.poolId,
      quoteBlock: q.block.number, disclosure: SWAP_DISCLOSURE,
    }));
    if (ok !== true) fail('USER_REJECTED');
    await assertReady();
    await assertFresh(q);
    verifySwapCalldata(sim.tx.data, q);
    step('submit');
    const hash = await rq('eth_sendTransaction', [sim.tx]);
    if (!isHex(hash, 32)) fail('RPC_BAD_RESPONSE', 'tx hash');
    step('pending', { hash });
    const receipt = await waitReceipt(hash);
    const out = verifyReceipt(receipt, q);
    step('done', out);
    return Object.freeze({ hash, ...out });
  }

  return Object.freeze({ readiness, verifyRoute, quote, quoteStatus, simulate, execute, verifyReceipt });
}

export { encodeFn, SIG };
