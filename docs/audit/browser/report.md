# Independent assembled browser retest — repair-e3

Reviewed 2026-11-28T19:14:47.321Z; source commit `4afe05a390d33395f58137fe9bba8ced7786dec2`. Static SHA256SUMS SHA-256: `8b04fa297cf3c610c331710b1cd9332f85b1f5d0fd3da425512a95b17c27bb36`. Source pin manifest SHA-256: `bf9e31a8e775132c15fbeec32c3814d44f97d997155ad0db9139e8fcce343c15`.

**freeBuildReady: false. paidRelease: false. Release approved: false.** The integrity checker can pass while gameplay findings and release blockers remain open.

This contributor changed audit tests and evidence only. The episode-2 report, checker and eight screenshots remain byte-for-byte in [episode-2](episode-2/report.md), including its original failures and source identity. New evidence never overwrites that history. No site was deployed, no release operator values were supplied, no production paid gate was opened, and no new media or deployment job was purchased. All six existing media packs were reused.

The exact default static build is pinned by [SHA256SUMS](SHA256SUMS); [source-manifest.json](source-manifest.json) binds the production source, backend, contracts, compiled artifacts, integration fixtures, browser harness and build tools. The checker reconstructs default build transformations, checks all emitted hashes, source file-set drift, screenshot bytes, prior-episode preservation and required test cases. It needs no Playwright installation to verify retained evidence. It does not rerun a browser or certify a release.

## Browser execution

| Engine | Browser version | Driver | Result | Limits |
|---|---|---|---|---|
| chromium | 145.0.7632.6 | 1.58.2 | PASS | Headless native engine; touch is emulation |
| firefox | unavailable | 1.58.2 | NOT TESTED | Playwright reported missing system libraries. |
| webkit | unavailable | 1.58.2 | NOT TESTED | Playwright reported missing system libraries. |

Chromium desktop is 1366×768 at DPR 1, portrait 393×852 and landscape 852×393 at DPR 2. Touch traces come from browser-native touchscreen taps and CDP hold/cancel, not dispatchEvent. Frame samples describe this short headless run, not sustained device performance. Screenshots show actual canvas and mounted UI; renderer composites are explicitly controlled fixtures.

| Profile | Frames | FPS | p95 ms | p99 ms | Long frames | Dropped ms |
|---|---:|---:|---:|---:|---:|---:|
| chromium-desktop | 250 | 60 | 16.8 | 16.8 | 0 | 0 |
| chromium-portrait | 250 | 60 | 16.8 | 16.8 | 0 | 0 |
| chromium-landscape | 250 | 60 | 16.7 | 16.8 | 0 | 0 |

## Rechecked findings

- **BR-01: fixed (medium) — Focused Enter preserves native Sound activation.** Focused Sound activates without starting practice; gameplay explicitly focuses Play, then leaves button focus before game keys. Evidence: `chromium-desktop/keyboard-accessibility`.
- **BR-02: fixed (medium) — Terminal effect animates with frozen physics.** Capture begins before collision; effect atlas offsets advance while terminal simulation tick stays fixed. Evidence: `chromium-desktop/practice-terminal-animation`.
- **BR-03: fixed (medium) — Game-over and world audio are wired.** Native playback/time advancement of menu, all three worlds, game-over and jackpot; 16 cues decoded/scheduled. Resume reuses world element. Browser evidence is not human listening. Evidence: `chromium-desktop/practice-game-over-music`, `chromium/six-media-packs`.
- **BR-04: open (low) — Landscape music request cancellation churn.** run.ogg requests can be aborted during exercise rather than deliberate reload. No page exception or audio silence established; focused rapid cancel/re-enable recovered native playback. Transport diagnostic remains visible. Evidence: `chromium-landscape/practice`, `chromium/six-media-packs`.
- **BR-05: open (critical) — Paid native inputs rejected before server transport.** An entry executes and the real mounted API starts a paid runtime. Trusted keyboard, mouse pad and portrait/landscape touch input produce zero input frames. web/js/app/ui.mjs:704 noteEvent queues trust reset between native capture/bubble callbacks, before controls consume it. Browser microtask ordering is recorded in metrics; practice remains frozen. Synthetic unit dispatch misses this boundary. Keep paid play closed; replace transient trust flag with trust bound to the actual event, then rerun real browser input and malicious-event tests. Evidence: `chromium-fixture/paid-fixture-gameplay`, `chromium-mounted/mounted-purchase-runtime-input`, `chromium-mounted/mounted-paid-touch-portrait`, `chromium-mounted/mounted-paid-touch-landscape`.
- **BR-06: fixed (medium) — Leaderboard epoch request reaches real API unchanged.** Decimal-string epoch from the shipped client, HTTP 200. No body cast in test transport. Mounted SQLite indexer/projections return a finalized independently attested score. Evidence: `chromium-fixture/leaderboard-api-contract`, `chromium-mounted/mounted-api-projections`.
- **BR-07: fixed (medium) — Projection staleness is visible.** Scripted stale envelope and real aged indexer/projection show freshness warnings rather than unlabelled current values. Evidence: `chromium-fixture/projection-staleness`, `chromium-mounted/mounted-projection-staleness`.
- **BR-08: fixed (medium) — Disconnect clears inventory and late readiness cannot restore it.** Immediate Classic-only disconnected view, Royal cleared, paid controls disabled. A held deployment response released after disconnect cannot restore the old account. Evidence: `chromium-fixture/wallet-disconnect-inventory`, `chromium-fixture/wallet-cancellation-race`, `chromium-mounted/mounted-disconnect-inventory`.
- **BR-09: fixed (medium) — Full configured swap UI is mounted.** Explicit test policy and scripted RPC exercise inputs, live quote, cap, slippage, deadline, refusal, stale block, failed simulation, bad receipt, successful capped receipt, account cancellation and ineligibility. Default page without a real published policy stays unavailable. No live swap/fork/eligibility approval is inferred. Evidence: `chromium-swap-fixture/full-configured-swap`, `chromium-fixture/configured-swap`.
- **BR-10: open (high) — Public site is not published candidate.** Separate network probe of https://peperun.imd.site/, /SHA256SUMS and /web/js/main.mjs returns 404 No such site. Local HTTP security headers do not establish hosted headers. Evidence: `chromium-desktop/csp`.
- **BR-11: open (medium) — Cross-engine and physical-device evidence incomplete.** Both installed engine launches were attempted; missing system runtime dependencies prevented execution. Chromium touchscreen emulation is not physical Safari/iOS or Android, and an injected provider is not a wallet extension. Evidence: `firefox-desktop/practice`, `webkit-desktop/practice`.

## Configured test boundaries

The main mounted scenario uses createApplication, actual admission and API validation, five SQLite databases, the chain indexer/projections, the compiled contracts in an EthereumJS EVM, independently running replay/score processes, witness evidence and settlement. Browser HTTP/WS requests use the same mounted application handlers through a secure virtual-origin Playwright transport. Configured fixture pages change only the API/deployment/policy metadata and matching connect-src allowlist; the default-build screenshots and manifest use the unmodified assembled output. Bodies are not recast or replaced. RPC block production/finality, signer/KMS/custody/eligibility/approval peers and wallet identities are test fixtures, with no production authority. The minimal FixtureIMD has no name/symbol getters; the wallet test adapter supplies only those two display metadata calls. Purchase calldata/storage/signatures execute in the real EVM. The clock is controlled and browser Date.now is aligned for SIWE. It is neither a live Ethereum fork nor TLS/network/operator validation.

A separate scripted chain/provider scenario equips all 20 permanent skins, checks prices 1/5/10, purchases a 5-IMD skin and 10-IMD Royal, account changes, expiry, disconnect and a delayed-readiness cancellation. The assembled EVM/SQLite scenario independently buys a skin/Royal/entry, verifies witness-backed score projections and Royal expiry retaining skin 7. Royal revival consumes exactly one life in the engine renderer fixture. Achievements remain visibly local/unverified/no-reward or verified paid as appropriate.

The full swap scenario uses the real shipped policy loader, wallet session, form and swap client with recorded code and scripted live RPC responses/receipts. It tests the configured UI end to end; it does not establish real liquidity, execution price, eligibility or approvals. No published policy is shipped, so the default swap UI correctly remains unavailable.

All six packs (logo, characters, backgrounds, obstacles, SFX, music) decode in Chromium. Run/duck/jump poses and obstacle frames advance, 21 skin rows share collision bounds, Royal overlays preserve the equipped row, and both background transitions and reduced motion are checked. Native playback advances across all six music files and SFX schedules all 16 event cues; death precedes best with 120 ms gap. Audio/world boundary tests use the actual modules with controlled scene changes; no claim of human hearing or manual survival to 1000 m is made.

## Every check

| Context / case | Status |
|---|---|
| chromium-desktop/practice-terminal-animation | PASS |
| chromium-desktop/practice-game-over-music | PASS |
| chromium-desktop/practice | PASS |
| chromium-desktop/keyboard-accessibility | PASS |
| chromium-desktop/csp | PASS |
| chromium-portrait/practice | PASS |
| chromium-portrait/touch-cancellation | PASS |
| chromium-landscape/practice | FAIL |
| chromium-landscape/touch-cancellation | PASS |
| chromium/renderer-fixtures | PASS |
| chromium/royal-revive-audio | PASS |
| chromium/six-media-packs | PASS |
| chromium-fixture/configured-projections | PASS |
| chromium-fixture/wallet-reject-switch-gate | PASS |
| chromium-fixture/configured-shop-royal | PASS |
| chromium-fixture/swap-client-policy | PASS |
| chromium-fixture/configured-swap | PASS |
| chromium-fixture/paid-fixture-start | PASS |
| chromium-fixture/paid-fixture-gameplay | FAIL |
| chromium-fixture/wallet-account-change | PASS |
| chromium-fixture/configured-shop-purchases | PASS |
| chromium-fixture/wallet-disconnect-inventory | PASS |
| chromium-fixture/wallet-cancellation-race | PASS |
| chromium-fixture/configured-transport | PASS |
| chromium-fixture/projection-staleness | PASS |
| chromium-fixture/leaderboard-api-contract | PASS |
| chromium-swap-fixture/full-configured-swap | PASS |
| chromium-mounted/mounted-api-projections | PASS |
| chromium-mounted/mounted-purchase-runtime-input | FAIL |
| chromium-mounted/mounted-paid-touch-portrait | FAIL |
| chromium-mounted/mounted-paid-touch-landscape | FAIL |
| chromium-mounted/mounted-disconnect-inventory | PASS |
| chromium-mounted/mounted-projection-staleness | PASS |
| chromium-mounted/mounted-royal-expiry | PASS |
| chromium-mounted/mounted-application-lifecycle | PASS |
| firefox-desktop/practice | NOT TESTED |
| firefox-portrait/practice | NOT TESTED |
| firefox-landscape/practice | NOT TESTED |
| webkit-desktop/practice | NOT TESTED |
| webkit-portrait/practice | NOT TESTED |
| webkit-landscape/practice | NOT TESTED |

Every measurement, error, HTTP/WS operation, trusted input and media event is retained in report.json. The paid native event ordering is capture → microtask → bubble, with trusted=true at capture and bubble but zero outgoing input frames; the trust guard resets before the paid control handler. Never treat a successful purchase/start as successful paid gameplay.

## Public publication and absent evidence

The separate 2026-11-28T19:14:47.321Z probe returned **FAIL**. /: HTTP 404, byte match false; /SHA256SUMS: HTTP 404, byte match false; /web/js/main.mjs: HTTP 404, byte match false. Local static serving is not publication evidence.

- **physical-ios: NOT TESTED.** An iPhone running Safari and a tester. Repeat touch jump/hold duck/cancel, pause on app switch, PB reload, portrait/landscape rotation, safe-area and audio-interruption checks on the published candidate. Record device, OS and Safari version.
- **physical-android: NOT TESTED.** An Android phone running Chrome and a tester. Repeat touch jump/hold duck/cancel, pause on app switch, PB reload, portrait/landscape rotation and audio checks on the published candidate. Record device, OS and Chrome version.
- **listening: NOT TESTED.** A listener with speakers/headphones on desktop and both phones. Verify opt-in, mute, music and cue audibility, landing, impact followed by best, Royal revive, volume balance and discontinuities at loop points and app interruptions.
- **hosted-build: FAIL.** A domain/hosting operator, published candidate URL with the expected CSP, and a release manifest identifying the exact deployed build. Re-run byte comparison and smoke tests after publication.
- **production-wallet-paid: NOT TESTED.** Real supported wallets and Sepolia rehearsal evidence, signed deployment descriptors, independent signer and witness operators, finalized RPC quorum, approved funded settlement and swap routing, live API and storage, eligibility, security, infrastructure and media/IP/legal approvals. See docs/operations/readiness.json.

Explicitly untested: Physical iOS Safari; Physical Android Chrome; Human listening, volume mix, acoustic loop quality and real interruption behavior; Real MetaMask and Rabby extension flows; Live Sepolia purchases/score/weekly settlement; Ethereum mainnet-fork purchases or swaps in this browser run; Production operators, TLS ingress, credentials, storage, latency, load, sanctions/age/location/terms decisions; Long manual survival to world boundaries (renderer/audio fixtures cover the boundaries); Production full weekly lifecycle and wall-clock rollover (controlled-clock local EVM/SQLite fixture only); Complete successful paid gameplay (native inputs fail before transport).

Missing release inputs: Domain/hosting operator and an exact published manifest; Real supported wallet extensions and testers with iOS/Android devices and speakers/headphones; Sepolia deployment/token/RPC and funded rehearsal wallets; Independently operated admission/score/replay/witness/custody signers, encrypted storage, finality quorum, durable API/database/runtime and settlement operators; Valid published swap policy and eligibility service plus mainnet-fork evidence; Legal eligibility, media/IP rights and release approvals; values remain unset in shipped deployment descriptor.

The 50/25/25 split and developer address remain unchanged. The authorized 25% sink transfer removes circulating tokens to 0x000000000000000000000000000000000000dEaD; **totalSupply remains unchanged**. Sunday 20:00 UTC close, existing score cutoffs/ties/rollover, permanent skins and Royal weekly expiration were preserved by reviewing the existing implementation; this audit adds no administration power.

## Reproduction

Install Playwright into test/scratch and download engines with TMPDIR and PLAYWRIGHT_BROWSERS_PATH pointed at scratch. Run the commands recorded in report.json. The browser probe intentionally exits 1 for failures/unavailable evidence. Run `node docs/audit/browser/check.mjs` to check integrity, and `node test/browser-review/checker-negative.mjs` to verify source/manifest/missing-case/screenshot/archive/approval mutations are rejected. A new production source change requires rebuilding and rerunning; merely rewriting hashes cannot provide new browser evidence.
