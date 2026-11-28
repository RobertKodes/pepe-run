// Pinned, independently verified Ethereum mainnet route for ETH -> IMD (exact output).
// Provenance (see docs/swap.md): addresses from https://developers.uniswap.org/deployments.json
// (generatedAt 2026-11-09T21:49:59Z, source Uniswap/contracts@3b872969, file sha256 6fc8c19a…d8d3), runtime code
// hashes and pool state read over chain-1 JSON-RPC at/after block 26514965. These are identity pins only; NO price
// is pinned here. Every amount shown to a user comes from a fresh on-chain quote.
import { MAINNET_IMD } from '../chain/contract.mjs';

export const CHAIN_ID = 1;
export const NATIVE = '0x0000000000000000000000000000000000000000';
export const IMD = MAINNET_IMD; // pinned in src/RunArcade.sol (MAINNET_IMD)
export const IMD_DECIMALS = 18;
export const IMD_SYMBOL = 'IMD';

export const CONTRACTS = Object.freeze({
  poolManager: Object.freeze({
    address: '0x000000000004444c5dc75cB358380D2e3dE08A90', source: 'Uniswap/v4-core@1.0.0 src/PoolManager.sol',
    codeHash: '0x785f1014552b7ce7d5fb7d0c970ca60edee94fd00425d7ca21609acac7ce1293',
  }),
  stateView: Object.freeze({
    address: '0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227', source: 'Uniswap/v4-periphery src/lens/StateView.sol',
    codeHash: '0xd7947778589cf4aac9a092a4451292a2056380941635ab7006d3c691d8dfd878',
  }),
  quoter: Object.freeze({
    address: '0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1', source: 'Uniswap/v4-periphery src/lens/V4Quoter.sol',
    codeHash: '0x6ea0b89e6ad804a982d971baa5dfbeaad9ecc5ecd5f45371bb88180111eccc5b',
  }),
  // deployments.json id "universal-router-universalrouter-ethereum" (= UniversalRouter#v2.1.2, Uniswap/universal-router@802fe4c,
  // lib/v4-periphery @ 545a5d2a87228167edde48f3b9eda122d1e3c4d6).
  router: Object.freeze({
    address: '0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85', source: 'Uniswap/universal-router@802fe4c contracts/UniversalRouter.sol',
    codeHash: '0x55e6b334152096d60367d7ab24241948b31e8d0e66adc8b81cba049a19f9d2ac',
  }),
  imd: Object.freeze({
    address: MAINNET_IMD, source: 'RunArcade MAINNET_IMD (Identity.md, IMD, 18 decimals)',
    codeHash: '0x79a1ae149d27d4aae006d4dd75cb834222c9623799bbf34359428aaf66fec3bf',
  }),
});

// Hookless native-ETH/IMD v4 pool. Initialize event: tx 0x95f51e7d456c9df25ba6fe56569e08a5f7d3e781f4d34ed532fb191dc2ceabd1,
// block 25640607 (0x79333427482ffcc2219725c6ecc1baa9d1a6de88f5e86cac0e34a36a37c83364), fee 10000, spacing 200, hooks 0.
export const POOL_KEY = Object.freeze({
  currency0: NATIVE, currency1: MAINNET_IMD, fee: 10000, tickSpacing: 200, hooks: NATIVE,
});
export const POOL_ID = '0xb07d640fd9e2eb9dc81b953c8e4fd006bdfeaf276010fb5418eb763ca15abfb3';
export const POOL_INIT = Object.freeze({
  block: 25640607, blockHash: '0x79333427482ffcc2219725c6ecc1baa9d1a6de88f5e86cac0e34a36a37c83364',
  tx: '0x95f51e7d456c9df25ba6fe56569e08a5f7d3e781f4d34ed532fb191dc2ceabd1',
});

// Universal Router commands / v4 actions (Commands.sol @802fe4c, Actions.sol @545a5d2).
export const COMMAND = Object.freeze({ SWEEP: 0x04, V4_SWAP: 0x10 });
export const ACTION = Object.freeze({ SWAP_EXACT_OUT_SINGLE: 0x08, SETTLE_ALL: 0x0c, TAKE: 0x0e });
export const ROUTER_SENTINELS = Object.freeze(['0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000002']);

export const LIMITS = Object.freeze({
  minSlippageBps: 1, maxSlippageBps: 500, defaultSlippageBps: 50,
  minDeadlineS: 60, maxDeadlineS: 1200, defaultDeadlineS: 300,
  quoteTtlMs: 30_000, maxQuoteBlockAge: 2,
  maxAmountOut: (1n << 127n) - 1n,
  gasHeadroomBps: 2000,
});
