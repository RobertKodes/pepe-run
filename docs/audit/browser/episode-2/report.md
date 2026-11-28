# PEPE RUN browser and publication review

**Release decision — blocked.** The free-play build ran locally. The public endpoint returned HTTP 404 “No such site,” and the configured browser fixture found that a paid entry can reach a running server session without sending any player input to it. Paid play and swap have no browser release approval.

Reviewed commit `5acf65cc641bbc1f5951f361d6c7a6027a8990c9`. The reviewed build contained 69 public files plus its manifest, totaling 1,636,407 bytes. The browser-review contributor worked independently of the app, renderer, media, contract, backend and deployment authors and had no production operator access. The [machine-readable report](report.json) records the build manifest digest, browser versions, assertions, frame samples, diagnostics, publication response hashes and screenshot digests.

## Browser coverage

- **Practice** used the built pages and assets over loopback HTTP with the repository’s static handler. The harness sent keyboard input at 1366×768 and browser touchscreen input at 393×852 and 852×393. It checked start, jump, ground contact, duck and release, collision, restart, pause, the local achievement and PB persistence across reload. No wallet or API was required. The default build displayed unavailable jackpot, verified ranking, shop purchases, Royal and swap. The 22 paid controls were disabled.
- **Rendering** used the browser’s Canvas 2D engine with the published atlases. The viewport used the same 912×208 logical area and 800 px of look-ahead in the measured profiles. Controlled snapshots covered the 399.999/400 m and 999.999/1,000 m boundaries, the initial and final worlds, both ground-seam draws, normal and reduced motion, the 21 selectable appearances and the Royal overlay. The collision annotations come from the engine dimensions and sit on the fixture image. The red bounds cover the obstacle frames, with a 30 px gap below the overhead obstacle. A deterministic Royal engine fixture consumed one life on the first collision and died at the next collision. The browser decoded the SFX atlas and scheduled the revive cue from that engine event.
- **Audio** checked that there were no music or SFX requests before opt-in. The probes recorded native media playback and scheduled Web Audio start, jump, duck, landing, death and best cues. The best cue was scheduled 120 ms after the end of the death cue. Mute prevented playback and new cues on restart. Listening and real device playback remain outstanding.
- **Local security and accessibility** checked the static response CSP, `nosniff`, frame-deny headers and browser enforcement against a test-owned inline script. Focus traversal and available names for the canvas and live status were exercised before the keyboard activation failure below. A physical screen-reader pass remains outstanding.
- **Configured flows** used a test-owned HTTPS origin routed by Playwright, built scripts and media, the repository’s EIP-1193/chain, SIWE/API and WebSocket fixtures, and the mounted projection API with controlled projection records. Chromium exercised rejected connection and signing, wrong chain, chain 1, server legal gate closed, account change, all 20 equip actions, Royal current/expired display, and finalized 1/5/10 IMD entry/skin/Royal fixture purchases. The positive leaderboard rendering fixture explicitly converts its epoch payload to a decimal string at the test transport. The unmodified request was exercised independently. Unavailable projections produced unavailable status and empty lists. The shipped swap module passed readiness checks with an approved fixture policy and with an absent policy. All wallet and backend fixture values existed only in the test.

Linux WebKit delivered trusted touch events through its browser input API even though its desktop runtime reported zero touch points. Chromium also exercised held duck with trusted touch start/end. Firefox could launch its controller but failed to open the local content page with both attempted Playwright builds. Its gameplay, media and accessibility coverage is **NOT TESTED**. A supported Firefox host is needed to repeat the browser suite in Gecko.

[Chromium desktop](evidence/chromium-desktop.png) · [Chromium renderer fixtures](evidence/chromium-renderer.png) · [WebKit portrait](evidence/webkit-portrait.png) · [WebKit landscape](evidence/webkit-landscape.png) · [WebKit renderer fixtures](evidence/webkit-renderer.png)

### Measured play sessions

The measurement is the built site's animation-frame meter from start through collision. Samples include automation and screen capture. The Linux WebKit sessions used software rendering. The raw records include p99, dropped simulation time and every observed console and request entry, up to the harness's per-category bound. A long frame is an interval over 20 ms.

| Engine / input profile | Practice | Intervals | Mean ms | p95 ms | Long frames | Dropped ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium 155 desktop keyboard | PASS | 185 | 23.69 | 50.1 | 23 | 203 |
| Chromium 155 portrait touch | PASS | 156 | 28.42 | 100 | 34 | 255 |
| Chromium 155 landscape touch | FAIL | 208 | 21.15 | 33.4 | 23 | 221 |
| WebKit 26.6 desktop keyboard | PASS | 41 | 178.05 | 473 | 35 | 3434 |
| WebKit 26.6 portrait touch | PASS | 93 | 47.43 | 114 | 71 | 309 |
| WebKit 26.6 landscape touch | PASS | 40 | 173.23 | 427 | 35 | 2839 |

The Chromium landscape `practice` result reached the end of the gameplay and PB assertions, then failed on two `ERR_ABORTED` requests for `run.ogg` during the exercise. An earlier portrait run reached the same point and also failed on the request cancellations. Successful range responses, a native `playing` event and the cue schedule were observed. The underlying cause of the range cancellations was not isolated. The WebKit capture utility injects a style to sync animations. The browser blocked it and logged two screenshot-phase CSP messages per profile. Those messages are included in the evidence. The ordinary exercise and intentional inline-script enforcement were checked separately.

## Open browser findings

| Check | Observation and action needed |
| --- | --- |
| `paid-fixture-gameplay` | **Paid release blocker.** A finalized fixture entry and `auth`/`start` succeeded. Space and ArrowDown started local practice while the paid widget read “running” and the fixture received zero input commands. Wire the active paid session to the input path and authoritative snapshots, then exercise input ACKs, Royal, disconnect/reconnect and terminal result through the same controls. [Paid client creation](../../../web/js/app/ui.mjs#L134) · [game controls and renderer](../../../web/js/main.mjs#L115) |
| `leaderboard-api-contract` | **Configured integration failure.** The unmodified POST sent a JSON number for epoch. The mounted API returned 400 `INVALID_ARGUMENT` and the verified list showed “Unavailable right now.” Send the decimal string required by the projection schema. [Board caller](../../../web/js/app/ui.mjs#L150) · [epoch validation](../../../services/projections/validation.mjs#L3) |
| `projection-staleness` | **Freshness disclosure failure.** A `stale`/`PROJECTION_BEHIND` envelope showed a pot and ranking without a freshness label. Preserve the status and expose freshness or suppress the stale figures. [Client response conversion](../../../web/js/app/projections.mjs#L17) |
| `configured-swap` | **Configured-flow failure.** The built panel displayed “no published swap policy” on the connected fixture. The panel supplies `policy: null` itself and reads `ok` while the module returns `available`. The UI has no configuration path to the policy, quote or swap action. Connect the approved operator policy and eligibility and test the real actions before enabling swaps. [Swap panel](../../../web/js/app/ui.mjs#L175) · [module response](../../../web/js/swap/swap.mjs#L59) |
| `wallet-disconnect-inventory` | **Stale ownership display.** The disconnect handler disabled paid entry but left the last finalized inventory and active-Royal copy visible at the state transition. An earlier run also retained “Equipped: Ninja.” Clear the wallet-dependent UI and practice skin when the wallet is cleared. [Wallet state and refresh](../../../web/js/app/ui.mjs#L42) |
| `keyboard-accessibility` | **Keyboard activation failure.** Enter on the focused Sound control kept `aria-pressed=false` and started a run. Preserve native activation of focused interactive controls. [Global key handler](../../../web/js/controls.mjs#L74) |
| `practice-terminal-animation` | **Animation failure.** The obstacle and runner animation fixture advanced. At live practice death the effect atlas remained on its first column while the terminal tick was frozen. Advance the presentation clock for the terminal effect independently of the engine tick. [Effect age calculation](../../../web/js/render.mjs#L427) |
| `practice-game-over-music` | **Audio wiring failure.** Native playback reported the run track, then death and best cues were scheduled. The game-over track never emitted playback. Wire the existing terminal track through the normal event path and exercise the music cues and world track changes in the browser. [Practice audio wiring](../../../web/js/main.mjs#L50) · [track event helper](../../../web/js/audio.mjs#L167) |

The browser probes corroborate selected renderer and admission-gating fixes in the [prior audit triage](../triage/ledger.md). The table above lists integration findings that remain open. The build still discloses that sending 25% of IMD to the sink removes those tokens from circulation while `totalSupply` remains unchanged. The current fixture cannot establish real-chain conservation, replay independence in production, settlement, eligibility or custody.

## Publication and missing evidence

The public root, `/SHA256SUMS` and `/web/js/main.mjs` each returned HTTP 404. The root said “Nothing is published as peperun.imd.site.” Publication and source match therefore failed. A job completion record alone cannot establish hosted content. The script compares actual files to the local SHA-256 manifest when the root and manifest match. [Public site](https://peperun.imd.site/)

| Item | Status | Inputs and remaining action |
| --- | --- | --- |
| `hosted-build` | FAIL | Domain/hosting operator with publisher authorization for the subdomain, release SHA-256 manifest, expected security headers and rights clearance for the distributed art, audio and branding. Repeat the byte comparison against the release build and exercise hosted free play. |
| `physical-ios` | NOT TESTED | A physical iPhone and Safari tester. Record model, iOS and Safari versions. Open the hosted candidate in portrait, start with touch, jump, hold duck, slide off/cancel and verify release, collide, restart and reload PB. Rotate to landscape mid-run, check canvas and controls against safe areas, background the app and confirm pause, then return and resume. Exercise VoiceOver headings, controls, status and focus. Capture a manually played run across 400 m and 1,000 m; the current evidence at those distances comes from controlled renderer snapshots. |
| `physical-android` | NOT TESTED | A physical Android phone and Chrome tester. Record model, Android and Chrome versions. Repeat portrait gameplay, hold/release/cancel, collision, restart, PB reload, mid-run rotation and background/resume. Check the transitions in a long manual run. Check TalkBack headings, controls, status and focus. |
| `listening` | NOT TESTED | Listener with speakers/headphones on desktop, iPhone and Android. Verify silence before opt-in, music and mute, jump and landing cues, death followed by best, game-over music, loops and transitions, and app or audio interruptions. Listen for the Royal revive on the approved rehearsal build. |
| `production-wallet-paid` | NOT TESTED | Real supported wallet providers and operator evidence for signed Sepolia rehearsal/Mainnet descriptors, distinct admission/score/replay/witness and settlement roles, RPC quorum, funded keeper and policy-approved swap route, live API/WebSocket and encrypted storage, eligibility provider and signed security/infrastructure/rights/legal/terms approvals. See the [operations readiness record](../../operations/readiness.json). |

## Reproduction

Run the project’s existing build and supporting component checks from the repository root.

```sh
node tools/build-site.mjs
node web/tests/render/check.mjs
node web/tests/app/check.mjs
node services/projections/check.mjs
```

The build, 10 renderer groups, 13 app groups (including 22 practice tests) and 19 projection tests exited 0. The fixture and actual browser run use the same `dist/SHA256SUMS`. Use a Playwright-compatible host with browser system dependencies, including WebKit graphics and GStreamer media plugins. Install tooling and browsers in scratch, or pass the entry point of an existing matching Playwright Core installation.

```sh
npm install --prefix test/scratch/browser-tooling --no-save playwright-core@1.64.0-alpha-1790635538000
export PLAYWRIGHT_BROWSERS_PATH="$PWD/test/scratch/browser-engines"
node test/scratch/browser-tooling/node_modules/playwright-core/cli.js install chromium firefox webkit
node test/browser-review/run.mjs --driver test/scratch/browser-tooling/node_modules/playwright-core/index.mjs
node docs/audit/browser/check.mjs
```

Use repeated `--browser ENGINE` or `--browser ENGINE=/path/to/executable` to run selected engines in matching environments. Use `--output` for separate scratch directories and `node test/browser-review/merge.mjs OUTPUT INPUT INPUT [INPUT...]` to combine compatible reports and verify their screenshot hashes. The runner writes report JSON and bounded PNGs before returning a nonzero exit for failures or incomplete tests. The structure check validates the checked-in report and evidence, and prints the recorded failures and omissions with release approval false.

The review files live under `docs/audit/browser/` and `test/browser-review/`. `check.mjs` validates the report schema, status consistency, scope coverage, and PNG sizes and hashes. The runner uses `gameplay.mjs` for browser inputs and diagnostics, `render-fixtures.mjs` for native renderer and Royal fixtures, `configured.mjs` for the controlled wallet/API transport, and `publication.mjs` for the public comparison. The optional merger verifies input evidence and keeps any nonzero probe outcome.
