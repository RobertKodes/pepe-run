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

Both contracts are not deployed yet. No address, explorer record or transaction exists.

The records were regenerated and tested at trunk commit `25b89e515b6098fc4150504d8d3a9b5e12cee1a0` with Forge 1.8.3, solc `0.8.26+commit.8a97fa7a`, the `solc = "0.8.26"` pin in the root `foundry.toml`, optimizer enabled with 200 runs, EVM `cancun`, `viaIR` off and metadata `bytecodeHash: none` and `appendCBOR: false`. Forge selects the compiler. No vendored binary is used, and the build needs no network.

Run these from the repository root:

```sh
node script/build.mjs                      # regenerate the six records below
node script/build.mjs --check              # compare with a fresh build; writes nothing
node script/check-artifacts.mjs            # same comparison (used by the target check)
node web/js/chain/build-pinned.mjs         # regenerate web/js/chain/pinned.mjs
node web/js/chain/build-pinned.mjs --check
node test/artifact-refresh/check.mjs       # parity plus negative checks
```

`script/build.mjs` exports only the relative import closure of `src/RunVerifier.sol` and `src/RunArcade.sol` with the root `foundry.toml` into a temporary directory. It then runs `forge build --offline --build-info` there. It writes `deployments/compiled/standard-json-input.json`, `deployments/compiled/RunVerifier.json`, `deployments/compiled/RunArcade.json`, `docs/abi/RunVerifier.json`, `docs/abi/RunArcade.json` and `deployments/manifest.json`. Before writing, it checks the following:

- the constructor schemas, `RunVerifier()` and `RunArcade(verifier, owner_, token)`;
- the constructor assignment behind each immutable, resolved from the compiler AST: `VERIFIER` from `verifier`, `owner` from `owner_`, `IMD` from `token`, and `GENESIS_EPOCH` computed;
- the immutable offsets;
- the rule that exactly `RunVerifier` then `RunArcade` are deployable.

`src/replay/LiveInputs.sol` and `src/replay/PhysicsV2.sol` are experimental. They are listed under `experimental` in the manifest. They are not in `deployOrder`, the Standard JSON input or `manifest.sources`. A whole-tree `forge build` that includes them produces the same two bytecodes.

| Item | Value |
| --- | --- |
| Standard JSON input sha256 | `0xa754b67d3c5853cbd392ada44f09cc8c1fce6002714cd271b0b0cf21ef4f44df` |
| `src/RunArcade.sol` sha256 | `0x23ec1e17e79f52f8906089a8bbe35855b7a70f8ea1752826b6778f9bf9f941ee` |
| `src/RunVerifier.sol` sha256 | `0xa28860d211bf295bf8df755c4bdb1493e6cc550ad89d7638926e236a5369a293` |
| `src/arcade/IArcadeToken.sol` sha256 | `0xdb9816ec090ebd26d154b4478e6d2489ca00882f88f286277b56f10b054f2c35` |
| RunVerifier creation keccak256 (3301 bytes) | `0x34c2af0e720c32ea1d2a801f0747fa435f123b610a67d6dcc10330553226e57f` |
| RunVerifier runtime keccak256 (3273 bytes) | `0x43b00f9610d6dc2759a6ea1c1c9ca53d1b362b54767ca88fe27bcdb6ae3dedb8` |
| RunArcade creation keccak256 (14484 bytes, before constructor arguments) | `0xdc92e1f05253c9c85ab93eb4c86f5b17377630ef6802aaeca636fab44f88ee3b` |
| RunArcade runtime keccak256 (13893 bytes, immutable slots zero) | `0x5b62f65cf34808eaae0fc905e799fac87dad106b9edca7a8c13a3f76757791e7` |
| Rules hash (`peperun-physics/2`) | `0x03d583e05852638fe1a82e4d5986b6676be97f0368b9abc71a51978e1e0858e0` |
| `web/js/chain/pinned.mjs` sha256 | `0x4bdf1ea4df8a77ead7e212b392225bd426f228e0c88bb1b5c02ca5dff6bb6cdd` |

RunArcade immutable runtime offsets, keyed by name with the AST id in parentheses:

- `IMD` (69): 1966, 5934, 5976, 6637, 8488, 8631, 8743, 8882
- `VERIFIER` (72): 802, 3545, 5610, 5853, 7498
- `GENESIS_EPOCH` (82): 893
- `owner` (85): 1544, 5237, 5495

These offsets are also recorded in `deployments/manifest.json` and in `immutableReferencesByName` in the artifact.

`test/artifact-refresh/check.mjs` compares a fresh compile with the committed ABI, creation and runtime bytecode, Standard JSON, source hashes, immutable offsets and browser pins. It also rebuilds the committed Standard JSON sources on their own. Its negative checks must reject each of these cases:

- a comment-only source edit, which leaves the bytecode unchanged but changes the hashes;
- a code edit;
- a flipped runtime byte, both with and without recomputed hashes;
- the old five-argument constructor, reordered constructor parameters, swapped constructor arguments or an immutable assigned from the wrong value;
- swapped immutable names or shifted offsets;
- `LiveInputs` added as a third deployment or added to the Standard JSON.

All of this is fixture evidence from a local offline build. No fork or live chain was used.

For Etherscan, submit `deployments/compiled/standard-json-input.json` as Solidity Standard JSON with compiler `v0.8.26+commit.8a97fa7a`. Use the fully qualified names `src/RunVerifier.sol:RunVerifier` and `src/RunArcade.sol:RunArcade`. Use each confirmed creation's actual ABI-encoded constructor suffix. RunVerifier's suffix is empty. Check RunVerifier's deployed runtime hash directly. For RunArcade, zero the 32-byte words at the offsets above before hashing the runtime, then validate the embedded values against `IMD()`, `VERIFIER()`, `owner()` and `GENESIS_EPOCH()`.

## Finding evidence and gates

| Finding | Local check | Remaining work |
| --- | --- | --- |
| CR-10 | `node script/check-artifacts.mjs` and `node test/artifact-refresh/check.mjs` compare both bytecodes, ABI exports, AST-resolved immutable mappings, the manifest and the browser pins (`node web/js/chain/build-pinned.mjs --check`) against a fresh Forge build. Negative cases cover stale or edited inputs. | Verify the deployed runtime and explorer records once addresses exist. |
| SR-11 | The same checks regenerate and compare source SHA-256 hashes and the hash of the exported Standard JSON bytes. | Downstream audit evidence and release pins belong to their owning targets. |

Mainnet deployment, explorer verification, HTTPS publication, the live backend and paid-play approval remain outside this deployment-record task. Live contract addresses, approved signer operators, infrastructure evidence and approvals are pending.
