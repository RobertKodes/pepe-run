# Integration verification

This review covers the composition and the public build. It is one input to the independent
system, contract and browser reviews that follow this batch.

## Findings addressed

| Area | Integration change and evidence |
| --- | --- |
| Public build | The previous copy included the engine entry point without its imports and added a `base` element blocked by CSP. The new explicit allowlist includes the engine, browser-safe protocol hashing, shared achievements, wallet and swap modules, and assets from all six media packs. The root page rewrites relative resource URLs and retains fragment links and the strict base policy. |
| Private state | The static listener serves only the hash-verified public file list. Deployment metadata is projected to public fields. Checks deny source, custody, contract artifacts and fixture state at the public listener. |
| Store proof boundary | Canonical purchase, reorg and settlement deliveries enter through the indexer. A claim pins the finalized entry, confirmed seed release and exact private derivation. Witness input/terminal and supervisor recovery receipts authorize only their current transaction scope. |
| Approval and signing | Missing or stale approvals, eligibility refusal, failed service health and absent storage protection close the paid gate. The main process owns admission and relay clients only. The replay verifier and score authority each use a separate process, KMS policy, reservation journal and eligibility check. |
| Backpressure and restart | The check holds a real witness response and saturates concurrent input requests. The browser ACK remains pending until remote and local commits. Verification polls, runtime ticks, projection refresh and indexer pages are bounded. The fixture reopens the database files between score recording and payout. Older store schemas retain evidence after migration. |
| Pinned mainnet fork | The imported `RunArcadeForkTest.testForkPurchasesScoreAndSettlement` at `test/arcade/RunArcade.t.sol:668` fails with `InvalidRoles()`. The admission and replay fixture addresses have EIP-7702 delegation code at block 26,511,406. `ForkIntegration.t.sol` selects separate code-free test signers before running the same real IMD purchase, score and payout checks. The original test remains owned by its component and its failure is recorded separately. |

## Commands and outcomes

- `node test/integration/check.mjs` passed. The offline site contains 69 public files,
  plus SHA256SUMS, totaling 1,636,407 bytes. The check verified the source and output
  resource references and enumerated the output files. The static response harness
  checked CSP, media range requests, private path denials and guest behavior.
- The local test used compiled RunArcade and RunVerifier bytecode and a fixture IMD
  token on EthereumJS Cancun with chain ID 1. It executed signed skin, Royal and game
  purchases, observed finalized logs, witnessed a live input, consumed the single Royal revive,
  replayed and signed in two child processes, and relayed score and settlement transactions.
  It verified the unchanged supply, exact transfers, full 8 IMD jackpot, Royal expiry and
  permanent skin retention. Four store migration tests passed. Provider finality, clocks
  and operator approvals were fixture-controlled. The EVM executed actual bytecode.
- `forge test --no-storage-caching --match-contract '^RunArcadeIntegrationForkTest$' -vv`
  passed the pinned mainnet fork using Solidity 0.8.26 and dRPC read access. The new test
  requires `IMD_FORK_RPC`. The named integration command runs it when that input exists
  and propagates any failure. The test uses only local fork transactions. [dRPC Ethereum API](https://drpc.org/docs/ethereum-api)
- `forge test --offline --match-contract '^RunArcadeTest$' -vv` passed 34 tests using
  the pinned Solidity 0.8.26 compiler. The initial attempt before the compiler was installed
  failed with `can't install missing solc 0.8.26 in offline mode`. The separate old fork command
  failed at `RunArcadeForkTest.testForkPurchasesScoreAndSettlement` as described above.
  `forge test --offline --match-path 'test/RunVerifier.t.sol' -vv` passed 13 tests.
- `node test/integration/browser.mjs <playwright-core-entry> <chromium-binary>` passed
  in headless Chromium 140 on desktop keyboard and mobile touch emulation. Both runs
  booted the real compiled site, loaded audio and sprite resources, accepted controls,
  reached game over and wrote a local record. Browser resources were intercepted through
  the static handler in memory because the sandbox denied loopback HTTP requests.
- `node services/{api,projections,verifier,settlement}/check.mjs` (each separately),
  `node web/tests/app/check.mjs`, `node web/js/chain/check.mjs` and
  `node web/js/swap/check.mjs` exited 0. The swap check reported its external fork
  lane unavailable without `SWAP_FORK_RPC_URL`.
- The guest CLI bound an ephemeral loopback port and exited 0 on SIGTERM. The intentional
  recursive aggregate invocation with `PEPERUN_AGGREGATE_CHECK_ACTIVE=1` exited 1 at
  `tools/check.mjs:16` before running any component.

Changed paths are `services/main/{application,config,main,operator,proofs,role,run-role,server}.mjs`,
`tools/{build-site,check,serve,site-graph,static-server}.mjs`, the integration fixtures,
checks and test-only EthereumJS dependency under `test/integration/`, and this guide
and [startup guide](README.md). Root Foundry, remappings, library and CI configuration are
untouched. The build reused the landed media and deployment artifacts and did not purchase jobs.

## Open before launch

- Obtain the actual deployed ledger and verifier addresses, creation block, code hashes and
  Sepolia rehearsal receipts. Supply independently operated archive/finality providers and
  monitored, distinct admission, replay, score and relay signer operators, KMS endpoints,
  keys, peer secrets and funded relay EOA. Validate production recovery and encrypted
  storage with the infrastructure operator. Runtime logical SQLite evidence contains private
  seed data, so the volume, journals and backups require protection.
- Obtain verifiable security, hosting/infrastructure, jurisdiction/age/sanctions eligibility,
  legal and IP approvals, current disclosures and the actual eligibility and custody services.
  Configure hosting, DNS, HTTPS ingress and service credentials. Run on physical devices and
  test TLS, reverse proxy and WebSocket behavior alongside independent capacity and audit
  reviews. Paid play remains gated. Live Sepolia/mainnet deployment and publication were
  outside this item.
- The landed swap module passed its offline checks. The landed web screen checks status with
  a null swap policy. Approved swap policy, player eligibility and browser quote/execute
  wiring remain required on the web target, along with a separate swap fork run.
- Valid real-time bots, operators who withhold service or collude, and finalization delays
  near the Sunday receipt deadline remain operational risks. Already published signatures
  retain their contract validity until expiry. A quarantined recovery claim or deep reorg
  needs operator reconciliation. Review the landed settlement worker's outstanding-job scan
  under production backlog and validate all queue and network deadlines under load.
