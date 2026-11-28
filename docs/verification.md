# RunVerifier v3 integration and validation

`RunVerifier` remains stateless, with no owner, funds, withdrawal, score storage or winner-selection
path. Deploy it without constructor arguments and pass its address to the ledger. It verifies
EIP-712 signatures for the **calling ledger** (`msg.sender`), using the live chain ID and version `3`.
An arbitrary user's successful call with their own supplied signer is not authority in the ledger.

The current deterministic rules hash is
`0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338`.
The rules manifest and all imported engine source hashes are in `game/rules-manifest.json`.
See [protocol.md](protocol.md) for PRF encoding, witness timing, schemas and migration.

## Typed data and ABI

```
EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)
Admission(address wallet,uint8 action,uint256 sku,uint256 epoch,uint256 nonce,uint256 expiry,bytes32 rulesHash,bytes32 termsHash,bytes32 policyHash,bytes32 seedCommitment)
Score(address wallet,bytes32 sessionId,uint256 epoch,uint256 distanceMeters,bool royal,bytes32 seedCommitment,bytes32 rulesHash,bytes32 replayHash,uint256 expiry)
```

Name is `RunVerifier`, version is `3`, chain is Ethereum 1 (Sepolia tests 11155111), verifyingContract
is the ledger. The field layouts are unchanged from v2. Digest is
`keccak256(0x1901 || domainSeparator || keccak256(abi.encode(typehash,fields...)))`.
Sign the digest directly, not an Ethereum personal-message prefix.

| Field | Meaning |
| --- | --- |
| `wallet` | The paying/credited wallet |
| `action`, `sku` | Exact ledger purchase action and cosmetic/weekly entitlement ID |
| `epoch`, `nonce` | Weekly epoch and consumed admission nonce |
| `sessionId` | `bytes32(entryId)` of the one paid entry |
| `distanceMeters` | Independently replayed integer `floor(distanceMm/1000)` |
| `royal` | The ledger's immutable entitlement for this entry |
| `seedCommitment` | Admission's prepayment seed commitment, repeated exactly in score |
| `rulesHash` | Exact versioned rules manifest digest, repeated exactly from admission |
| `termsHash`, `policyHash` | Hashes of the published and accepted document bytes |
| `replayHash` | The store's immutable replay digest, verified against the witnessed history |
| `expiry` | Inclusive UNIX timestamp in seconds; chosen once per session, never re-signed with a new value |

Verification helpers return `true` or revert. `domainSeparator`, `admissionDigest`, `scoreDigest`,
`verifyAdmission` and `verifyScore` keep their ABI. `verifyScore(score,authority,replayVerifier,
authoritySignature,replaySignature)` requires distinct nonzero score-role addresses. Signatures are
65-byte `r||s||v`, nonzero r/s, low s, and v = 27 or 28. The recovered address must match its role.
Invalid role configuration throws `InvalidRoles`; elapsed expiry throws `Expired`; malformed or
incorrect signatures throw `InvalidSignature`. Expiry equality remains accepted, with the ledger
separately enforcing the stricter weekly receipt deadline.

| Additional method/getter | Return / semantics |
| --- | --- |
| `RULES_VERSION()` | `peperun-physics/2` |
| `RULES_HASH()` | bytes32 current manifest hash |
| `SEED_DERIVATION_VERSION()` | 2 |
| `SEED_COMMIT_TAG()` | Keccak of `PEPE_RUN_SEED_COMMIT_V1`, unchanged |
| `SEED_DERIVE_TAG()` | Keccak of `PEPE_RUN_SEED_DERIVE_V2` |
| `COURSE_PRF_TAG()` | Keccak of `PEPE_RUN_COURSE_PRF_V2` |
| `seedCommitment(address,uint256,bytes32)` | unchanged commitment; caller = ledger |
| `deriveSeed(uint256,bytes32,bytes32)` | **bytes32**, full mix; selector remains `0xcf412c8a` |
| `deriveSeedLegacyV1(uint256,bytes32,bytes32)` | uint32, explicitly archive-only |
| `courseBlock(bytes32,uint256)` | bytes32 keyed PRF output; engine draw is `uint32(bytes4(output))` |

The Solidity seed/PRF functions are encoding helpers, not finality or entropy attestations. They do
not know the ledger's entry block, whether an RPC block is final, or whether a secret opens that
entry's commitment. The indexer and independent verifier must prove those facts separately. Never
query `courseBlock` with a live private seed through an untrusted RPC or publish it in a transaction.

## Immutable responsibilities outside this verifier

The ledger must source role addresses from its immutable configuration and enforce wallet/action/SKU,
prices, split, Sunday epoch, policy/terms/rules, admission nonce and score session consumption. It must
match every score to the stored entry's wallet, epoch, Royal, seed commitment and rules hash, and enforce
one score and lower-ID tie breaking. Settlement is permissionless, full-pot and without an owner veto
or withdrawal. The authorized 25% sink transfer removes circulation but leaves token totalSupply
unchanged; its destination and the developer recipient are fixed in the protocol documentation.

The two score signers must independently authorize the same immutable score digest. Both must
validate the live witness terminal receipt, and the replay verifier must reproduce the engine from
initial state instead of trusting a provided checkpoint. The replay digest commits the store header and
all ordered accepted inputs; the terminal root binds that digest to the live input chain and final state.
Neither this stateless contract nor a JSON hash proves that inputs arrived live. Independent service
operation, custody and witnessed evidence are required; an administrator must not possess both keys.

`claimScore` in the role adapters must reserve `(domainSeparator,sessionId)` durably before any KMS
call and refuse a different digest or terminal root on retry, restart or concurrency. Admission adapters
cannot sign scores. The former function that called both signing keys was removed; its compatibility
name now accepts a single role and rejects the old call shape. Receipt assembly has no signing access.
These are integration requirements, not claims that a production witness or KMS exists in this checkout.

## Cross-language vectors

Machine-readable current and historical vectors: `backend/protocol/vectors.json`.
The previous vector file is preserved as `backend/protocol/vectors-v2.json`. Fixture addresses and
secrets here are **only the existing test-vector identities**, never production deployments or keys.
Chain 1, ledger `0x1111111111111111111111111111111111111111`, wallet
`0x2222222222222222222222222222222222222222`.

Admission fields: wallet, 1, 5, 42, 9, 2000000000, bytes32(5), bytes32(7), bytes32(8), bytes32(4).
Score fields: wallet, bytes32(3), 42, 1234, true, bytes32(4), bytes32(5), bytes32(6), 2000000000.
Numeric bytes32 fixtures are left-padded.

| Value | Hex/value |
| --- | --- |
| v3 domain separator | `0x3035e66d83b8ecab89e87536f7c816f618d9e9d05647f755918b51666cf9a3cf` |
| v3 admission digest | `0x57f006d2c0342e634e090b4ba3816f93b189aff405d558d1f2bcc25f8540ea19` |
| v3 score digest | `0x6e2ac09d027fce3956c1416f05de9a9128eb5039e3fc406487c1ad6e39d814c8` |
| Commitment: 32 bytes of `5e`, wallet, nonce 9 | `0x034316df8448b42d0c37a9e1f545e4cd42a091b12fda4dfb529e562e2c8d07a3` |
| New full seed: entry 3, 32-byte block hash `ab` | `0x7d623efdcb2726c0877099239f7adb6aadc80eaa322a2c88b46903676e754f2b` |
| Archive-only v1 seed for same inputs | `3417026948` |

The JSON also pins four PRF blocks/draws for that seed and four for a seed differing only in its top
bit, plus their first eight obstacles. The Solidity tests execute all eight PRF blocks/draws and the
full-width derivation. JS checks the identical constants and a separate static ABI encoding. JS
also flips each of the high 224 seed bits (leaving the old 32-bit suffix unchanged), requiring a
different eight-obstacle course, and flips the low 32 bits at the PRF level. These regression checks
establish non-truncation, not a new proof of the underlying cryptographic primitive.

V2 archived domain is `0xac058b1c39d060b4471b3dde9f267d532462c6cddb5a1f4767440eb119f65a3b`;
admission digest `0x915ddd7dff55aa5e7af645647f87b134981537a4080b1e0c138c9334d68cf842`;
score digest `0x0a15720ce9dbb39bd9889f99e6759fc8a2cc0f5937a092f9d6e6d19b545f8b75`.
They still recompute for archival audit, but their signatures fail against the v3 contract. V1
six-field Admission/domain vectors also remain checked in JS. There is no migration by relabeling
old signatures, replay hashes, seeds or fixture versions.

## Local repair evidence and limits

| Finding / requirement | Repair and regression evidence |
| --- | --- |
| Backend F1: recover 32-bit mulberry seed from visible obstacles | Full-width derivation + keyed Keccak PRF; every seed bit tested, JS/Solidity vectors, private seed representation |
| Game E-03..06 replay decoding | Unique RLE, strict masks, fixed tick/text limits and bounded work before allocation |
| Game E-03..06 checkpoint validation | Exact fields, scalar types/ranges, geometry/counter/life consistency, frozen engine states, oversized and malicious state rejection |
| Game E-03..06 replay authority | Rebuild from trusted initial seed/Royal, compare complete state; plausible forged distance/seed/lives and trailing inputs rejected |
| Schema/runtime mismatch | Client `clientTick` events, actual start-response fields, max16/2048 bytes, strict request/token/uint256 limits |
| Two signers invoked in one helper | Separate role adapters; combined call fails; immutable digest reservation and retry/concurrency tests |
| Post-hoc input substitution | Published live chain and terminal receipt interfaces; tests enforce witness ACK, local durability, then client ACK |
| Compatibility / unchanged gameplay | All v1 fixture/checkpoint hashes preserved; v2 fixtures regenerated; existing jump/duck/geometry/Royal and broad course reachability tests retained |

Scope limits remain open for downstream targets: durable witness/timing/fencing implementation;
store migration and digest reservations; runtime recovery from witnessed input history; independent
verifier/indexer/API integration; provisioned independent operators; full contract/system audits,
Sepolia/fork execution, browser/mobile validation and rights/legal approvals. No mainnet deployment
or paid-play enablement is claimed here. No missing requester value prevents this bounded component.

Run `node game/check.mjs` from the repository root. It runs all game/protocol tests plus real
`forge test --offline --use <solc-0.8.26> --match-path test/RunVerifier.t.sol` (256-case admission and
score fuzz tests included). It locates the compiler or downloads the pinned binary into `test/scratch`
and writes all build output there. A missing tool/compiler or failed assertion fails the check; no
fixtures are regenerated by it. Root Foundry and npm configuration remain unchanged.
