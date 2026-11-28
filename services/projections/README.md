# PEPE RUN public projections

This component extends the landed indexer, verifier and API. It supplies read models for the browser without creating entries, selecting winners, signing scores, transferring tokens or changing game entitlements. Node 22.13+ with `node:sqlite` is required. It has no new dependencies, configuration files, submodules or downloaded assets.

The existing economics remain 1 / 5 / 10 IMD, split 50% jackpot / 25% sink / 25% developer (`0x83027AD9d0D5374335086c539dADD1db983441B0`). Sink accounting sums only the configured arcade's `Distributed` events. The ABI field named `burned` is a transfer to `0x000000000000000000000000000000000000dEaD`: circulating tokens are removed, **totalSupply remains unchanged**. Neither the global sink balance nor arbitrary token transfers are used.

## Composition interfaces

Import `Projections`, `createIndexerSource` and `createVerifiedTerminalSource` from `services/projections/index.mjs`. Import `createProjectionApi` or `mountProjectionReads` from `services/projections/api.mjs`. The latter implements the existing `services/api` transport contract (`handle`, `begin`, `errorReply`, `config`, WebSocket methods and lifecycle).

The integration target can construct the following with its real, provisioned dependencies. The identifiers in this example are caller-supplied objects and paths, not deployment defaults:

```js
const terminalSource = createVerifiedTerminalSource({
  config: {
    chainId: indexer.config.chainId,
    ledger: indexer.config.arcade,
    authorityAddress: deployedScoreAuthority,
    replayVerifierAddress: deployedReplayVerifier,
  },
  runtime: runtimeEvidenceClient,
  witness: witnessRecordClient,
  chain: independentChainEvidence,
  authority: scoreAuthorityPublicClient,
  replay: replayVerifierPublicClient,
});
const projections = new Projections({
  indexer, databasePath: projectionDatabasePath, terminalSource,
});
const api = createProjectionApi({
  ...existingApiOptions, indexer, projections,
});
const listener = createApiServer({ api });
```

`createProjectionApi` uses the same allowed origins, global/client quotas, request concurrency, HTTP/WS listener and paid gate as `createApi`. Its new routes are public reads. The existing `/v1/read/*`, SIWE, admission, runtime and verifier routes retain their existing interfaces. To wrap an already-created API, call `mountProjectionReads(api, {projections, allowedOrigins})` with the same approved origins.

Use the landed adapters, rather than creating an unsigned terminal feed:

| Dependency | Existing interface |
| --- | --- |
| `indexer` | Live `ChainIndexer` instance using its durable file database; the projection opens that database **read-only** and checks the same instance's freshness. |
| `runtime` | `createRuntimeEvidenceClient(peer)` or `runtimeFromPaidRuntime(runtime, credential)`: `reveal(sessionId)` and `index(page)`. The latter is the authenticated `PaidRuntime.terminalIndex` / `SessionStore.listTerminalRuns`. |
| `witness` | `createWitnessRecordClient(peer)`: `record(sessionId)`. Only sealed evidence is usable. |
| `chain` | Verifier `createChainEvidence` using independent providers: `entry(entryId)` and `finalizedBlock(number)`. |
| `authority`, `replay` | Verifier `createPublicClient`: `get('/v1/evidence/' + sessionId)`. Both expected signer addresses must come from the actual deployment. |

The terminal adapter runs the existing `verifyTerminal` from tick zero, binds the canonical entry and finalized entry-block-plus-two seed, recomputes all terminal facts, and recovers both configured Score signers. It compares public terminal metadata to replayed facts. Score signatures alone do not authenticate `royalUsed` or the other extra JSON fields. These services never provide private keys to projections.

## Worker lifecycle and storage

Run one writer/API process per projection cache, after starting and syncing its indexer. Supply a **different** SQLite database path from the indexer. The schema is created transactionally; no root configuration or indexer schema is altered.

1. After each successful `indexer.syncOnce()`, call `projections.sync({limit:500})`. A step applies or undoes at most 500 events plus a lookahead. Continue bounded steps until `caughtUp:true`; do not expose partial totals as complete. A scheduler can interleave these steps with other work.
2. Call `await projections.refreshTerminals({limit:5})` from a private worker. Each invocation discovers at most 20 terminal records and attempts at most 20 replays, sequentially. The default is five. It persists the runtime `(terminal_at,id)` cursor and a retry queue capped at 512 jobs. Incomplete attestations retry with a 1–60 second backoff **on subsequent calls**; this component never sleeps or installs a timer. A full queue reports `TERMINAL_BACKLOG_FULL` and stops advancing discovery instead of dropping evidence. Observe the returned codes and configure deadlines on all peer clients.
3. An integration which already consumes terminal notifications can instead call `await projections.refreshTerminal(entryId)` for a specific canonical entry. This function has no HTTP route. Missing/incomplete evidence cannot produce an award. Retries with the same facts are idempotent.
4. Stop the caller's worker before `projections.close()`. Close the API/listener and indexer through their own lifecycle methods.

Read requests never replay a run, contact RPCs, mutate the database or scan an entire event history. Queries use indexed wallet, epoch and score ordering, limit-plus-one pagination, exact primary-key lookups and at most ten achievement lookups. The only source lookup for a purchase payer is restricted to that log's block, using the indexer's existing `logs_block` index. Integers representing token amounts are accumulated with `BigInt`, never SQLite floating-point `SUM` or JavaScript `Number`.

The cache is derived data. Keep it on durable local SQLite storage with WAL support and protect it from untrusted writes. A rebuild can use a new empty cache and replay the retained canonical indexer journal. Retain authoritative runtime/witness evidence for achievement reconstruction; the cache does not contain seeds, witness streams, checkpoints, credentials or signatures.

### Schema version 1 (`schema.sql`)

| Table | Key and meaning |
| --- | --- |
| `meta` | Deployment pin (including actual token `UNIT`), event progress, completed snapshot, reorg generation, revision, and private terminal-discovery cursor. |
| `records` | `(kind,id)` JSON records for entries, scores, skins, weekly Royal purchases, weekly pots, profiles, actual settlements, arcade-wide distribution totals, the singleton launch `config` (roles/pause) and per-wallet `unpaid` payout balances. Generated `wallet`, `epoch`, `entry_id`, `distance` columns have query indexes. |
| `events` | Unique canonical `blockHash:logIndex`, ordered block/log coordinates, content fingerprint and per-record before-images. Duplicated delivery is a no-op; a conflicting duplicate aborts the transaction. |
| `terminals` | One independently replayed terminal per entry, its wallet/week, reorg generation and whether its matching score is recorded. Only safe aggregate facts are stored. |
| `awards` | `(wallet,achievement,entry_id)` evidence links, generation and recorded status. A card selects one actual qualifying run, preferring finalized evidence. |
| `terminal_jobs` | Private, durable, bounded discovery/retry work; no public enqueue endpoint. |

When the indexer records a reorg, public reads immediately return unavailable until bounded reverse before-image application and canonical replay finish. Purchases, sink totals, inventory, scores, winnings and rollover contributions are undone together. All paid terminal facts are conservatively invalidated by generation, including those whose purchase survived a seed-only reorg; discovery restarts and evidence must pass replay again. Cached practice data is never involved. An upstream deep-reorg halt or failed sync stays unavailable/stale rather than fabricating a successful rebuild.

## Browser HTTP contract

All new routes use **POST with `Content-Type: application/json`**, a JSON object body of at most 2,048 bytes and no query string. This follows the landed API's read convention. They need no wallet login. A supplied Origin must match the configured HTTPS allowlist; CORS preflight is supported. Only public data is returned, with `Cache-Control: no-store`. Reads do not enable paid play.

Invalid input uses the API's `{error:{code,message}}` error envelope and HTTP 400/404/405/413/415/429 as applicable. A successful read dispatch returns HTTP 200 with the following data envelope, even when dependencies are unavailable:

```ts
type Read<T> = {
  version?: 1;
  status: 'ok' | 'stale' | 'unavailable';
  reason?: string | null;
  asOf: null | {
    blockNumber: number; blockHash: string; observedAt: number; // milliseconds
    finalizedHead: { number: number; hash: string; timestamp: number };
  };
  snapshot?: string;
  chainId?: 1 | 11155111;
  ledger?: string; token?: string; tokenUnit?: string;
  data: T | null;
};
```

Treat `data:null` as unavailable, **not** empty inventory, a zero balance or an empty competition. `stale` may contain the last canonical cache with its own `asOf`; label it and avoid presenting it as current. A known reorg never serves that orphaned cache. Reasons include `INDEXER_UNAVAILABLE`, `INDEXER_STALE`, `PROJECTION_BEHIND`, `PROJECTION_CATCHING_UP`, `REORG_RECONCILIATION`, `SOURCE_UNAVAILABLE`, `DEPLOYMENT_MISMATCH`, `TERMINAL_SOURCE_UNAVAILABLE` and `CURSOR_STALE`.

Amounts (`pot`, `amount`, `winnings`, `price`, contribution fields) are decimal **base-unit strings**. Divide using integer arithmetic and the actual `tokenUnit` from the envelope to format IMD. Entry IDs and epochs are decimal strings; distances are integer metres in `[0,129600]`. Epoch input is bounded to `[0,14000000]`, entry IDs to `[1,Number.MAX_SAFE_INTEGER]` because the upstream indexer uses safe SQLite/JS integers. Addresses are normalized lowercase. UNIX boundaries are seconds, explicitly UTC; they are unrelated to the viewer's local timezone.

| Endpoint after `/v1/projections/` | Exact request keys | `data` |
| --- | --- | --- |
| `leaderboard` | `epoch`, optional `finality:'finalized'|'pending'`, `limit`, `after:{distanceMeters,entryId}`, `snapshot` | `{epoch,mode:'paid',finality,order,items,next}`. Each row has `entryId,wallet,epoch,distanceMeters,royal,label,mode,finality,replayHash,scoreReceiptState,scoreReceiptDeadline`. Finalized rows include score log coordinates; pending rows include `terminalRoot`. |
| `week` | `epoch` | Weekly purchases, scored runs, contribution totals, donations, rolled-in amount, **current unspent** `pot`, provisional `leader`, actual `settlement`, actual `winner` or null, `phase`, `entryOpen`, UTC `window`, payout/tie/rollover rules and sink disclosure. A won `settlement` carries `payoutStatus:'paid'|'deferred'|'claimed'`: `'paid'` unless a `PayoutDeferred` for that epoch/winner/amount landed (then `'deferred'` until the winner's matching `PayoutClaimed` amounts fully cover it, then `'claimed'`). |
| `jackpot` | none (`{}`) | `{currentWeek,tokenUnit,arcade,sink,sinkSource,sinkDisclosure}`. `arcade` contains all-time purchase count and sink/jackpot/developer contributions for this deployment only. |
| `hall-of-fame`, `history` | optional `after` integer epoch (default -1), `limit`, `snapshot` | `{items,next}` ascending by epoch. Only actual `WeekSettled` / `JackpotRolledOver` events. Rows carry `kind:'won'|'rolled',epoch,amount,winnerEntryId,winner,distanceMeters,royal,toEpoch,payoutShareBps`, proof coordinates and paid/finalized labels. Rollovers have null winner fields, including distance and Royal. |
| `profile` | `wallet` | Purchases, entries, scored runs, best finalized score, wins, winnings, arcade-only contributions, permanent/current Royal inventory and a local-practice label. No invented username, avatar or off-chain balance. |
| `inventory` | `wallet` | `{wallet,mode,finality,skins,permanentSkins,skinMask,royal}`. `skins` includes Classic 0 and owned permanent IDs 1–20; Royal is separate. Permanent purchase proofs never expire. Royal has `sku:21,active,epoch,expiresAt,extraLivesPerRun,label,purchase`. |
| `achievements` | `wallet` | `{wallet,mode:'paid',version,reward:'none',evidenceSourceConfigured,items,practice}`. Cards have catalogue text, `unlocked,evidenceStatus,finality,entryId,royal,label,terminalRoot`. `unlocked:false/evidenceStatus:'unavailable'` means no verified proof is stored, not proof that the feat never occurred. |
| `entries` | `wallet`, optional `after` integer entry ID (default 0), `limit`, `snapshot` | `{items,next}` ascending by entry ID. Each run includes canonical purchase proof, Royal/paid label, `scoreStatus:'finalized'|'pending'|'unavailable'`, metre score or null, score receipt window and terminal status. |
| `entry` | `entryId` | One entry as above, or `null` with `status:'ok'` when the synchronized canonical index contains no such entry. |
| `launch-status` | none (`{}`) | `{rolesConfigured,admissionAuthority,scoreAuthority,replayVerifier,purchasesPaused,sinkTotal,sinkSource,sinkDisclosure}`. `rolesConfigured`/the three addresses come from the once-only `RolesConfigured` log (`false`/`null` before it lands); `purchasesPaused` is the latest `PurchasesPausedSet` log (`false` before any log lands). `sinkTotal` is the burn tracker: the running sum of every `Distributed` log's `burned` field for this deployment, identical to `jackpot.arcade.sinkContribution`. |
| `unpaid` | `wallet` | `{wallet,unpaid,deferred,claimed}`. `deferred`/`claimed` are the wallet's lifetime `PayoutDeferred.amount`/`PayoutClaimed.amount` sums; `unpaid` is their difference — the amount `claim(wallet)` can still release. |

Pages default to 50, maximum 100, and return `next:null` at the end. Send a page's returned `snapshot` with `after` to prevent stitching pages across an update. `CURSOR_STALE` returns `status:'stale',data:null`; restart from the first page. Without `snapshot`, a cursor is a keyset filter over the latest cache, not a historical snapshot. No large offset query is supported. Hall of Fame preserves rollover rows so absence of a winner is visible.

`finalized` rankings come exclusively from canonical `ScoreRecorded` logs (which the ledger admits only after both attestations). `pending` rankings contain independently replayed and doubly attested terminals whose score is not yet recorded. Pending points never choose the jackpot winner. `scoreReceiptState` is `recorded`, `open` or `closed`; unrecorded evidence remains labelled pending after the deadline, with receipt state `closed`. Neither `open` nor a pending badge asserts legal eligibility or guarantees settlement. Mempool purchases are the wallet target's transaction status, not invented canonical entries here.

Both rankings use highest **integer metres**, then lower **numeric entry ID**, including zero scores. Royal shares the ranking and has an explicit label. A zero score can win; no verified score produces a rollover only when the contract emits that rollover. `winner` remains null until a settlement event. Full amounts must match the derived pot, including donations and previous rollovers; only the actual winner receives 100%.

Weeks start/end Sunday **20:00 UTC**, from the imported protocol anchor. Entry/Royal purchase cutoff is 19:30, final checkpoint 19:55, score receipt deadline and Royal expiry 20:00. Boundaries are half-open. Royal validity changes with the current week; historical Royal run labels remain. The contract's weekly Royal entitlement gives one revive within each eligible run; achievements never grant a second revive or extend the weekly entitlement.

## Local practice achievements

`shared/achievements/index.mjs` is browser-safe and has no Node imports. Serve it as an ordinary first-party module through the web/integration target. It exports:

- `ACHIEVEMENTS`, `ACHIEVEMENT_VERSION`: five display-only rules: first finish, 100/500/1,000 metres in one run, and actual Royal revive.
- `awardsForRun({mode,terminal:true,reason,distanceMm,royal,royalUsed})`: a pure, stable set of rule IDs. It does **not** authenticate a paid run; only the server's independent terminal adapter establishes that provenance.
- `practiceTerminal(engineState, reason='death')`: derives the local terminal facts. The default requires actual engine death. Explicit forfeit/cutoff/max-ticks reasons support the caller's real termination event; max-ticks must reach the engine cap.
- `practiceAwards(previousLocalValue, run)`: returns an idempotent, fixed-size `{version,mode:'practice',localOnly:true,label,reward:'none',unlocked}`. Persist only in browser-local practice storage. It rejects paid mode; no public API accepts practice awards.

The rules have no token, skin, life, jackpot or admin grant interfaces. Their only result is labelled display data.

## Validation and remaining inputs

Run `node services/projections/check.mjs` from the repository root. It uses the landed real indexer against its two-provider chain simulator, the real engine/protocol/independent replay verifier, fresh ephemeral test signers, SQLite persistence and the real API request pipeline with in-memory streams. All test databases are under `test/scratch/projections/`. No RPC access, installed packages, home/config reads or production credentials are needed. This is an offline component check; it cannot certify the integrated game or deployment.

Required deployment inputs remain: the actual RunArcade/RunVerifier addresses and deployment block, independently operated archival/finality RPCs, a started/synchronized indexer and its durable database, a separate durable cache path, the deployed score-authority/replay-verifier signer addresses, authenticated runtime/witness peer clients with retained terminal evidence and deadlines, both real public attestation services, and the approved browser origins. Sepolia needs its actual test-token deployment; do not reuse invented mainnet values. No projection-specific signer, token approval or privileged payout operator exists.

The integration target must mount this API wrapper and schedule the bounded worker steps. The web target must consume these routes and serve the shared practice module. This target did not publish a website, deploy a contract, run a fork/Sepolia transaction or obtain infrastructure/security/legal/IP approvals. Paid gating remains owned by the landed API and stays closed without those real dependencies. The attempted loopback HTTP test was denied by this machine's sandbox; socket/TLS/ingress validation remains for integration. The named check exercises the same request handler in memory, without reporting a live socket test as passed. See `AUDIT.md` for scope and open boundaries.

## Recovery sink binding

Attach this instance with `indexer.attachRecoverySinks({projections})` before running sync. `reconcileCanonicalRecovery(recovery)` preserves withdrawn terminal/achievement evidence in `orphaned_terminals`, removes it from live results, and permanently excludes exposed/reused session IDs from terminal refresh. `completeCanonicalRecovery(recovery)` performs one bounded 500-log sync/undo step and returns `{complete:false}` until caught up; the indexer retries. An exact duplicate is safe. Source generation checks still hide stale winners/inventory before undo completes.

These private methods and the remaining assembly requirements are specified in [canonical recovery](../../docs/canonical-recovery/README.md). They do not authorize paid release or choose winners. The cross-component regression command is `node test/canonical-recovery/check.mjs`.
