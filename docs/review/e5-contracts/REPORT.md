# PEPE RUN E5 contract review (RunArcade + RunVerifier)

Generated from [report.json](report.json) by `test/review-e5-contracts/gen.mjs`. Starting commit `525be288b51387f8b77cc57c456c8cc4447e1cd0`.

## Gates

- **gates.contracts: hold** — F-01 High open; F-02 High open; F-03 Medium open; CR-03 Medium open; SYS-D1 High unverified; PE-01 Medium open; lane slither unavailable
- **gates.launch: hold** — gates.contracts hold; approval external-security-audit absent; approval infrastructure-approval absent; approval legal-approval absent
- Paid admission: **closed**.

> This review was written by an IdentityMD contributor worker (an AI agent) in the same goal job that produced the contracts and earlier audits; it is not independent of the builder organisation. Contributor review is evidence for the requester, never an external audit, security sign-off or legal approval. Report validity (check.mjs exit 0) is not launch approval.

## Binding

Compiler 0.8.26+commit.8a97fa7a (soljson-v0.8.26+commit.8a97fa7a.js (sha256 db85e539…11cd6) via solcjs-shim), forge Version: 1.9.0; optimizer true runs 200, evm cancun, bytecode_hash none, cbor_metadata false.

| Contract | fresh creation keccak | fresh runtime keccak | runtime bytes | = committed | = manifest |
| --- | --- | --- | --- | --- | --- |
| RunVerifier | `0x34c2af0e720c32ea1d2a801f0747fa435f123b610a67d6dcc10330553226e57f` | `0x43b00f9610d6dc2759a6ea1c1c9ca53d1b362b54767ca88fe27bcdb6ae3dedb8` | 3273 | true | true |
| RunArcade | `0xdc92e1f05253c9c85ab93eb4c86f5b17377630ef6802aaeca636fab44f88ee3b` | `0x5b62f65cf34808eaae0fc905e799fac87dad106b9edca7a8c13a3f76757791e7` | 13893 | true | true |

Source and evidence SHA-256 hashes are listed in report.json (`hashes`, `evidenceHashes`).

## Lanes

| Lane | required | status |
| --- | --- | --- |
| fresh-build | true | pass |
| review-suite | true | pass |
| abi-surface | true | pass |
| forge-lint | true | pass |
| slither | true | unavailable — slither (Python) is not installed on this host and no Python runtime exists; SYS-D1 stays unverified. |
| fork-replay | false | not-rerun — Real-IMD fork evidence reviewed from docs/review/e5-mainnet (hash-bound), not re-executed here. |
| live-read | false | pass |

Review suite: 21 pass, 0 fail, 0 skip of 21 (fixture).

## Properties

- **economics** (pass): Prices 1/5/10 IMD; every purchase atomically splits 50% pot, 25% SINK, 25% DEV with unchanged supply, or reverts with all state restored. Tests: `test_ECON_ExactPricesAndSplit`, `test_ECON_AtomicRevertOnBadTokenBehaviour`.
- **authority** (pass): Owner powers are configureRoles once and purchase pause; no withdrawal, price, fee, recipient, winner or grant function exists. Tests: `test_AUTH_OwnerPowersAreOnlyRolesOnceAndPause`, `test_AUTH_RoleValidation`, `test_AUTH_AdmissionBindings`, `test_VER_ScoreNeedsBothDistinctRolesAndFreshExpiry`.
- **pause** (pass): Pause blocks every purchase action and nothing else. Tests: `test_PAUSE_PurchaseOnlyNeverBlocksPayouts`.
- **reentrancy** (pass): Token callbacks cannot re-enter any entry point; _deliverExact is self-only. Tests: `test_REENT_TokenCallbacksCannotReenter`.
- **conservation** (pass): liabilities == unsettled pots + unpaid == balance - unabsorbed donations after every action; payouts exact, failures become fully backed debt. Tests: `test_CONS_ExactPayoutAndDebt`, `testFuzz_CONS_RandomSequence`.
- **ties** (pass): Strictly higher distance wins; equal distance goes to the earliest entry; one score per entry; 129,600 m ceiling. Tests: `test_TIES_HigherWinsEqualGoesToEarliestEntry`, `test_TIES_ScoreCeiling`.
- **rollover** (pass): Weeks settle oldest-first, permissionlessly; no-winner pots roll into the next week. Tests: `test_ROLLOVER_NoWinnerChainsForward`, `test_POC_F02_WithholdAllForcesRollover`.
- **sunday-timing** (pass): Weeks close Sunday 20:00 UTC; entries/Royal close 19:30; scores accepted until close; settlement from close. Tests: `testFuzz_TIME_Sunday2000UtcBoundaries`, `test_TIME_CutoffScoreAndSettleEdges`.
- **skins-royal** (pass): 20 permanent wallet-bound skins; Royal non-stacking, expires weekly, snapshotted per entry. Tests: `test_ROYAL_WeeklyNonStackingAndSkinsPersist`.

## Signer-independent ranking path

**Exists: false.** No complete signer-independent ranking path exists in the deployed pair. The only writer of Week.bestEntryId is submitScore, which calls RunVerifier.verifyScore requiring ECDSA signatures from both SCORE_AUTHORITY and REPLAY_VERIFIER; RunArcade imports only RunVerifier and IArcadeToken, and the replay engines (src/replay/*) are experimental, outside deployOrder and unreferenced by the pair.

## Findings

### F-01 — Two score keys alone decide the winner (verifier collusion)

- Severity: **High**; status: **open**
- Location: `src/RunArcade.sol:351`, `src/RunVerifier.sol:81`
- Reproduction: `test_POC_F01_ColludingScoreKeysCrownFabricatedWinner`
- An entry that never played receives MAX_SCORE_METERS with a zero replay hash, outranks an honest 4000 m score and is paid the whole pot. No replay, seed opening or input is checked on-chain.
- Closure evidence: None. Requires an on-chain validity or challenge path (blocked per e5-protocol) or accepted, disclosed trust in independently custodied keys plus external approval.

### F-02 — Score withholding / censorship: no signer-independent ranking path

- Severity: **High**; status: **open**
- Location: `src/RunArcade.sol:336`
- Reproduction: `test_POC_F02_WithheldBestScoreHasNoIndependentPath`, `test_POC_F02_WithholdAllForcesRollover`
- If either signer withholds the best score, the player has no on-chain substitute (self-signed, duplicated or empty signatures revert) and a lower score wins; withholding every score forces rollover.
- Closure evidence: None. See rankingPath.

### F-03 — Seed opening never checked on-chain; known secrets can be re-salted

- Severity: **Medium**; status: **open**
- Location: `src/RunArcade.sol:284`, `src/RunVerifier.sol:106`
- Reproduction: `test_POC_F03_SeedOpeningNeverChecked`
- The ledger stores an opaque commitment and never receives the secret or seed block hash. One secret re-committed under a new nonce yields a fresh commitment that the uniqueness check accepts, so the secret holder can reuse or pre-share a known course (bot advantage). Fixed in part: commitment uniqueness, rules hash and 129,600 m ceiling are enforced (test_AUTH_AdmissionBindings, test_TIES_ScoreCeiling).
- Closure evidence: Partial only; opening remains off-chain.

### CR-03 — Entry cutoff shorter than a full physics/2 run

- Severity: **Medium**; status: **open**
- Location: `src/RunArcade.sol:26`
- Reproduction: `test_POC_CR03_LateEntryFullRunCannotBeScored`
- Paid entries close 1,800 s before the Sunday 20:00 UTC close, but a full run lasts 432,000 / 60 = 7,200 s; a late paid entry cannot have a full-length run scored (ScoreAfterClose). Off-chain mitigation (refusing late admissions) is not enforced on-chain.
- Closure evidence: None on-chain. e5-protocol estimates a 8,784 s cutoff; changing it is a product decision.

### SYS-D1 — Slither High reentrancy-balance (earlier system review)

- Severity: **High**; status: **unverified**
- Location: `src/RunArcade.sol:442`
- Reproduction: `slither . --exclude-informational --exclude-optimization --exclude-low --exclude-medium (unavailable here)`
- The exact-delta checks now live in _transferExact (snapshot, external call, compare) under nonReentrant. Manual review and test_REENT_TokenCallbacksCannotReenter find no exploitable reentrancy, but the Slither lane that defined SYS-D1 could not run here, so whether the detector still fires is unknown.
- Closure evidence: Not closed: needs a Slither run with 0 High results on these exact source hashes.

### CR-E5-01 — Roles are permanent; no signer rotation or revocation

- Severity: **Low**; status: **acknowledged**
- Location: `src/RunArcade.sol:191`
- Reproduction: `test_AUTH_OwnerPowersAreOnlyRolesOnceAndPause`
- Owner-once roles satisfy "owner cannot change winners", but a compromised score key pair can never be replaced; pause stops purchases only, so the current and future pots remain exposed to F-01. Redeployment is the only remedy.
- Closure evidence: Design trade-off required by the brief; disclose.

### PE-01 — Survivors of a full run tie at the same distance (from e5-protocol)

- Severity: **Medium**; status: **open**
- Location: `src/RunArcade.sol:357`
- Reproduction: `test_TIES_HigherWinsEqualGoesToEarliestEntry`, `docs/review/e5-protocol/report.json`
- Contract tie rule confirmed: equal distance goes to the earliest entry ID. Per e5-protocol, every 432,000-tick survivor scores 129,119 m, so ranking among survivors reduces to purchase order.
- Closure evidence: Owned by the protocol/product decision; contract behaviour is as documented.

### CR-E5-02 — forge lint diagnostics

- Severity: **Informational**; status: **closed**
- Location: `src/RunArcade.sol:368`
- Reproduction: `forge lint --json src/RunArcade.sol src/RunVerifier.sol`
- 17 warnings, none High; all triaged in staticAnalysis.triage.
- Closure evidence: Triage with linked tests; no source change needed.

## Evidence reviewed

- **protocolEnvelope** (fixture): Fixture-only (no fork/live). A genesis-anchored physics/2 replay is shown feasible in code size but costs ~1.68B gas over 1688 txs, needs a seed custodian and a 8784 s cutoff; it is not part of the deployed pair. It does not provide a usable signer-independent ranking path.
- **imdFork** (fork): Real-IMD fork exercises accounting, payout and pause on a local fork at the pinned block. Its own report states independent score verification was outside it, so it is not ranking evidence.
- **executionHarness** (fixture): {"path":"docs/review/e5-checks/report.json","class":"fixture","status":"blocked","counts":{"total":12,"pass":10,"fail":2,"unperformed":0}}
- **liveRead**: {"status":"pass","chainId":1,"source":"https://ethereum-rpc.publicnode.com (read-only JSON-RPC)","pinnedBlock":26517200,"blockHashMatches":true,"timestampMatches":true,"imdRuntimeKeccakAtPin":"0x79a1ae149d27d4aae006d4dd75cb834222c9623799bbf34359428aaf66fec3bf","imdRuntimeMatchesForkReport":true,"decimals":18,"headBlock":26517547,"imdRuntimeUnchangedAtHead":true}

## Evidence classes

- fixture: ContractReview.t.sol on a local EVM with a fault-injecting mock IMD (this target); forge lint; e5-protocol and e5-checks reports.
- fork: docs/review/e5-mainnet real-IMD fork at the pinned block (reviewed, hash-bound, not re-executed).
- live: Read-only re-read of the pinned block and IMD runtime (liveRead). No transaction.

## Reproduce

```sh
node docs/review/e5-contracts/check.mjs            # offline: hashes, evidence, consistency
node test/review-e5-contracts/gen.mjs [--shim] [--live] # needs forge; regenerates the report
```

Preserved: physics/2 rules hash, original media, 20 cosmetic skins, non-stacking weekly Royal, 1/5/10 IMD prices, immutable 50/25/25 split and existing SINK/DEV recipients are unchanged; no deployment, asset or provisioning.
