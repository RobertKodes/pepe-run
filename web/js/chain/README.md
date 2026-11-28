# PEPE RUN browser wallet / contract / API client (`web/js/chain`)

Plain ES modules, no build step, no network dependency. Browser and Node 22.13+ compatible. The only
third-party code is a verbatim copy of `@noble/hashes@1.8.0` keccak (MIT; see `vendor/noble-hashes-1.8.0/VENDOR.md`,
identical bytes to `backend/protocol/vendor`).

Economics are not configurable here: **1 / 5 / 10 IMD** for game entry / permanent skin / weekly Royal, split
**50% weekly jackpot / 25% sink / 25% developer** (`0x83027AD9d0D5374335086c539dADD1db983441B0`). The sink
`0x000000000000000000000000000000000000dEaD` removes tokens from circulation; **IMD totalSupply is unchanged**
(`SINK_DISCLOSURE`). Prices are read from the deployed contract and refused unless they equal 1/5/10 × `UNIT`.

```sh
node web/js/chain/check.mjs           # offline fixture checks (34 cases)
node web/js/chain/test/anvil.mjs      # local-chain evidence: real compiled contracts on anvil (chain id 1); needs anvil
node web/js/chain/build-pinned.mjs    # regenerate pinned.mjs after a contract rebuild (check.mjs runs --check)
```

## Modules and exports (`import … from './js/chain/index.mjs'`)

| Module | Exports | Purpose |
| --- | --- | --- |
| `provider.mjs` | `createProviderRegistry({target,onChange})`, `createWalletSession({registry,onState})`, `validateAnnouncement`, `walletErrorCode`, `SUPPORTED_WALLETS` | EIP-6963 discovery of MetaMask (`io.metamask`) and Rabby (`io.rabby`) only. `window.ethereum` is never read. Duplicate rdns from a different provider object, or a uuid re-announced with another object, is marked `ambiguous` and cannot be selected. Discovery never calls the wallet. `connect(uuid)` (user gesture) → `eth_requestAccounts`; `switchToMainnet()` (user gesture) → `wallet_switchEthereumChain 0x1`; `accountsChanged`/`chainChanged`/`disconnect` update `state()` and bump `generation`; `disconnect()` forgets the provider locally. `assertCurrent(gen, account)` throws `WRONG_CHAIN` / `WALLET_NOT_CONNECTED` / `ACCOUNT_CHANGED`. |
| `contract.mjs` | `parseDeploymentConfig(cfg,{requireRoles})`, `createReader(request)`, `verifyDeployment(reader,config,{block})`, `readPurchaseState`, `assertPurchaseReady`, `contractReads(reader,deployment)`, `maskImmutables`, constants | Accepts the operator-published descriptor in the `deployments/chain-1.json` schema; deployed addresses and token are required (null → `DEPLOYMENT_MISSING`, so the all-null repository descriptor opens nothing). Services keep `requireRoles:true`; the browser accepts null roles because RunArcade's roles are storage set once by `configureRoles`. `verifyDeployment` pins ONE block (number, hash re-checked → `STATE_REORGED`) and reads everything at it: chain 1; RunVerifier code keccak = pin; RunArcade code = pin after zeroing the immutable regions named by the compiler (`IMD, VERIFIER, GENESIS_EPOCH, owner`), each embedded word equal to its getter; `VERIFIER` = configured verifier (wrong pair → `VERIFIER_MISMATCH`); constants `RULES_HASH` (ledger and verifier), `UNIT`, `SINK`, `DEV`; token = pinned IMD with `10**decimals == UNIT`; `priceOf` = 1/5/10 IMD. Any of these throws: nothing is read from an unverified address (old runtime → `CODE_MISMATCH`). Storage state (`ADMISSION_AUTHORITY`, `SCORE_AUTHORITY`, `REPLAY_VERIFIER`, `rolesConfigured`, `purchasesPaused`) never throws; it yields `purchase:{ready, reasons}` (`ROLES_NOT_CONFIGURED`, `ROLES_NOT_PUBLISHED`, `ROLE_MISMATCH`, `ROLES_INVALID`, `STATE_INCONSISTENT`, `PURCHASES_PAUSED`), so inventory/skin restore and payout views work while purchases are closed. The purchase flow re-reads it (`assertPurchaseReady`) before the quote and again before simulating/sending the purchase. `contractReads`: `balance`, `allowance`, `currentEpoch`, `nonceUsed`, `entry(id, block)`, `inventory(wallet, 'finalized')`. |
| `api.mjs` | `createApiClient({base,origin,fetch})`, `validateChallenge`, `validateQuote`, `expectedSiweMessage` | HTTPS client for `services/api` (`credentials:'include'`, CSRF + `X-Wallet-Address` headers, 2,048-byte bodies, no query strings). `ready()`, `assertPaidOpen()` (throws `PAID_DISABLED` with the server's reasons unless `paid.enabled === true`), `signIn({walletSession,action,sku,confirm})`, `session()`, `logout()`, `forget()`, `quote(action,sku)`, `read(kind,body)`, `run(op,body)`, `wsUrl()`. CSRF is held in memory only. |
| `purchase.mjs` | `createPurchaseFlow({...})`, `waitForReceipt`, `parsePurchaseLogs`, `purchaseCalldata`, `approveCalldata` | `buy({action,sku})`; see lifecycle below. |
| `runtime.mjs` | `createPaidRunClient({api,WebSocket})`, `WS_PROTOCOL`, `RUN_ACTIONS` | Paid run over `wss://…/v1/ws` subprotocol `peperun.v1`. `start({entryId,requestId})`, `input(action, clientTick)` → server tick, `snapshot()`, `refresh()`, `reconnect()`, `reauth()`, `finish()`, `disconnect()`, `result()`, `close()`, `state()` (`mode:'paid'`). |
| `index.mjs` | all of the above, `loadDeploymentConfig(url)`, `paidReadiness({walletSession,api,deploymentConfig})` | `paidReadiness` returns `{paid:false, reasons}` instead of throwing so free play stays available. |
| `pinned.mjs` | `PINNED` | Generated (schema `peperun.web-chain-pins/2`) from `deployments/compiled/*.json` (deployment-artifact/1) + `deployments/manifest.json`: code hashes, sizes, immutable offsets by name (`immutableReferencesByName`, cross-checked with AST ids and manifest offsets), getter types for immutables/constants/storage from the ABI, selectors, ABI event topics and error selectors, rules hash. A new ABI (e.g. verified-score revision) regenerates with `node web/js/chain/build-pinned.mjs`; a removed/renamed getter fails the build. |

## SIWE login

`signIn` requires open server gates, captures the wallet generation, requests `/v1/auth/challenge`, then validates
the response before anything is shown to the wallet: origin equal to the page origin (`WRONG_DOMAIN`), chain 1,
wallet equal to the connected account, action/SKU scope, 32-hex nonce (`BAD_NONCE`), issued/expiry window, and the
message equal byte-for-byte to the backend's SIWE template (`MESSAGE_MISMATCH`). The app's `confirm({kind:'sign-in', message})`
must resolve `true`; then the **exact server message** is sent to `personal_sign` as UTF-8 hex. A wallet rejection
→ `USER_REJECTED` and the client remains signed out. Login result is checked for wallet/origin/chain/scope.
A session is scoped to one action/SKU pair, so sign in again per purchase type, and re-sign before the 15-minute expiry during long runs, then call `runClient.reauth()`.

## Purchase lifecycle (`createPurchaseFlow`)

Parameters: `{wallet, reader, deployment, api, confirm, onStep?, sleep?, now?, pollMs=4000, receiptTimeoutMs, finalityTimeoutMs}`.
`confirm(request)` is your UI; return `true` only after an explicit user click. Requests: `{kind:'approve', amount, spender, token, exact:true, previousAllowance}` and `{kind:'purchase', action, sku, amount, split:{jackpot,sink,developer}, ledger, token}`.

1. Capture account + generation; every later step re-checks them (`ACCOUNT_CHANGED`, `WRONG_CHAIN`).
2. `api.assertPaidOpen()`; signed-in wallet must be the connected account.
3. Quote from `/v1/admission/quote`, validated by `validateQuote`: ledger = verified RunArcade, chain 1, exact field set, wallet/action/SKU, epoch = on-chain `currentEpoch()`, unexpired, rules hash, **locally recomputed EIP-712 digest** equal to the server digest, canonical low-s signature.
4. `eth_call` `RunVerifier.verifyAdmission(admission, ADMISSION_AUTHORITY, sig)` **from the RunArcade address** (the domain is `msg.sender`), nonce unused, balance ≥ price.
5. If allowance ≠ price: confirm, then `approve(arcade, price)` — **exactly 1, 5 or 10 IMD, never unlimited**; wait for receipt; re-read allowance (must equal price, also after a replacement).
6. Re-check gates; `eth_call` simulate `purchase` from the account; confirm; `eth_sendTransaction` (value 0).
7. Receipt: `status 0x0` → `PURCHASE_REVERTED`. Transaction vanished and sender nonce advanced → replaced: the outcome is read from `nonceUsed(wallet, nonce)` → `PURCHASE_REPLACED_CONSUMED` (then locate the entry via `read('entries', {wallet})`) or `PURCHASE_NOT_MINED`.
8. Parse `AdmissionConsumed` from the arcade for this wallet+nonce; wait until the `finalized` block ≥ receipt block and the receipt block hash is still canonical (`REORGED` otherwise).
9. Game entry: `entryOf(id)` at `finalized` must match wallet and seed commitment, then poll `/v1/read/entry` until the finalized indexer reports the same entry and transaction → `{status:'finalized', entryId, txHash, blockNumber, royal}`. Skin/Royal: finalized on-chain inventory must show it.

No step accepts a client- or API-asserted "success"; only receipts, finalized blocks and finalized reads.

## Paid runtime client

Separate from practice (`web/js/session.mjs`): it never simulates or stores a paid run. The first WS frame is
`{op:'auth', body:{wallet, csrfToken}}`. `input()` assigns increasing `seq` values and resolves only when the server
returns the assigned tick for that `seq` (after witness ACK and durable commit). A lost socket leaves inputs in
`unacked`; `reconnect()` opens a new authenticated socket, uses the runtime's single `reconnect`, rotates the token, and
resends the same `seq`/action pairs (server duplicates are fine). Partial ACKs resend only the remainder. Tokens and CSRF live only in memory. `result()` → `finished` does not mean verified, accepted on-chain or paid.

## Minimal app wiring

```js
import * as chain from './js/chain/index.mjs';
const registry = chain.createProviderRegistry({ onChange: render });
const wallet = chain.createWalletSession({ registry, onState: render });
const api = chain.createApiClient({ base: API_BASE, origin: location.origin });
// on click:  await wallet.connect(uuid); if (wallet.state().status === 'wrong-chain') await wallet.switchToMainnet();
const cfg = await chain.loadDeploymentConfig('/deployments/chain-1.json');
const ready = await chain.paidReadiness({ walletSession: wallet, api, deploymentConfig: cfg });
if (ready.paid) {
  await api.signIn({ walletSession: wallet, action: 1, sku: 0, confirm: askUser });
  const flow = chain.createPurchaseFlow({ wallet, reader: chain.createReader(wallet.request), deployment: ready.deployment, api, confirm: askUser });
  const { entryId } = await flow.buy({ action: 1, sku: 0 });
  const run = chain.createPaidRunClient({ api });
  await run.start({ entryId, requestId: crypto.randomUUID() });
}
```

`API_BASE` and the published deployment descriptor are operator inputs; this module ships neither.

## Checks and limits

`check.mjs` uses a simulated chain-1 EIP-1193 wallet whose RunArcade/RunVerifier code is the real pinned runtime
bytecode (immutables spliced in), a simulated API whose SIWE text comes from `backend/admission` `challengeMessage`,
digests from `backend/protocol/hashing.mjs`, signature recovery from `backend/admission/secp256k1.mjs`, and freshly
generated per-run keys. It is **not** a browser, Ethereum fork, Sepolia or production test.

Open items: no deployed RunArcade/RunVerifier addresses, roles, API host or approvals exist, so paid mode is refused;
browser UI integration belongs to the `web` target; EIP-1271 contract wallets are not supported (admission/verifier
are EOA only); an RPC independent of the user's wallet is not used for reads (the wallet's node is trusted for
receipts, finality is cross-checked against the finalized indexer for entries).
