# Canonical recovery: repair-e3

This component continues the existing indexer, admission store, paid-session store, projections and settlement relay. It repairs canonical-state propagation; it does not deploy, publish, enable paid play, or approve release. `node test/canonical-recovery/check.mjs` is the deliverable check.

The existing economics and schedule are unchanged: 1/5/10 IMD purchases, 50% weekly jackpot, 25% irrecoverable sink `0x000000000000000000000000000000000000dEaD`, 25% developer `0x83027AD9d0D5374335086c539dADD1db983441B0`, Sunday 20:00 UTC close, existing cutoffs/numeric entry-ID ties/rollover, 20 permanent skins and Royal life/weekly expiry. Transfers remove circulating tokens; **totalSupply remains unchanged**. No token, NFT, winner selector, withdrawal or administrator power was added.

## Recovery and durable proof

The indexer checks its persisted cursor against both RPCs. With a common ancestor, one SQLite transaction archives orphaned log rows, records a content-addressed recovery, cancels old outbox occurrences, rolls back canonical projections and resets the cursor. It retains exposure intent and quarantine records. An absent ancestor sets a persistent `REORG_TOO_DEEP` latch; restart cannot clear it.

There are two acknowledgement phases, both persisted in `recovery_acks`:

1. All four sinks durably revoke/reconcile: store, admission, projections, settlement. No canonical redelivery runs until every sink acknowledges. Duplicate deliveries after a commit but lost ACK are safe.
2. After complete branch indexing, contract-view reconciliation and ordered outbox delivery, all sinks acknowledge completion. Projection undo/replay is bounded to 500 logs per call and may require repeated syncs. The store's retention fence completes last. The global coordinator remains closed until all completion ACKs commit.

Normal delivery also preserves global outbox order: a failed purchase cannot be overtaken by an epoch settlement. The coordinator and each sink keep their own durable journals; a process restart does not imply completion. `caughtUp` describes the chain cursor only. `canonicalStatus().ready` additionally requires successful fresh sync, receipt audit, zero pending deliveries/recoveries and no persistent closure. It is a necessary component condition, not security/legal/infrastructure approval. `status().outbox.pending` includes recovery/audit closures so older pending-count readiness checks fail closed too.

A canonical purchase and a replayable session are separate records. Re-mined, unexposed evidence can be reconciled at its new occurrence. A run whose secret was released, whose exposure was reserved before custody, or whose session was orphaned is permanently excluded from a new replay under that entry ID. Its original purchase, signed scores, inputs, witness receipts and replay digest are retained. The replacement chain's purchase can be acknowledged as canonical but ineligible, avoiding a permanent delivery conflict. The rule also covers different transaction hashes reusing an entry ID, and repeated rollbacks of a previously quarantined occurrence. A genuinely new unexposed entry can run, including at a seed block height used by an unrelated orphan: quarantine binds entry/commitment/digest, not an entire block height.

The runtime resolver now reserves exposure **before** opening custody and revalidates **after** custody returns. Admission independently persists its exposure marker and checks for revocation after asynchronous decryption. A failed open may conservatively consume exposure eligibility; it cannot permit selection of a replacement course after a reorg. No reset method is provided.

`purchase_history`, `admission_use_history`, `orphaned_logs`, `orphaned_terminals`, `orphaned_jobs`, settlement history and recovery journals are retained. A removed settlement is deleted from the store's current `settled_epochs` registry and cannot authorize archiving or pruning. Historical snapshots and signed relay attempts remain available locally. The settlement adapter independently verifies its common ancestor and recorded outcome locations, including outcomes beyond the indexer's old cursor. It withdraws stale public outcomes, queues eligible reconciliation, and permanently fences affected score sessions. It never supplies a winner to the contract.

## Exact private APIs for assembly

These APIs belong only to authenticated service composition. None should be exposed as browser/administrator endpoints. A recovery's content hash verifies consistency, not caller authority.

| Component | API / result | Assembly contract |
| --- | --- | --- |
| `ChainIndexer` | `attachRecoverySinks({store?, admission?, projections?, settlement?})` | Bind the actual persistent instances after constructing projection/settlement with this same indexer. Existing constructor `sinks` still works. All four recovery adapters are required after any reorg, including an empty affected set. |
| `ChainIndexer` | `canonicalStatus()` → `{ready,pending,deliveries,blocked,auditPending}` | Use literal `ready === true` as an additional paid/runtime/signing/broadcast/retention prerequisite. Existing approvals still apply. Never use cursor catch-up alone. |
| Every sink | `reconcileCanonicalRecovery(recovery)` → `{reconciled:true, quarantinedEntries?:string[], quarantinedDigests?:string[]}` | Return only after a durable transaction. Throw/absent method/other response leaves the coordinator pending. Admission/store return existing exclusions on duplicate delivery too. |
| Every sink | `completeCanonicalRecovery(recovery)` → `{complete:true}` or `{complete:false}` | Only the coordinator calls this, after all revoke ACKs and new-branch deliveries. Projections may return false during bounded catch-up. Calls are idempotent. |
| `SessionStore` | `reconcilePurchase(p)` | Same validated purchase fields and `purchase` proof as `registerPurchase`. Optional `replayQuarantined:true` comes from the indexer's durable exposure exclusions. Canonical-but-ineligible delivery returns `{canonical:true,replayEligible:false,status:'quarantined',entry_key,entry_id}`. It is an ACK, not permission to start a run. |
| `SessionStore` | `canonicalPurchase(entryId)` | Read the reconciled occurrence separately from historical `exportEvidence`. New deliveries populate this registry; it is not an import API. |
| `SessionStore` constructor | `canonicalGuard: () => boolean` | Synchronous view of this live coordinator. Missing/false blocks archive enumeration/preparation/pruning. A configured false guard also blocks claim/live/attestation eligibility. This guard closes the inter-database interval before the store receives its own revocation. |
| `AdmissionService` | Existing `recordAdmissionUse({digest,useEvidence})` | Exact live retry is idempotent. Different evidence conflicts until the prior use is revoked. Revoked exact evidence is refused; consumed quotes are never reissued. |
| `createRuntimeEntryResolver` | Existing `resolveEntry({wallet,entryId})` | Use this for seed release. Do not bypass it with direct custody access for a replacement run. |

`recovery` has these fields (all persisted and hashed):

```text
id = keccak256(canonical JSON of all other fields)
generation: positive integer
chainId, ledger
fork: {number, hash}
mismatch: {number, storedHash, canonicalHash}
entries: [{entryKey, entryId, digest, seedCommitment, seedReleased,
           blockHash, evidence:{reason, chainId, ledger, entryId,
           orphanedBlockHash, seedBlockNumber, txHash, logIndex,
           forkBlock, mismatchBlock}}]
admissions: [{digest, useEvidence}]
settlements: [{epoch, evidence}]
orphanedBlocks: [blockHash, ...]
```

`useEvidence` is the original canonical JSON string of `{chainId,ledger,blockHash,blockNumber,txHash,logIndex,action,entryId}`. The existing settlement evidence retains event, epoch, full amount/winner-or-rollover, transaction/log/block identity and `projectionAgrees`; store delivery adds stable event-block finality. `backend/store/canonical.mjs` exports `makeRecovery`, `checkRecovery`, `recoveryBody` and `RECOVERY_SINKS`. Recovery JSON is bounded to 16 MiB. Larger histories fail closed; no data is silently truncated.

The old `services/main/proofs.mjs` three-method indexer wrapper must be extended by the assembly target. Preserve its operation-scoped, exact-fact proof consumption:

```js
// In the existing composition's proof scope, with real provisioned service instances:
const canonicalStoreSink = {
  reconcilePurchase: p => proofs.run(() => {
    proofs.record('purchase', { ...p, key: purchaseKey(p) });
    return store.reconcilePurchase(p);
  }),
  recordSettledEpoch: (epoch, evidence) => proofs.run(() => {
    proofs.record('settlement', { epoch, evidence });
    return store.recordSettledEpoch(epoch, evidence);
  }),
  reconcileCanonicalRecovery: recovery => proofs.run(() => {
    proofs.record('canonical-recovery', { recovery });
    return store.reconcileCanonicalRecovery(recovery);
  }),
  completeCanonicalRecovery: recovery => proofs.run(() => {
    proofs.record('canonical-recovery-complete', { recovery });
    return store.completeCanonicalRecovery(recovery);
  }),
};
indexer.attachRecoverySinks({ store: canonicalStoreSink, admission, projections, settlement });
```

Keep the original `markReorg` wrapper for legacy pending outbox rows. Extend the proof encoder's bound to match the recovery body bound for those two new kinds; do not weaken `authorize` to unconditional true. Construct the store with `canonicalGuard: () => indexer?.canonicalStatus().ready === true`. Bind relay eligibility and `approveBroadcast` to the same guard as well as their existing independent approvals. No service URL, key, signer address or policy approval is invented by this component.

## Completeness and remaining provider trust

For every block, both providers must agree on its entire ordered transaction-hash manifest. Every transaction's receipt is fetched from both providers (at most eight receipt requests concurrently per provider), including unrelated transactions and indirect calls. Receipt status, transaction index, transaction/block identity, and the complete global log-index sequence must agree. The resulting relevant receipt logs must equal the `eth_getLogs` page. An omitted whole skin/Royal transaction is no longer invisible just because no log in that transaction was returned.

At finalized, hash-pinned snapshots, the indexer additionally reconciles `lastEntryId`, known wallets' `skinMask` and `royalEpochPlusOne`, indexed and current `weekOf` pot/leader/settlement state, and global `liabilities`. Global liabilities catch unobserved purchases even for wallets not yet in the index. Page transactions roll back on mismatches; no outbox delivery advances. At a caught-up cursor the views are checked again even without new logs.

This is **independent provider agreement**, not a light client: the returned transaction list is not reconstructed into `transactionsRoot`, receipts are not reconstructed into `receiptsRoot`, and `eth_call` values do not carry verified state proofs. Consensus finality, archival availability and provider independence remain trusted. Two providers sharing a faulty upstream, or jointly fabricating manifests, receipts and matching state, can still defeat these checks. An omission concealed across all those surfaces is explicitly untested and not claimed impossible. No observer can retract already public signatures or an on-chain payout; contract and signer protections remain separate release prerequisites.

## Migration and operation limits

- Indexer schema 3 and session-store schema 4 migrate transactionally. Admission adds use history/exposure metadata; old consumed game quotes are conservatively exposed because their previous custody access cannot be reconstructed. Projection/settlement add idempotent private journal tables without altering their public protocol versions.
- On upgrade, a pre-existing indexer cursor gets a bounded complete-receipt audit from deployment before readiness/delivery. Old logs must match the receipts; mismatches remain closed. A database with **pre-upgrade reorg records** gets `LEGACY_RECOVERY_REQUIRED`: older code discarded canonical proof without revocation ACKs, so the upgrade cannot certify its downstream state. Preserve all databases and obtain an independently reviewed reconstruction. There is no automatic history-erasing rebuild or blanket reopening.
- Deep reorgs and legacy holds have no automated reset. A recovery larger than the JSON limit, missing archive data, unknown relayer nonce consumption, or unavailable independent provider stays closed for investigation.
- Keep one indexer writer and one settlement writer per relayer identity. Preserve all SQLite files/WAL consistently. Never restore one service from an older backup while keeping others live without a reviewed cross-service recovery. Post-ACK sink data loss/backup rewind is not covered by this protocol.
- The full receipt scan and contract views have not been load-tested on production mainnet history. Measure throughput/provider quotas and configure page sizes before release. The existing paid SessionStore/admission protocol remains chain-1-bound; this patch does not claim an end-to-end Sepolia paid runtime.

## Evidence and scope

The check runs adversarial recovery tests and the indexer, store, admission, projections and settlement suites. Recovery tests use actual on-disk SQLite services, real admission signing/encrypted custody, live-witness persistence, independent terminal replay, score signatures, production indexer/projection/settlement adapters, and a simulated two-provider chain. Test keys, approvals, bytecode and chains are confined to test fixtures/scratch and are not release configuration.

Covered cases include original admission conflict (`ADMISSION_USED` in the real sink; `USE_CONFLICT` in the old mock), strict same-log purchase refusal before reconciliation, orphaned-settlement archival, whole non-game transaction omission by both RPC log queries, duplicate delivery, lost post-commit ACK, restart between rollback/redelivery, missing/failing sinks, reused entry/transaction/log IDs, repeated reorgs, seed-only reorg with and without exposure, reorg during custody open, signed orphan refusal, and ordered delivery before settlement. One settlement test seeds a synthetic prior finalized-job observation directly in its SQLite fixture; recovery is performed by the real adapter. The separate settlement suite exercises actual simulated relay/broadcast/receipt lifecycles.

Untested here: live Sepolia transactions, live Ethereum fork transactions, real finalized Ethereum reorgs, provider/operator independence, external signer/KMS failures under production load, power-loss/filesystem corruption, multi-host failover, production retention/storage load, DNS/TLS/public hosting, desktop/mobile gameplay and legal/IP eligibility. No deployment/publication was attempted. Production addresses/deployment blocks, RPC endpoints, signer/custody operators, hosting and verified release approvals remain external inputs. Passing a report or regression checker is not release approval.

The batch board was reread after other targets landed. The scoped changes were also overlaid onto an isolated copy of trunk `77da2497eef457779d856c4a98cb1bfa44cefb4c`; the complete recovery check passed there. This is source compatibility evidence, not an integrated deployment test. Exact changed-source hashes, command outcomes, fixed/open findings, missing release inputs and untested cases are in [evidence.json](./evidence.json). The required item result JSON contains only `status`, `check` and `notes`, as required by the submission schema, and points to that evidence report.
