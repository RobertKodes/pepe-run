// Strict ABI encoding/decoding for the Uniswap v4 / Universal Router swap calls, plus swap math.
// Types: 'address' | 'bool' | 'bytes32' | 'uintN' | 'intN' | 'bytes' | ['array', T] | ['tuple', [T...]].
// The decoder is canonical: it re-encodes what it decoded and rejects any input that differs byte-for-byte.
import { fail, isHex, isAddress, keccak256, keccakText, selector, sameAddress } from '../chain/abi.mjs';
import { POOL_KEY, COMMAND, ACTION, NATIVE, IMD, ROUTER_SENTINELS, LIMITS } from './route.mjs';

const W = n => n.toString(16).padStart(64, '0');
const isDyn = t => t === 'bytes' || (Array.isArray(t) && (t[0] === 'array' || t[1].some(isDyn)));
// Head size in 32-byte words: static tuples are inlined, everything dynamic is one offset word.
const headWords = t => (Array.isArray(t) && t[0] === 'tuple' && !isDyn(t) ? t[1].reduce((s, x) => s + headWords(x), 0) : 1);

function encWord(t, v) {
  if (t === 'address') { if (!isAddress(v)) fail('INVALID_ADDRESS', String(v)); return W(BigInt(v)); }
  if (t === 'bool') { if (typeof v !== 'boolean') fail('INVALID_BOOL'); return W(v ? 1n : 0n); }
  if (t === 'bytes32') { if (!isHex(v, 32)) fail('INVALID_BYTES32'); return v.slice(2).toLowerCase(); }
  let m = /^uint(\d+)$/.exec(t);
  if (m) { if (typeof v !== 'bigint' || v < 0n || v >> BigInt(m[1])) fail('INVALID_UINT', `${t} ${v}`); return W(v); }
  m = /^int(\d+)$/.exec(t);
  if (m) {
    const b = BigInt(m[1]); if (typeof v !== 'bigint' || v >= (1n << (b - 1n)) || v < -(1n << (b - 1n))) fail('INVALID_INT', `${t} ${v}`);
    return W(v < 0n ? (1n << 256n) + v : v);
  }
  return fail('UNSUPPORTED_TYPE', String(t));
}
function encBytes(v) {
  if (!isHex(v)) fail('INVALID_BYTES');
  const len = (v.length - 2) / 2;
  return W(BigInt(len)) + v.slice(2).toLowerCase().padEnd(Math.ceil(len / 32) * 64, '0');
}
function encSeq(types, values) {
  if (!Array.isArray(values) || types.length !== values.length) fail('ARITY');
  const heads = [], tails = [];
  let off = types.reduce((s, t) => s + headWords(t), 0) * 32;
  types.forEach((t, i) => {
    if (isDyn(t)) { heads.push(W(BigInt(off))); const e = encOne(t, values[i]); tails.push(e); off += e.length / 2; }
    else heads.push(encOne(t, values[i]));
  });
  return heads.join('') + tails.join('');
}
function encOne(t, v) {
  if (t === 'bytes') return encBytes(v);
  if (Array.isArray(t) && t[0] === 'array') { if (!Array.isArray(v)) fail('INVALID_ARRAY'); return W(BigInt(v.length)) + encSeq(v.map(() => t[1]), v); }
  if (Array.isArray(t) && t[0] === 'tuple') return encSeq(t[1], v);
  return encWord(t, v);
}
/** abi.encode(values...) */
export const abiEncode = (types, values) => '0x' + encSeq(types, values);
export const encodeFn = (signature, types, values) => selector(signature) + encSeq(types, values);

function decSeq(types, hex, base) {
  let at = base;
  return types.map((t) => {
    const here = at; at += headWords(t) * 64;
    return decHead(t, hex, base, here);
  });
}
function decHead(t, hex, base, at) {
  if (at + 64 > hex.length) fail('ABI_DECODE', 'short');
  if (isDyn(t)) {
    const off = BigInt('0x' + hex.slice(at, at + 64));
    if (off > BigInt(hex.length)) fail('ABI_DECODE', 'offset');
    return decOne(t, hex, base + Number(off) * 2);
  }
  return decOne(t, hex, at);
}
function decOne(t, hex, at) {
  if (at + 64 > hex.length) fail('ABI_DECODE', 'short');
  const word = hex.slice(at, at + 64), n = BigInt('0x' + word);
  if (t === 'bytes') {
    if (n > BigInt(hex.length)) fail('ABI_DECODE', 'length'); const len = Number(n);
    if (at + 64 + len * 2 > hex.length) fail('ABI_DECODE', 'short bytes');
    return '0x' + hex.slice(at + 64, at + 64 + len * 2);
  }
  if (Array.isArray(t) && t[0] === 'array') {
    if (n > 1024n) fail('ABI_DECODE', 'array length'); const len = Number(n);
    return decSeq(Array.from({ length: len }, () => t[1]), hex, at + 64);
  }
  if (Array.isArray(t) && t[0] === 'tuple') return decSeq(t[1], hex, at);
  if (t === 'address') { if (n >> 160n) fail('ABI_DECODE', 'address'); return '0x' + word.slice(24); }
  if (t === 'bool') { if (n > 1n) fail('ABI_DECODE', 'bool'); return n === 1n; }
  if (t === 'bytes32') return '0x' + word;
  let m = /^uint(\d+)$/.exec(t);
  if (m) { if (n >> BigInt(m[1])) fail('ABI_DECODE', t); return n; }
  m = /^int(\d+)$/.exec(t);
  if (m) {
    const s = n >> 255n ? n - (1n << 256n) : n, b = BigInt(m[1]);
    if (s >= (1n << (b - 1n)) || s < -(1n << (b - 1n))) fail('ABI_DECODE', t); return s;
  }
  return fail('UNSUPPORTED_TYPE', String(t));
}
/** Canonical abi.decode: throws ABI_NONCANONICAL unless re-encoding reproduces the input exactly. */
export function abiDecode(types, data) {
  if (!isHex(data) || (data.length - 2) % 64) fail('ABI_DECODE', 'alignment');
  const hex = data.slice(2).toLowerCase();
  const out = decSeq(types, hex, 0);
  if (encSeq(types, out) !== hex) fail('ABI_NONCANONICAL');
  return out;
}

// ------------------------------------------------------------------ Uniswap v4 shapes
export const POOL_KEY_T = ['tuple', ['address', 'address', 'uint24', 'int24', 'address']];
const keyValues = k => [k.currency0, k.currency1, BigInt(k.fee), BigInt(k.tickSpacing), k.hooks];
/** PoolId = keccak256(abi.encode(PoolKey)) */
export const poolId = k => keccak256(abiEncode([POOL_KEY_T], [keyValues(k)]));

export const SIG = Object.freeze({
  quoteExactOutputSingle: 'quoteExactOutputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))',
  execute: 'execute(bytes,bytes[],uint256)',
  getSlot0: 'getSlot0(bytes32)',
  getLiquidity: 'getLiquidity(bytes32)',
  balanceOf: 'balanceOf(address)',
});
export const EVENT = Object.freeze({
  Swap: keccakText('Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)'),
  Transfer: keccakText('Transfer(address,address,uint256)'),
});

const QUOTE_T = ['tuple', [POOL_KEY_T, 'bool', 'uint128', 'bytes']];
export function quoteCalldata(amountOut) {
  return encodeFn(SIG.quoteExactOutputSingle, [QUOTE_T], [[keyValues(POOL_KEY), true, amountOut, '0x']]);
}
export function decodeQuote(ret) {
  const [amountIn, gasEstimate] = abiDecode(['uint256', 'uint256'], ret);
  if (amountIn === 0n) fail('QUOTE_INVALID', 'zero input');
  return { amountIn, gasEstimate };
}
export const slot0Calldata = id => encodeFn(SIG.getSlot0, ['bytes32'], [id]);
export function decodeSlot0(ret) {
  const [sqrtPriceX96, tick, protocolFee, lpFee] = abiDecode(['uint160', 'int24', 'uint24', 'uint24'], ret);
  return { sqrtPriceX96, tick, protocolFee, lpFee };
}
export const liquidityCalldata = id => encodeFn(SIG.getLiquidity, ['bytes32'], [id]);

// ------------------------------------------------------------------ Universal Router plan
const EXACT_OUT_SINGLE_T = ['tuple', [POOL_KEY_T, 'bool', 'uint128', 'uint128', 'uint256', 'bytes']];
const V4_INPUT_T = ['bytes', ['array', 'bytes']];
const hex1 = n => n.toString(16).padStart(2, '0');

/** Maximum ETH input for a quoted input and slippage tolerance (rounded up). */
export function maxInput(amountIn, slippageBps) {
  if (typeof amountIn !== 'bigint' || amountIn <= 0n) fail('QUOTE_INVALID');
  if (!Number.isInteger(slippageBps) || slippageBps < LIMITS.minSlippageBps || slippageBps > LIMITS.maxSlippageBps) fail('BAD_SLIPPAGE');
  return amountIn + (amountIn * BigInt(slippageBps) + 9999n) / 10000n;
}

export function validateRecipient(recipient, { router } = {}) {
  if (!isAddress(recipient)) fail('BAD_RECIPIENT', 'not an address');
  const r = recipient.toLowerCase();
  if (BigInt(r) === 0n || ROUTER_SENTINELS.includes(r)) fail('BAD_RECIPIENT', 'zero/sentinel');
  if (r === '0x000000000000000000000000000000000000dead') fail('BAD_RECIPIENT', 'sink');
  for (const a of [IMD, router, '0x000000000004444c5dc75cB358380D2e3dE08A90']) if (a && sameAddress(a, r)) fail('BAD_RECIPIENT', 'protocol contract');
  return r;
}

/** Build Universal Router execute(): V4_SWAP[exact-out single ETH->IMD, SETTLE_ALL ETH<=max, TAKE IMD->recipient] + SWEEP ETH->refundTo. */
export function buildSwapCalldata({ amountOut, maxIn, recipient, refundTo, deadline }) {
  if (typeof amountOut !== 'bigint' || amountOut <= 0n || amountOut > LIMITS.maxAmountOut) fail('BAD_AMOUNT');
  if (typeof maxIn !== 'bigint' || maxIn <= 0n || maxIn >> 128n) fail('BAD_MAX_INPUT');
  if (typeof deadline !== 'bigint' || deadline <= 0n) fail('BAD_DEADLINE');
  const actions = '0x' + hex1(ACTION.SWAP_EXACT_OUT_SINGLE) + hex1(ACTION.SETTLE_ALL) + hex1(ACTION.TAKE);
  const params = [
    abiEncode([EXACT_OUT_SINGLE_T], [[keyValues(POOL_KEY), true, amountOut, maxIn, 0n, '0x']]),
    abiEncode(['address', 'uint256'], [NATIVE, maxIn]),
    abiEncode(['address', 'address', 'uint256'], [IMD, recipient, amountOut]),
  ];
  const v4 = abiEncode(V4_INPUT_T, [actions, params]);
  const sweep = abiEncode(['address', 'address', 'uint160'], [NATIVE, refundTo, 0n]);
  return encodeFn(SIG.execute, ['bytes', ['array', 'bytes'], 'uint256'], ['0x' + hex1(COMMAND.V4_SWAP) + hex1(COMMAND.SWEEP), [v4, sweep], deadline]);
}

/**
 * Independently decode router calldata and require it to be exactly the intended plan. Any extra command,
 * flag bit, action, hook, pool, currency, recipient or amount difference throws PLAN_MISMATCH.
 */
export function verifySwapCalldata(data, expect) {
  const sel = selector(SIG.execute);
  if (typeof data !== 'string' || !data.toLowerCase().startsWith(sel)) fail('PLAN_MISMATCH', 'selector');
  const [commands, inputs, deadline] = abiDecode(['bytes', ['array', 'bytes'], 'uint256'], '0x' + data.slice(10));
  const want = '0x' + hex1(COMMAND.V4_SWAP) + hex1(COMMAND.SWEEP);
  if (commands !== want || inputs.length !== 2) fail('PLAN_MISMATCH', 'commands');
  if (deadline !== expect.deadline) fail('PLAN_MISMATCH', 'deadline');
  const [actions, params] = abiDecode(V4_INPUT_T, inputs[0]);
  if (actions !== '0x080c0e' || params.length !== 3) fail('PLAN_MISMATCH', 'actions');
  const [[key, zeroForOne, amountOut, maxIn, minHop, hookData]] = abiDecode([EXACT_OUT_SINGLE_T], params[0]);
  const [c0, c1, fee, spacing, hooks] = key;
  if (!sameAddress(c0, POOL_KEY.currency0) || !sameAddress(c1, POOL_KEY.currency1) || fee !== BigInt(POOL_KEY.fee)
    || spacing !== BigInt(POOL_KEY.tickSpacing)) fail('PLAN_MISMATCH', 'pool key');
  if (!sameAddress(hooks, POOL_KEY.hooks) || hookData !== '0x') fail('UNKNOWN_HOOK');
  if (zeroForOne !== true || amountOut !== expect.amountOut || maxIn !== expect.maxIn || minHop !== 0n) fail('PLAN_MISMATCH', 'swap params');
  const [settleCur, settleMax] = abiDecode(['address', 'uint256'], params[1]);
  if (!sameAddress(settleCur, NATIVE) || settleMax !== expect.maxIn) fail('PLAN_MISMATCH', 'settle');
  const [takeCur, takeTo, takeAmt] = abiDecode(['address', 'address', 'uint256'], params[2]);
  if (!sameAddress(takeCur, IMD) || !sameAddress(takeTo, expect.recipient) || takeAmt !== expect.amountOut) fail('PLAN_MISMATCH', 'take');
  const [swCur, swTo, swMin] = abiDecode(['address', 'address', 'uint160'], inputs[1]);
  if (!sameAddress(swCur, NATIVE) || !sameAddress(swTo, expect.refundTo) || swMin !== 0n) fail('PLAN_MISMATCH', 'sweep');
  return true;
}

/** Decimal string -> base units (no floats). */
export function parseUnits(text, decimals = 18) {
  if (typeof text !== 'string' || !/^(0|[1-9]\d{0,30})(\.\d+)?$/.test(text.trim())) fail('BAD_AMOUNT', 'format');
  const [i, f = ''] = text.trim().split('.');
  if (f.length > decimals) fail('BAD_AMOUNT', 'precision');
  return BigInt(i) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
}
export function formatUnits(v, decimals = 18) {
  const s = v.toString().padStart(decimals + 1, '0');
  const f = s.slice(-decimals).replace(/0+$/, '');
  return s.slice(0, -decimals) + (f ? '.' + f : '');
}
