# PEPE RUN ETH → IMD swap (`web/js/swap`)

A browser client that buys an **exact amount of IMD with native ETH** on Ethereum mainnet (chain 1), so a player can
get the 1 / 5 / 10 IMD needed for an entry, skin or Royal. It routes through a single hookless Uniswap v4 pool via the
Uniswap Universal Router. PEPE RUN never holds funds, sets the price or takes a fee on swaps. The game's economics are
not touched: 1/5/10 IMD prices, the 50% jackpot / 25% sink (`0x000000000000000000000000000000000000dEaD`, which takes
tokens out of circulation while IMD totalSupply stays the same) / 25% developer
(`0x83027AD9d0D5374335086c539dADD1db983441B0`) split are all enforced by RunArcade, not here.

**There are no static prices.** The repository pins contract *identities* (addresses, runtime code hashes, pool key).
Every amount shown to a user comes from a fresh `eth_call` at a named block. Once 30 s or 2 blocks have passed, that
quote is shown as stale.

## Verified sources (independently obtained 2026-11-28)

| Item | Value | How it was verified |
| --- | --- | --- |
| Deployment registry | `https://developers.uniswap.org/deployments.json`, `generatedAt 2026-11-09T21:49:59Z`, source `Uniswap/contracts@3b872969fff4f5d807db916564f79843d722af36`, sha256 `6fc8c19a65cf0df1789f540a0e7764e2cbc3bc24f9c2602ce71aaf6df403b8d3` | downloaded; chain-1 records extracted |
| PoolManager | `0x000000000004444c5dc75cB358380D2e3dE08A90` (v4-core@1.0.0) | runtime keccak `0x785f1014…1293` |
| StateView | `0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227` | runtime keccak `0xd7947778…d878` |
| V4Quoter | `0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1` | runtime keccak `0x6ea0b89e…cc5b` |
| UniversalRouter | `0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85`: registry id `universal-router-universalrouter-ethereum` = `UniversalRouter#v2.1.2`, `Uniswap/universal-router@802fe4c` with `lib/v4-periphery@545a5d2a87228167edde48f3b9eda122d1e3c4d6` | runtime keccak `0x55e6b334…d2ac`; the encoding was proven by a fork execution |
| IMD | `0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7` (pinned as `MAINNET_IMD` in `src/RunArcade.sol`) | `name()` "Identity.md", `symbol()` "IMD", `decimals()` 18; runtime keccak `0x79a1ae14…c3bf` |

Full hashes are in `web/js/swap/route.mjs`. The runtime code at block 26514965–26515065 is recorded in
`web/js/swap/test/fixtures/code.json`, and the check re-hashes it.

ABI and semantics were read from the sources at those commits: `Commands.sol` (V4_SWAP `0x10`, SWEEP `0x04`),
`Actions.sol` (SWAP_EXACT_OUT_SINGLE `0x08`, SETTLE_ALL `0x0c`, TAKE `0x0e`), `IV4Router.ExactOutputSingleParams`
`{PoolKey, bool zeroForOne, uint128 amountOut, uint128 amountInMaximum, uint256 minHopPriceX36, bytes hookData}`
(note the `minHopPriceX36` field in this periphery version), `IV4Quoter.QuoteExactSingleParams`
`{PoolKey, bool, uint128 exactAmount, bytes}`, `UniversalRouter.execute(bytes,bytes[],uint256)` with
`block.timestamp > deadline` revert, `V4Router._swapExactOutputSingle` (reverts on unfilled output or input above
the maximum), `DeltaResolver._settle` (native ETH settles from the router's `msg.value`), and `Payments.sweep`.

### Pool (the review/imd-market lead, independently confirmed)

- PoolKey `{currency0: 0x0 (native ETH), currency1: IMD, fee: 10000, tickSpacing: 200, hooks: 0x0}`.
- PoolId `keccak256(abi.encode(key))` = `0xb07d640fd9e2eb9dc81b953c8e4fd006bdfeaf276010fb5418eb763ca15abfb3`, computed
  both with `cast` and with `encode.mjs`.
- `Initialize` event from the PoolManager: tx `0x95f51e7d456c9df25ba6fe56569e08a5f7d3e781f4d34ed532fb191dc2ceabd1`,
  block 25640607 (`0x79333427482ffcc2219725c6ecc1baa9d1a6de88f5e86cac0e34a36a37c83364`). It logs fee 10000,
  spacing 200 and hooks 0. To find the block, I binary-searched `StateView.getSlot0` on an archive node, then read
  the log in that block.
- Live state at block 26514965 (finalized hash `0x5e384ee1f0e055b4f739f4515d2d49d613520b860b9beb62db9ca6d450a2fece`):
  initialized, lpFee 10000, **protocolFee 4097000** (1000 pips, i.e. 0.1% in each direction, charged on top of the 1% LP fee;
  the quoter includes it), liquidity 12114328913631941956327. This is provenance only, not a price.
- Not done: enumerating *every* IMD pool. The free RPC tiers allow only 100 blocks per log query. The client accepts
  only this exact key, so any other pool (for example one with hooks) is refused, not just ranked lower.

## Route

One transaction to `UniversalRouter.execute(commands = 0x10 0x04, inputs, deadline)` with `value = maxIn`:

1. `V4_SWAP`: actions `0x08 0x0c 0x0e`
   - `SWAP_EXACT_OUT_SINGLE(key, zeroForOne=true, amountOut, amountInMaximum=maxIn, minHopPriceX36=0, hookData=0x)`
   - `SETTLE_ALL(ETH, maxIn)`: pays the pool exactly the ETH owed from `msg.value`
   - `TAKE(IMD, recipient, amountOut)`: an explicit recipient (sentinels 1/2 are refused)
2. `SWEEP(ETH, refundTo = account, 0)`: returns the unused ETH in the same transaction.

## Client flow (`createSwapClient({wallet, policy})`)

`wallet` is `createWalletSession()` from `web/js/chain` (EIP-6963 MetaMask/Rabby only, generation bump on
account/chain change).

1. **Readiness/eligibility gate.** `readiness()` returns `{available:false, reasons}` unless the operator supplies
   `policy = {enabled:true, approvalRef:'<approval id>', eligibility: async account => ({eligible:true})}`, and the
   wallet is connected to chain 1. **No default policy ships.** Without one the UI must show swaps as unavailable
   and display no amounts. Reasons: `SWAP_POLICY_MISSING, SWAP_DISABLED, APPROVAL_MISSING, ELIGIBILITY_CHECK_MISSING,
   NOT_ELIGIBLE, ELIGIBILITY_UNAVAILABLE, WRONG_CHAIN, WALLET_NOT_CONNECTED`.
2. `verifyRoute()`: chain id 1, the PoolId recomputed, the runtime code hash of all 5 contracts at one block, the pool
   initialized with lpFee 10000 and nonzero liquidity.
3. `quote({amountOut, maxEth, recipient?, slippageBps=50 (1..500), deadlineS=300 (60..1200)})`: V4Quoter
   `quoteExactOutputSingle` and `getSlot0` at the same latest block. `maxIn = amountIn + ceil(amountIn·bps/1e4)`.
   It requires the user's own hard cap `maxEth` (`MAX_ETH_REQUIRED`, `MAX_ETH_EXCEEDED`). The deadline is block
   timestamp + `deadlineS`. The recipient is validated: no zero address, 0x1/0x2 sentinels, sink, IMD, router or
   PoolManager. The quote is bound to the account, wallet generation and block.
4. `execute(quote, {confirm})`:
   - Reject a stale quote: older than 30 s, more than 2 blocks old, superseded by a newer quote, or less than 30 s
     before its deadline.
   - Reject a changed account or chain (`ACCOUNT_CHANGED`, `WRONG_CHAIN`).
   - Build the calldata, then **independently decode it back** and require exactly the plan above (`PLAN_MISMATCH`,
     `UNKNOWN_HOOK`).
   - **Simulate the complete router call**: `eth_call` from the account with `value=maxIn`, then `eth_estimateGas`,
     then a re-quote that must stay ≤ maxIn. Check ETH balance ≥ maxIn + gas (`SIMULATION_FAILED`,
     `INSUFFICIENT_ETH`).
   - Show `confirm({kind:'swap', amountOut, maxEth, quotedEth, slippageBps, deadline, recipient, refundTo, router,
     poolId, quoteBlock, disclosure})`, which must resolve `true`.
   - Re-check the gate and freshness, then `eth_sendTransaction` through the wallet.
   - Verify the receipt (`OUTPUT_MISMATCH`): status 1; to = router; from = account; exactly one PoolManager `Swap`
     for this PoolId from the router with `amount1 == amountOut` and `-amount0 ≤ maxIn`; exactly one IMD
     `Transfer(PoolManager → recipient, amountOut)`.
   - Return `{hash, amountOut, paid, refunded, blockNumber, blockHash}`.

## Checks

```sh
node web/js/swap/check.mjs                                   # offline: 21 tests (ABI vectors, math, guards, client)
SWAP_FORK_RPC_URL=<chain-1 RPC> node web/js/swap/check.mjs   # plus a mainnet-fork swap through anvil
```

- **Offline.**
  - The quote and router calldata are compared byte-for-byte with vectors built independently by Foundry `cast`
    (`test/fixtures/vectors.json`).
  - The canonical ABI decoder is exercised.
  - The plan guard is tested against tampering: recipient, hook, flag bit, extra command, deadline, amounts.
  - Other tests cover slippage/max-ETH math, recipient rules, the readiness policy, route code mismatch, stale/time/
    block/superseded quotes, account change during confirm, failed simulation (the wallet is never asked and nothing
    is sent), receipt output mismatches, and a scripted successful run.
- **Fork** (`test/fork.mjs`).
  - Runs anvil forking mainnet, using fresh code-free impersonated local accounts and the real wallet-session code.
  - It verifies the route, gets a live quote and simulates the full call. A tampered max input fails simulation, the
    max-ETH cap and stale/declined quotes are refused, and then it executes 10 IMD to a separate recipient.
  - It asserts:
    - The recipient's IMD increased by exactly 10e18.
    - The payer's ETH decrease equals `paid + gasUsed·effectiveGasPrice`, which proves the refund.
    - The router holds no leftover ETH.
    - IMD totalSupply is unchanged.
    - An account change rejects the quote, and a chain change makes swaps unavailable.
  - Result on 2026-11-28 (forks at blocks 26515065 `0x9b53639730f6fda5c759995f926256a6dbe94345bd44cc77989ab58c661d2069`
    and 26515074): **PASS**, 16/16. Without `SWAP_FORK_RPC_URL` or anvil, the check prints `UNAVAILABLE … not run,
    not a pass`.
  - Finding: anvil's default dev account `0xf39f…2266` has an EIP-7702 delegation on mainnet that forwards any ETH it
    receives. The first fork run therefore "lost" the refund. The test now uses fresh accounts, and the same caveat
    applies to real users (below).

## Residual risks and open items

- **Paid/real swaps are unavailable until the operator provides** a swap policy with a real legal/eligibility approval
  reference and an eligibility service (`policy.eligibility`). Neither exists in this repository. The `web` target
  must wire a UI that shows "unavailable" when `readiness().available` is false.
- **Not run:** a Sepolia test or a real-browser test. The same pool and IMD token do not exist on Sepolia.
- **Trusted node.** Reads, quotes and simulation go through the user's wallet RPC. A malicious node could lie in a
  quote, but cannot make the signed transaction pay more than `maxIn` (enforced on-chain by the router) or deliver
  less than `amountOut` (exact-output revert). The user's `maxEth` cap bounds the worst case.
- **MEV / price impact.** The pool is small, and sandwiching up to the slippage bound is possible. Default 0.5%, max 5%.
- **Fees.** 1% LP fee plus a 0.1% Uniswap protocol fee are currently active and included in the quote. Governance
  can change the protocol fee, and the next quote reflects it.
- **Refund to smart accounts.** `SWEEP` sends unused ETH to the account. If the account is a contract or carries an
  EIP-7702 delegation, that code decides what happens to the ETH.
- **SWEEP sends the router's whole ETH balance.** If someone left ETH in the router, it goes to this user. That never
  costs the user anything.
- **Code-hash pins.** These detect any code change at the pinned addresses, including an IMD redeploy. If Uniswap
  deploys a new router, the client fails closed (`ROUTE_CODE_MISMATCH`) until the pins are re-verified.
- **No bridging**, and no other pools, tokens or routes.
