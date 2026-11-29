# Durable assembly recovery report

Target: `e5-final-recovery/durable-assembly`.
Starting commit: `6ec4e2df5d8acf7b558c618da3e4dc1171fc2518`.
Evidence: **fixture only**. No fork, live RPC, deployment, provisioning or spending in this target.
Current measurements and check counts: [results.json](results.json).

Required check: **18 pass, 0 fail, 0 skip**, exit 0, 6.531 seconds. Complete assembly backup: 901,120 bytes,
81 ms capture and 82 ms restore; seven delayed callbacks refused across both scenarios, zero acknowledged
inputs lost, zero stale sends and zero duplicate transactions. The separate older online drill measured a
252 ms post-backup loss window and 445 ms recovery; it intentionally does not promise zero loss.

## Property and implementation

An assembled service with an obsolete writer generation refuses its next SQLite operation and network
dispatch, including continuations already awaiting policy, RPC, witness, verification or signing responses.
Refusal does not depend on the polling shutdown timer. The fixture backs up the fenced assembly with handles
still open, restores it into a fresh directory, and reconciles without losing acknowledged evidence or
duplicating its already journaled transaction.

`createApplication` claims a generation on ordinary configured startup, or uses the token supplied by
`startRecoveredService`. A supplied token must belong to the same physical directory. Orderly close releases
only that generation after connections close; subsequent startup advances it. An old close cannot release a
replacement writer. A fenced directory remains unclaimable.

Stores keep private SQLite connections and expose no connection factory. `openFencedStore` enrols connections
during **synchronous construction** through temporary `exec`/`prepare` prototype hooks, restored in `finally`
before any await. Subsequent checks belong to individual connections and statements. It guards `exec`,
`prepare`, `run`, `get`, `all` and each lazy iterator `next`, including cached statements and catch/finally writes.
Pure `exec('ROLLBACK')`, iterator cleanup and connection close remain available after a fence. Partially
constructed connections close on failure. Newly added assembly stores must use this adapter and be inventoried.

The assembly also guards actual `fetchImpl` dispatch, canonical checks, remote signers before/after signing,
runtime results before client ACK, every job before/after its await, and chain send after the finalized-head
check. Malformed/deleted writer records fail closed. This is cooperative fencing, not an OS security boundary
against arbitrary code opening another connection or bypassing the adapter. Already dispatched RPC/KMS requests
cannot be recalled. A local check cannot guarantee atomic check-and-send against an independent host: the
external process/volume fence remains mandatory. Chmod alone cannot revoke open file descriptors.

Recovery forces `recoveryHold: true` after caller options. The durable `restoredFrom` marker also holds a later
ordinary restart closed, even with passing approval reports. Sync/probe, signed-score reconciliation and public
relay remain independent of purchase readiness. Weekly settlement still belongs to the independent keeper;
the composition retains `settleWeeks: false`. This target implements no purchase-hold release mechanism.

## Complete inventory

The full fixture asserts the actual opened `app.databases` equals this inventory. Projections additionally
open a read-only connection to `indexer.sqlite`.

| File in main `dataDir` | Component / persisted state |
|---|---|
| `store.sqlite` | SessionStore: purchases, sessions, staged inputs, witness receipts, terminal seals, canonical recovery, aggregation reservations |
| `admission.sqlite` | AdmissionService: challenges, sessions, encrypted seed envelopes, quotes, use history, rate windows |
| `runtime.sqlite` | PaidRuntime: generations, bearer hashes, clocks, recovery events, terminal progress |
| `indexer.sqlite` | ChainIndexer: cursor, canonical blocks/logs, delivery outbox, recovery coordinator |
| `projections.sqlite` | Projections: chain projections, terminal observations, retries, canonical recovery |
| `settlement.sqlite` | Settlement: observations/history, jobs, signed attempts/nonces, outcomes |
| `portable-inputs.sqlite` (optional) | PortableInputStore: signed windows, receipts, delivery ACK cursor, seal, seed opening |

Both `createBackup` and the CLI discover portable inputs when present. Explicitly listing only the historical
six while the optional file exists is refused. Deliberate partial selections remain available for independent
journals; fully configured recovered assembly refuses a partial backup before claiming a writer. Capture
refuses writer-generation or optional-inventory changes. Online snapshots are individually SQLite-consistent,
**not a cross-database transaction**; a complete quiesced point requires fencing and operational quiescence.
Restore checks actual database fingerprints and inventory, not just provenance. Missing, extra or altered files
and inconsistent supplied fence generations are refused.

Signer `ScoreReservationStore` files are independent of the main directory. This fixture closes its signer
handles before their separate fence/backup/restore, reclaims the same digests and refuses conflicting digests.
The witness and keeper retain their own operator-owned stores and fencing procedures.

## Findings and checks

| ID | Disposition | Evidence |
|---|---|---|
| DA-01 | Fixed: late internal writes escaped job-entry/canonical guards; connection, ACK, signing and dispatch boundaries now reject them. | Real assembly callbacks and cached-statement tests |
| DA-02 | Fixed: CLI still defaulted to six files; both entry points now preserve portable inputs. | CLI seven-file restore and actual assembly inventory |
| DA-03 | Fixed: pre-start readiness check could reopen purchases after sync/probe; forced durable recovery hold now survives both startup entry points. | Recovered assembly with all synthetic approvals true |
| DA-04 | Fixed: machine-specific temp directory and directory removal before close; repository scratch, ordered cleanup and controlled timers now used. | Required suite and partial-constructor cleanup |
| DA-05 | Fixed: restored-file verification checked provenance only; actual data/schema/inventory checked. | Altered/missing portable-file tests |
| DA-06 | Open handoff to `integrated-lifecycle`: pre-existing obsolete source regex in its assembly test. | `services/main/test/assembly.test.mjs:238` |

```sh
node --test test/operational-restore/*.test.mjs services/main/test/recovery-fence.test.mjs
node --test test/portable-evidence/*.test.mjs
node --test services/main/test/assembly.test.mjs
git diff --check
```

The required suite passes; see results.json for its current run. Portable evidence: 17 pass / 0 fail / 0 skip.
Older assembly suite: 5 pass / 1 fail / 0 skip, exit 1. Its only failure is the regex at line 238 expecting a
direct `const canonicalReady = createCanonicalGuard(...)` declaration instead of the writer-aware wrapper.
That spelling was already absent at the starting commit. Behavior assertions preceding the regex pass.
The board assigns this out-of-scope file to `integrated-lifecycle`; it can reuse the new fixture and behavior tests.
The new fixture uses the current three-argument RunArcade constructor followed by `configureRoles`.

The real-assembly tests hold seven response bodies: input witness ACK, admission policy, indexer RPC,
admission KMS, relay KMS, terminal seal and projection verification. Headers have already returned so the
post-await SQLite/signing boundaries execute. All seven logical database digests stay unchanged after release
with stale handles open. Other tests cover lazy write iterators, cached statements, rollback, constructor
failure, orderly restart, CLI snapshots, corruption, stale providers, unknown pending nonce and signer conflicts.

## Exact fixture limitations and remaining blockers

- Real composition, seven SQLite stores, authenticated peer protocol, independent replay function and current
  compiled RunVerifier/RunArcade execute over the repository's committed local EthereumJS EVM. RPC finality
  and transports are simulated; this is **not a mainnet fork**. The fixture IMD contract is not live IMD.
  No installs or new vendor dependencies were needed.
- Keys are ephemeral. Approvals, custody, storage protection and KMS are in-process fixture services. Both
  replay invocations and signer journals run in one process. This does not prove independent operators,
  encrypted storage, HSM custody, tenancy separation, legal approval or anti-bot policy. Live provisioning
  and a production recovery rehearsal remain outside this assignment.
- The complete backup contains two sessions, two acknowledged input receipts, one terminal seal, a staged
  unacknowledged second input, and one signed relay attempt with local `broadcast` status. The fixture chain
  has already finalized that attempt at restore, allowing receipt reconciliation without resending. Real
  mempool propagation is not modeled. The legacy four-file drill separately covers an unknown post-backup
  pending nonce and deliberate post-backup loss.
- Portable ingestion is driven directly through the assembled PortableInputStore using wallet-signed data.
  One window, delivery ACK, seal and opening survive byte-for-byte and verify offline. Its journal address
  is fixture-only; no LiveInputs contract or automated journal-log relay is deployed here.
- Two separate signer reservations are nonempty and restored. Main aggregation `score_reservations` rows
  are zero. The witness stays outside the main backup and available during recovery; witness-host loss and
  keeper-journal loss are not exercised. Their operators must independently fence and restore those stores.
- A fresh fixture actor settles through the actual contract while recovered purchase readiness is false,
  paying the 1 IMD pot from two games. This proves payout independence in the fixture, not live keeper
  automation, funding/gas readiness or full Sunday scheduling.
- Durable refusals happen before polling. Only the shutdown test advances a mock interval by 10 ms.
  Gameplay and chain clocks are controlled; backup/restore durations measure local execution, not production
  RPO/RTO or a soak test. External process termination, credential revocation and exclusive volume fencing
  remain mandatory and are not demonstrated here.
- Solidity, root configuration, physics/2, media, skins, Royal, prices, split and recipients are unchanged.
  This target does not independently audit all gameplay or certify paid release.

Changed source/report paths: `services/main/application.mjs`, `services/main/recovery/{index,cli}.mjs`,
`services/main/test/recovery-fence.test.mjs`, `backend/store/recovery/{fence,index,sqlite}.mjs`,
`test/operational-restore/{assembly-fixture,assembly.test,boundaries.test,cli.test,restore.test}.mjs`,
`docs/operations/service-restore/{README.md,durable-assembly-report.md,results.json}`.
Separate output: `artifacts/goal/batches/e5-final-recovery/items/durable-assembly/result.json`.
