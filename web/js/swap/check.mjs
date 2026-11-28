// node web/js/swap/check.mjs — offline ABI / math / guard tests for the ETH -> IMD swap client, then a mainnet-fork
// swap when SWAP_FORK_RPC_URL (a chain-1 JSON-RPC URL) is set and `anvil` is installed. A fork that is not run is
// reported as UNAVAILABLE, never as a pass. Exit 0 = offline tests pass and the fork either passed or was unavailable.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as S from './index.mjs';
import { keccak256, selector, quantity } from '../chain/abi.mjs';
import { EVENT } from './encode.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(readFileSync(join(here, 'test/fixtures/vectors.json'), 'utf8'));
const CODE = JSON.parse(readFileSync(join(here, 'test/fixtures/code.json'), 'utf8'));
let passed = 0, failed = 0; const lines = [];
async function test(name, fn) {
  try { await fn(); passed++; lines.push(`ok   ${name}`); } catch (e) { failed++; lines.push(`FAIL ${name}: ${e?.stack ?? e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m ?? 'assertion failed'); };
async function rejects(fn, code) {
  try { await fn(); } catch (e) { if (e?.code === code) return e; throw new Error(`expected ${code}, got ${e?.code ?? e}`); }
  throw new Error(`expected ${code}, resolved`);
}
const W = n => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const plan = { amountOut: BigInt(V.amountOut), maxIn: BigInt(V.maxIn), recipient: V.recipient, refundTo: V.refundTo, deadline: BigInt(V.deadline) };

// ---------------------------------------------------------------- ABI vectors (independent: foundry cast)
await test('pool id = keccak(abi.encode(PoolKey)) = cast vector = pinned', () => {
  assert(S.poolId(S.POOL_KEY) === V.poolId && V.poolId === S.POOL_ID);
  assert(S.POOL_KEY.hooks === '0x0000000000000000000000000000000000000000' && S.POOL_KEY.fee === 10000 && S.POOL_KEY.tickSpacing === 200);
});
await test('V4Quoter.quoteExactOutputSingle calldata = cast vector', () => assert(S.quoteCalldata(plan.amountOut) === V.quoteCalldata));
await test('Universal Router execute calldata = cast vector and verifies', () => {
  const d = S.buildSwapCalldata(plan);
  assert(d === V.executeCalldata, 'calldata differs from cast');
  assert(d.startsWith('0x3593564c') && selector('execute(bytes,bytes[],uint256)') === '0x3593564c');
  assert(S.verifySwapCalldata(d, plan) === true);
});
await test('abi codec round-trips and rejects non-canonical data', () => {
  const t = ['bytes', ['array', 'bytes'], 'uint256', ['tuple', ['address', 'int24']]];
  const v = ['0x0102', ['0x', '0xff'], 7n, ['0x0000000000000000000000000000000000000001', -5n]];
  const e = S.abiEncode(t, v); const d = S.abiDecode(t, e);
  assert(JSON.stringify(d, (k, x) => typeof x === 'bigint' ? x.toString() : x) === JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x));
  return rejects(() => S.abiDecode(t, e + '00'.repeat(32)), 'ABI_NONCANONICAL');
});

// ---------------------------------------------------------------- plan guard
const tamper = (from, to) => { const d = S.buildSwapCalldata(plan); assert(d.includes(from), 'tamper target missing'); return d.replace(from, to); };
await test('guard: wrong recipient -> PLAN_MISMATCH', () => rejects(() => S.verifySwapCalldata(S.buildSwapCalldata({ ...plan, recipient: V.refundTo }), plan), 'PLAN_MISMATCH'));
await test('guard: unknown hook -> UNKNOWN_HOOK', () => {
  const d = S.buildSwapCalldata(plan);
  const hookWord = '00000000000000000000000000000000000000000000000000000000000000c8' + W(0);
  const i = d.indexOf(hookWord); assert(i > 0);
  const bad = d.slice(0, i) + '00000000000000000000000000000000000000000000000000000000000000c8' + W(0x1234n) + d.slice(i + hookWord.length);
  return rejects(() => S.verifySwapCalldata(bad, plan), 'UNKNOWN_HOOK');
});
await test('guard: flagged/extra command -> PLAN_MISMATCH', () => rejects(() => S.verifySwapCalldata(tamper(W(2) + '1004', W(2) + '9004'), plan), 'PLAN_MISMATCH'));
await test('guard: deadline/amount/max mismatch -> PLAN_MISMATCH', async () => {
  await rejects(() => S.verifySwapCalldata(S.buildSwapCalldata(plan), { ...plan, deadline: plan.deadline + 1n }), 'PLAN_MISMATCH');
  await rejects(() => S.verifySwapCalldata(S.buildSwapCalldata(plan), { ...plan, amountOut: plan.amountOut - 1n }), 'PLAN_MISMATCH');
  await rejects(() => S.verifySwapCalldata(S.buildSwapCalldata({ ...plan, maxIn: plan.maxIn + 1n }), plan), 'PLAN_MISMATCH');
  await rejects(() => S.verifySwapCalldata('0x12345678' + S.buildSwapCalldata(plan).slice(10), plan), 'PLAN_MISMATCH');
});
await test('max input rounds up and slippage is bounded', async () => {
  assert(S.maxInput(10000n, 50) === 10050n && S.maxInput(1n, 1) === 2n && S.maxInput(9929962338091322n, 100) === 10029261961472236n);
  await rejects(() => S.maxInput(1n, 0), 'BAD_SLIPPAGE'); await rejects(() => S.maxInput(1n, 501), 'BAD_SLIPPAGE'); await rejects(() => S.maxInput(0n, 50), 'QUOTE_INVALID');
});
await test('recipient validation', async () => {
  for (const r of ['0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000002',
    '0x000000000000000000000000000000000000dEaD', S.IMD, S.CONTRACTS.router.address, S.CONTRACTS.poolManager.address, '0x1234', null]) {
    await rejects(() => S.validateRecipient(r, { router: S.CONTRACTS.router.address }), 'BAD_RECIPIENT');
  }
  assert(S.validateRecipient(V.recipient) === V.recipient);
});
await test('decimal units without floats', async () => {
  assert(S.parseUnits('1') === 10n ** 18n && S.parseUnits('0.000000000000000001') === 1n && S.formatUnits(1500000000000000000n) === '1.5');
  await rejects(() => S.parseUnits('1e3'), 'BAD_AMOUNT'); await rejects(() => S.parseUnits('0.0000000000000000001'), 'BAD_AMOUNT');
});
await test('recorded runtime code matches pinned code hashes', () => {
  for (const c of Object.values(S.CONTRACTS)) assert(keccak256(CODE.code[c.address]) === c.codeHash, c.address);
});
await test('no static price or quote value in client source', () => {
  for (const f of ['swap.mjs', 'encode.mjs', 'route.mjs', 'index.mjs']) {
    const src = readFileSync(join(here, f), 'utf8');
    assert(!/9929962338091322|sqrtPriceX96\s*[:=]\s*\d|price\s*[:=]\s*\d/.test(src), f);
  }
});

// ---------------------------------------------------------------- client against a scripted chain-1 node
function fakeChain({ chainId = '0x1', codeOverride = {}, quoteIn = 9929962338091322n, callFails = false } = {}) {
  let head = 26515065n, gen = 1, status = 'connected', account = '0x3333333333333333333333333333333333333333';
  const sent = []; let receipt = null;
  const wallet = {
    state: () => ({ status, account, chainId: Number(chainId), generation: gen }),
    assertCurrent(g, a) {
      if (status !== 'connected') { const e = new Error('WRONG_CHAIN'); e.code = status === 'wrong-chain' ? 'WRONG_CHAIN' : 'WALLET_NOT_CONNECTED'; throw e; }
      if (g !== undefined && g !== gen) { const e = new Error('ACCOUNT_CHANGED'); e.code = 'ACCOUNT_CHANGED'; throw e; }
      if (a && a !== account) { const e = new Error('ACCOUNT_CHANGED'); e.code = 'ACCOUNT_CHANGED'; throw e; }
      return account;
    },
    async request(m, p) {
      switch (m) {
        case 'eth_chainId': return chainId;
        case 'eth_getCode': return codeOverride[p[0]] ?? CODE.code[p[0]] ?? '0x';
        case 'eth_getBlockByNumber': return { number: '0x' + head.toString(16), hash: '0x' + W(head), timestamp: '0x' + (1795880000n + head - 26515065n).toString(16) };
        case 'eth_call': {
          const { to, data, value } = p[0];
          if (to === S.CONTRACTS.router.address) { if (callFails) { const e = new Error('revert'); e.code = 'EXECUTION_REVERTED'; throw e; } return '0x'; }
          if (data.startsWith(selector('getSlot0(bytes32)'))) return '0x' + W(2530181142957887221744140864892n) + W(69277) + W(4097000) + W(10000);
          if (data.startsWith(selector('getLiquidity(bytes32)'))) return '0x' + W(12114328913631941956327n);
          if (to === S.CONTRACTS.quoter.address) return '0x' + W(quoteIn) + W(120000);
          throw new Error('unexpected call ' + to);
        }
        case 'eth_estimateGas': return '0x202c1';
        case 'eth_gasPrice': return '0x3b9aca00';
        case 'eth_getBalance': return '0xde0b6b3a7640000';
        case 'eth_sendTransaction': sent.push(p[0]); return '0x' + W(0xabcn);
        case 'eth_getTransactionReceipt': return receipt;
        default: throw new Error('unexpected ' + m);
      }
    },
  };
  return { wallet, sent, mine: (n = 1n) => { head += n; }, bump: () => { gen++; }, setStatus: s => { status = s; }, setReceipt: r => { receipt = r; }, get account() { return account; } };
}
const POLICY = { enabled: true, approvalRef: 'test-only', eligibility: async () => ({ eligible: true }) };
function receiptFor(q, { amountOut = q.amountOut, paid = q.amountIn, to = q.recipient, pool = S.POOL_ID, extraTransfer = false } = {}) {
  const pm = S.CONTRACTS.poolManager.address.toLowerCase();
  const swap = { address: pm, topics: [EVENT.Swap, pool, '0x' + W(BigInt(S.CONTRACTS.router.address))], data: '0x' + W(-paid) + W(amountOut) + W(1n) + W(1n) + W(-1n) + W(10000) };
  const xfer = { address: S.IMD.toLowerCase(), topics: [EVENT.Transfer, '0x' + W(BigInt(pm)), '0x' + W(BigInt(to))], data: '0x' + W(amountOut) };
  return { status: '0x1', transactionHash: '0x' + W(0xabcn), blockHash: '0x' + W(5n), blockNumber: '0x1', from: q.account, to: S.CONTRACTS.router.address.toLowerCase(), logs: extraTransfer ? [swap, xfer, xfer] : [swap, xfer] };
}
const OUT = 10n * 10n ** 18n, MAXETH = 10n ** 18n;

await test('readiness: no policy / disabled / no approval / not eligible / eligibility error / wrong chain', async () => {
  const c = fakeChain();
  const reasons = async (policy) => (await S.createSwapClient({ wallet: c.wallet, policy }).readiness()).reasons;
  assert((await reasons(undefined)).includes('SWAP_POLICY_MISSING'));
  assert((await reasons({ ...POLICY, enabled: false })).includes('SWAP_DISABLED'));
  assert((await reasons({ ...POLICY, approvalRef: '' })).includes('APPROVAL_MISSING'));
  assert((await reasons({ ...POLICY, eligibility: undefined })).includes('ELIGIBILITY_CHECK_MISSING'));
  assert((await reasons({ ...POLICY, eligibility: async () => ({ eligible: false }) })).includes('NOT_ELIGIBLE'));
  assert((await reasons({ ...POLICY, eligibility: async () => { throw new Error('down'); } })).includes('ELIGIBILITY_UNAVAILABLE'));
  c.setStatus('wrong-chain'); assert((await reasons(POLICY)).includes('WRONG_CHAIN'));
  c.setStatus('connected'); assert((await reasons(POLICY)).length === 0);
  await rejects(() => S.createSwapClient({ wallet: c.wallet }).quote({ amountOut: OUT, maxEth: MAXETH }), 'SWAP_UNAVAILABLE');
});
await test('route: wrong chain id / unexpected code -> refused', async () => {
  await rejects(() => S.createSwapClient({ wallet: fakeChain({ chainId: '0xaa36a7' }).wallet, policy: POLICY }).verifyRoute(), 'WRONG_CHAIN');
  await rejects(() => S.createSwapClient({ wallet: fakeChain({ codeOverride: { [S.CONTRACTS.router.address]: '0x6000' } }).wallet, policy: POLICY }).verifyRoute(), 'ROUTE_CODE_MISMATCH');
  await rejects(() => S.createSwapClient({ wallet: fakeChain({ codeOverride: { [S.IMD]: '0x' } }).wallet, policy: POLICY }).verifyRoute(), 'ROUTE_CODE_MISSING');
});
await test('quote: requires max ETH, enforces cap, binds live block', async () => {
  const c = fakeChain(); const s = S.createSwapClient({ wallet: c.wallet, policy: POLICY });
  await rejects(() => s.quote({ amountOut: OUT }), 'MAX_ETH_REQUIRED');
  await rejects(() => s.quote({ amountOut: OUT, maxEth: 9n * 10n ** 15n }), 'MAX_ETH_EXCEEDED');
  await rejects(() => s.quote({ amountOut: 0n, maxEth: MAXETH }), 'BAD_AMOUNT');
  await rejects(() => s.quote({ amountOut: OUT, maxEth: MAXETH, deadlineS: 5 }), 'BAD_DEADLINE');
  const q = await s.quote({ amountOut: OUT, maxEth: MAXETH });
  assert(q.live && q.amountIn === 9929962338091322n && q.maxIn === S.maxInput(q.amountIn, 50) && q.block.number === 26515065n && q.recipient === c.account);
  assert(s.quoteStatus(q) === 'live');
});
await test('execute: stale (time, blocks, superseded), account change, missing confirm', async () => {
  let t = 1_000_000; const c = fakeChain();
  const s = S.createSwapClient({ wallet: c.wallet, policy: POLICY, now: () => t });
  const q = await s.quote({ amountOut: OUT, maxEth: MAXETH });
  await rejects(() => s.execute(q), 'CONFIRM_REQUIRED');
  t += 31_000; assert(s.quoteStatus(q) === 'stale'); await rejects(() => s.execute(q, { confirm: async () => true }), 'STALE_QUOTE'); t -= 31_000;
  c.mine(3n); await rejects(() => s.execute(q, { confirm: async () => true }), 'STALE_QUOTE');
  const q2 = await s.quote({ amountOut: OUT, maxEth: MAXETH }); const q3 = await s.quote({ amountOut: OUT, maxEth: MAXETH });
  await rejects(() => s.execute(q2, { confirm: async () => true }), 'STALE_QUOTE');
  await rejects(() => s.execute({ ...q3, live: false }, { confirm: async () => true }), 'STALE_QUOTE');
  c.bump(); await rejects(() => s.execute(q3, { confirm: async () => true }), 'ACCOUNT_CHANGED');
  const q4 = await s.quote({ amountOut: OUT, maxEth: MAXETH });
  await rejects(() => s.execute(q4, { confirm: async () => { c.bump(); return true; } }), 'ACCOUNT_CHANGED');
  assert(c.sent.length === 0, 'nothing was sent');
});
await test('execute: failed simulation never reaches the wallet; declined confirm sends nothing', async () => {
  const c = fakeChain({ callFails: true }); const s = S.createSwapClient({ wallet: c.wallet, policy: POLICY });
  const q = await s.quote({ amountOut: OUT, maxEth: MAXETH });
  let asked = false; await rejects(() => s.execute(q, { confirm: async () => { asked = true; return true; } }), 'SIMULATION_FAILED');
  assert(!asked && c.sent.length === 0);
  const c2 = fakeChain(); const s2 = S.createSwapClient({ wallet: c2.wallet, policy: POLICY });
  await rejects(async () => s2.execute(await s2.quote({ amountOut: OUT, maxEth: MAXETH }), { confirm: async () => 'yes' }), 'USER_REJECTED');
  assert(c2.sent.length === 0);
});
await test('execute: submits exactly the verified plan and checks the receipt', async () => {
  const c = fakeChain(); const s = S.createSwapClient({ wallet: c.wallet, policy: POLICY, sleep: async () => {} });
  const q = await s.quote({ amountOut: OUT, maxEth: MAXETH, recipient: V.recipient });
  c.setReceipt(receiptFor(q));
  let shown;
  const r = await s.execute(q, { confirm: async d => { shown = d; return true; } });
  assert(shown.kind === 'swap' && shown.maxEth === q.maxIn && shown.recipient === V.recipient && typeof shown.disclosure === 'string');
  assert(c.sent.length === 1 && c.sent[0].to === S.CONTRACTS.router.address && quantity(c.sent[0].value) === q.maxIn && c.sent[0].from === c.account);
  assert(S.verifySwapCalldata(c.sent[0].data, q));
  assert(r.amountOut === OUT && r.paid === q.amountIn && r.refunded === q.maxIn - q.amountIn);
});
await test('receipt: output mismatch / wrong pool / wrong recipient / extra transfer / revert', async () => {
  const c = fakeChain(); const s = S.createSwapClient({ wallet: c.wallet, policy: POLICY });
  const q = await s.quote({ amountOut: OUT, maxEth: MAXETH });
  await rejects(() => s.verifyReceipt(receiptFor(q, { amountOut: OUT - 1n }), q), 'OUTPUT_MISMATCH');
  await rejects(() => s.verifyReceipt(receiptFor(q, { paid: q.maxIn + 1n }), q), 'OUTPUT_MISMATCH');
  await rejects(() => s.verifyReceipt(receiptFor(q, { pool: '0x' + W(1n) }), q), 'OUTPUT_MISMATCH');
  await rejects(() => s.verifyReceipt(receiptFor(q, { to: V.refundTo }), q), 'OUTPUT_MISMATCH');
  await rejects(() => s.verifyReceipt(receiptFor(q, { extraTransfer: true }), q), 'OUTPUT_MISMATCH');
  await rejects(() => s.verifyReceipt({ ...receiptFor(q), status: '0x0' }, q), 'SWAP_REVERTED');
});
await test('scope: delivered files compact, no network imports', () => {
  let total = 0;
  const walk = d => { for (const f of readdirSync(d)) { const p = join(d, f); const st = statSync(p); if (st.isDirectory()) walk(p); else { total += st.size; if (p.endsWith('.mjs')) assert(!/from\s+['"]https?:/.test(readFileSync(p, 'utf8')), p); } } };
  walk(here); assert(total < 1024 * 1024, `swap module ${total} bytes`);
});

// ---------------------------------------------------------------- fork
let fork = 'UNAVAILABLE';
const rpc = process.env.SWAP_FORK_RPC_URL;
const anvilOk = spawnSync('anvil', ['--version'], { encoding: 'utf8' }).status === 0;
let forkDetail = !rpc ? 'SWAP_FORK_RPC_URL not set' : !anvilOk ? 'anvil not installed' : '';
if (rpc && anvilOk && failed === 0) {
  const { runFork } = await import('./test/fork.mjs');
  try {
    const r = await runFork(rpc, { log: m => lines.push(`fork ${m}`) });
    for (const x of r.results) lines.push(`${x.pass ? 'ok  ' : 'FAIL'} fork: ${x.name} ${x.detail}`);
    fork = 'PASS';
  } catch (e) {
    if (e?.code === 'FORK_UNAVAILABLE') { forkDetail = e.message; }
    else { fork = 'FAIL'; failed++; lines.push(`FAIL fork: ${e?.stack ?? e}`); }
  }
}
console.log(lines.join('\n'));
console.log(`offline: ${passed} passed, ${failed} failed`);
console.log(`mainnet fork swap: ${fork}${fork === 'UNAVAILABLE' ? ` (${forkDetail}) — not run, not a pass` : ''}`);
process.exit(failed ? 1 : 0);
