// TEST ONLY: scripted swap RPC and eligibility, copied from the landed panel test fixture.
import {readFileSync} from 'node:fs';
import * as SW from '../../web/js/swap/index.mjs';
import {selector} from '../../web/js/chain/abi.mjs';
import {EVENT} from '../../web/js/swap/encode.mjs';
const CODE=JSON.parse(readFileSync('web/js/swap/test/fixtures/code.json','utf8'));
const W=v=>BigInt.asUintN(256,BigInt(v)).toString(16).padStart(64,'0');
const HASH=n=>'0x'+W(n);
const addr=n=>'0x'+n.toString(16).padStart(40,'0');
export function makeProvider() {
  const ch = { head: 26515065n, chainId: '0x1', accounts: [addr(0x3333)], sent: [], calls: [], receipt: null, callFails: false, quoteIn: 9929962338091322n, handlers: {} };
  ch.provider = {
    on(ev, fn) { (ch.handlers[ev] ||= []).push(fn); }, removeListener() {},
    async request({ method, params: p }) {
      ch.calls.push(method);
      switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return ch.accounts;
        case 'eth_chainId': return ch.chainId;
        case 'eth_getCode': return CODE.code[p[0]] ?? '0x';
        case 'eth_getBlockByNumber': return { number: '0x' + ch.head.toString(16), hash: HASH(ch.head), timestamp: '0x' + (1795880000n + ch.head - 26515065n).toString(16) };
        case 'eth_call': {
          const { to, data } = p[0];
          if (to === SW.CONTRACTS.router.address) { if (ch.callFails) throw Object.assign(new Error('revert'), { code: -32000 }); return '0x'; }
          if (data.startsWith(selector('getSlot0(bytes32)'))) return '0x' + W(2530181142957887221744140864892n) + W(69277) + W(4097000) + W(10000);
          if (data.startsWith(selector('getLiquidity(bytes32)'))) return '0x' + W(12114328913631941956327n);
          if (to === SW.CONTRACTS.quoter.address) return '0x' + W(ch.quoteIn) + W(120000);
          throw new Error('unexpected call ' + to);
        }
        case 'eth_estimateGas': return '0x202c1';
        case 'eth_gasPrice': return '0x3b9aca00';
        case 'eth_getBalance': return '0xde0b6b3a7640000';
        case 'eth_sendTransaction': ch.sent.push(p[0]); return HASH(0xabc);
        case 'eth_getTransactionReceipt': return ch.receipt;
        default: throw Object.assign(new Error('unsupported ' + method), { code: 4200 });
      }
    },
  };
  ch.emit = (ev, v) => { for (const f of ch.handlers[ev] || []) f(v); };
  return ch;
}
export function receiptFor(q, { amountOut = q.amountOut, paid = q.amountIn } = {}) {
  const pm = SW.CONTRACTS.poolManager.address.toLowerCase();
  const swap = { address: pm, topics: [EVENT.Swap, SW.POOL_ID, '0x' + W(BigInt(SW.CONTRACTS.router.address))], data: '0x' + W(-paid) + W(amountOut) + W(1n) + W(1n) + W(-1n) + W(10000) };
  const xfer = { address: SW.IMD.toLowerCase(), topics: [EVENT.Transfer, '0x' + W(BigInt(pm)), '0x' + W(BigInt(q.recipient))], data: '0x' + W(amountOut) };
  return { status: '0x1', transactionHash: HASH(0xabc), blockHash: HASH(5), blockNumber: '0x' + (q.block.number + 1n).toString(16), from: q.account, to: SW.CONTRACTS.router.address.toLowerCase(), logs: [swap, xfer] };
}
export const validPolicy = () => ({ schema: 'peperun-swap-policy/1', chainId: 1, enabled: true, approvalRef: 'panels-check-fixture-only',
  eligibility: { endpoint: '/v1/swap/eligibility' }, route: { ...SW.ROUTE_BINDING }, limits: { maxSlippageBps: 300, maxDeadlineS: 900 } });

