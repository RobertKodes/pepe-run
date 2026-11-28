# Mounted controls repair (BR-05)

Run the bounded checks from the repository root:

```sh
node web/tests/session/check.mjs && node web/tests/native/check.mjs
```

`session/check.mjs` boots the shipped controller against a DOM/transport fixture.
It checks transition, reconnect, lost ACK, trusted-event rejection, rotation,
blur, cancellation, multiple pointers and local practice ownership. The app and
render regressions also run. `--with-chain` additionally runs the separate chain
suite. At the starting commit that suite reports 8 passed / 18 failed because
of `CODE_MISMATCH: RunArcade size`; bytecode pin repairs belong to the
wallet-bindings/release-artifacts targets. This is an outstanding integration
blocker, not a passing wallet/payment claim.

`native/check.mjs` runs 22 practice regressions and checks the recorded native
fixture evidence against source hashes. It independently reconstructs the
witness input chain and replays physics/2 to natural death, checking distance,
final state hash, one Royal revive and the displayed terminal result. It does
not launch a browser or certify a deployment. Media, engine, renderer, controls,
session, audio and test source hashes bind this evidence to the exercised code.

To regenerate native evidence with an installed Playwright driver and Chromium:

```sh
node web/tests/native/lifecycle-run.mjs /path/to/playwright/index.mjs
```

The runner builds the existing public site and mounts `boot()` with its actual
renderer, public sprites/music, controls and paid client. A test-only WebSocket
route sends schema-validated frames to the real `PaidRuntime`, SQLite session
store and durable witness fixture. It uses the existing runtime test admission
and chain adapters; it calls `beginPaid()` with a fixture entry. It does **not**
exercise a production wallet purchase, deploy contracts or open paid admission.
The default public build still has no API endpoint or deployed contracts.

The native runs cover Chromium desktop keyboard (1366x768), touch portrait
(393x852) and touch landscape (852x393), including hold/repeat, release/cancel,
window blur, one transport reconnection and native orientation events. Rotation
is driven by CDP screen orientation; touch events are browser-generated CDP
input, not JavaScript-dispatched trusted-event stand-ins. Each run begins in
practice, freezes that local run on paid ownership, then ends naturally on the
server and replays the witnessed transcript. Synthetic events are also sent
and must produce no paid inputs. Fresh touch edges after rotation are checked.

BR-04 observations are recorded with the before/after media clock and any
pause/waiting/stalled/error events during rotation. Playback is headless with
muted audio output, so this is a media-clock observation, not an audible test.
Physical devices, Firefox, WebKit, mainnet forks and live services were not
exercised in this repair. Earlier broad-browser evidence remains in
`docs/browser-input/evidence.json`; its original checker is retained as
`legacy-check.mjs` and is tied to that old source revision. It is not presented
as evidence for the current repair.

All native evidence is **fixture** evidence. `lifecycle-evidence.json` contains
only fixture seed/transcript data, native event observations and measurements.
Scratch dependencies, extracted browser libraries, browser profiles and SQLite
databases are not deliverables. No production service costs were incurred.
