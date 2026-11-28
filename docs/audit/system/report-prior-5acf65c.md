# PEPE RUN integrated system audit

**Verdict: NOT_ELIGIBLE_FOR_PAID_PLAY.** Independent of check.mjs exit status. Paid play must stay disabled: legal, rights, infrastructure, signer-operator and Sepolia evidence are absent.

Base commit 5acf65cc641bbc1f5951f361d6c7a6027a8990c9. Reviewer: Automated reviewer (system-review target). All repository commits are authored by the shared 'IdentityMD' account, including the code under review; the reviewer cannot prove separation from authors of rules/ledger/admission/runtime targets. CONFLICT RECORDED: not an independent human audit.

## Pinned sources (sha256)
- `src/RunArcade.sol` 10b30e7b5482f6ab11b0c8a9b6b947d2bf344361828bbc96da4a531cc449f688
- `src/RunVerifier.sol` 39ca7f88291f27d2c8394248be158248c2b2b27cba5eea1b9d09fc7a92adcd7d
- `services/api/readiness.mjs` e5f56a9159303309d7f357d61fac8e91bc123262a6b2fc18792226da31e9c95d
- `services/api/index.mjs` 4c652cb29d8a89e261baf7e5c54e288d47ef78b5ac8c9cf1072a36b1b4293069
- `services/verifier/witness.mjs` 29cf6d2907a1f218b4df1b2d45e2791c3683c9fc82c959d0803112b29cd6febf
- `services/verifier/replay.mjs` e6851f78cd375128940775a9dd9ff296134ae90cf5db4e34cd7b68671ebfc54e
- `backend/admission/index.mjs` 86d995761a815b8ebef2aaf40d2cb014a742016afbf13b3629f3f8e5f4de97c9
- `services/settlement/application.mjs` 7b0a2e36ea428e88d3661a9e1797a61de590fe04311ca58b224e9f32057102e3
- `services/indexer/index.mjs` c68d88be72f7bf72a26969bc224781a011d800b35f737644f61c6edf192a550c
- `web/js/chain/api.mjs` e5d6f2a7fa28301d1d17b746a0d7bff81cdf8c890fc9d7e7b20ad5cb76ff395f

## Pipeline traced
1. wallet SIWE session + admission challenge (backend/admission)
1. admission EIP-712 signature bound to chainid+arcade (RunVerifier.domainSeparator)
1. on-chain purchase 50/25/25 to pot/0x..dEaD/DEV (RunArcade)
1. finality + seed: commit(secret) then deriveSeed(entryId,secret,seedBlockHash)
1. runtime streams inputs; independent witness (services/verifier/witness.mjs) keeps own arrival clock
1. replay verifier re-simulates and co-signs with score authority
1. submitScore requires both signatures, binds wallet/epoch/royal/seed/rules, once per entry, before epoch end
1. indexer/projections rank; settlement relays permissionless settle(): full pot to best, lower entry id on ties, else rollover

## Attack attempts
| Attack | Result | Status |
|---|---|---|
| DB input rewrite | Witness rows append-only with hash-chained root and conflict on mismatch; replay signer recomputes from witness. A compromised witness DB + replay host can still forge (see R01). | PARTIAL (source review + component checks) |
| Fabricated/omitted terminal runs | Score cannot be submitted without on-chain entry; omission (signers refusing to sign) is undetectable on-chain and can censor a winner. | OPEN risk |
| Copied witness receipts | Score struct bound to sessionId=entryId, wallet, seedCommitment, rulesHash; e.scored prevents reuse. | PROVEN P06,P09 |
| Accelerated inputs | Witness rejects streams ahead of real time (aheadToleranceMs 350). | PROVEN P13 (source) |
| Bot/automated valid play | A bot playing in real time produces a valid replay; not eliminable by replay or heuristics. | OPEN residual risk R02 |
| Token theft/admin withdrawal | No owner, no withdraw/setter functions; settle pays only best entry wallet; balance+supply post-checks. | PROVEN P02,P03 |
| Nonce/signature replay | low-s, v in {27,28}, domain binds chainid and calling contract; admission nonce; score once per entry. | PROVEN P07,P08,P06 |
| Two-role compromise | SCORE_AUTHORITY + REPLAY_VERIFIER colluding can sign any score <= MAX_SCORE_METERS for any entry and pick the winner. | OPEN residual risk R01 |
| Seed grinding/foresight | Seed mixes operator secret with a post-purchase block hash; operator holding secret knows seed after the block and before play; a validator/proposer can withhold blocks to grind one bit per slot. | OPEN (operator foresight inherent; documented) |
| Malformed input/DoS | API limits.mjs and bounded admission storage; single outstanding readiness probe with 1s timeout. | PARTIAL (component checks only; no load test) |
| Schema drift | Migrations versioned per service; no cross-service schema compatibility test exists. | OPEN integration gap |
| Crash/reconnect | Witness FULL-synchronous commits and idempotent append by to_seq; runtime has disconnect/reconnect. | PARTIAL (source) |
| Reorg | Admission requires finalized head; indexer reorg handling covered by its fake-chain tests only. | NOT TESTED on Sepolia/mainnet RPC |
| Cutoff starvation | Scores after epochEnd revert; a relay delayed past Sunday close (congestion, censoring signers) loses the score. | OPEN residual risk R03 |
| Frontend/API gate bypass | Server gate requires fresh (<=30s) report with all five approvals true plus eligibility; frontend requires enabled===true. Contract itself does not enforce legal gate: anyone with an admission signature can buy on-chain directly, so the admission signer is the real gate. | PROVEN P11,P12; contract-level gate absent (by design) |

## Findings
- **SR-01 (high, open)** Colluding score signers fully control the winner. Two immutable keys decide scores; no on-chain replay. Cannot be eliminated by replay or heuristics. Fix: Operate keys by independent parties in separate custody (HSM), publish witness logs and replays for public challenge; disclose to players.
- **SR-02 (high, open)** Automated play indistinguishable from humans. Real-time bot inputs pass witness and replay. Fix: Disclose; optional rate/identity policy is a legal/product decision, not a security guarantee.
- **SR-03 (medium, open)** Signer censorship / cutoff starvation. Omitted signing or late relay drops a run without on-chain trace. Fix: Publish signed receipts at run end; relay with margin before Sunday close; monitoring.
- **SR-04 (medium, open)** Operator seed foresight. Seed secret holder learns course before player. Fix: Keep secret custody separate from score signers; disclose.
- **SR-05 (medium, open)** No cross-service integration test across admission->runtime->witness->replay->indexer->settlement on one chain. Each service passes its own check; end-to-end on fork/Sepolia NOT TESTED. Fix: Add a Sepolia/anvil fork e2e harness once RPC and keys exist.
- **SR-06 (info, fixed-upstream)** Sink transfer disclosure. 25% to 0x..dEaD removes circulation; totalSupply unchanged; settle asserts supply unchanged. Fix: none

## Eligibility gate matrix
| Gate | State | Evidence |
|---|---|---|
| contract security | PARTIAL | source proofs P01-P13; component checks exit 0; no third-party human audit |
| signer operators/custody | MISSING | no named independent operators for SCORE_AUTHORITY, REPLAY_VERIFIER, ADMISSION_AUTHORITY |
| infrastructure (RPC, DB, hosting) | NOT TESTED | no external services reachable or configured |
| Sepolia deployment & fork e2e | NOT TESTED | no Sepolia RPC/funded deployer available |
| physical desktop/mobile devices | NOT TESTED | no devices |
| legal (gambling/prize eligibility per jurisdiction) | MISSING | no legal approval supplied |
| IP/rights (PEPE name/art) | MISSING | no rights grant supplied |

## Missing inputs
- Independent operators and addresses for score authority, replay verifier and admission authority
- Sepolia and Mainnet RPC endpoints and funded deployer
- Hosting/DB credentials for peperun.imd.site
- Legal opinion on paid skill-prize play per jurisdiction
- IP/rights clearance for PEPE branding and media

## Reproduce
`node test/audit-system/proofs.mjs` and `node docs/audit/system/check.mjs`. Valid automated play and colluding signers remain risks; this audit does not certify their elimination.
