# PEPE RUN integrated game review

Integration and paid release are **on hold**. The current physics/2 practice build passed desktop keyboard and emulated mobile touch runs in headless Chromium. The current artifact, local EVM lifecycle and SQLite recovery checks passed. The public hostname responded over HTTPS with 404 for the page, build manifest and game module.

## Evidence

- **Fresh browser:** Chromium 158.0.8127.0 ran the built site with the shipped media. The three practice runs reached 30.057 m at tick 251 and restored the 30 m local best after reload. The desktop browser played the menu, run and game-over tracks and scheduled the expected cues. This was an instrumented playback check. No person listened to the audio.
- **Fresh browser with runtime fixture:** Keyboard and emulated touch resumed after one reconnect. The portrait case also rotated to landscape with a touch held and verified the release and continued music clock. Both sessions ended at 42.100 m on tick 348 with one Royal save and matching replays. Transport, session credentials and the witness were fixture-controlled.
- **Wallet adapters:** Injected EIP-6963 announcements exercised MetaMask and Rabby discovery, explicit connection, network switching and disconnect. No real browser extension or paid wallet was used. The default build kept all 22 paid controls disabled.
- **Local fixtures:** The current pair reproduced byte-for-byte in the artifact suite. The assembled lifecycle used the two current contracts, SQLite and separate replay workers on an isolated chain. It checked per-purchase 50/25/25 splits, the 4 IMD sink total across 1/5/10 IMD purchases, an 8 IMD payout and a 1 IMD rollover. A separate projection regression retained the sink total after restart. The UI currently presents the split disclosure without rendering the deployment-scoped total.
- **Fork:** The referenced mainnet compatibility report passed at Ethereum block 26517200. This review did not rerun that fork.
- **Public:** The HTTPS probe did not find the candidate. The default build has no published IMD swap policy. No public paid service, real extension, physical phone, external approval or listening evidence was captured.

The historical assembled-browser harness reverted during local contract creation because it still passes the old five-argument constructor. This is a harness failure before the page loads. The current EVM lifecycle passes with the current three-argument constructor and one-time role configuration. The separate Chromium runtime fixture exercises mounted controls and reconnect, leaving the current browser-to-assembled purchase path unverified.

## Reproduce

Run from the repository root. The report includes the exact fixture commands, observations, source hashes, built manifest, browser trace summaries and upstream evidence. The default checker reads only repository files and validates evidence and gate consistency.

```sh
node docs/review/e5-game/check.mjs
```

To repeat the browser run, build the site and use locally available Playwright Core and a compatible Chromium binary. The recorded run used Playwright Core 1.65.1 with Chromium 158.0.8127.0. Its compiler and browser dependencies were disposable test tools under `test/scratch`. The checker requires neither.

```sh
mkdir -p test/scratch/e5-game
node tools/build-site.mjs
node test/review-e5-game/browser.mjs <playwright-core/index.mjs> <chromium> test/scratch/e5-game/browser.json
```

Use the pinned Solidity 0.8.26 compiler for Forge. On this run, pointing `TMPDIR` at repository scratch and `FOUNDRY_SOLC` at the pinned compiler resolved the raw artifact commands' temporary-directory failure without changing root configuration. The browser runner writes evidence even when an individual scenario fails and returns a failure code in that case. The publication result has its own status. The report generator takes the scratch logs, browser JSON path and browser exit code. It records a new review of the sources currently checked out, so rerun the lanes before regenerating.
