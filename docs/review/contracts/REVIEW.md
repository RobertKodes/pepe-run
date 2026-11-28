# Independent review: src/RunArcade.sol, src/RunVerifier.sol

Commit: c9a2083452dada411fa476537af6f965c7bcf424. Verdict: **hold**. F-01 and F-02 are open. Each is high severity and can misdirect or stall the weekly pot.

## Commands
- `forge build --sizes`: passed. Lint warnings appear only in tests.
- `forge test`: 104 passed, 0 failed, in 7 suites.
- `forge fmt --check`: exit 0.
- Slither: not run, because it is not installed on this machine.

## What was checked
- **50/25/25 split.** `_collect` makes all three transfers in the purchase transaction and checks the balances after each one, including the totalSupply invariant. The developer or the sink can buy without breaking those checks. Prices are pure constants of 1, 5 and 10 IMD. SINK and DEV are constants. No input breaks the split.
- **Owner limits.** The owner has two functions. `configureRoles` runs once. It requires 3 distinct EOAs, none of them SINK or DEV, plus the verifier codehash pin and 18 decimals. `setPurchasesPaused` is read only by `purchase`. The owner has no power over price, fee, recipient, winner, entitlement or pot. No payout path reads the pause.
- **Constructor.** It makes no external call and reads no code.
- **Settlement.** It is O(1), sequential and permissionless. A tie goes to the lower entry id, in `submitScore`. An empty week rolls into epoch+1. A failed or short payout goes to `unpaid` and the queue still advances. `claim` is permissionless and pays only the winner.
- **Reentrancy.** Every state-changing external function uses `nonReentrant`.
- **Signature replay.** The EIP-712 domain binds chainid and the calling ledger. Signatures must be low-s, with v of 27 or 28. Admissions are single-use through `nonceUsed` and `seedCommitmentUsed`. Scores are single-use through `scored`, with an expiry.

## Status of earlier findings
| ID | Status at this commit | Test |
|---|---|---|
| F-01 | open (high) | test_POC_F01_CollusionArbitraryWinner, test_POC_F01_CeilingTieGoesToEarlierColluder |
| F-02 | open (high) | test_POC_F02_WithholdingBestScoreLowerWins, test_POC_F02_WithholdAllForcesRollover, test_POC_F02_LateDeliveredSignaturesRejected |
| F-03 | partially fixed, still open | test_POC_F03_SeedOpeningNeverCheckedOnChain, test_POC_F03_ResaltedKnownSeedAccepted, test_REG_F03_SeedRulesAndBounds |
| CR-03 | open (low, mitigated off-chain) | test_POC_CR03_LateEntryFullRunCannotBeScored |
| CR-05 | **fixed**: payouts are deferred and claimable. The test name still says "Freezes", but the test now asserts the fix. | test_POC_CR05_RevertingPayoutFreezesAllLaterWeeks |

The concrete failing inputs are in findings.json. I found no new finding beyond the IDs above.

## Still open
F-01 and F-02 need a score path that does not depend on trusting both keys or on their being available. Examples are on-chain replay checks or a challenge window. Until that exists, paid play stays on hold.
