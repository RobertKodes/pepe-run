# Service restore drill (SQLite backup, fencing, restore, restart)

Scope: the persistent main service composition `services/main/application.mjs`. It opens six required SQLite files in `dataDir`:
`store`, `admission`, `runtime`, `indexer`, `projections` and `settlement`, plus `portable-inputs.sqlite` when
`portableEvidence.journal` is configured. Backup discovery includes that optional file whenever it is present,
even if a later config disables ingestion. Projections also read `indexer.sqlite` through a second connection.
See the current [durable assembly report](durable-assembly-report.md) and [measurements](results.json).
Each signer host also keeps its own sign-once journal
(`ScoreReservationStore`), backed up with the same tool on that host. The independent witness and the weekly keeper journal are
owned by their own operators. They follow the same procedure on their hosts and are **not** covered by the main-service drill.

Code:

| Path | What |
|---|---|
| `backend/store/recovery/index.mjs` | `createBackup`, `verifyBackup`, `restoreBackup`, `verifyRestored`, `pruneBackups`, `fingerprint`. Online backups use the existing `node:sqlite` `backup()` API (the SQLite backup API in the runtime the stores already use). Each backup is integrity checked, converted to a single self-contained file, and fingerprinted with the file SHA-256, `user_version`, `application_id`, a schema digest, per-table row counts and a logical row digest. A restore never overwrites anything. It stages into a sibling directory, re-verifies every fingerprint and promotes with one atomic `rename`. Any failure removes the staging directory. |
| `backend/store/recovery/fence.mjs` | `claimWriter`, `assertWriter`, `releaseWriter`, `fenceWriter`, using `writer.json`. A configured ordinary start claims a token; close releases it only after handles close. Fencing advances the generation and makes inventoried files read-only. A fenced directory cannot be reclaimed. Restored generations exceed the fenced source. The local record and chmod are not an external volume fence. |
| `backend/store/recovery/sqlite.mjs` | The assembly enrols private SQLite connections during synchronous construction. Guards check each SQL execution, cached statement and lazy iterator step. They prevent late callback writes while handles remain open. Rollback/close stay available. |
| `services/main/recovery/index.mjs` | `checkProviders` and `startRecoveredService`. Providers must agree, be current and cover the canonical restored cursor. Actual restored fingerprints and the required inventory are verified before a writer claim. Recovery forces a purchase hold, including after sync/probe; the durable restore marker preserves it across ordinary restart. Per-connection and dispatch guards refuse immediately; polling only closes resources later. |
| `services/main/recovery/cli.mjs` | Operator CLI. It prints one JSON line and never prints contents or secrets. |
| `test/operational-restore/*.test.mjs` | The reproducible drill (fixture). |

## Procedure (exact operator inputs)

Placeholders in `<...>` are values only the operator can supply. Nothing below has a default for them.

| Input | Meaning |
|---|---|
| `<DATA>` | The live `dataDir` from the private main config. It must sit on the verified encrypted volume. |
| `<BACKUPS>` | The backup root. It must be on an encrypted volume **outside the repository and the site tree**, with an off-host replicated copy. Backups are never committed or bundled. |
| `<TARGET>` | A new, empty path on a separate durable encrypted volume. The restore refuses an existing path. |
| `<OPERATOR>` | The operator id recorded in the fence, for example `ops-oncall-1` (lowercase, `[a-z0-9.:-]`). |
| `<INCIDENT>` | Free-text reason recorded in the fence record. |
| `<HOLDER>` | Writer holder id for the restarted service. |
| Providers | The two `indexer.providers` from the private config. A third independent provider is used on disagreement (runbook). |
| Keeper limits | `relayLimits.gas`, `relayLimits.fee` and the planned action count `N`. See the funded cap below. |

1. Scheduled online backup (cron or systemd timer, under the service account):
   `node services/main/recovery/cli.mjs backup --data=<DATA> --out=<BACKUPS>`
   Then copy `<BACKUPS>/<id>` off-host and run `cli.mjs verify --backup=<copy>` on the copy.
   On each signer host, run `cli.mjs backup --data=<signer dir> --out=<signer backups> --databases=<journal file stem>`.
2. Incident: fence the old writer locally if the source is reachable:
   `node services/main/recovery/cli.mjs fence --data=<DATA> --by=<OPERATOR> --reason="<INCIDENT>"`
   **Also stop the old process, revoke its RPC/signing access as applicable, and fence/detach its volume through
   the infrastructure operator before giving a replacement exclusive access.** Neither chmod nor polling
   revokes an already-open descriptor or an already dispatched network request. If the old host is unreachable,
   complete and record the external fence first; retain a generation above the last known writer for restore.
   Each signer, witness and keeper operator must separately stop/fence their writers and protect their journals.
3. Optional: a quiesced final backup of the fenced directory (`backup` reports `mode:"fenced"`). It is preferred over the last scheduled backup whenever the old volume is readable under exclusive custody. Keep the default inventory; explicitly listing only six files when portable inputs exist is refused. Online mode supplies a separate point per database, not a cross-database transaction.
4. Restore into a separate store:
   `node services/main/recovery/cli.mjs restore --backup=<BACKUPS>/<id> --target=<TARGET> --source=<DATA>`
   For a lost host, use `--fenced-generation=<N>` instead of `--source`.
5. Restart: set `dataDir` to `<TARGET>` and start through `startRecoveredService` with both providers. Paid admission stays closed even when all external approval checks pass and sync/probe finish. The durable restore marker also holds subsequent ordinary starts closed. This target provides no release switch; reopening needs a separately reviewed recovery-release procedure and security/infrastructure/legal approval. Do not remove the marker to bypass the hold. Signed-score relay and permissionless payouts remain independent of purchase readiness.
6. Reconcile before reopening anything:
   - The indexer re-syncs forward from the restored cursor.
   - Re-relay the runs observed after `earliestCapture`. Runs already scored on chain are recorded from chain state and not resent.
   - On `UNKNOWN_PENDING_NONCE`, wait for the old writer's pending transaction to mine, or replace it under the settlement README procedure. Never force a send.
   - Sessions finished after the backup point are lost from the store. Their witness records remain with the independent witness. Handle them by operator review, never by rewriting scores.

## Retention, RPO and RTO (targets to adopt; production values are not yet measured)

- **Online backups every 15 minutes** (RPO target ≤ 15 min plus off-host copy lag): keep 7 days. **Daily**: keep 35 days. **After each Sunday 20:00 UTC settlement is finalized**: keep a fenced or quiesced backup for 7 years, or longer under legal hold (runbook evidence retention). Apply these tiers in the off-host store. `cli.mjs prune --keep-last=<n> --keep-days=<d>` applies one local tier and never deletes the newest `keep-last` backups.
- **RTO target ≤ 60 min** from fence to a restarted service whose paid admission is still closed. This target includes provider checks and outbox reconciliation, not just the file copy.
- **Measured fixture evidence:** the complete assembly backup is about 0.9 MB and restores all seven stores with zero lost acknowledged inputs and zero duplicate transactions. The legacy online four-file drill intentionally loses post-backup work. Current durations, row counts and the two distinct fixture cases are recorded in `results.json`. These local measurements say nothing about production volume sizes, encryption, off-host copies or real RPC latency.

## Funded keeper cap

From `services/settlement/README.md`:

- One attempt needs `ceil(estimateGas × 1.20) × maxFeePerGas` wei available.
- Fund at most `relayLimits.gas × relayLimits.fee × N` wei for `N` planned mined actions, including retries, replacements and cancellations, plus replenishment.

The operator supplies `relayLimits.gas`, `relayLimits.fee` and `N`. The restore adds no extra spend: duplicates are refused (drill: 0 duplicate transactions). Size `N` to cover the post-restore backlog, which is the number of runs observed after `earliestCapture`.

## Evidence classes

- **Fixture (exercised here):**
  - Full `createApplication` with all seven SQLite files, authenticated in-process peers, independent replay code, current compiled contracts in a local EVM, and separate signer journals. The legacy `TestChain` four-file drill remains a separate scenario.
  - Seven delayed callback boundaries, stale writers with handles open, portable receipts/seal/opening, pending transaction reconciliation, persistent purchase hold and permissionless payout. Controlled clocks; no soak waits.
  - Refused failures include unfenced source, corruption, altered/missing restored files, partial main inventory, changing source generation, existing target, injected mid-restore crash, stale/disagreeing providers and unknown pending nonce.
  - Main aggregation `claimScore` rows remain zero; the two independent signer reservations are populated. Portable log ingestion is driven directly, not by a deployed journal. Live tenancy, encryption, KMS independence, witness/keeper host restore and production mempool behavior are not demonstrated. See the report's exact limitations.
- **Fork:** none.
- **Live:** none. Production tenancy (who can stop or detach the old instance), encrypted volume custody and key operators, off-host backup storage, the two mainnet RPC providers, the keeper signer and its funding are **not evidenced**. The live drill needs the inputs above and must record the same `results.json` fields.
