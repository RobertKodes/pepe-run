# PEPE RUN protocol 3 / deterministic rules 2

This target extends the existing engine, protocol and RunVerifier. Current identifiers:

| Item | Value |
| --- | --- |
| Protocol | `3` |
| Engine rules | `peperun-physics/2` |
| Rules hash | `0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338` |
| Seed derivation | `2`, tag `PEPE_RUN_SEED_DERIVE_V2` |
| Seed representation | `bytes32-hex-lowercase`: `0x` followed by exactly 64 lowercase hex digits |
| EIP-712 | name `RunVerifier`, version `3`, chain ID, calling ledger address |

`game/rules-manifest.json` pins the engine SHA-256 and every transitive runtime import (PRF,
replay codec, and the three existing vendored noble hash files). `RULES_HASH` and `RULES_DESCRIPTOR`
are compatibility exports from `backend/protocol/index.mjs`; the contract exposes the same
`RULES_HASH`, `RULES_VERSION` and `SEED_DERIVATION_VERSION`. No dependencies or root configuration
were added. Browser builds must copy the manifest's files **at their relative paths**, including
`backend/protocol/vendor/noble-hashes-1.8.0/`. They must not serve private backend data or services.

## Preserved economics and authority

Ethereum mainnet is chain 1; test deployments use Sepolia 11155111 and that chain's signing domain.
Prices remain 1 IMD per game, 5 per permanent skin, 10 for weekly Royal, scaled by token decimals.
Every purchase allocates 50% to the weekly jackpot, 25% by direct token transfer to
`0x000000000000000000000000000000000000dEaD`, and 25% to
`0x83027AD9d0D5374335086c539dADD1db983441B0`. The sink removes tokens from circulation;
**the token's `totalSupply` remains unchanged**. It is not a token burn call.

Classic is cosmetic ID 0, permanent skins are 1..20, Royal is SKU 21. No NFT or new token.
The engine's boolean Royal entitlement allows one automatic revive, with identical movement and
collision boxes. The ledger/runtime must enforce the single weekly entitlement and expiration;
creating another state or reconnecting must never grant another life.

Weeks remain Sunday 20:00 UTC to next Sunday 20:00 UTC: anchor `331200`, duration `604800` seconds.
Entries and Royal purchases close at 19:30, live runs terminate at 19:55, and score receipts must be
on chain strictly before 20:00. Highest verified whole-meter score receives the entire pot;
lower entry ID wins a tie. No verified winner means rollover. Anyone may trigger settlement.
Owner control must not change prices, fees, developer wallet, scores or winners, grant free skins
or lives, veto payouts, or withdraw the jackpot. Those enforcement changes belong to the ledger target.

## Hashes and seed privacy

All static ABI encodings use 32-byte big-endian words. `canonicalJSON` sorts object keys and
accepts only bounded JSON values and safe integers; no undefined, sparse arrays, getters, fractions,
negative zero or non-JSON objects. `keccakText` always hashes UTF-8 text, including a text beginning
with `0x`; `keccak256` interprets a `0x` string as bytes. Hashes use the existing vendored
`@noble/hashes` 1.8.0 Keccak-256; SHA-256 of source bytes uses Node's crypto library.

Rules hash is Keccak-256 of UTF-8 canonical JSON:

```
{domain:"PEPE_RUN_RULES_V2", rulesVersion:"peperun-physics/2",
 seedDerivationVersion:2, seedEncoding:"bytes32-hex-lowercase",
 engineSha256, dependencies}
```

`dependencies` maps each imported file path to its SHA-256 in lowercase `0x` form. The check
verifies the full import closure, its bytes and the matching Solidity constant. Updating a shipped
rule requires a new rules version and manifest; updating source and just reusing an admitted hash
is invalid. Terms and policy hashes still commit to their exact published document bytes.

1. Before payment, custody generates 32 CSPRNG bytes `seedSecret`. The admission signs
   `keccak256(abi.encode(keccak256("PEPE_RUN_SEED_COMMIT_V1"), chainId, ledger, wallet, nonce, seedSecret))`.
   The commitment formula is unchanged.
2. The finalized payment supplies immutable entry ID and entry block. Only after `entryBlock + 2`
   is finalized may the server obtain its canonical block hash. No alternative block selection.
3. The derivation is
   `mix = keccak256(abi.encode(keccak256("PEPE_RUN_SEED_DERIVE_V2"), chainId, ledger, entryId, seedSecret, seedBlockHash))`.
   **`seed = mix` in full.** Never convert to `Number`, uint32, a decimal SQL integer, or a short suffix.
   `deriveSeed` preserves the old `{seed,mix}` return shape; both values are now identical bytes32 strings.
4. `buildSeedEvidence` emits domain `PEPE_RUN_SEED_EVIDENCE_V2`, rules/derivation/encoding identifiers,
   chain/ledger/wallet/nonce/entry/session identity, block numbers and hash, commitment, secret, mix, seed
   and finality evidence. Store it once under the entry's chain/ledger/ID, with a uniqueness constraint.
   Reselection is forbidden. A reorg invalidates the run; it does not choose a new seed.
5. `verifySeedEvidence` checks integrity and rejects an old version or extra fields. It does **not**
   prove finality: the verifier must independently check the indexed entry and canonical finalized block.

For obstacle draw counter `c` (starting at zero):

```
block = keccak256(abi.encode(keccak256("PEPE_RUN_COURSE_PRF_V2"), seed, uint256(c)))
u = uint32(bytes4(block))                       // first four bytes, big-endian
boundedDraw = floor(u * n / 4294967296)
```

This is a synchronous keyed PRF. All 256 key bits affect every draw. Truncating an individual
PRF output to select an obstacle does not reduce the key to 32 bits. Draws `2*(id-1)` and
`2*(id-1)+1` select that obstacle's kind and gap; weights, gaps, movement, spawn distance, hitboxes,
scoring and Royal handling are unchanged. In v2, `rngState` is a **draw counter**, not a mulberry
state or key. The seed stays private until terminal sealing. Eight observed obstacles no longer
expose a searchable 32-bit generator state (F1). Visible-course automation is still possible;
this repair does not prove a human is playing.

`redactForBrowser` now recursively removes known private seed/generator fields. `assertRedacted`
checks nested values as well. Transports must use the strict live snapshot schema and filter off-screen
obstacles (`xMm < VIEW_AHEAD_MM`); generic redaction alone is not an authorization boundary.
Never send the seed, secret, mix, RNG state, spawn cursor, gap ticks or world positions while play
or reconnect remains possible. Reveal to the independent verifier only after the witness seals the
terminal input history. The witness receives inputs live, but does not need the seed before sealing.

## Engine/replay interfaces and bounds

`game/engine.mjs` retains `createRun`, `stepRun`, `scoreOf`, `generateCourse`, `serializeState`,
`deserializeState`, `hashState`, `encodeInputs`, `decodeInputs`, `replay`, geometry constants and
cosmetic IDs. New exports include `createPaidRun`, `practiceSeed`, `courseDraw`, `courseBlockHex`,
`validateState`, `verifyCheckpoint` and replay bounds.

* `createPaidRun(seed, royal)` accepts only canonical bytes32 seeds. Production code must use it.
  `createRun(uint32, royal)` remains a **practice-only** convenience: it domain-separates that number
  through Keccak (`PEPE_RUN_PRACTICE_SEED_V2`). It creates v2 physics and never selects an old course.
* `stepRun` is still one 1/60 second tick. Its output is deeply frozen and inputs are not mutated.
  Unrecognized externally supplied state objects are validated before stepping. At the tick cap,
  the runtime must seal with reason `max_ticks`; it must not keep stepping or fabricate a death.
* One run is at most 432,000 ticks (2 hours). Inputs are an Array or Uint8Array of masks 0..3;
  the entire input is validated, including masks after death. Replay always creates tick zero from
  the trusted seed and Royal entitlement. It reports trailing masks after death; verification rejects them.
* RLE is exactly `mask:count` runs with no whitespace, leading zeros or consecutive equal masks.
  Expanded ticks and raw string length are bounded before output allocation. Maximum text length
  is 1,727,999 ASCII bytes. A caller may lower `maxTicks`, never raise it or pass Infinity/NaN.
* Checkpoints have exact keys, booleans, safe bounded integers, canonical seed strings, unique JSON keys/tokens, at most
  16 obstacles and 16,384 UTF-8 bytes. Geometry, relative positions, counters, lives, terminal fields
  and spawn windows must be internally consistent. JSON object key order is not an authorization.
* **A structurally valid checkpoint is not evidence of reachability.**
  `verifyCheckpoint(trustedSeed, trustedRoyal, masks, checkpoint)` replays from zero and compares
  the complete canonical serialization. The independent verifier must check every claimed checkpoint
  against the appropriate input prefix. It must not resume from a claimant's distance/RNG/lives.
* `hashState` remains FNV-1a 64 for fixture/debug compatibility. It is not a cryptographic score proof.
  Witness terminal `stateHash` is `keccakText(serializeState(rebuiltState))`.

For masks indexed 0..N-1, an assigned event at tick `t` changes mask `masks[t]` and is applied by
`stepRun` from engine tick `t` to `t+1`. Tick zero has no event. `eventsToMasks` accepts only
`{seq,tick,action}`, contiguous sequence numbers starting at 1, nondecreasing ticks, and explicit
`jump_start`, `jump_end`, `duck_start`, `duck_end`. Redundant edges and zero-length holds fail.
An ended N-tick run applies only events with `tick < N`; queued events at or after N remain in
its immutable witnessed history and must be accounted for separately. `appliedSeq` is the last
applied event; it must equal what independent replay finds, not what a checkpoint claims.

## Runtime/API wire schemas

`SCHEMAS` and `validate` reject unknown properties, out-of-range values and overlong strings/arrays.
Uint256 values are decimal strings, at most 78 digits and at most `2**256-1`; engine ticks/sequences
are bounded safe JSON integers. Addresses and hashes are lowercase hex.

| Interface | Shape and limit |
| --- | --- |
| `sessionStartRequest` / `sessionOpenRequest` | `{credential,entryId,requestId}`; credential 1..256 chars, request ID 1..128 |
| `sessionStartResponse` / `sessionOpenResponse` | `{sessionId,token,generation,royal,epoch,tickRate,cutoffAtMs,limits,snapshot}`; matches `PaidRuntime.start()` |
| `inputPayload` | array of 1..16 `{seq,action,clientTick}` events, at most 2048 UTF-8 bytes |
| `inputBatchRequest` | transport wrapper `{sessionId,token,events}`, whole wrapper also at most 2048 bytes |
| `inputBatchResponse` | array of 1..16 `{seq,tick,duplicate?}` server assignments |
| `assignedEvent` | persisted/witnessed `{seq,tick,action}`; never accept a client-supplied assigned tick |
| `liveSnapshot` | the existing render snapshot, exact fields, no private seed/cursor fields |

`decodeInputBatch(rawText)` enforces raw bytes **before** parsing and validates `inputPayload`.
It rejects duplicate keys and alternate numeric/escaped token encodings while allowing whitespace
and object key order. The HTTP/WebSocket adapter must cap frames before buffering; validation of an
already parsed object cannot detect excess whitespace or duplicate wire keys. Wrapper transports
can use `parseBoundedJSON` from `game/replay-codec.mjs` before validating their schema. No client may submit a score, position, engine state or seed.

`assignInputTick(clientTick,nextTick,lastInputTick)` admits client ticks within `[nextTick-12,nextTick+6]`
and returns `max(1,clientTick,nextTick,lastInputTick)`. The runtime must enforce input edges, rate limits,
one writer/generation and no rewind. If opposite edges would land on the same tick, its existing
scheduler may move the later edge to the next legal tick before witnessing. Retries return the exact
persisted assignment; they must never reassign an ACKed sequence. Old `seedStatus`/`entryId` fields
in the start response and the former client `{seq,tick,action}` schema are not v3 wire formats.

## Live witness contract

`backend/protocol/witness.mjs` publishes executable hash and sequencing helpers. The independent
witness is an authenticated, durable service operated outside the runtime/score-authority trust domain.
It must accept events while play is live, record its own receipt time, enforce the agreed clock/rate/
generation limits and preserve a single append-only history. A final uploaded replay is not a live witness.

Header `H = {chainId,ledger,sessionId,rulesHash,seedCommitment}` binds the paid entry.
`sessionId = bytes32(entryId)`. Define:

```
R0 = keccakText(canonicalJSON({domain:"PEPE_RUN_LIVE_INPUTS_V1",protocolVersion:3,...H}))
Ei = keccakText(canonicalJSON({seq,tick,action}))
Ri = keccak256(abi.encode(keccakText("PEPE_RUN_INPUT_LINK_V1"), R(i-1), Ei))
```

`initialInputCursor(H)` returns `{seq:0,tick:0,root:R0}`. `advanceInputChain(cursor,events)` returns
`{seq,tick,root}` after 1..16 contiguous assigned events. Splitting a batch must produce the same root.
`clientTick` is an admission hint, not part of the accepted input hash. Assigned tick/sequence/action
are canonical and immutable.

`witnessBeforeClientAck({header,cursor,events,witness,commit})` enforces this order:

1. Runtime durably stages the assigned events for retry (no client ACK yet).
2. `await witness.append({header,previousRoot,previousSeq,events,seq,tick,root})`.
   The witness checks the predecessor against its own durable record, timing and contiguous sequence,
   persists the events/root, then returns exactly `{sessionId,seq,tick,root}` on authenticated transport.
3. The helper validates that receipt, then awaits `commit({request,witnessAck})`, which must durably
   commit the local input rows and witness receipt and return that exact record.
4. Only the resolved `{cursor,acks}` can become a client ACK. A missing/mismatched ACK, failure or
   ambiguous commit returns no success. On recovery query/retry the same assigned batch and root.

Serialize this operation per session. The witness must implement idempotent exact retries, reject
rewrites, sequence gaps, forks, appends after sealing and mismatched session identity. Local commit
must be idempotent and fenced by the runtime generation. The witness keeps its own live clock;
verifier service credentials are not available to the runtime. If the witness is unavailable, pause/fail
closed under the existing bounded disconnect policy; never fabricate or locally substitute its receipt.
The helper is a transport contract, not a deployed witness or a clock oracle.

Terminal record:

```
{inputRoot,lastSeq,lastTick,finalTick,appliedSeq,reason,stateHash,replayHash}
```

Reasons: `death`, `forfeit`, `cutoff`, `max_ticks`, `disconnect`, `invalidated`.
`terminalInputRoot(H,T)` is Keccak of canonical JSON
`{domain:"PEPE_RUN_TERMINAL_V1",protocolVersion:3,...H,...T}`. It includes every ACKed event,
including unapplied queued events. `replayHash` is the already computed store evidence digest;
the store header must **not** include this terminal root in its own hash preimage (no circular hash).
The terminal root travels beside the replay and in a separate immutable witness receipt.

`witnessTerminal({header,terminal,witness,commit})` awaits `witness.seal({header,terminal,terminalRoot})`,
checks `{sessionId,terminalRoot}`, and commits that receipt locally before returning. The witness must
compare the final input cursor to its live log and persist exactly one terminal root. No seed reveal
before this step. The independent replay verifier then validates finality, seed, all witnessed inputs,
clock evidence, termination reason, Royal entitlement, rebuilt checkpoints and final score. Neither
`invalidated` nor a disputed/unwitnessed history may receive a paid score signature.

## Isolated signing and immutable score digest

Admission/Score field layouts are unchanged; EIP-712 domain version is now `3`. See
[verification.md](verification.md). The ledger is the verifying contract, not RunVerifier's address.

`createAdmissionAdapter`, `createScoreAuthorityAdapter`, `createReplayVerifierAdapter` wrap external
HSM/KMS signing callbacks. `signAdmission` only accepts the admission role; admission alone
retains the existing `sign(digest)` adapter interface for the imported admission service. `signScoreAuthority` and
`signReplayScore` each accept **one** role and return `{role,address,digest,signature}`.
`assertServiceRoles(adapters)` rejects a process provisioned with both score authorities. Deploy those
roles under independent operators, identities, key access and storage. Distinct addresses alone do not
prove independence. No adapter or service here invokes both score keys.

Each score adapter requires `claimScore({domainSeparator,sessionId,digest,terminalRoot})`. The backing
store must atomically insert-or-compare under unique `(domainSeparator,sessionId)` and return the exact
record **after durability**. Any different digest or root must fail forever, including changed expiry,
changed score, restart, or concurrent request. Reserve before invoking the KMS; retry after KMS failure
only with the same digest. Independently authorize and verify the terminal receipt **before** calling
this adapter. The callback is a required durable integration, not an in-memory default.

`signScore(adapter,domain,score,{terminalRoot})` is a compatibility name for signing one half.
The old two-adapter call fails with `COMBINED_SCORE_AUTHORITY`. `combineScoreAttestations` only
assembles independently received halves with equal digest and expected distinct addresses; it has no
signing callbacks. It performs structural checks, not ECDSA recovery. Recover/verify both signatures
before relaying, and the contract performs final ECDSA checks. Never issue new expiries for one session.

## Explicit migration and downstream work

There is no silent reinterpretation of stored runs:

| Stored data | Verification path |
| --- | --- |
| `peperun-physics/1`, uint32 seed | `game/versions.mjs` with explicit rulesVersion; archived `game/legacy/engine-v1.mjs` |
| Old seven fixtures | byte-preserved `game/fixtures/replays-v1.json`, checked at every checkpoint |
| Seed evidence `PEPE_RUN_SEED_EVIDENCE_V1` | explicit `verifySeedEvidenceLegacyV1` / `deriveSeedLegacyV1`, audit only |
| Old one-tick `jump` events | explicit `eventsToMasksLegacyV1`; current events reject them |
| EIP-712 v1/v2 signatures | archival digest computation with explicit domain version; v3 contract rejects them |
| New paid runs | rules2, bytes32 seed, evidence2, protocol3, EIP-712 v3, live witness |

Old active runs must stay on their exact old engine/domain or be closed under the existing termination
policy; do not rewrite their rules, seed, input rows, hashes or signature expiry. New admissions must
be blocked until all consumers pin the new hash and services are ready. The migration contains no
invented deployment addresses or replacement signatures. Contract deployments are immutable; use
an explicitly configured new v3 deployment. `deriveSeed(uint256,bytes32,bytes32)` keeps its selector
but **changes its return ABI from uint32 to bytes32**, so regenerate consumers.

Store target: preserve old rows as archived versioned evidence; add bytes32 seed storage, immutable
witness cursors/terminal receipts and digest claims with atomic uniqueness/fencing. Runtime target:
use `createPaidRun`, witness ACK ordering and replay-checked recovery. Independent verifier target:
rebuild from initial state, verify live receipts and forbid reseeding or post-hoc input manufacture.
Admission/ledger/API/wallet targets: pin rules/domain, update ABI/schema and reject version mismatches.
Renderer/site target: ship the small browser import closure and preserve cosmetic/geometry exports.

The component needs no requester input. Production remains blocked pending real chain deployments,
finality/indexer and custody services, durable databases, authenticated independent witness, separately
operated score signers, hosting, rights and legal eligibility approvals. Those are required downstream
services/approvals, not test stand-ins supplied by this target. The check certifies only local behavior;
it neither authorizes paid play nor replaces the independent integrated-system audit.

Run `node game/check.mjs`. Regenerate only intentionally with `node game/tools/make-fixtures.mjs`
and `node game/tools/make-vectors.mjs`; the check never changes an expected fixture to pass a failure.
