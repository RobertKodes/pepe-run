# Service restore drill (SQLite backup, fencing, restore, restart)

Scope: the persistent main service composition `services/main/application.mjs`. It opens six SQLite files in `dataDir`:
`store`, `admission`, `runtime`, `indexer`, `projections` and `settlement`. Each signer host also keeps its own sign-once journal
(`ScoreReservationStore`), backed up with the same tool on that host. The independent witness and the weekly keeper journal are
owned by their own operators. They follow the same procedure on their hosts and are **not** covered by the main-service drill.

Code:

| Path | What |
|---|---|
| `backend/store/recovery/index.mjs` | `createBackup`, `verifyBackup`, `restoreBackup`, `verifyRestored`, `pruneBackups`, `fingerprint`. Online backups use the existing `node:sqlite` `backup()` API (the SQLite backup API in the runtime the stores already use). Each backup is integrity checked, converted to a single self-contained file, and fingerprinted with the file SHA-256, `user_version`, `application_id`, a schema digest, per-table row counts and a logical row digest. A restore never overwrites anything. It stages into a sibling directory, re-verifies every fingerprint and promotes with one atomic `rename`. Any failure removes the staging directory. |
| `backend/store/recovery/fence.mjs` | `claimWriter`, `assertWriter`, `fenceWriter`, using `writer.json` in `dataDir`. Fencing bumps the generation, records who fenced and why, and makes the database files read-only. A fenced directory can never be claimed again. A restored directory starts above the fenced generation, so a stale token is refused by both copies. |
| `services/main/recovery/index.mjs` | `checkProviders` and `startRecoveredService`. Before restart, all providers must agree on the finalized number and hash, be fresh, be at or past the restored index cursor, and still hold the cursor block on their canonical chain. The restart then proves the directory matches its backup, claims a writer generation, starts the shipped assembly, and **refuses if it reports `paidReady !== false`**. A writer guard closes the composition as soon as its generation is fenced. |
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
2. Incident: stop the old process and detach its volume, or revoke its instance role (production fence). Then record the file fence:
   `node services/main/recovery/cli.mjs fence --data=<DATA> --by=<OPERATOR> --reason="<INCIDENT>"`
   If the old host is unreachable, record the fence out of band and keep its generation, which is the last known generation + 1.
3. Optional: a quiesced final backup of the fenced directory (`backup` reports `mode:"fenced"`). It is preferred over the last scheduled backup whenever the old volume is still readable.
4. Restore into a separate store:
   `node services/main/recovery/cli.mjs restore --backup=<BACKUPS>/<id> --target=<TARGET> --source=<DATA>`
   For a lost host, use `--fenced-generation=<N>` instead of `--source`.
5. Restart: set `dataDir` to `<TARGET>` and start through `startRecoveredService` with both providers. Paid admission stays closed. It reopens only through the external approval report (security, infrastructure, legal). A restart never reopens it.
6. Reconcile before reopening anything:
   - The indexer re-syncs forward from the restored cursor.
   - Re-relay the runs observed after `earliestCapture`. Runs already scored on chain are recorded from chain state and not resent.
   - On `UNKNOWN_PENDING_NONCE`, wait for the old writer's pending transaction to mine, or replace it under the settlement README procedure. Never force a send.
   - Sessions finished after the backup point are lost from the store. Their witness records remain with the independent witness. Handle them by operator review, never by rewriting scores.

## Retention, RPO and RTO (targets to adopt; production values are not yet measured)

- **Online backups every 15 minutes** (RPO target ≤ 15 min plus off-host copy lag): keep 7 days. **Daily**: keep 35 days. **After each Sunday 20:00 UTC settlement is finalized**: keep a fenced or quiesced backup for 7 years, or longer under legal hold (runbook evidence retention). Apply these tiers in the off-host store. `cli.mjs prune --keep-last=<n> --keep-days=<d>` applies one local tier and never deletes the newest `keep-last` backups.
- **RTO target ≤ 60 min** from fence to a restarted service whose paid admission is still closed. This target includes provider checks and outbox reconciliation, not just the file copy.
- **Measured in the fixture rehearsal** (local disk, about 0.7 MB): data-loss interval 223 ms (from backup capture to the injected failure, with work done in between), restore 41 ms, fence to recovered backlog 424 ms. See `results.json`. These numbers say nothing about production volume sizes, encryption, network copies or RPC latency.

## Funded keeper cap

From `services/settlement/README.md`:

- One attempt needs `ceil(estimateGas × 1.20) × maxFeePerGas` wei available.
- Fund at most `relayLimits.gas × relayLimits.fee × N` wei for `N` planned mined actions, including retries, replacements and cancellations, plus replenishment.

The operator supplies `relayLimits.gas`, `relayLimits.fee` and `N`. The restore adds no extra spend: duplicates are refused (drill: 0 duplicate transactions). Size `N` to cover the post-restore backlog, which is the number of runs observed after `earliestCapture`.

## Evidence classes

- **Fixture (exercised here):**
  - Real `SessionStore`, `PaidRuntime`, `Settlement` outbox, indexer DB, `ScoreReservationStore` and `createApplication`, all running over local SQLite.
  - A simulated chain (`TestChain`), test keys and plaintext scratch files.
  - Exercised failures: unfenced source, corrupt backup, existing target, a crash injected mid-restore, stale, old and disagreeing providers, the old writer's post-backup broadcast, a lost relay record, and a fenced running composition.
  - Not exercised: the aggregation store's own `claimScore` rows (0 in the drill) and the `admission` and `projections` files (absent in the fixture). These go through the same code path, but no drill data covered them.
- **Fork:** none.
- **Live:** none. Production tenancy (who can stop or detach the old instance), encrypted volume custody and key operators, off-host backup storage, the two mainnet RPC providers, the keeper signer and its funding are **not evidenced**. The live drill needs the inputs above and must record the same `results.json` fields.
