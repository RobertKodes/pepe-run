# PEPE RUN deployment

## Ethereum mainnet handoff

Trunk at start `c9a2083452dada411fa476537af6f965c7bcf424`. The IdentityMD network deployer creates exactly these two contracts on chain 1, in this order.

| Order | Contract | Constructor arguments in ABI order |
| --- | --- | --- |
| 1 | `RunVerifier` | None |
| 2 | `RunArcade` | Address of the first deployment, designated launch owner, `0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7` (IMD, 18 decimals) |

Resolve `$contract:RunVerifier` to the first deployment address and `$owner` to the owner from the IdentityMD launch record. Confirm the owner against that record before creation. The owner address is immutable. The developer fee recipient is fixed in Solidity and has a separate purpose.

`deployments/manifest.json` records constructor order, source and bytecode hashes, compiler settings and the explorer input digest. `deployments/chain-1.json` is the public deployment descriptor. Populate its owner, addresses and available operator and approval records from the confirmed handoff. Use publicly shareable evidence references and RPC information. Record signer addresses only after confirming the on-chain assignment. Both deployment addresses and all three signers are currently null.

`node script/deploy.mjs plan` prints the ordered handoff. The repository scripts produce records locally and send zero transactions. The imported Sepolia descriptor and rehearsal evidence are historical records. The old receipt checker and rehearsal CLI are retired because they assume wallet-created contracts and constructor-supplied roles.

## After launch

1. **Apply the purchase pause if needed.** The owner calls `setPurchasesPaused(true)` if the incident response team calls for an emergency purchase freeze or if operators are about to configure roles while the paid-play gate is still closed. The Boolean comes from the release or incident decision. Purchases require configured roles and a cleared pause. Confirm the `PurchasesPausedSet` event and `purchasesPaused()`. Scores, settlement and deferred claims remain available during the pause.
2. **Configure operator signers once.** The owner calls `configureRoles(admissionAuthority, scoreAuthority, replayVerifier)` with the public Ethereum signer address from each approved operator's provisioning handoff, in that order. The admission operator authorizes admissions, the score operator attests scores and an independent replay operator verifies the replays. Confirm custody and control of three distinct code-free addresses before the owner signs. The contract checks the verifier runtime identity and token decimals, and rejects invalid signer addresses and repeated configuration. Confirm the three indexed addresses in `RolesConfigured`, the corresponding getters and `rolesConfigured()` before updating the public descriptor. This assignment is irreversible.
3. **Resume purchases after approval.** If paused, the owner calls `setPurchasesPaused(false)` only after security, infrastructure and legal sign-off and confirmation that the paid services are operational. In later incidents the same owner can pause new purchases and resume them when incident response clears the issue.

Those are the owner controls. Anyone can settle an eligible week and call `claim(winner)` for a recorded deferred payout. Claims pay the recorded winner.

## Artifact verification

From the repository root with Node and Forge and the pinned compiler available locally:

```sh
node script/build.mjs
forge build && node script/check-artifacts.mjs
```

The generator builds the production source tree offline with the imported root `foundry.toml`. It exports the Solidity Standard JSON input from Forge build info, preserves source paths and settings, and writes ABI arrays to `docs/abi/RunVerifier.json` and `docs/abi/RunArcade.json`. The checker repeats the build in a fresh directory and compares six files, including the manifest. Compilation and checks use Forge's installed compiler and require no vendored binary or network.

For Etherscan, submit `deployments/compiled/standard-json-input.json` as Solidity Standard JSON with the compiler version and fully qualified contract names in the manifest. Use each confirmed creation's actual ABI-encoded constructor suffix. RunVerifier's suffix is empty. Check RunVerifier's deployed runtime hash directly. For RunArcade, compare runtime after accounting for each immutable reference and validate the embedded values from the on-chain getters and confirmed creation record. The template bytecode hash covers the compiler output with immutable placeholders.

## Finding evidence and gates

| Finding | Local check | Remaining work |
| --- | --- | --- |
| CR-10 | `node script/check-artifacts.mjs` compares both creation and runtime bytecodes, ABI exports, immutable references and the manifest against a fresh Forge build. | Refresh browser pins for the current immutable layout and verify deployed runtime and explorer records once addresses exist. |
| SR-11 | The same check regenerates and compares source SHA-256 hashes and the hash of the exported Standard JSON bytes. | Refresh downstream audit evidence and release pins through their owning targets. |

Mainnet deployment, explorer verification, HTTPS publication, the live backend and paid-play approval remain outside this deployment-record task. Live contract addresses, approved signer operators, infrastructure evidence and approvals are pending.
