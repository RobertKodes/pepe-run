// Mainnet-fork swap test: anvil --fork-url <chain-1 RPC>, real Uniswap v4 contracts, real IMD, real wallet session code.
// Accounts are anvil's unlocked local fork accounts; nothing here signs or sends on mainnet.
import { spawn } from 'node:child_process';
import { createProviderRegistry, createWalletSession } from '../../chain/provider.mjs';
import { quantity, encodeCall, decodeWords } from '../../chain/abi.mjs';
import { createSwapClient } from '../swap.mjs';
import { CONTRACTS, IMD } from '../route.mjs';

const ICON = 'data:image/svg+xml;base64,PHN2Zy8+';

function rpcProvider(url) {
  const listeners = {};
  let id = 0;
  const provider = {
    async request({ method, params = [] }) {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
      return j.result;
    },
    on(ev, fn) { (listeners[ev] ??= []).push(fn); },
    removeListener(ev, fn) { listeners[ev] = (listeners[ev] ?? []).filter(f => f !== fn); },
    emit(ev, v) { for (const f of listeners[ev] ?? []) f(v); },
  };
  return provider;
}

async function startAnvil(forkUrl, port) {
  const child = spawn('anvil', ['--fork-url', forkUrl, '--port', String(port), '--chain-id', '1', '--silent'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', d => { err += d; });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Error(`anvil exited ${child.exitCode}: ${err.slice(-500)}`);
    try { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' }); if (r.ok) return { child, url }; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  child.kill('SIGKILL'); throw new Error('anvil did not start');
}

export async function runFork(forkUrl, { log = console.log } = {}) {
  let started, lastErr;
  for (let attempt = 0; attempt < 3 && !started; attempt++) {
    try { started = await startAnvil(forkUrl, 20000 + Math.floor(Math.random() * 20000)); } catch (e) { lastErr = e; }
  }
  if (!started) { const e = new Error(`fork unavailable: ${lastErr?.message}`); e.code = 'FORK_UNAVAILABLE'; throw e; }
  const { child, url } = started;
  const results = [];
  const ok = (name, cond, detail = '') => { results.push({ name, pass: !!cond, detail }); if (!cond) throw new Error(`fork assertion failed: ${name} ${detail}`); };
  const code = async (p, c) => { try { await p(); } catch (e) { return e?.code === c ? true : `${e?.code ?? e}`; } return 'resolved'; };
  try {
    const provider = rpcProvider(url);
    // Fresh random code-free accounts (anvil's default dev accounts carry EIP-7702 delegations on mainnet that
    // forward received ETH, which would hide the refund), funded and impersonated on the local fork only.
    const fresh = () => '0x' + Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex');
    const payer = fresh(), other = fresh();
    for (const a of [payer, other]) {
      if ((await provider.request({ method: 'eth_getCode', params: [a, 'latest'] })) !== '0x') throw new Error('fresh account has code');
      await provider.request({ method: 'anvil_setBalance', params: [a, '0x8ac7230489e80000'] });
      await provider.request({ method: 'anvil_impersonateAccount', params: [a] });
    }
    const raw = provider.request;
    let current = payer;
    provider.request = (a) => (a.method === 'eth_requestAccounts' || a.method === 'eth_accounts' ? Promise.resolve([current]) : raw(a));
    const target = new EventTarget();
    const uuid = crypto.randomUUID();
    const fire = () => target.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), { detail: Object.freeze({ info: Object.freeze({ uuid, name: 'MetaMask', icon: ICON, rdns: 'io.metamask' }), provider }) }));
    target.addEventListener('eip6963:requestProvider', fire);
    const registry = createProviderRegistry({ target }); fire();
    const wallet = createWalletSession({ registry });
    // Anvil's eth_requestAccounts returns its unlocked accounts.
    await wallet.connect(uuid);
    const policy = { enabled: true, approvalRef: 'fork-test-only', eligibility: async () => ({ eligible: true }) };
    const swap = createSwapClient({ wallet, policy, pollMs: 200 });
    const fork = await provider.request({ method: 'eth_getBlockByNumber', params: ['latest', false] });
    log(`fork block ${quantity(fork.number)} ${fork.hash}`);

    const unavailable = createSwapClient({ wallet });
    const r0 = await unavailable.readiness();
    ok('no policy -> unavailable', !r0.available && r0.reasons.includes('SWAP_POLICY_MISSING'));

    const route = await swap.verifyRoute();
    ok('route verified on fork', route.liquidity > 0n, `liquidity ${route.liquidity} lpFee ${route.slot0.lpFee} protocolFee ${route.slot0.protocolFee}`);

    const bal = async (who) => decodeWords(['uint256'], await provider.request({ method: 'eth_call', params: [{ to: IMD, data: encodeCall('balanceOf(address)', ['address'], [who]) }, 'latest'] }))[0];
    const supply = async () => decodeWords(['uint256'], await provider.request({ method: 'eth_call', params: [{ to: IMD, data: encodeCall('totalSupply()') }, 'latest'] }))[0];
    const eth = async (who) => quantity(await provider.request({ method: 'eth_getBalance', params: [who, 'latest'] }));

    const amountOut = 10n * 10n ** 18n; // 10 IMD (one Royal)
    const maxEth = 10n ** 18n;
    const q = await swap.quote({ amountOut, maxEth, recipient: other, slippageBps: 100 });
    log(`live quote @${q.block.number}: ${amountOut} IMD-wei for ${q.amountIn} wei (max ${q.maxIn})`);
    ok('quote is live', swap.quoteStatus(q) === 'live');

    { const s = await swap.simulate(q); ok('complete router call simulates', s.gas > 0n, `gas ${s.gas}`); }
    { const t = await code(() => swap.simulate({ ...q, maxIn: q.amountIn - 1n }), 'SIMULATION_FAILED'); ok('tampered max input fails simulation', t === true, String(t)); }
    ok('max ETH cap enforced', await code(() => swap.quote({ amountOut, maxEth: q.amountIn - 1n, recipient: other }), 'MAX_ETH_EXCEEDED') === true);

    const before = { otherEth: await eth(other), recip: await bal(other), payerImd: await bal(payer), payerEth: await eth(payer), routerEth: await eth(CONTRACTS.router.address), supply: await supply() };
    const q2 = await swap.quote({ amountOut, maxEth, recipient: other, slippageBps: 100 });
    ok('superseded quote rejected', await code(() => swap.execute(q, { confirm: async () => true }), 'STALE_QUOTE') === true);
    ok('declined confirmation rejected', await code(() => swap.execute(q2, { confirm: async () => false }), 'USER_REJECTED') === true);
    const q3 = await swap.quote({ amountOut, maxEth, recipient: other, slippageBps: 100 });
    const res = await swap.execute(q3, { confirm: async (d) => d.kind === 'swap' && d.maxEth === q3.maxIn });
    const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [res.hash] });
    if (process.env.SWAP_FORK_TRACE) { const t = await provider.request({ method: 'debug_traceTransaction', params: [res.hash, { tracer: 'callTracer' }] }); const walk = (c, d = 0) => { log(`${' '.repeat(d)}${c.type} ${c.from}->${c.to} value=${c.value ?? 0} in=${(c.input ?? '').slice(0, 10)} ${c.error ?? ''}`); (c.calls ?? []).forEach(x => walk(x, d + 1)); }; walk(t); }
    const gasCost = quantity(receipt.gasUsed) * quantity(receipt.effectiveGasPrice);
    const after = { otherEth: await eth(other), recip: await bal(other), payerImd: await bal(payer), payerEth: await eth(payer), routerEth: await eth(CONTRACTS.router.address), supply: await supply() };
    log(`swap tx ${res.hash} block ${res.blockNumber}: paid ${res.paid} wei, refunded ${res.refunded} wei, gas ${receipt.gasUsed}`);
    log(`router ETH delta ${after.routerEth - before.routerEth}, recipient ETH delta ${after.otherEth - before.otherEth}`);
    ok('recipient received exact IMD', after.recip - before.recip === amountOut, `${after.recip - before.recip}`);
    ok('payer IMD unchanged', after.payerImd === before.payerImd);
    ok('payer ETH delta = paid + gas (unused ETH refunded)', before.payerEth - after.payerEth === res.paid + gasCost, `${before.payerEth - after.payerEth} vs ${res.paid + gasCost}`);
    ok('paid <= max', res.paid <= q3.maxIn && res.refunded >= 0n);
    ok('router holds no leftover ETH', after.routerEth === before.routerEth);
    ok('IMD totalSupply unchanged', after.supply === before.supply);

    // Account change invalidates a quote.
    const q4 = await swap.quote({ amountOut, maxEth });
    current = other; provider.emit('accountsChanged', [other]);
    ok('account change rejects quote', await code(() => swap.execute(q4, { confirm: async () => true }), 'ACCOUNT_CHANGED') === true);
    provider.emit('chainChanged', '0x5');
    ok('chain change -> unavailable', !(await swap.readiness()).available);
    return { status: 'pass', results };
  } finally {
    child.kill('SIGKILL');
  }
}
