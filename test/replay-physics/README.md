# Physics/2 replay conformance

`PhysicsV2.genesis(seed, royal)` uses the opened bytes32 course seed and the
Royal flag captured at entry purchase. An already purchased entry retains that
flag across a weekly boundary. The later RunVerifier integration must compute
the genesis commitment itself and keep the latest verified commitment with the
entry identity and its authenticated transcript cursor. Pass that commitment,
the matching prior state and the corresponding 1–256 held-mask bytes to
`advance`. On success, persist the new commitment and cursor together.
The commitment uses Solidity ABI encoding and a physics/2 domain hash. The
JavaScript JSON state hash serves a separate protocol and has a different format.

The kernel derives presentation fields from continuation state. Current speed is
`speedAt(distanceMm)`, height is `yQ8 >> 8`, and ducking means zero height in
Q8 with the duck bit held. The obstacle PRF counter is twice the number of spawned
obstacles. Relative positions are signed differences of world and player
positions. The engine's absent save and death ticks map to zero save tick
and zero killer ID in Solidity. A nonzero killer ID implies death on the
current tick. The score in whole metres rounds down.

Death rejects all additional masks. A surviving run can reach exactly 432,000
ticks. The finalizer accepts death, max_ticks, forfeit and cutoff with the
physics constraints in `checkTerminal`. Forfeit and cutoff require external
evidence, including timing for cutoff. Input authenticity, entry eligibility,
score publication and payout remain the caller's responsibility.

Regenerate the vectors with `node test/replay-physics/generate.mjs` and verify
the pinned file with `node test/replay-physics/generate.mjs --check`. The
generator runs the existing JS engine from genesis, including a surviving run
to the tick limit. Foundry replays the short vectors from genesis and the
speed-cap and tick-limit windows from pinned JS prior states. The latter windows
test the continuation boundary without charging the Solidity test for the full
two hours of ticks.

Run the scoped Foundry suite with
`forge test --offline --match-path 'test/replay-physics/*.t.sol'`.
Run the same suite with `--match-test testMeasurements -vv` for fixture gas and
deployed harness size. Gas includes the external harness call, its ABI
encoding and decoding, and prior-state authentication. It excludes transaction
intrinsic gas, transcript verification and persistence. The harness size
includes its ABI wrappers and measures the inlined kernel in a local fixture.
