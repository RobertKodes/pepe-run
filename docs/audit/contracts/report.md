# PEPE RUN contract re-review, episode 3 (repair-e3 / contracts-retest)

**Release verdict: FAIL. Paid play stays closed.** `node docs/audit/contracts/check.mjs` exiting 0 means only that
this review's evidence is current and consistent. It is not release approval and not an independent audit.

The episode-2 review is kept verbatim and unedited as historical evidence in
[`history/episode-2/`](history/episode-2/) (report, check, PoC suite), together with its evidence files in `evidence/`.
None of it is current.

## Scope and source binding

| File | sha256 (current, re-checked by check.mjs) |
| --- | --- |
| `src/RunVerifier.sol` | `39ca7f88291f27d2c8394248be158248c2b2b27cba5eea1b9d09fc7a92adcd7d` |
| `src/RunArcade.sol` | `b345572c61ed69b836b34f6eb0a19fa4f2fe84490c6136f81bb0fb45bd3288b3` |
| `src/arcade/IArcadeToken.sol` | `db9816ec090ebd26d154b4478e6d2489ca00882f88f286277b56f10b054f2c35` |

Base commit `4afe05a3`. Compiled with solc 0.8.26, optimizer 200 and cancun, without CBOR (foundry.toml unchanged), using forge 1.8.3.

| Contract | runtime keccak256 | creation keccak256 | functions | state-changing |
| --- | --- | --- | --- | --- |
| RunVerifier | `0x43b00f9610d6…` | `0x34c2af0e720c…` | 17 | none |
| RunArcade | `0x53becb91ebe0…` | `0xddc57bfa301b…` | 45 | `purchase`, `submitScore`, `settle`, `absorbDonations` |

Neither runtime contains CREATE, CREATE2, CALLCODE, DELEGATECALL or SELFDESTRUCT. No function is payable. There is no owner, admin,
withdraw, price, winner, grant, pause or upgrade selector.

## Prepared deployment artifacts: STALE (CR-10)

`deployments/manifest.json`, `deployments/compiled/RunArcade.json` and `web/js/chain/pinned.mjs` still pin the
episode-2 RunArcade: source `10b30e7b…`, runtime `0xd8cef72d…`. That version has no verifier pin and no commitment
uniqueness. `node script/build.mjs --check` exits 1, and all four outputs are STALE
([evidence/episode-3/bytecode-verification.txt](evidence/episode-3/bytecode-verification.txt)). RunVerifier's
bytecode hashes still match. The check rejects stale hashes, and once the artifacts are rebuilt it will demand a re-review.

## Authorship and conflict statement

This is **not an independent audit**. The reviewer is an AI worker of the same contributor network and probably the same model family as the
contract authors (contract-boundary and earlier rules/ledger targets), paid by the same requester. It did not write
`src/*.sol`, `test/arcade` or the score-security experiment. It does maintain the audit harness `test/audit-contracts`,
which earlier workers in this review role wrote and this run extended, so it is reviewing its own harness. That harness had a real defect (F-00 below).
**An external third-party security audit is still required before paid release.**

## Review of the score-security-path experiment

[`docs/audit/score-security`](../score-security/report.json) runs the v2 replay and witness code natively, off-chain. It shows that a
validity check *could* reject altered distance, seed openings, seed blocks and inputs, and *could* accept a run with no signatures.
It changes no contract. `RunArcade.submitScore` still needs both signatures and checks no replay and no seed opening.
Its own report lists no fixed findings and says that the consensus proof and contract binding are open. It also says that missing evidence or
inclusion still blocks scoring, so withholding remains possible. **It does not close F-01, F-02 or F-03.** Neither does the role separation or the
CR-01 verifier pin: the genuine pinned verifier still accepts any score that both keys sign.

## Findings

PoC tests (`test_POC_*`) pass when a weakness is **reproduced**. Regression tests (`test_REG_*`, `invariant_*`) pass when a fix
**holds**. The exploit PoCs for CR-01 and CR-04 no longer reproduce, so they were turned into negative regressions. Their original
bodies are kept in `history/episode-2/ContractAudit.t.sol.txt`.

| ID | Severity | Episode 3 status (episode 2) | Evidence |
| --- | --- | --- | --- |
| **F-01** | **high** | **open** (open) | Two score keys crown a fabricated 129,600 m entry, and `settle()` pays it the whole pot. Reproduced offline and on the real-IMD fork. `test_POC_F01_CollusionArbitraryWinner`, `test_POC_F01_CeilingTieGoesToEarlierColluder`, fork |
| **F-02** | **high** | **open** (open) | Withholding or delaying either signature removes the best run or forces rollover. `test_POC_F02_*` (3) |
| **F-03** | **medium** | **partially fixed** (partially fixed) | Bindings and the ceiling hold. **The seed opening is never checked on-chain**: a score with a zero replay hash is accepted. One known secret can be re-salted into unlimited distinct commitments. `test_REG_F03_SeedRulesAndBounds`, `test_POC_F03_SeedOpeningNeverCheckedOnChain`, `test_POC_F03_ResaltedKnownSeedAccepted` |
| F-00 | high | fixed (fixed) | Role separation holds. **Harness defect repaired:** in episode 2, the score half of `test_REG_F00_F09_RoleSeparation` never ran, because the inline `scoreDigest` call was consumed by `expectRevert` and the run reported 16,169 gas. It now runs, and it also proves that the correct key pair is accepted |
| F-04 | high | fixed | `test_REG_F04_DomainSeparation`, `test_REG_F04_Malleability` |
| F-05, F-06 | high | fixed | 25% goes to `0x…dEaD` by direct transfer: **circulating supply goes down, totalSupply is unchanged**. On the fork, 17 IMD of purchases sent +4.25 to the sink and +4.25 to the developer, with totalSupply 4,215,874,631.149 IMD throughout |
| F-07, F-11 | medium | fixed | Prices are exactly 1/5/10 IMD with a 50/25/25 split. `test_REG_F05_F07_F11_EconomicsAndSink`, `invariant_SplitExact` |
| F-08, F-09 | high | fixed | Single-use nonces and scores. Distinct roles, and code-carrying signers are refused |
| F-10 | medium | fixed | Royal lasts for its purchase week only, gives one extra life per run, expires Sunday 20:00 UTC and is snapshotted per entry |
| F-12, F-15 | high/medium | fixed | Liabilities are backed, donations are absorbed only via `absorbDonations`, and re-entry is blocked. Fuzz plus `invariant_BackedAndConserved` |
| F-13 | medium | fixed | Week runs Sunday 20:00 to Sunday 20:00 UTC, entries close 19:30, ties go to the lower entry ID, and rollover spans multiple weeks |
| F-14 | high | fixed | Settlement is permissionless and pays the winner, never the caller. No admin surface (invariant: no value reaches a non-player) |
| CR-01 | medium | **fixed** (open, mitigated off-chain) | A permissive verifier, an extended lookalike, etched code and a code-less address are all rejected with `VerifierIdentity`. A genuine copy is accepted, and the rejection also holds on the fork. `test_REG_CR01_MaliciousVerifierRejected` |
| CR-02 | low | **fixed** (open) | The landed fork test now uses label keys asserted code-free, and it **passed** on the fork. addr(0xA11CE), addr(0xB0B) and addr(0xA1) still carry `0xef0100…` EIP-7702 code at block 26511406 |
| CR-03 | low | open, mitigated off-chain | `test_POC_CR03_LateEntryFullRunCannotBeScored` |
| CR-04 | low | **fixed** (open) | A repeated commitment is rejected for any wallet in any later week, atomically. `test_REG_CR04_RepeatedCommitmentRejected`. The secrecy residual is tracked under F-03 |
| CR-05 | low | open | A reverting payout freezes all later weeks (today's IMD is not able to do this). `test_POC_CR05_RevertingPayoutFreezesAllLaterWeeks` |
| CR-06 | info | disclosure | The developer wallet may play and win |
| CR-07 | info | disclosure | IMD is an ownable OFT (owner `0x047F606f…` at the fork block), and its supply can change outside RunArcade |
| CR-08 | info | disclosure | Royal gives one revive per run for every run in the Royal week |
| CR-09 | info | disclosure | `Distributed.burned` means the amount sent to the sink, not a supply burn |
| **CR-10** | **medium** | **open** (new) | The prepared deployment artifacts and wallet pins are stale (see above). Checked by `check:prepared-bytecode` |

Blocking for release: F-01, F-02, F-03 and CR-10, plus every missing input below.

## Real-IMD fork evidence

Chain 1, block 26511406, hash `0x93631a0b503fc9593bc0dc9c9b3482a4f2feada79e9e305bc914e661aed7f7b9`, parent
`0xd32edf7a…`. IMD `0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7` has 22,990 bytes of code with codehash
`0x79a1ae149d27d4aae006d4dd75cb834222c9623799bbf34359428aaf66fec3bf`. The reads came from the public endpoint `https://eth.drpc.org`,
which is not an approved production RPC. See [chain-reads](evidence/episode-3/chain-reads.txt),
[audit fork run](evidence/episode-3/fork-audit-run.txt) and [landed fork run](evidence/episode-3/fork-landed-test-run.txt).
This is a fork simulation of a locally deployed ledger, not a deployment. When `check.mjs` runs without `IMD_FORK_RPC`, it reports
the fork as **NOT RUN** and validates the recorded, hash-pinned logs instead.

## Remediation (for the ledger and rules owners; this review changes no production source)

1. **F-01, F-02 and F-03:** add a signer-independent score path that has no veto. Two options: (a) anyone submits the committed replay and the seed opening,
   followed by a public challenge window with an on-chain or fraud-proof re-execution; or (b) k-of-n bonded, disclosed, independent signers
   with published replays, combined with an on-chain seed opening checked against the commitment and a future block hash.
2. **CR-10:** run `node script/build.mjs`, regenerate the `web/js/chain/pinned.mjs` pins, then re-run this check, which will require a re-review.
3. **CR-03 and CR-05:** enforce the play window on-chain, or test admission end to end. Consider a pull-payment fallback for a reverting payout.

## Missing inputs

- Production operators and EOAs for ADMISSION_AUTHORITY, SCORE_AUTHORITY and REPLAY_VERIFIER, with custody evidence. None were substituted.
- A requester decision and a contract change for F-01, F-02 and F-03.
- Rebuilt deployment artifacts and pins (CR-10).
- A Sepolia ERC-20 designated by the requester, a Sepolia deployment and its receipts.
- An approved archive RPC.
- An external security audit.
- Legal eligibility, terms, jurisdiction and IP approvals.

## Untested

- Live or Sepolia deployments with immutables filled in.
- Correctness of the off-chain verifier and witness.
- MEV, censorship and proposer withholding at 19:30 and 20:00 UTC.
- Gas for catching up on dormant settlement.
- Formal verification. Coverage is limited to 256 fuzz runs and 48×40 invariant calls.
- IMD owner actions during a live week.
- Non-IMD Sepolia tokens.

## Reproduce

```sh
node docs/audit/contracts/check.mjs                 # evidence validity; prints RELEASE VERDICT separately
IMD_FORK_RPC=<archive RPC serving block 26511406> node docs/audit/contracts/check.mjs   # also re-runs the fork
```

`check.mjs` runs forge in an isolated temporary copy outside the repository (`foundry.toml`, `src/`,
`test/audit-contracts/`, `test/arcade/`), so test files other targets add elsewhere under `test/` cannot break the
compile, and no `cache/`, `out/` or compiler download is ever written inside the repository. `foundry.toml` pins
solc 0.8.26 with `offline = true`; on a machine without that compiler cached the first build fails, and the check
retries once with `FOUNDRY_OFFLINE=false` so forge installs it into its own compiler cache. A previous run of this
check on another machine failed with every PoC/regression test reported as "did not pass": that is the signature
of the whole compile failing, which this change addresses (reproduced with an empty compiler cache: the retry
installs solc and all suites pass). Verified with forge 1.8.3 and 1.9.0; the offline suites also pass with fuzz
seeds 1, 7, 99 and 12345 at 1,000 runs.
