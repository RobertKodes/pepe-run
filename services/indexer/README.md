# PEPE RUN chain indexer and finality adapter

`services/indexer/` indexes the deployed `RunArcade` ledger on Ethereum mainnet (chain 1) and
feeds finalized facts to `backend/store`, `backend/admission` and `backend/runtime`. It is an ordinary ESM
module for Node 22.13+ with `node:sqlite`. It has no npm dependencies. It reuses the vendored keccak and
EIP-712 encoders from `backend/protocol`.

Purchases keep the ledger's 1 / 5 / 10 IMD prices for a game, a permanent skin and a weekly Royal. Each
one splits 50% to the weekly jackpot, 25% to `0x000000000000000000000000000000000000dEaD` and 25% to the
developer `0x83027AD9d0D5374335086c539dADD1db983441B0`. The sink transfer takes tokens out of circulation,
but `totalSupply` does not change. The indexer checks this 50/25/25 split on every `Distributed` log and
halts if a log breaks it.

## Trust model

- **Two independent providers.** Every fact is read from both configured JSON-RPC providers and must match
  exactly. Use separately operated providers on distinct hosts. This covers the chain ID, the `finalized` head, block headers, `eth_getLogs` pages, receipts,
  transactions, code and `eth_call`. Any difference throws `RPC_DISAGREEMENT` and nothing advances.
  Providers must support archival state, the `finalized` tag and EIP-1898 block-hash selectors.
- **Finalized only.** Logs are read only up to the agreed `finalized` block. A head older than
  `maxHeadAgeSeconds` (default 1200) gives `FINALITY_STALE`. A head below the stored cursor gives
  `FINALITY_REGRESSION`.
- **Deployment checked at start.** `start()` checks the following at the agreed head:
  - `eth_chainId` is the expected chain.
  - Code exists at the configured RunArcade and RunVerifier addresses.
  - `RunArcade.IMD()` is the pinned chain-1 IMD `0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7`.
  - `VERIFIER()` is the configured verifier.
  - `RULES_HASH()` on both contracts is the landed protocol `RULES_HASH`.
  - `SINK()` and `DEV()` are the constants above.
  - `deploymentBlock` is the exact RunArcade creation block: code exists there and not one block earlier.

  The database then pins this deployment. Reopening it with different settings fails with `CONFIG_MISMATCH`.
- **Strict decoding.** `abi.mjs` holds the event and view ABI. `test/abi.test.mjs` rebuilds it from
  `src/RunArcade.sol` and `src/RunVerifier.sol`. The decoder rejects:
  - dirty address, bool and uint8/uint64 words
  - wrong topic counts or data lengths
  - unpaired sale, `AdmissionConsumed` or `Distributed` logs
  - wrong prices or splits
  - reused nonces
  - Royal flags that disagree with the indexed `RoyalPurchased` logs
  - scores for unknown entries or above the 129,600 m ceiling
  - a receipt whose RunArcade logs differ from the page (`MISSED_LOGS`)
  - missing game entries, detected by consecutive IDs and `lastEntryId` at the page end
  - a settlement whose winner, destination or full amount differs from the indexed ledger
- **Purchase checks.** Each game entry is cross-checked against `entryOf(entryId)` at the agreed finalized
  block hash, read on both providers with EIP-1898 `requireCanonical`.
- **Admission digest.** The digest is recomputed from the `purchase(Admission,bytes)` calldata, but only
  when the transaction calls RunArcade directly and every field matches the event. In any other case the
  digest stays `null` (unlinked) and is never guessed.

## Persistence (`migrations/`)

| Table | Contents |
| --- | --- |
| `meta` | The deployment pin and the cursor (`cursor_block`, `cursor_hash`). |
| `blocks` | Hashes and parents of every completely checked block. |
| `logs` | Keyed by `blockHash:logIndex`. A conflicting duplicate is an error and an identical duplicate is ignored. |
| Projections | `entries`, `admissions`, `skins`, `royals`, `distributions`, `scores`, `settlements`, `donations`. Each row carries its block number and hash. |
| `outbox` | Durable deliveries with unique idempotency keys: `purchase:<log>`, `admission-use:<log>`, `reorg:<log>` and `settlement:<log>`. |
| `reorgs` | An audit record of each rollback. |
| `seed_releases` | Permanent exposure intent, committed before custody opens. |
| `recoveries`, `recovery_acks` | Content-addressed recovery payloads and each sink's durable revoke/complete acknowledgements. |
| `orphaned_logs`, `replay_quarantines` | Historical log proof and permanent replay exclusions, retained across rollback. |
| `roles` | The once-only `RolesConfigured` log: the three configured role addresses and their proof coordinates. |
| `pause_events` | Every `PurchasesPausedSet` log, in order; the latest row by block/log order is the current paused state. |
| `payout_deferrals`, `payout_claims` | Every `PayoutDeferred` and `PayoutClaimed` log. A wallet's unpaid balance is `sum(payout_deferrals.amount) - sum(payout_claims.amount)` for that `winner`. |

`migrations/004_launch_events.sql` adds the four tables above for RunArcade's launch-safety extension
(`configureRoles`, `setPurchasesPaused`, deferred/claimed payouts). They roll back on reorg exactly like
every other projection table: `#rollback` deletes rows with `block_number` above the fork point.

Each page (at most `pageBlocks` blocks) commits its logs, projections, outbox items and cursor in one SQLite
transaction. A crash therefore resumes from the last committed page. If a provider rejects a range, or
returns `maxLogsPerRequest` logs or more, the range is halved instead of being trusted.

## Reorgs and canonical mismatch

The cursor block is checked again before every sync. Each new page must extend the stored cursor and retain its canonical end hash through log collection. `resolveEntry` also checks that the entry's block hash is still canonical.

On a mismatch, the indexer walks the stored hashes back to the newest block that is still canonical. Then it:

1. Commits a recovery journal and historical copies of the orphaned logs in the same transaction as canonical rollback.
2. Cancels deliveries from the orphaned range, including previously delivered occurrences.
3. Requires `reconcileCanonicalRecovery(recovery)` from **store, admission, projections and settlement** before any redelivery. Missing methods, exceptions and lost acknowledgements stay pending across restart.
4. Rebuilds the new branch. Re-mined unexposed purchases can be reconciled; released seeds and orphaned sessions stay ineligible. Reused entry IDs cannot relabel a signed orphan session.
5. Requires `completeCanonicalRecovery(recovery)` from all four sinks after delivery and bounded projection catch-up. Store retention releases last. No ancestor latches `REORG_TOO_DEEP` across restart.

See [canonical recovery and exact assembly APIs](../../docs/canonical-recovery/README.md). There is no reset/re-enable endpoint or operator-selected winner.

## Interface (`index.mjs`)

```js
import { ChainIndexer, configFromEnv, createRuntimeEntryResolver } from './services/indexer/index.mjs';
const indexer = new ChainIndexer({ config: configFromEnv(), sinks: { store, admission } });
indexer.attachRecoverySinks({ projections, settlement }); // constructed using this same indexer
await indexer.start();          // verify chain + deployment, pin DB
await indexer.syncOnce();       // -> {head, cursor, pages, logs, caughtUp, reorgs, delivery}
```

### Sync and finality

- `getFinalizedHead()` is the `finalitySource` for admission. It returns
  `{status:'agreed', chainId, blockNumber, blockHash, timestamp, observedAt}` after startup and verifying the
  stored cursor is caught up, fully audited, canonical, and all deliveries/recoveries are complete. On failure it returns a
  status of `disagreement`, `unavailable`, `wrong-chain` or `regressed` instead.
- `sinks.store` is a proof-gated `SessionStore` adapter. It receives `reconcilePurchase(p)` with the README fields plus
  `finality:{tag:'finalized',blockNumber,blockHash}`, along with `markReorg(entryKey, evidence)` and
  `recordSettledEpoch(epoch, evidence)`. Purchase and settlement deliveries use the finalized event block
  as their stable finality evidence across retries.
- `sinks.admission` is an `AdmissionService`. It receives `recordAdmissionUse({digest, useEvidence})`, where
  the evidence is canonical JSON of chain, ledger, block hash, transaction hash, log index, action and entry ID.
- If a sink is missing or a delivery fails, the item stays `pending`. It is retried on the next sync in
  global log order and appears in `status().failingDeliveries`. A failed purchase cannot be overtaken by a settlement.
- `canonicalStatus()` returns `{ready,pending,deliveries,blocked,auditPending}`. `ready` is a component prerequisite, never release approval. `status().outbox.pending` includes recovery/audit holds for older readiness consumers.

### Entry resolution

- `resolveEntry({wallet, entryId})` reads the agreed finalized head again, checks the entry block is still
  canonical, and calls `entryOf` again at that same block on both providers. It returns `null` if the entry
  is unknown or belongs to another wallet. Otherwise it returns:

  `{entryKey, entryId, ledger, chainId, wallet, nonce, epoch, royal, skin, scored, rulesHash, seedCommitment, entryBlock, admissionDigest, txHash, logIndex, blockHash, finality}`
- `seedBlock({wallet, entryId})` returns one of:
  - `{status:'pending'}` until `entryBlock + 2` is finalized on both providers and indexed
  - `{status:'finalized', seedBlockNumber, seedBlockHash, entry, finality}` once it is
- `createRuntimeEntryResolver({indexer, admission})` builds the `resolveEntry` that `backend/runtime` expects.
  Bind its `resolveEntry` alongside the existing admission authentication function. Pass the indexer as
  runtime `chain`, whose `finalizedBlock(number)` returns `null` until finality or
  `{number, hash, finalized:true}`. The resolver opens custody only after the seed block is ready,
  verifies the preimage, checks durable purchase and admission deliveries, and rechecks the finalized
  chain before persisting exposure intent, opening custody, and rechecking that intent before returning the secret.

### Read models

- `readModels` provides `entry`, `entriesByWallet`, `entriesByEpoch`, `inventory`, `week`, `leaderboard`
  (distance descending, then lower entry ID), `settlements`, `reorgs`, `status`, `launchStatus` and `unpaid`.
- `launchStatus()` returns `{rolesConfigured, admissionAuthority, scoreAuthority, replayVerifier, purchasesPaused}`,
  derived from the indexed `RolesConfigured` log (`rolesConfigured:false` and null addresses before it lands)
  and the most recent `PurchasesPausedSet` log (`purchasesPaused:false` before any log lands).
- `unpaid(wallet)` returns `{wallet, unpaid, deferred, claimed}`: `deferred` and `claimed` are the lifetime
  sums of that wallet's indexed `PayoutDeferred.amount` and `PayoutClaimed.amount`; `unpaid` is their difference.
- Every read returns `{status:'ok'|'stale'|'unavailable', asOf, data}`. Before the first successful sync in a
  process, `data` is `null`, so an outage never looks like an empty inventory or a zero balance. After a
  failed sync, partial catch-up or `staleAfterMs`, indexed data is returned marked `stale`.
- Pages hold at most 100 rows.
- `readWeekOnChain(epoch)` reads `weekOf` at the agreed finalized head, for settlement cross-checks.

## Operator settings (no defaults for chain values)

| Variable | Meaning |
| --- | --- |
| `PEPERUN_INDEXER_RPC_A_NAME`, `PEPERUN_INDEXER_RPC_A_URL` | First provider's name and HTTPS endpoint. Its key is never logged. |
| `PEPERUN_INDEXER_RPC_B_NAME`, `PEPERUN_INDEXER_RPC_B_URL` | Second, independent provider on a different host. |
| `PEPERUN_INDEXER_ARCADE_ADDRESS` | The deployed RunArcade address. |
| `PEPERUN_INDEXER_VERIFIER_ADDRESS` | The deployed RunVerifier address. |
| `PEPERUN_INDEXER_DEPLOYMENT_BLOCK` | The exact block in which RunArcade was created. |
| `PEPERUN_INDEXER_DB` | Path to a durable local SQLite file with WAL support. |
| `PEPERUN_INDEXER_CHAIN_ID` | Defaults to `1`. Set `11155111` only for a Sepolia rehearsal, which also needs `PEPERUN_INDEXER_IMD_ADDRESS` (the Sepolia test token). |
| `PEPERUN_INDEXER_PAGE_BLOCKS` | Page size in blocks. Default 2000, at most 10000. |
| `PEPERUN_INDEXER_MAX_PAGES` | Pages per sync. Default 50. |
| `PEPERUN_INDEXER_STALE_MS` | Age at which read models become `stale`. Default 60000. |
| `PEPERUN_INDEXER_MAX_HEAD_AGE_S` | Oldest finalized head accepted, in seconds. Default 1200. |

To run the loop, use `node services/indexer/run.mjs [--once] [--interval-ms=12000]`. The runner has no sinks,
so in production the composition root should construct `ChainIndexer` with the store and admission services.
Run one active writer per indexer database. The store's `authorize` callback should accept `purchase`,
`reorg`, `settlement`, `canonical-recovery` and `canonical-recovery-complete` only from this trusted composition. Keep the admission recorder and runtime
resolver private.

## Open items

- **Deployment values are missing.** The RunArcade and RunVerifier addresses, the deployment block and the
  two provider endpoints do not exist yet. Without them the indexer refuses to start.
- **Sepolia rehearsal is limited.** `backend/store`'s `purchaseKey` accepts only chain 1, so on Sepolia the
  store sink rejects purchases (`WRONG_CHAIN`). Indexing and read models still work.
- **Assembly remains required.** Bind the four recovery sinks and the store's synchronous `canonicalGuard`. The old three-method store wrapper is insufficient after a reorg. See the exact API document linked above.
- **Legacy discarded history.** Upgrades audit existing logs from complete block receipts. A pre-upgrade database with recorded reorgs latches `LEGACY_RECOVERY_REQUIRED`, because its deleted proof and downstream acknowledgements cannot be invented. Preserve all service databases for an independently reviewed recovery; deleting the DB loses exposure evidence and is unsafe.
- **Unlinked contract-wallet admissions.** Internal call calldata is absent from standard transaction
  responses. These purchases remain visible, with a null digest, and cannot unlock runtime custody.
- **Provider trust remains.** Every agreed block's entire transaction manifest and receipts are compared with the log query, including non-game and indirect transactions. `skinMask`, `royalEpochPlusOne`, all indexed week views, the current week and global `liabilities` are reconciled at finalized hashes. This detects omissions in log queries and additional incomplete manifests when contract views disagree. Jointly fabricated manifests, receipts and matching state can still fool two providers: transaction/receipt trie roots and consensus finality are not cryptographically verified here.
- **Deep reorgs.** If a finalized reorg has no common stored ancestor, the indexer stops with
  `REORG_TOO_DEEP`. Preserve the database and reconcile downstream purchase, seed and settlement evidence
  before replaying from the verified deployment.
- **No live testing yet.** The indexer has not run against live providers, a mainnet fork or Sepolia.

## Check

Run `node services/indexer/check.mjs`. It runs the ABI-against-Solidity tests, the JSON-RPC transport tests with injected fetch responses, the indexer suite on an in-memory two-provider chain simulator, and an integration test against the
landed `backend/store` SessionStore. The indexer suite covers duplicate logs, reorgs, missed or truncated
pages, wrong chain, RPC disagreement, restart, stale finality and the invariants. The check needs no network
or credentials, and it writes its SQLite files under `test/scratch/indexer/`.

The cross-component regression command is `node test/canonical-recovery/check.mjs`. It also runs all affected component suites. The receipt scan uses at most eight concurrent transaction-receipt reads per provider per block; mainnet throughput and archival-provider capacity still need measurement.
