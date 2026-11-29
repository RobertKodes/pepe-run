# E5 protocol envelope: can F-01/F-02/F-03/CR-03 close inside RunVerifier + RunArcade?

**Verdict: `gates.protocol = blocked`.** Machine-readable detail: `report.json`. Reproduce with
`node test/protocol-envelope/check.mjs` (reruns 10 forge fixture tests offline); regenerate the report with
`node test/protocol-envelope/report.mjs`. Evidence class: **fixture** only (mock IMD, local EVM). No fork or live evidence. Nothing deployed; `src/` is unchanged; production ranking is unchanged; paid admission stays closed.

## What was built and measured
- `gen.mjs` runs the existing JS engine with a reactive pilot to a surviving 432,000-tick physics/2 transcript (129,119 m), with the seed derived exactly as `RunVerifier.deriveSeed` does. It writes `EnvelopeData.sol`.
- `Envelope.t.sol` replays all 432,000 ticks from authenticated genesis through all 1,688 256-tick chunks with the existing `PhysicsV2`, in a prototype host (`EnvelopeProto.sol`). Every chunk commitment equals the JS engine's. It also runs the real `LiveInputs` journal over 120 windows plus a seal using simulated time (`vm.warp`), never waiting.

| Measure | Value | Class |
|---|---|---|
| Replay transactions | 1,688 (256 ticks each) | measured |
| Replay exec gas total / avg / max per tx | 1,619,019,527 / 959,135 / 1,136,220 | measured |
| Replay tx gas incl. calldata (standard / EIP-7623 floor) | 1,679,022,887 / 1,715,855,927 | measured + arithmetic |
| Calldata per replay tx | up to 2,884 B (prior State + masks) | measured |
| PhysicsV2 marginal / fixed per call | 2,938 gas per tick / 159,457 | measured fit |
| Journal: begin / window max / seal / total tx gas | 85,242 / 101,485 / 66,751 / 14,867,155 | measured |
| Serial signatures | 121 (each needs the previous prefix mined) | measured |
| Code size: RunArcade, +replay, +journal | 13,893; 20,645 (limit 24,576); ~27,388 | measured; last extrapolated |
| Full replay in blocks | ≥68 blocks / 816 s at assumed 30M gas, 12 s slots | extrapolated |
| Cutoff needed for CR-03 | 7,200 + 768 finality + 816 = 8,784 s (now 1,800 s) | extrapolated |

Gas-price sensitivity (replay only, floor-aware): `gas × gwei / 1e9` ETH = 0.172 (0.1 gwei), 0.858 (0.5), 1.716 (1), 8.579 (5), 34.317 (20), 85.793 (50). No ETH/IMD price is used (no oracle), so cost is not compared to the pot in currency; the pot gains only 0.5 IMD per entry.

## Failure reproductions (all fixture)
Both score signers offline (pot rolls over, late signatures rejected); collusion crowns 129,600 m (above any reachable 129,119 m); custodian-withheld seed (cursor never opens; current ledger never checks an opening); missed 30 s window (run permanently unsealable); cross-entry transcript (signature rejected, other seed dies at tick 348, commitment does not authenticate); operator-chosen late checkpoint (accepted by the library, forges 129,616 m; genesis-anchored cursor rejects it); CR-03 (last entry has 1,801 s, max 108,060 ticks).

## Why blocked
1. Cost: a verified run is about 1.7 billion gas over 1,688 transactions; it does not fit the immutable economics without a payer, bond or optimistic design that the brief does not authorise.
2. Size: replay fits in RunArcade (3,931 B headroom), but the journal does not. RunArcade embeds the verifier runtime for its codehash pin, so logic placed in RunVerifier also grows RunArcade.
3. Seed: secrecy needs a custodian during play who can withhold (F-03 liveness) or leak the whole course. A blockhash-only seed is public before play. The 256-block blockhash window also needs a prompt capture transaction.
4. CR-03 needs a cutoff of about 8,784 s before close, a product change to the Sunday 20:00 UTC close tradeoff.
5. Bots: a reactive pilot that never reads the seed survives to the cap, and distance depends only on survival ticks, so all survivors tie (earliest entry wins). A legal automated replay is not evidence of a human player; the two-signature path is not censorship resistant.

## Unresolved decisions
Who pays and whether bonds are allowed; optimistic challenge versus replay of every entry; the entry cutoff; seed custody and the remedy for a withheld secret; the tie rule; legal and policy stance on automated play. Listed in `report.json`.
