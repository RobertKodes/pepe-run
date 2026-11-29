# Durable assembly recovery fence: report (target durable-assembly, batch e5-final-recovery)

Starting commit: 403daec. Evidence class: **fixture only** (local SQLite + stub composition). No fork, no live evidence.

## Changes
- `backend/store/recovery/fence.mjs`: `OPTIONAL_DATABASE_FILES` (`portable-inputs`), `presentDatabases(dir)`,
  `createWriterGate(token)` (synchronous re-read of writer.json on each call). `fenceWriter` now chmods every present database.
- `backend/store/recovery/index.mjs`: `createBackup` defaults to `presentDatabases(dataDir)`, so portable-inputs.sqlite is included when it exists.
- `services/main/application.mjs`: new `writerToken` option. Gate folded into `canonicalReady` (store canonicalGuard, admission, relay
  policy), `chain.send` (checked after head check, right before broadcast), admission/relay signers (checked before and after the remote
  sign, so a pending callback that resolves after the fence is refused), every scheduled loop step and every `jobs.*`.
- `services/main/recovery/index.mjs`: `startRecoveredService` passes its claimed token as `writerToken`; the polling guard stays as a backstop only.

## Checks
`node --test test/operational-restore/*.test.mjs services/main/test/recovery-fence.test.mjs`: 11 pass, 0 fail, 0 skip, exit 0.
Drill: dataLossIntervalMs≈222, restoreMs≈34, duplicateTransactions 0, recoveryTimeMs≈348 (controlled clocks, no soak waits).

## Fixture limitations (exact)
- The fence test uses a boundary helper built from `createWriterGate`, not a fully configured `createApplication` (paid config needs
  operator KMS/RPC/approvals, unavailable here). The application wiring is reviewed by code, not executed end to end with paid config.
- Receipts/seals/reservations/cursor/pending-tx checks for restored data remain those of `test/operational-restore/restore.test.mjs`;
  the new test verifies acknowledged rows and portable-inputs content survive and the late ACK/send are refused (no duplicate send).
- Signer journal handling unchanged (independent backup). External volume detach/process stop remain mandatory operator steps (README).
- Purchases stay closed after recovery (paidReady must be false); permissionless payout keeper is independent and not touched.
