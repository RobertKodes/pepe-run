# PEPE RUN browser input closeout

## BR-05 · Paid control delivery

The page passes the original DOM event from keyboard, pad and playfield listeners into the paid controller. The controller checks the event's trust, dispatch phase, type and identity at the point where it accepts an edge. It consumes each event object once. The bindings preserve focused button activation, releases after focus changes, pointer capture, cancel and capture loss. Visibility and blur release held controls while the paid runtime keeps advancing. Practice stays frozen while the runtime owns the stage.

The browser event check filters ordinary script dispatch and redispatch. Client automation can generate trusted input, so anti-cheat continues to depend on the authoritative runtime, independent witness and replay verification.

The [native evidence](evidence.json) includes Chromium keyboard, mouse and portrait/landscape emulated touch. For each mode it gives original trusted event observations for jump and duck, client frames, ordered server ACKs, committed witness events and hash-chain ACKs read from the independent verifier's SQLite database, and authoritative snapshots before, during and after movement. The landscape duck hold ends through Chromium's native touch-cancel path. The fixture also exercises rejecting synthetic and redispatched events, account disconnect fencing and the absence of practice ticks or scores. The existing offline session suite covers ordered retries, reconnect and generation fencing, visibility, cutoff, terminal state and account changes.

## BR-04 · Music startup and interruption

Opt-in sound reuses a media element per track. When a scene or sound transition supersedes a pending play, the track mutes immediately and pauses once startup settles. A quick return to the same track can reuse the request. Active tracks pause immediately, and replay seeks wait until the track is selected for playback, so a muted replay leaves paused media requests alone. Fresh effects can wait briefly for the first decode. Scene, mute and visibility transitions discard queued effects from the prior state. Media, play and effects-load failures are logged.

Chromium's free-play probes observe desktop, portrait and landscape music during gameplay and preserve transport diagnostics. A focused probe holds the first `run.ogg` response while it exercises start, death, controlled visibility state, viewport rotation and mute/re-enable. It then checks native media time advancement, reuse, pause, and native `pagehide` routing during navigation. The existing browser fixtures verify terminal animation, game-over music, world transitions, Royal revive, and assets in all six media packs.

## Evidence boundary

The assembled probe reuses `test/browser-review/assembled-fixture.mjs` with the actual browser modules, assembled API, local EthereumJS EVM, SQLite and distinct witness and score processes. It routes an isolated HTTPS origin and WebSocket to the assembled API. Chain finality, the fixture wallet, operator approvals and the clock are controlled for the test. The static free-play build has a blank API origin and a scrubbed deployment descriptor. The test-only paid run uses the isolated fixture. Production paid gates stay closed.

- Chromium 145.0.7632.6 ran headless with browser-driven desktop input and emulated touch. Its viewport changes model rotation. It passed the mounted input, free-play, scene, media and lifecycle probes.
- Firefox 146.0.1 executed headless. The first attempt reported `NS_ERROR_DOM_MEDIA_MEDIASINK_ERR` with the default output. The retained run uses Gecko's mock Cubeb output and passed desktop and touch free play and world and terminal checks. The shared media probe's 120 ms time-advance assertion failed at `test/browser-review/media.mjs:44`. A separate probe waited for real media clock advancement across all six tracks and passed with clean playback diagnostics. Firefox native touch cancellation and physical audio output are untested.
- WebKit was attempted and could not launch because Playwright reported missing GTK and media dependencies. The evidence records the launch failure.
- Physical iOS and Android, hardware audibility, real wallet extensions, Sepolia, hosted deployment and production eligibility are outside these observations. The historical independent audit remains in `docs/audit/browser/`.

## Reproduce

The offline acceptance command needs Node with SQLite support and the committed repository files.

```sh
node web/tests/native/check.mjs
```

The check runs the offline practice and session regressions and validates the content hashes and required observations in the evidence. The browser runner retains optional check failures in its report and exits nonzero when any check fails. The offline gate requires the passing Chromium evidence for both findings and verifies the separate Firefox clock evidence alongside the retained short-sample failure.

```sh
mkdir -p test/scratch/browser-tmp
npm install --prefix test/scratch/browser-deps --no-package-lock --no-save playwright@1.58.2
TMPDIR="$PWD/test/scratch/browser-tmp" PLAYWRIGHT_BROWSERS_PATH="$PWD/test/scratch/browsers" \
  node test/scratch/browser-deps/node_modules/playwright/cli.js install chromium firefox webkit
NO_PROXY=127.0.0.1,localhost TMPDIR="$PWD/test/scratch/browser-tmp" PLAYWRIGHT_BROWSERS_PATH="$PWD/test/scratch/browsers" \
  node web/tests/native/run.mjs --driver test/scratch/browser-deps/node_modules/playwright-core/index.mjs \
  --firefox-mock-audio --output test/scratch/native-reproduction.json
```

The report records the checkout base, exact public asset and probe source hashes, and built public manifest. The checked evidence was generated on base `a15bd2afe8cad8595a27e15d58a17b5156900ee3` with this item's source changes. Reproducing on a later checkout records that checkout's Git commit and its observed engine results.
