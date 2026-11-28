# PEPE RUN contract review: RunVerifier + RunArcade

**Release verdict: FAIL. Paid play must stay disabled.** Machine-readable copy: `report.json`.
Validator: `node docs/audit/contracts/check.mjs`. It exits 0 when this review is current and its
evidence holds. That exit code says nothing about whether the contracts are releasable.

## Scope and what was audited

| item | value |
|---|---|
| checkout commit | `5acf65cc641bbc1f5951f361d6c7a6027a8990c9` (contracts last changed by targets `rules` a91ed93 and `ledger` cd2adce) |
| `src/RunVerifier.sol` sha256 | `39ca7f88291f27d2c8394248be158248c2b2b27cba5eea1b9d09fc7a92adcd7d` |
| `src/RunArcade.sol` sha256 | `10b30e7b5482f6ab11b0c8a9b6b947d2bf344361828bbc96da4a531cc449f688` |
| `src/arcade/IArcadeToken.sol` sha256 | `db9816ec090ebd26d154b4478e6d2489ca00882f88f286277b56f10b054f2c35` |
| compiler | solc 0.8.26, optimizer 200, cancun, no CBOR metadata (root `foundry.toml`, unchanged) |
| RunVerifier runtime keccak | `0x43b00f9610d6dc2759a6ea1c1c9ca53d1b362b54767ca88fe27bcdb6ae3dedb8` (3,273 B), equal to `deployments/manifest.json` |
| RunArcade runtime keccak (immutables zeroed) | `0xd8cef72df20292861a7d7109af619869021eb26d66fe2d9f0ee610f33644bb59` (11,230 B), equal to the manifest |
| RunArcade constructor | `(address verifier, address admissionAuthority, address scoreAuthority, address replayVerifier, address token)` |
| RunArcade state-changing ABI | `purchase`, `submitScore`, `settle`, `absorbDonations`; nothing else, nothing payable; 44 functions in total |
| RunVerifier | 17 functions, all view/pure, stateless |

`check.mjs` recomputes all of the above. If any production source file changes, it fails and reports that this review is stale.

## Reviewer independence and authorship conflict

I am the `contract-review` worker of this goal, an AI coding agent. I did not write either contract or the
landed tests; the `rules` and `ledger` targets wrote them. The PoC harness in `test/audit-contracts/ContractAudit.t.sol`
was written from scratch and imports nothing from `test/arcade`. **Conflict:** the authors and I are workers in the same
contributor network, probably the same model family, working for the same requester. This is not an independent
third-party or human audit, and paid release needs one.

## Runs (actual)

| command | outcome |
|---|---|
| `forge test --offline --match-path test/audit-contracts/ContractAudit.t.sol --match-contract '^ContractAuditPoC$'` | 22 passed, 0 failed, 0 skipped (fuzz 256 runs). A passing `test_POC_*` means the weakness **was reproduced**. |
| `IMD_FORK_RPC=https://eth.drpc.org forge test --match-contract '^ContractAuditForkTest$' -vvv` | 1 passed at mainnet block 26,511,406 → `evidence/fork-audit-run.txt` |
| `IMD_FORK_RPC=https://eth.drpc.org forge test --match-contract '^RunArcadeForkTest$' -vv` (landed) | **FAILED `InvalidRoles()`** → `evidence/fork-landed-test-run.txt` (see CR-02) |
| `node test/arcade/check.mjs` (landed) | offline 34 passed; `FORK: NOT RUN` |
| `forge test --offline --match-contract '^ContractAuditForkTest$'` | fails `ForkRpcRequired()` by design. A fork that did not run never counts as a skip or a pass. |

**Fork evidence** (`evidence/chain-reads.txt`, `cast` against chain 1):
- Block 26,511,406 has hash `0x93631a0b…aed7f7b9` and timestamp 1795841003.
- IMD `0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7` has codehash `0x79a1ae14…66fec3bf` and owner `0x047F606f…54B7`.
- Funding came from holder `0x4e0fA57B…1ADbc`, which held 34.5 IMD and was impersonated.

Results on real IMD:
- **Purchases:** a skin, Royal and two entries, 17 IMD in total. The ledger received 8.5 IMD, the sink balance went from 875.583082017371132001 to 879.833082017371132001 IMD (+4.25), and the developer received 4.25 IMD. `totalSupply` stayed at 4,215,874,631.149 IMD through the purchases and through settlement.
- **Collusion:** the two score keys signed a fabricated 129,600 m score, and `settle()` paid the full 8.5 IMD pot to it.

This is a fork simulation of a ledger deployed locally on the fork. It is not a mainnet or Sepolia deployment and does not show mainnet safety. The RPC
was a public archive endpoint, not an approved production RPC.

## Findings

The original F-00..F-15 descriptions are not in this repository, in its trunk 6b08ee0, or in the previous goal's
repository (6083f1b). Only F-00, F-01, F-04, F-05/06/07/11, F-09 and F-12/F-15 are named in `docs/arcade.md`. For the
other IDs I reconstructed the labels from the topics this review was asked to cover, and `report.json` marks them `origin: "label reconstructed"`.
I re-ran every one of them against the current code.

| ID | severity | status | summary | tests |
|---|---|---|---|---|
| F-00 | high | fixed | three distinct, code-free, non-SINK/DEV signers; fixed signature order | `test_REG_F00_F09_RoleSeparation` |
| **F-01** | **high** | **open** | the two score keys can jointly crown any entry, even one that never played, at up to 129,600 m and take the full pot; at the ceiling, a lower-ID colluder wins ties. Reproduced offline **and on real IMD** | `test_POC_F01_CollusionArbitraryWinner`, `test_POC_F01_CeilingTieGoesToEarlierColluder`, `testFork_POC_RealIMD_PurchasesCollusionSettlement` |
| **F-02** | **high** | **open** | signature withholding: **either** signer alone can veto any score, so a lower score wins or the pot rolls over every week; signatures delivered late are worthless | `test_POC_F02_WithholdingBestScoreLowerWins`, `test_POC_F02_WithholdAllForcesRollover`, `test_POC_F02_LateDeliveredSignaturesRejected` |
| F-03 | medium | partially-fixed | rules hash, seed commitment, wallet, epoch, Royal flag and the ceiling are enforced; the seed opening, entryBlock+2 blockhash and replay are not checked on-chain (root of F-01) | `test_REG_F03_SeedRulesAndBounds` |
| F-04 | high | fixed | EIP-712 domain binds chain ID and the calling ledger; malleated or invalid-v signatures rejected | `test_REG_F04_DomainSeparation`, `test_REG_F04_Malleability` |
| F-05 | high | fixed | prices 1/5/10 IMD; split 50/25/25 to pot, `0x…dEaD` and `0x83027AD9d0D5374335086c539dADD1db983441B0` | `test_REG_F05_F07_F11_EconomicsAndSink`, fork |
| F-06 | high | fixed | `transfer` to the sink, never `burn()`. Circulating supply goes down; **totalSupply stays the same** (fork evidence) | same |
| F-07 | medium | fixed | exact balance deltas and an unchanged totalSupply on every transfer; IMD address pinned on chain 1 | `test_REG_F05_F07_F11_EconomicsAndSink` |
| F-08 | high | fixed | nonces consumed for every action type, one score per entry, `msg.sender == wallet` | `test_REG_F08_SingleUse` |
| F-09 | high | fixed | immutable SCORE_AUTHORITY, distinct from the admission key. **The split does not resolve F-01 or F-02** | `test_REG_F00_F09_RoleSeparation` |
| F-10 | medium | fixed | Royal is weekly, does not stack, is snapshotted per entry, closes at 19:30 UTC and expires Sunday 20:00 UTC | `test_REG_F10_RoyalPersistenceAndExpiry` |
| F-11 | medium | fixed | payer, ledger, sink and DEV deltas checked; any short or false transfer reverts the whole purchase | `test_REG_F05_F07_F11_EconomicsAndSink` |
| F-12 | high | fixed | liabilities are conserved through rollover and settlement; the balance always covers them (fuzzed) | `test_REG_F12_F15_LiabilitiesAndReentrancy`, `testFuzz_REG_Conservation` |
| F-13 | medium | fixed | week is Sunday 20:00 to Sunday 20:00 UTC; entries close 19:30; score while t < end, settle when t ≥ end; tie to lower entry ID; rollover across several weeks | `test_REG_F13_CutoffsTiesRollover` |
| F-14 | high | fixed | permissionless O(1) settle pays the winner, never the caller; no admin, withdraw or grant selectors; no DELEGATECALL/CALLCODE/CREATE/SELFDESTRUCT opcodes | `test_REG_F14_PermissionlessSettlement`, `test_REG_F14_NoAdminSurface` |
| F-15 | medium | fixed | donations become liabilities only through the permissionless `absorbDonations`; token re-entry is blocked | `test_REG_F12_F15_LiabilitiesAndReentrancy` |
| **CR-01** | **medium** | open (mitigated off-chain) | RunArcade accepts **any** verifier contract, so a permissive one is a backdoor that accepts unsigned scores. Only the wallet and `deploy.mjs verify-onchain` code-hash checks catch it | `test_POC_CR01_UnpinnedVerifierAcceptsUnsignedScores` |
| CR-02 | low | open | the landed `RunArcadeForkTest` keys 0xA11CE, 0xB0B and 0xA1 are EIP-7702-delegated on mainnet, so it can never pass (`InvalidRoles`) | fork evidence |
| CR-03 | low | open (mitigated off-chain) | entries close 30 min before week end, but a run can last 2 h; only the admission service's `MIN_PLAY_WINDOW_S` stops unscoreable entries | `test_POC_CR03_LateEntryFullRunCannotBeScored` |
| CR-04 | low | open | seed commitments may be reused, giving a known course | `test_POC_CR04_SeedCommitmentReuseAccepted` |
| CR-05 | low | open | a reverting winner payout freezes that week and all later weeks; not reachable with today's IMD source (no blacklist or pause) | `test_POC_CR05_RevertingPayoutFreezesAllLaterWeeks` |
| CR-06 | info | disclosure | the DEV wallet may play and win | `test_POC_CR06_DeveloperMayWin` |
| CR-07 | info | disclosure | IMD is an ownable LayerZero OFT; supply can change outside RunArcade | fork |
| CR-08 | info | disclosure | Royal gives one revive per run for every run in the Royal week; requester to confirm intent | `test_REG_F10_RoyalPersistenceAndExpiry` |
| CR-09 | info | disclosure | `Distributed.burned` means the amount sent to the sink | `test_REG_F05_F07_F11_EconomicsAndSink` |

### Actionable remediation (for the ledger and rules owners; this review changes no production source)

1. **F-01 and F-02 (blocking).** Add a signer-independent path that has no admin veto. One option: the player or anyone submits the
   committed replay, there is a public challenge window before `settle()`, and a fraud proof re-executes the replay against the revealed seed.
   The other option is k-of-n bonded, disclosed, independent signers, where no single signer can veto and replays are published under `replayHash`.
   A score ceiling or a role split is not a fix.
2. **CR-01.** Pin `VERIFIER.codehash`, or have RunArcade deploy its own RunVerifier.
3. **CR-03 and CR-04.** Enforce the play window and unique commitments on-chain, or test the admission rules end to end.
4. **CR-02.** Replace the fork-test keys with code-free, label-derived keys and assert `code.length == 0`.

## Missing inputs (exact)

- Production EOAs and independent operators for ADMISSION_AUTHORITY, SCORE_AUTHORITY and REPLAY_VERIFIER, with custody evidence. No stand-in values were used.
- A decision on how to remediate F-01 and F-02. This needs a contract change.
- A Sepolia deployment with a test ERC-20, and its receipts.
- An approved archive RPC for repeatable fork evidence.
- An independent third-party security audit.
- Legal eligibility, terms, jurisdiction and IP approvals.

## Untested areas

- Live mainnet or Sepolia deployments, and code hashes with immutables filled in.
- Correctness of the off-chain replay verifier (the contract trusts it).
- MEV, censorship and proposer withholding near the 19:30 and 20:00 UTC boundaries.
- Gas cost of catching up settlement after long dormancy.
- Formal verification. Fuzzing was limited to 256 runs.
- Sepolia tokens other than the honest test double and the landed fault modes.

## Reproduce

```sh
node docs/audit/contracts/check.mjs
forge test --offline --match-path test/audit-contracts/ContractAudit.t.sol --match-contract '^ContractAuditPoC$' -vv
IMD_FORK_RPC=<archive RPC serving block 26511406> forge test --match-contract '^ContractAuditForkTest$' -vvv
```
