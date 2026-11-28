# PEPE RUN contract deployment

**Status: not deployed by this item.** The Sepolia (11155111) and Ethereum mainnet (1) configurations have no recorded deployment addresses. These scripts get both contracts ready for a deployment someone can reproduce. They never broadcast, never hold a key and never fill in a missing value. A mainnet-fork test passing does **not** mean a live Sepolia or mainnet deployment succeeded.

## What is in the repository

| Path | Contents |
|---|---|
| `deployments/compiled/RunVerifier.json`, `RunArcade.json` | ABI, creation and runtime bytecode with their keccak256, `immutableReferences`, the constructor schema, compiler settings, and the sha256/keccak256 of each source file |
| `deployments/compiled/standard-json-input.json` | The exact solc standard-JSON input, for Etherscan/Sourcify verification |
| `deployments/manifest.json` | Deploy order (RunVerifier, then RunArcade), the rules hash recomputed from `game/engine.mjs` and its dependencies, source and bytecode hashes |
| `deployments/chain-1.json`, `deployments/chain-11155111.json` | Per-chain configuration. Every value that has not been supplied is `null` |
| `deployments/evidence/sepolia-rehearsal.json` | Template for the Sepolia rehearsal receipts. `status: not-run` |
| `script/build.mjs` | Compiles with the pinned solc `0.8.26+commit.8a97fa7a` (binary sha256 `d5f23436…149ef`), using the same settings as `foundry.toml`: optimizer 200 runs, cancun, `bytecode_hash=none`, no CBOR. `--check` fails if the committed artifacts differ from a fresh build |
| `script/deploy.mjs` | `plan`, `initcode`, `ctor-args`, `verify-onchain` (read-only) |
| `script/rehearse.mjs` | `fork`, `sepolia`, `steps`. Each run reports exactly one status: `passed`, `failed`, `skipped`, `error`, `receipts-unverified` or `verified` |
| `script/receipts.mjs` | Verifies the creation transactions and purchase, score, settlement and rollover events against the supplied receipts |
| `script/check.mjs` | Tests the schema, guards and encoding. It always checks offline that the committed artifacts, the standard-JSON input and the manifest were built from the current sources, settings and rules hash. It also compares them byte for byte with a fresh build and with `forge build`. That build uses the committed compiler in `script/vendor/solc/`. On platforms other than linux-amd64 it uses `$SOLC`, `~/.svm` or `PATH`. The compiler must match the exact upstream hash on linux-amd64 and the exact long version elsewhere. If no compiler is available, it prints `NOT RUN fresh-compile comparison` rather than claiming a pass |
| `script/vendor/solc/` | The upstream solc `0.8.26+commit.8a97fa7a` linux-amd64 binary, brotli-compressed, plus its GPL-3.0 licence and provenance README. It is unpacked to the OS temp directory and checked against the upstream sha256 and keccak256 before every use. No network is needed |
| `test/artifact-refresh/check.mjs` | The reproduction check for the prepared artifacts and browser pins (see "Prepared-artifact evidence" below) |

Rules hash: `0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338` (`peperun-physics/2`). The check recomputes it from the source files.

Constructor arguments are all immutable:
- `RunVerifier()` takes none.
- `RunArcade(verifier, admissionAuthority, scoreAuthority, replayVerifier, token)` takes five addresses. The constructor reverts if:
  - any two roles share a key,
  - a role is not a valid signer,
  - the verifier or the token has no code,
  - the token's unit is not divisible by 4,
  - on chain 1, the token is not the pinned IMD `0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7`.

Prices (1/5/10 IMD), the 50/25/25 split, the sink `0x000000000000000000000000000000000000dEaD` and the developer wallet `0x83027AD9d0D5374335086c539dADD1db983441B0` are constants. No owner exists and nothing can change them. Tokens sent to the sink leave circulation, but `totalSupply` does not change.

## Absent inputs (blocking)

Each of these is `null` in the config and only the requester or the operators can supply it. `node script/deploy.mjs plan --chain <id>` lists them and exits with code 3.

Both chains:
- `rpcEndpoint`: an https endpoint with no credential in the URL. Pass the real URL at runtime as `$RPC_URL`.
- `deployer`: the address of the deployer's own wallet. It must not be one of the signer keys.
- `roles.admissionAuthority`, `roles.scoreAuthority`, `roles.replayVerifier`: three distinct EIP-55 addresses for the signer keys.
- `operators.admissionAuthority`, `operators.scoreAuthority`, `operators.replayVerifier`: the names of three **independent** operating parties, one per role.
- `requires.securityAudit`, `requires.infrastructure`, `requires.legalEligibility`, `requires.ipRights`: references to the approval evidence for each.

Sepolia only:
- `token.address`: an **existing** Sepolia ERC20 that the requester designates. These scripts create no token and substitute none. It must not be the mainnet IMD address.
- `token.designatedBy`: a reference to the requester's confirmation of that token.

Mainnet only:
- `requires.sepoliaRehearsal` and a working `SEPOLIA_RPC_URL` for a fresh read-only recheck, plus `deployments/evidence/sepolia-rehearsal.json` with every transaction filled in and `status: verified`.

Evidence that is also absent:
- Sepolia receipts for every rehearsal step.
- A passing mainnet fork run. The local run at block 26,511,406 failed with `InvalidRoles()` during RunArcade construction in `test/arcade/RunArcade.t.sol`. Read-only `eth_getCode` at the pinned block found 23 bytes of code at each of the admission and replay fixture addresses. RunArcade requires code-free signer addresses. The fork fixture needs code-free test signers before this test can exercise purchases, score submission or payout.
- Deployed addresses (`deployed.RunVerifier`, `deployed.RunArcade`).
- Explorer verification.

The guards reject these values:
- zero, sink or developer addresses used as a role or deployer,
- publicly known test keys (anvil/hardhat, forge default, `vm.addr(n)`),
- repeated-digit or low placeholder addresses,
- addresses without an EIP-55 checksum,
- a deployer that is also a signer,
- two roles that share a key or an operator,
- `broadcastByDefault: true`,
- unknown keys such as `privateKey`.

## How operators use their own wallets

1. Fill in the config for chain 11155111 with real values and commit it. Deploy and make the first purchases in the same Sunday week, before the entry cutoff. Never put a key in the config.
2. `RPC_URL=… node script/deploy.mjs plan --chain 11155111`: rebuilds and compares the artifacts, then prints the commands to sign:
   - Use the generated `cast send --create` command with the initcode and RPC options exactly as printed. Set `$DEPLOYER_WALLET_FLAGS` to `--ledger`, `--trezor` or `--account <keystore>`. Never use `--private-key`.
   - `forge verify-contract … --compiler-version v0.8.26+commit.8a97fa7a --optimizer-runs 200 --evm-version cancun`
   - After verifying RunVerifier, RunArcade comes next, with `initcode RunArcade --verifier $VERIFIER`, then `verify-contract --constructor-args "$(… ctor-args …)"`.
3. `RPC_URL=… node script/deploy.mjs verify-onchain --chain 11155111 --verifier … --arcade …`: a read-only check. It requires the RunVerifier runtime to match exactly, compares the RunArcade runtime outside compiler-declared immutable slots, and reads back its verifier, token, roles, rules hash and token unit. Sepolia receipt verification also checks the genesis epoch against the deployment block timestamp.
4. Run the Sepolia rehearsal from real wallets. `node script/rehearse.mjs steps` prints commands for operator review and execution in Bash. Set `RPC_URL`, `ARCADE` and `TOKEN` from the Sepolia configuration and deployment receipts. Use `PLAYER_WALLET_FLAGS` and `RELAYER_WALLET_FLAGS` for those operators’ hardware wallets or encrypted keystores. Use one funded player for these steps. Have the admission service provide each `ADMISSION_*` tuple in RunVerifier field order and its matching `ADMISSION_SIG_*` signature. Supply the `SCORE` tuple in RunVerifier field order, with `SCORE_SIG` and `REPLAY_SIG` from the two independent score operators.
   1. `deployRunVerifier`, then `deployRunArcade`
   2. `approveSkin`, then `purchaseSkin` (action 2, SKU 1–20, 5 units)
   3. `approveRoyal`, then `purchaseRoyal` (action 3, SKU 21, 10 units)
   4. `approveEntry`, then `purchaseEntry` (action 1, purchased skin, 1 unit, before entry cutoff)
   5. `submitScore` for that entry before the winner week closes
   6. `settleWinnerWeek` after the close, paying the 8-unit pot
   7. `approveRolloverEntry` and `purchaseRolloverEntry` before the next week's entry cutoff. Use a fresh admission for the same player and purchased skin. Leave the entry unscored.
   8. `settleEmptyWeekRollover` after the second week's close. This should roll the funded half-unit pot into the following week.

   Enter both contract addresses and the transaction hashes in `deployments/evidence/sepolia-rehearsal.json`. Run `RPC_URL=… node script/rehearse.mjs sepolia --write` after the receipts finalize. The script checks the RPC chain, fresh build, runtimes, creation calldata, receipt status and order, exact approvals, expected purchase and score events, the winner payout transfer, Royal expiry and funded rollover. It saves the actual receipts and marks the evidence verified on success. Incomplete transaction evidence reports `skipped`. A missing RPC with complete hashes reports `receipts-unverified`.
5. Mainnet fork: `IMD_FORK_RPC=… node script/rehearse.mjs fork` runs `RunArcadeForkTest`, which does purchases, a score and settlement against pinned IMD state. Without `IMD_FORK_RPC` it reports `skipped`, which is not a pass. A fork result never stands in for a Sepolia or mainnet result.
6. Resolve the fork failure and record security, infrastructure, legal and IP approvals. Operators must confirm independent signer custody and review those approvals through their issuing parties. Config validation checks for distinct recorded operators and approval references. Fill in `chain-1.json` after that review, then repeat steps 2–3 with `--chain 1`, setting `SEPOLIA_RPC_URL` for the rehearsal recheck and `RPC_URL` for Ethereum mainnet. Paid play stays disabled pending this evidence.

## Checks

`node script/check.mjs` and `node test/artifact-refresh/check.mjs` must exit 0. Both use the vendored compiler offline. Only on a platform without the vendored binary does `script/check.mjs` fall back. It then looks for `SOLC=/path`, `~/.svm` or `PATH`, and finally downloads the compiler into the OS temp directory with its sha256 pin.

Explorer API access or access to an explorer’s Standard JSON submission is required. The exact submission input is `deployments/compiled/standard-json-input.json`. Keep any explorer credential in the operator environment.

## Prepared-artifact evidence (closeout-e4, closes CR-10 / SR-11 for the generated outputs)

**Not deployed.** Nothing was broadcast. No Solidity was edited. Both chain descriptors still have every role, operator, deployer, RPC and deployed address set to `null`. The Sepolia evidence is still `status: not-run`.

**CR-10 and SR-11.** The prepared artifacts and browser pins were built from RunArcade `10b30e7b…`. They are now regenerated from the current audited source. `script/build.mjs` regenerated the artifacts and `web/js/chain/build-pinned.mjs` regenerated the pins. The new RunArcade runtime differs from the one the earlier audits pinned. Its bytecode still needs the final review to re-review it. The historical audit reports are left for that review to refresh. Until then, `docs/audit/contracts/check.mjs` reports its own `preparedArtifacts.status: "stale"` as out of date against the live state, which is now `current`.

### Compiler

| Item | Value |
|---|---|
| solc | `0.8.26+commit.8a97fa7a` (`foundry.toml` `solc = "0.8.26"`, unchanged) |
| Upstream binary sha256 | `0xd5f23436f443edb85d8e76906d12f0a86ce0490e7663a9e608efeb7a93f149ef` |
| Upstream binary keccak256 | `0x9d138fc8bb5c20b4aaaa3a868d16eb897584ce8536a5c3a466d718e47ccbafb7` |
| Upstream source | `https://binaries.soliditylang.org/linux-amd64/list.json` |
| Vendored file | `script/vendor/solc/solc-linux-amd64-v0.8.26+commit.8a97fa7a.br` |
| Vendored file sha256 | `0x41464c75ee4a6872d83eb1f48589e2afe28b0dae8aa22aeb3ea7b7c97c8ee694` |
| Licence | GPL-3.0, `script/vendor/solc/LICENSE.txt`, sha256 `0x0ae0485a5bd37a63e63603596417e4eb0e653334fa6c7f932ca3a0e85d4af227` |
| Settings | optimizer on, 200 runs, `cancun`, viaIR off, `bytecodeHash: none`, `appendCBOR: false` |
| Explorer verification | compiler `v0.8.26+commit.8a97fa7a`, standard JSON `deployments/compiled/standard-json-input.json`, licence MIT |

### Tested hashes

| Item | Value |
|---|---|
| `src/RunVerifier.sol` sha256 | `0x39ca7f88291f27d2c8394248be158248c2b2b27cba5eea1b9d09fc7a92adcd7d` |
| `src/RunArcade.sol` sha256 | `0xb345572c61ed69b836b34f6eb0a19fa4f2fe84490c6136f81bb0fb45bd3288b3` |
| `src/arcade/IArcadeToken.sol` sha256 | `0xdb9816ec090ebd26d154b4478e6d2489ca00882f88f286277b56f10b054f2c35` |
| Standard-JSON input sha256 | `0x4b0620db1969debace2deb5997e07a66f396d7df294589e11a4d862dcb227259` |
| RunVerifier creation keccak256 (3,301 B) | `0x34c2af0e720c32ea1d2a801f0747fa435f123b610a67d6dcc10330553226e57f` |
| RunVerifier runtime keccak256 (3,273 B, no immutables) | `0x43b00f9610d6dc2759a6ea1c1c9ca53d1b362b54767ca88fe27bcdb6ae3dedb8` |
| RunArcade creation keccak256 (16,363 B, before the constructor args) | `0xddc57bfa301b4da8b9d18a111581ce6853ea653e2b28b6ba06830941c618e473` |
| RunArcade runtime keccak256 (11,358 B, immutables zeroed) | `0x53becb91ebe0ee3e5f7a66cf1bfd3572f1889c04d7fcca6f577b090eabc425c6` |
| Rules hash (`peperun-physics/2`) | `0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338` |
| `web/js/chain/pinned.mjs` sha256 | `0x6bee4311d5f9958e0b02abce6f2c864d80c6c4510e5f305df8c2d130e7497b3b` |

The RunArcade immutable offsets are in `deployments/manifest.json` `contracts.RunArcade.immutableOffsets`, keyed by AST id. The browser has them in `PINNED.RunArcade.immutables`, keyed by name. The check resolves each AST id to its declared name from a fresh compile:

- `IMD`
- `VERIFIER`
- `RULES_HASH`
- `ADMISSION_AUTHORITY`
- `SCORE_AUTHORITY`
- `REPLAY_VERIFIER`
- `UNIT`
- `GENESIS_EPOCH`

Constructor identity:
- `RunVerifier()` takes no arguments.
- `RunArcade(address verifier, address admissionAuthority, address scoreAuthority, address replayVerifier, address token)` takes five arguments. It is nonpayable.

### Reproduce (offline, repository root, linux x86-64, Node 22, Forge)

```sh
node script/build.mjs                      # regenerate deployments/compiled/* and deployments/manifest.json
node web/js/chain/build-pinned.mjs         # regenerate web/js/chain/pinned.mjs
node script/build.mjs --check              # exit 0: committed artifacts == fresh vendored-solc build
node web/js/chain/build-pinned.mjs --check # exit 0: pins == artifacts
node script/check.mjs                      # 40 passed, 0 failed; fresh compile and forge cross-build both ran
node web/js/chain/check.mjs                # 26 passed, 0 failed
node test/artifact-refresh/check.mjs       # 15 passed, 0 failed
```

`test/artifact-refresh/check.mjs` checks the following:
- The vendored file decompresses to the upstream sha256 and keccak256.
- `findSolc` resolves to the vendored copy with no network.
- Every script above runs, and none of them prints a `NOT RUN` compiler or forge skip.
- The committed standard-JSON input recompiles to the committed creation and runtime code, ABI, selectors and `immutableReferences`.
- A fresh `forge build --offline --use <vendored solc>` matches the committed creation and runtime bytecode and ABI. The build runs in a temporary export holding only `src/` and the root `foundry.toml`.
- The manifest and browser pins match the artifacts.
- The economics constants are present (sink `0x000000000000000000000000000000000000dEaD`, developer `0x83027AD9d0D5374335086c539dADD1db983441B0`, prices 1/5/10 IMD).
- The chain descriptors are unset, and the Sepolia evidence is not run.
- This section lists every hash above.

Recorded run (2026-11-28): every command above exited 0, with Forge 1.9.0.

Not tested here:
- Any live chain.
- The Sepolia rehearsal.
- The mainnet fork run, because it needs `IMD_FORK_RPC`.
- Explorer verification.
- Platforms other than linux-amd64. On those, `script/check.mjs` uses `$SOLC`, `~/.svm` or `PATH`, and the artifact-refresh check reports failure rather than skipping.

Still missing (requester/operators): every input under "Absent inputs" above.
