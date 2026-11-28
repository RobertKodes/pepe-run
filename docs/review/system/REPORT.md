# PEPE RUN — integrated system check (target `system-check`, batch `e3-continue`)

Trunk commit checked: `c9a2083452dada411fa476537af6f965c7bcf424` (import-source, arcade-launch-fit and
winner-delivery landed). Node v22.23.3, forge 1.9.0 (this machine; the verifier pins 1.8.3), Slither 0.11.6.
All runs offline from the repository root. No file outside `docs/review/system/**` was changed. The machine-readable
version is `report.json` next to this file.

## Summary

| area | result |
|---|---|
| Contracts (`forge build`, `forge test`, `forge fmt --check`) | green: 104 passed, 0 failed, fmt clean |
| Slither High-only | **5 High (reentrancy-balance), src/RunArcade.sol** → defect SYS-D1 |
| `npm test` | 215 passed, 1 failed (stale indexer ABI) |
| `npm run check` (offline lane) | 18 steps pass, 13 fail: media/ or script/vendor missing, or code/pins still on the old ABI |
| `npm run test:game` | 38 passed, 0 failed |
| `script/check-artifacts.mjs` | not on the trunk (deploy-config target still working) |
| Headless engine play | all five properties hold; no engine defect |

## Commands

| command | exit | passed | failed | failure (file:line) |
|---|---|---|---|---|
| `forge build` | 0 | ok | 0 | 44 forge-lint notes in src/ and test/, none blocking |
| `forge test` | 0 | 104 | 0 | 7 suites: RunArcadeTest 43, ContractAuditPoC 24, RolesAndPauseTest 15, RunVerifierTest 13, WinnerDeliveryTest 7, 2 invariants |
| `forge fmt --check` | 0 | ok | 0 | |
| `npm test` | 1 | 215 | 1 | `services/indexer/test/abi.test.mjs:13` (assert :15) "every RunArcade event matches src/RunArcade.sol": `13 !== 9` |
| `npm run check` | 1 | 18 steps | 13 steps | listed below |
| `npm run test:game` | 0 | 38 | 0 | |
| `node script/check-artifacts.mjs` | n/a | — | — | file not present |
| `slither .` (High only) | 255 | — | 5 | SYS-D1 |

Every component `check.mjs` (run through `npm run check` and also run directly for the two the aggregate skips):

| check | exit | pass | fail | cause |
|---|---|---|---|---|
| backend/admission | 0 | 12 | 0 | |
| backend/protocol | 0 | 13 | 0 | |
| backend/runtime | 0 | 23 | 0 | |
| backend/store | 0 | 15 | 0 | |
| docs/audit/contracts | 1 | 93 | 51 | stale: `check.mjs:37` copies no `test/launch`, so `ArcadeDeploy.sol` (imported by `test/arcade/RunArcade.t.sol:7` and `test/audit-contracts/ContractAudit.t.sol:18`) is not found; the 33 per-finding "did not pass" lines follow from that build failure; `:122` sha pins, `:149-157` ABI/bytecode (function count 52 vs 45, old 5-argument constructor), `:178` prepared artifacts, `:206` fork fixture; `testFork_POC_RealIMD_PurchasesCollusionSettlement` was removed in eea4dae |
| docs/audit/score-security | 0 | ok | 0 | |
| docs/audit/system | 0 | 23 | 0 | |
| docs/audit/browser (skipped by the aggregate, `tools/check.mjs:147`) | 1 | 0 | 1 | path: `ENOENT lstat 'media'` |
| docs/audit/browser/episode-2 (archive) | 0 | ok | 0 | |
| docs/operations | 1 | 0 | 1 | stale: `docs/operations/check.mjs:18` sha256 pin of `src/RunVerifier.sol` (39ca7f88… vs a28860d2…, reformatted) |
| game | 0 | 13 | 0 | |
| script | 1 | 35 | 3 | path: vendored solc missing (`script/vendor/solc/...br`), deploy plan blocked (exit 1 not 3); stale: `deployments/compiled/standard-json-input.json` RunVerifier.sol source differs |
| services/api | 0 | 26 | 0 | |
| services/indexer | 1 | 19 | 1 | stale: `services/indexer/test/abi.test.mjs:15`, `services/indexer/abi.mjs` has 9 events, contract 13 |
| services/projections | 0 | 19 | 0 | |
| services/settlement/check-chain | 0 | ok | 0 | |
| services/settlement | 0 | 8 | 0 | |
| services/verifier | 0 | 11 | 0 | |
| test/arcade | 0 | 43 | 0 | |
| test/artifact-refresh | 1 | 7 | 8 | path: vendored solc missing (5); stale: committed artifacts and manifest on the old constructor/bytecode (3) |
| test/assembled-recovery | 0 | 4 | 0 | |
| test/canonical-recovery | 1 | 39 | 1 | its own 20 tests pass; it re-runs services/indexer/check.mjs (stale ABI above) |
| test/evidence-transport | 0 | 79 | 0 | |
| test/integration | 1 | 0 | 1 | path: `test/integration/check.mjs:15` site build fails at `tools/site-graph.mjs:35` (`media` missing); behind it `test/integration/lifecycle.mjs:119` still deploys the old 5-argument constructor |
| web/js/chain | 0 | 26 | 0 | passes only against its own old-bytecode fixture (`web/js/chain/test/fixture.mjs:55,71`) |
| web/js/swap | 0 | 21 | 0 | |
| web/tests/app | 1 | 11 | 2 | path: `media/logo/favicon-32.png`, `media/characters/characters.json` |
| web/tests/native | 1 | 0 | 1 | path: `media/backgrounds/backgrounds.json` (via session check) |
| web/tests/panels | 1 | 16 | 2 | path: prior suites app and session |
| web/tests/render | 1 | 0 | 1 | path: `media/characters/characters.json` |
| web/tests/session | 1 | 0 | 1 | path: `media/backgrounds/backgrounds.json` |
| aggregate node tests (26 files) | 1 | 214 | 1 | the indexer ABI test |
| aggregate offline Forge | 0 | 104 | 0 | |

## Failure classification

**Path left out of the trunk** (`media/**` and `script/vendor/**` were excluded by import-source on purpose):
web/tests/app, session, native, render, panels; test/integration; docs/audit/browser; the solc parts of
script/check.mjs, test/artifact-refresh and tools/check.mjs. These need the published media and the vendored
compiler restored to the trunk, or the checks pointed at where they live. No code defect behind them was seen.

**Code, ABI or bytecode still on the old constructor** (`constructor(verifier, admissionAuthority, scoreAuthority,
replayVerifier, token)` with immutable roles, before configureRoles/pause/claim):

- `services/indexer/abi.mjs` RUN_ARCADE_EVENTS: 9 of 13 events (target indexer-events owns it).
- `deployments/compiled/RunArcade.json`, `standard-json-input.json`, `deployments/manifest.json:80` (target deploy-config).
- `web/js/chain/pinned.mjs:53`, `web/js/chain/build-pinned.mjs:18`, `web/js/chain/contract.mjs:95-107`: the dapp
  reads the three roles as **immutables** at old bytecode offsets and checks a masked runtime hash. Against any
  deployment of the current RunArcade, `verifyDeployment` fails (CODE_MISMATCH / IMMUTABLE_MISMATCH), so paid play
  in the browser is blocked until this is regenerated from the new artifacts and changed to read storage roles
  and `rolesConfigured()`. No target in this batch owns `web/**`. **This is the most important open item outside the contracts.**
- `web/js/chain/test/fixture.mjs:55,71,85`: the fixture serves the old getters, which hides the drift.
- `test/integration/lifecycle.mjs:119`: deploys with the old 5-argument constructor.
- `docs/audit/contracts/check.mjs` and `docs/operations/check.mjs`: episode-3 pins (copy list, sha256, ABI, bytecode, fork test).
  They need re-pinning by the review targets.

**Defect**

- **SYS-D1: Slither High `reentrancy-balance` ×5 in `src/RunArcade.sol`.** `_collect` reads `balanceBefore`/`payerBefore`
  (:322, :325) and compares them after the external `transferFrom`/`transfer` (:328, :335) at :330-331 and :336;
  `claim` reads `bal0`/`win0` (:427-428) and compares them after the transfer (:429) at :430. Both paths run under
  `nonReentrant` and IMD is the pinned token, so it is not exploitable as written. The verifier's Slither pass still rejects any
  High finding, so the contracts cannot be accepted as they stand. Fix in `src/` (restructure the exact-delta checks so the detector
  does not fire, without weakening them). Test: `slither . --exclude-informational --exclude-optimization --exclude-low --exclude-medium`
  must end with "0 result(s) found".

## Headless engine play (`game/engine.mjs`, replay codec)

Script: an autopilot that searches ahead over the held masks 0/1/2 (jump = 1, duck = 2). It was run with
`node test/scratch/play.mjs 700` (scratch, not committed) on seed `0xa5…a53c…3c`.

| property | measured | holds |
|---|---|---|
| jump and duck script past three speed steps | 3,896 ticks, alive at 700 m; 152 jump ticks (31 jumps), 136 duck ticks; 31 ground obstacles and 10 overheads passed; levels 0-4 reached (step every 150 m) | yes |
| distance rises with speed | speed 7,000 → 8,875 → 10,750 → 12,625 → 14,500 mm/s at 0/150/300/450/600 m, 15,759 at the end, monotonic; first 10 s 74.5 m, last 10 s 146.4 m | yes |
| same seed and inputs replay to the same metres | `encodeInputs` gives 393 bytes, `decodeInputs` round-trips exactly; `replay` and `replayVersioned` both give 700 m, `hashState` identical, 0 trailing inputs; another seed with the same inputs gives 44 m | yes |
| Royal gives exactly one extra life | idle run: plain dies at tick 251 (30 m), livesLeft 0; Royal starts with livesLeft 1, is saved at tick 251 (the plain death tick), dies at tick 330 (39 m) with livesLeft 0; `royal` must be a boolean (1, 2 and "true" rejected), so lives cannot stack; Royal unused on the clean 700 m run, same 700 m | yes |
| a skin changes no outcome | `playerHitbox(0..20)` yields only the two boxes (standing, ducking) for all 21 ids; `createRun`/`stepRun`/`replay` take no skin and the state has no skin field; out-of-range ids rejected | yes |

The engine's own suites agree: `npm run test:game` 38/38, `game/check.mjs` 13/13.

## Open items

1. SYS-D1 (src, Slither High): blocks the verifier until fixed.
2. Restore `media/**` and `script/vendor/**` to the trunk (or re-point the checks); until then 9 web/integration/solc checks cannot pass.
3. Regenerate the old-ABI consumers: indexer ABI (indexer-events), deployments/compiled + manifest (deploy-config),
   **web/js/chain pinned immutables and verifyDeployment (unowned in this batch)**, test/integration/lifecycle.mjs:119.
4. Re-pin docs/audit/contracts/check.mjs and docs/operations/check.mjs to the current sources (review targets).
5. Live-only lanes (fork, browser, Sepolia, mainnet) were not run: offline only, as the brief requires.
