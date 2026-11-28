# Integrated audit triage

[Machine-readable dispositions and hashes](index.json) bind the episode-3
reports and current sources. Historical evidence remains at its original
reviewed revision. A reproduced vulnerability can yield a passing audit test.

## Contracts

| IDs | Disposition and named evidence |
| --- | --- |
| F-00, F-09 | Fixed at contract role boundary. `test_REG_F00_F09_RoleSeparation` exercises the corrected negative assertions and a valid signer pair. Actual operational independence is open. |
| F-01 | Open. `test_POC_F01_CollusionArbitraryWinner` and the real-IMD fork show two score keys can crown a fabricated winner. |
| F-02 | Open. `test_POC_F02_WithholdingBestScoreLowerWins`, `test_POC_F02_WithholdAllForcesRollover` and late-signature rejection show withholding and cutoff losses. |
| F-03 | Partial. `test_REG_F03_SeedRulesAndBounds` covers bindings and ceiling. The seed opening and re-salted known secrets remain open under `test_POC_F03_SeedOpeningNeverCheckedOnChain` and `test_POC_F03_ResaltedKnownSeedAccepted`. |
| F-04 | Fixed domain separation and signature malleability under `test_REG_F04_DomainSeparation` and `test_REG_F04_Malleability`. |
| F-05, F-06, F-07, F-11 | Fixed economics, direct sink transfer and balance/supply invariance under `test_REG_F05_F07_F11_EconomicsAndSink`, `invariant_SplitExact` and the recorded real-IMD fork. |
| F-08 | Fixed single-use admission and score under `test_REG_F08_SingleUse`. |
| F-10 | Fixed purchased Royal week/snapshot/expiry under `test_REG_F10_RoyalPersistenceAndExpiry`. |
| F-12, F-15 | Fixed liability, donation and reentrancy boundaries under `test_REG_F12_F15_LiabilitiesAndReentrancy` and `invariant_BackedAndConserved`. |
| F-13 | Fixed cutoff/tie/rollover behavior under `test_REG_F13_CutoffsTiesRollover`. Timing availability remains open under CR-03. |
| F-14 | Fixed payout and admin surface under `test_REG_F14_PermissionlessSettlement`, `test_REG_F14_NoAdminSurface` and the value conservation invariant. Immutable payout legal limits still require review. |
| CR-01, CR-02, CR-04 | Fixed verifier codehash enforcement, code-free fork fixtures and commitment uniqueness. See `test_REG_CR01_MaliciousVerifierRejected`, the episode-3 fork logs and `test_REG_CR04_RepeatedCommitmentRejected`. |
| CR-03, CR-05 | Open cutoff mismatch (off-chain mitigation) and sequential settlement blockage if a winner transfer reverts. See `test_POC_CR03_LateEntryFullRunCannotBeScored` and `test_POC_CR05_RevertingPayoutFreezesAllLaterWeeks`. |
| CR-06, CR-07, CR-08, CR-09 | Disclosures required for developer eligibility, bridged-token ownership/supply, Royal per-run advantage and the ABI's legacy sink-event field name. |
| CR-10 | Open. Audited RunArcade source begins `b345572c`; prepared bytecode and browser pins remain based on `10b30e7b`. Source, generated artifacts and client pins require regeneration and retest together. |

[Contract retest and fork logs](../contracts/report.md) · [Episode-2 contracts](../contracts/history/episode-2/report.md)

## Integrated system and score feasibility

| IDs | Disposition and named evidence |
| --- | --- |
| SR-01, SR-02, SR-03, SR-04 | Open. A23 reproduces collusion and late-score rejection. A06 accepts real-time bot-winning inputs. A04/A23 show withholding and cutoff starvation. A01 verifies client seed redaction while the custody operator retains seed foresight. |
| SR-05 | Partial. The assembled local EVM lifecycle executes the multi-service path, including SQLite, separate signer processes, replay and keeper, using the committed deployment bytecode. CR-10 applies to that fixture too. The pinned ForkIntegration transaction uses current Solidity. A current full live-network lifecycle and Sepolia rehearsal are missing. |
| SR-06 | Fixed sink disclosure under A23 and episode-3 fork evidence. |
| SR-07, SR-08 | Open. A07 shows timing absent from commitments. A09 shows local journal replacement can defeat sign-once discipline across journals. |
| SR-09, SR-10 | Open. A17/A18 cover provider agreement and canonical-view checks with joint-provider trust remaining. A15/A16/A23 cover fail-closed API behavior and the separate on-chain admission authority. |
| SR-11 | Open for deployment artifacts under CR-10. Episode-3 contract review now pins current sources, while generated outputs are still stale. |
| Score path F-01/F-02/F-03 and SR-01 through SR-04 | Open. The native experiment rejects changed distance, seed opening, seed block and inputs and computes a candidate with zero score signatures. It also reproduces identical commitments for differing timing, unavailable evidence and the 300-second hard-close limitation. On-chain validity, authenticated arrival timing, evidence availability and fair inclusion remain unresolved. |

[System retest and A01–A27](../system/report.md) · [Historical system review](../system/report-prior-5acf65c.md) · [Score-security experiment](../score-security/report.md)

The archived system review's R01, R02 and R03 aliases carry forward as
SR-01, SR-02 and SR-03 respectively.

## Canonical recovery

| IDs | Disposition and named evidence |
| --- | --- |
| CR-ADMISSION-USE, CR-PURCHASE-IDENTITY, CR-EXPOSURE-WINDOW | Fixed in the recovery component harness for re-mined admission use, immutable purchase history and crash/reorg exposure. The tests cover durable evidence and quarantine. |
| CR-SETTLEMENT-RETENTION, CR-OUTCOME-PROPAGATION, CR-DELIVERY-ORDER, CR-NON-GAME-OMISSION | Fixed in the component harness for orphaned settlement revocation, projection/relay rollback, ordered delivery and detection of missing skin/Royal receipts. |
| CR-PROVIDER-TRUST, CR-LEGACY-HISTORY | Open. Provider agreement leaves SR-09's joint-provider trust. Legacy missing proof/ACK history deliberately latches recovery and requires evidence-based operator reconciliation. |
| CR-ASSEMBLY | Open. `services/main/application.mjs:147` constructs the store without the live canonical retention guard. At line 160 the indexer is constructed with store/admission sinks only and the composition never attaches the projection/settlement recovery sinks. `services/indexer/index.mjs:540` requires each sink's revoke ACK. The component harness wires all sinks itself. A normal local lifecycle cannot establish recovery through the mounted composition. |
| CR-DEPLOYMENT-EVIDENCE | Open. Fresh pinned contract fork transactions are covered separately. The live service, validated RPC operators, current bytecode, capacity under recovery and finalized Sepolia receipts still require evidence. |

[Canonical recovery component evidence](../../canonical-recovery/evidence.json) · [Composition source](../../../services/main/application.mjs)

## Browser

| IDs | Disposition and named evidence |
| --- | --- |
| BR-01, BR-02, BR-03 | Fixed at the Chromium boundary. `keyboard-accessibility`, `practice-terminal-animation`, `practice-game-over-music` and `six-media-packs` cover native Sound activation, frozen simulation during effects and music routing. |
| BR-04, BR-05 | Open. The review's `chromium-landscape/practice` and this handoff's streamed Chromium probe record native `run.ogg` request cancellations. The fresh probe observed them in all three practice profiles. `mounted-purchase-runtime-input` and both mounted paid-touch cases again show zero input frames after purchase/start. |
| BR-06, BR-07, BR-08 | Fixed under mounted API projections, stale projection and disconnect/cancellation cases. |
| BR-09 | Fixed configured swap wiring under `full-configured-swap` with a policy fixture. Real wallet, eligibility, live route and current fork evidence remain open. |
| BR-10, BR-11 | Open. Root/manifest/main module returned 404. Firefox, WebKit, physical iOS/Android and human listening lack current executed evidence. |

[Browser retest and exact manifest](../browser/report.md) · [Episode-2 browser failures and skips](../browser/episode-2/report.md)

## Earlier component ID reconciliation

The namespaces below are independent of the contract IDs. The prior operations
ledger listed ranges without individual issue definitions. The following
dispositions carry forward named evidence and preserve uncertainty where the
original ID-to-title mapping could not be established.

| Earlier IDs | Current disposition |
| --- | --- |
| Backend F1 | Component repair verified in `game/check.mjs` and `backend/protocol/check.mjs` for full-width course generation and canonical hashing. SR-04 retains operator foresight. |
| Backend F4, F6, F7, F8, F9, F12, F15 | Admission component claims in [admission README](../../../backend/admission/README.md). Current admission and canonical-recovery checks cover finality, timing, durable nonces and quotes, bounded signatures, protected custody and verified approval/eligibility boundaries. Production operator evidence remains open. |
| Backend F5, F10, F11, F16 (and overlapping F6) | [Runtime audit](../../../backend/runtime/AUDIT.md) and `backend/runtime/check.mjs` cover expiring/rotated bearers, crash/generation fencing, proof-bound reconnects, witnessed ACKs, cutoff and seed redaction at the component boundary. Protected SQLite and independent production witness remain open. |
| Backend F2, F3, F13, F14 | No source-bound per-ID closure established. Current API, store, verifier and integration checks provide subsystem-level coverage. Retain these IDs as unresolved reconciliation. |
| Game/web F-04 | Store component's previous [board evidence](https://api.imd.fun/goals/582d0148-a191-42cb-ae23-f37e2fed15fe/board?batch=complete-e2) names session/role score reservation. `backend/store/check.mjs` and A08/A09 exercise persistent sign-once boundaries and the remaining operator storage trust. Verify the original mapping before closing the historic web ID. |
| Game/web F-01, F-02, F-03, F-05, F-06, F-07, F-08, F-09, F-10, F-11, F-12, F-13, F-14, F-15 | Original per-ID mapping unverified. Retain as unresolved reconciliation, with current browser BR-01–BR-11 and system A01–A27 as named evidence for observed behavior. |
| Game E-03, E-04, E-05, E-06 | Reconciled as the grouped replay boundary in [verification](../../verification.md). Canonical bounded replay/checkpoints and independent state rebuild covered by `game/check.mjs`, `backend/protocol/check.mjs` and score-security vectors. |
| Game/web E-02, E-07 | Individual legacy descriptions unverified. Engine/render and app/session tests plus retained native browser report address collision, animation, audio, mobile and gating by behavior. Keep per-ID closure open. |

The [previous goal's published write-up](https://github.com/Identity-md/research/blob/0ad9e635d2f42a3bb0f0efa4492e093ff8e2ce1e/jobs/e11da06c-d65f-41cc-9d25-ef3934ce5a75/files/artifacts/goal/writeup/report.md)
also uses the following original labels. Keep those namespaces explicit.

| IDs | Current reconciliation |
| --- | --- |
| Foundation F-1, F-2 | Renderer anchor and equipped row, animated obstacle bounds and geometry have component and Chromium `renderer-fixtures` coverage. Physical readability remains open. |
| Foundation F-3 | Metadata thresholds 0/400/1000 and final-world retention are covered by background/render checks and Chromium `six-media-packs`. |
| Foundation F-4 | ESM validation and vendored music tools, event cues and native Chromium playback are exercised. Landscape requests (BR-04), cross-engine fallback and human listening remain open. |
| Foundation F-5 | Media and branding rights remain open. See the [reuse ledger](../../operations/reuse.md). |
| Verifier M-1 / C8 | Partial. The score resolves its real entry and binds session/wallet/epoch/Royal/commitment/rules. Terms and policy evidence remains bound through admission and off-chain verification. The score does not independently prove that policy. |
| Verifier M-2, L-5 | Current contract F-00/F-09 and CR-01 cover caller-pinned verifier and separate role addresses. Operator independence and signer collusion remain open. |
| Verifier L-1, L-2 | Current F-08/F-13 cover replay prevention and on-chain weekly limits at the ledger boundary. |
| Verifier L-3 | Full-width seed repair at the rules boundary. Proposer or operator influence remains open under F-03/SR-04. |
| Verifier L-4 | Open immutable EOA rotation risk. Operator containment and new deployment require external custody procedures. |
| Verifier C10 | Partial. F-03 enforces the 129,600 m ceiling. F-01 still reproduces fabrication within that ceiling. |
| Verifier C1–C7, C9, C11–C14 | The historical write-up described source-level coverage. Current contract and system regressions are the source-bound evidence. Individual checklist definitions were unavailable for a new per-ID verdict. |

The [execution record](../../operations/execution.json) distinguishes checks in
this handoff from the reviewed historic runs. External security and legal
review, production capacity/recovery and independent operator evidence remain
release gates.
