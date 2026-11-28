# PEPE RUN — browser application (`web/`)

**RUN. SURVIVE. WIN.** Free practice always works with no wallet, no IMD and no configuration.
The same page carries the paid-play panels (wallet, 1 IMD jackpot entry, shop of 20 permanent 5 IMD skins, 10 IMD weekly Royal,
finalized inventory, verified ranking, jackpot + countdown, Hall of Fame, achievements, profile/share, swap). They are wired to the
real modules (`web/js/chain`, `web/js/swap`, `services/projections` routes) and stay **disabled** until a verified deployment,
an API origin and the server's security / infrastructure / legal gates are all live; missing pieces read "Not connected".

Every purchase: 50% weekly jackpot · 25% to `0x000000000000000000000000000000000000dEaD` (**25% leaves circulation; totalSupply unchanged**) ·
25% developer `0x83027AD9d0D5374335086c539dADD1db983441B0`. Royal gives one revive per run for the current week only, expires at week close,
is not retroactive, and is a real advantage in the paid ranking. Scores count only after independent replay + score signer attestation
before the week deadline and a finalized block; settlement is permissionless (bots may trigger it, none can pick the winner).

## Operator settings (index.html `<meta>`)

| Meta | Meaning |
| --- | --- |
| `peperun-api` | https origin of `services/api` (empty = not connected). Add the same origin to the CSP `connect-src`. |
| `peperun-deployment` | same-origin path of the deployment descriptor (`../deployments/chain-1.json`; all-null today → paid refused). |
| `peperun-swap-policy` | same-origin path of the public swap policy JSON (schema below). Empty (the shipped value) = swap unavailable. |

CSP (meta): `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'`.
Serve with the equivalent HTTP header plus `frame-ancestors 'none'` (meta cannot carry it).

## App modules (`web/js/app/`)

| Module | Exports |
| --- | --- |
| `ui.mjs` | `mountApp({doc,win,fetch,nav,records,achievements,session,now})` → `{state,refresh,buy,close}`, `NOT_CONNECTED` |
| `gate.mjs` | `paidGate({apiConfigured,walletStatus,readiness})`, `reasonText` |
| `catalog.mjs` | `SKINS`, `PERMANENT_SKINS` (20), `PRICES_IMD`, `DISCLOSURES`, `ownedView(inventory)` |
| `week.mjs` | `weekOf`, `countdown`, `formatCountdown` (Sunday 20:00 UTC weeks, entries close 19:30) |
| `config.mjs` | `readSiteConfig(doc)` |
| `projections.mjs` | `createProjectionClient({base,fetch}).read(op, body)` → `{status, reason, data, asOf, snapshot}`, `epochParam(n)`, `envelopeOf` |
| `panels.mjs` | `createLeaderboard(proj)` (load/more/view), `jackpotView`, `inventoryView`, `historyView`, `runsView`, `achievementsView`, `stateText` |
| `share.mjs` | `shareText`, `share` |

`storage.mjs` also exports `PracticeAchievements` (key `peperun.achievements.v1`) and `validRun`; every stored record is re-validated on load.
Check: `node web/tests/app/check.mjs`, `node web/tests/panels/check.mjs`.

## Files

| Path | Role |
| --- | --- |
| `web/index.html` | Entry point. Headline, slogan, HUD, playfield canvas, **Play practice**, touch pad, practice ranking |
| `web/css/app.css` | Site panels, reduced-motion override |
| `web/css/practice.css` | Mobile-first black / neon green / gold pixel arcade styles |
| `web/js/main.mjs` | Boot: loads `../game/engine.mjs` (relative to the page), media, wires DOM, loop, pause |
| `web/js/session.mjs` | Fixed 60 Hz stepping (`createRun(seed,false)` / `stepRun(state,mask)`), interpolation, pause/countdown, death, replay |
| `web/js/controls.mjs` | Keyboard + pointer → mask (1 = jump, 2 = duck), with tap latching |
| `web/js/hud.mjs` | Pure HUD state: meters, m/s, time, overlays, live-region text |
| `web/js/storage.mjs` | Local personal best + top‑10 practice ranking (`localStorage`, key `peperun.practice.v1`) |
| `web/js/render.mjs` | Canvas renderer (no smoothing, DPR aware, parallax worlds, sprite sheets, vector fallback) |
| `web/js/audio.mjs` | Opt-in audio: `run.ogg` music, `cues.wav` sliced by `cues.json` |
| `web/js/perf.mjs` | Frame meter |
| `web/tests/` | `node:test` suite + a stand-in engine with the same contract (tests only) |

## Engine contract used

`createRun(seed, royal=false)` → state; `stepRun(state, buttons)` → next state, one 60 Hz tick.
State fields read: `tick, distanceMm, speedMmPerSec, heightPx (feet above ground), ducking, alive, obstacles[]`
with `{id, kind, xPx, widthPx, bottomPx, heightPx}`, `xPx` relative to the runner's front foot.
Practice always passes `royal=false`. The seed is a fresh `crypto.getRandomValues` uint32 and is shown in the footer.
The page works whether `stepRun` returns a new object or changes the state in place (each tick is snapshotted).

## Media used (paths relative to `web/index.html`)

- `../media/characters/characters.png`: 64 px cells. Row 0 is Classic. Columns 0–3 run, 4–5 duck, 6 rise, 7 fall.
- `../media/obstacles/obstacles.png`: 64 px cells. Row 0 ground, row 1 overhead (`bottomPx > 0`). The column comes from a hash of `kind`, and the sprite is stretched over the exact hitbox.
- `../media/backgrounds/backgrounds.png`: 320×128 cells. Each row is a world (changes every 500 m and wraps). Columns are far/mid/near parallax.
- `../media/logo/logo.png`, `../media/music/run.ogg`, `../media/sfx/cues.wav` + `cues.json` (`{"name":[startMs,endMs]}`). Cue aliases: jump, duck/slide, death/die/hit/crash, milestone/score, best/record, start/go.
- If an image is missing, the renderer draws blocks in the arcade colours, so the game stays playable. If audio is missing, the game stays silent.

## Serve the merged tree

The page imports `../game/engine.mjs` and `../media/…`, so serve the **repository root**, not `web/`:

```sh
cd <repo root>
python3 -m http.server 8080        # or: npx serve -l 8080 .
# open http://localhost:8080/web/
```

ES modules need http(s), so `file://` will not work. If the engine is missing, the page shows a red alert naming the URL it tried.

## Tests

```sh
node --test web/tests/*.test.mjs
```

The suite covers controls (key map, tap latching, holds, repeats, blur, touch pads, start-press swallowing) and HUD state for every phase. It also checks records, fixed-step timing, the frame cap, interpolation, the visibility pause and countdown, death → personal best/rank, the replay grace period, sprite frame choice, cue lookup, the frame meter and the page structure.
The last test runs a session against the real `game/engine.mjs` and is skipped until the merged tree has that file.

## Measure frames

- Open `http://localhost:8080/web/?perf=1` to get a live overlay: fps, average/p95 frame ms, frames over 20 ms, engine ticks per frame and dropped ms.
- In the console: `peperunPerf.reset()`, play for about 30 s, then `peperunPerf.stats()`. Target: `fps ≈ 60`, `p95Ms ≤ 17.5`, `longFrames` near 0, `ticksPerFrame ≈ 1` (on a 120 Hz screen it is ≈ 0.5, which is fine because the simulation stays at 60 Hz).
- To profile, record in DevTools → Performance with 4× CPU throttling. `droppedMs > 0` means a stall longer than 8 ticks. The game slows down in that case rather than teleporting obstacles.

## Exercise controls

**Desktop:** Space / ↑ / W jump, ↓ / S duck (hold), P or Esc pause/resume, Enter start/replay, M sound.
The key that starts a run is swallowed, so starting does not also jump. After death, jump only replays once 450 ms have passed, so a held key does not restart by accident. The **Run again** button works at once.

**Touch:** use the ▲ JUMP / ▼ DUCK pads (two fingers work: hold duck and tap jump). Tapping the playfield also jumps, starts and replays.
To test, use DevTools device mode (iPhone SE 375×667, Pixel 7) or a real phone on the LAN at `http://<lan-ip>:8080/web/`.
The headline, HUD, playfield, Play practice and the pads should all fit on the first screen with no scrolling.

**Fair pause:** switching tabs or apps (`visibilitychange`, `pagehide`) or blurring the window freezes the run. No ticks run while it is frozen, and held inputs are dropped. Resuming starts a 3‑second countdown before ticking again. Hidden time is never fast-forwarded.

**Accessibility:** a polite live region announces ready/paused/countdown/game-over text. The pads expose `aria-pressed`. Focus moves to the main button when an overlay opens. Focus rings are gold. Reduced motion is respected.

## Paid session bridge (browser-session)

`web/js/main.mjs` exports `boot(env)` (auto-runs in a browser) and hands every input source to
`createPlayController` (`web/js/app/ui.mjs`), which gives the stage exactly one owner:

- **practice** — `PracticeSession` simulates locally and records local, unverified runs only;
- **paid** — the server runtime is authoritative. Keyboard keys, the jump/duck pads and playfield taps produce
  `jump_start/jump_end/duck_start/duck_end` edges for `createPaidRunClient` only, and only from trusted
  (user-agent) events. `clientTick` is the last received server tick; the server assigns real ticks. Practice is not
  ticked, started, resumed or recorded while a paid run owns the stage, and nothing falls back to practice silently:
  returning to practice is an explicit click once the paid run is terminal, failed or invalidated.

Rendering: each server snapshot is validated (`validRuntimeSnapshot`: session, current generation, non-decreasing
tick, finite geometry, ≤64 obstacles) and whitelisted before `RuntimeViewFeed.push`; the renderer, HUD and
`audio.updateWorld` read only that. The paid HUD shows `—` until a snapshot arrives and never extrapolates.

Recovery: a lost ACK retries the same seq/action/clientTick (single-flight flush in `runtime.mjs`); repeated timeouts
or a closed socket trigger one `reconnect` on a new authenticated socket, after which only the new generation's
snapshots are accepted. A refused reconnect, server death or terminal status ends the run and polls `result`;
`finished` is shown as "not yet independently verified, accepted on chain or paid out". Hiding the tab is not a
pause: held edges are released and hidden presses dropped. At the server `cutoffAtMs` inputs stop.
Same-wallet SIWE renewal (`Renew sign-in`) re-sends `auth` on the same socket; a different wallet, account/chain
change or provider disconnect invalidates the run on this page, closes the transport, forgets the SIWE session and
clears inventory, Royal, equipment and pending purchase claims. Async replies carry a wallet epoch, so late
readiness/inventory/purchase/start replies cannot restore a previous account.

Check: `node web/tests/session/check.mjs` boots the real page controller with the real engine, wallet session,
mountApp and paid client against a contract double whose frames are validated by `services/api/schema.mjs` and
`backend/protocol/schemas.mjs`. Not covered: real browsers/devices, the real API/runtime/witness processes, real
SIWE signatures and Ethereum transactions. Snapshot polling follows the API README (1 s default), so paid
visual smoothness depends on a faster server-push or poll policy that the API does not yet define.

## Connected data panels (browser-panels)

All panels read `POST /v1/projections/*` (services/projections/api.mjs) through `createProjectionClient`.

- **Epoch**: sent as a decimal string with no leading zeros (`epochParam`). A JSON number gets a 400 `INVALID_ARGUMENT`, so the transport never casts it.
- **Leaderboard**: `{epoch, finality:'finalized', limit}`. More pages send `after: next` (`{distanceMeters, entryId}`) and the first page's `snapshot`.
  - Rows are kept only if they are `mode:'paid'`, `finality:'finalized'` and `scoreReceiptState:'recorded'` (verified-only).
  - Order is metres descending, then the lower entry ID. Entry IDs are compared as integers (`9` before `10`).
  - A `CURSOR_STALE` reply restarts the list from the first page and says so.
- **States**: every panel (leaderboard, jackpot, Hall of Fame, settlement history, indexed inventory, my paid entries, paid achievements) shows one of these states. Stale data is still shown, with its label. Every other state shows no data.

| State | Meaning |
| --- | --- |
| `ok` | Current data. |
| `stale` | `PROJECTION_BEHIND`, `INDEXER_STALE` or `PROJECTION_FAILED`. Data is shown, labelled "Stale as of block N". |
| `reorged` | `status:'unavailable'` with reason `REORG_RECONCILIATION`. |
| `unavailable` | The API's reason is shown. |
| `error` | HTTP `{error:{code}}`. |
| `unreachable` | The network request failed. |
| `not-connected` | No `peperun-api`. Nothing is fetched. |

- **Inventory**: Equip and ownership still come only from the finalized on-chain read. The indexed inventory line is for display only.
- **Achievements**: practice awards are listed under "Practice (local only)" with the suffix `Practice (local, unverified, no reward)`. Paid awards come from the `achievements` projection with their evidence and finality. A practice unlock never marks a paid award.

## Swap panel and public policy schema (for assembly)

The flow is: policy → eligibility → amount/max-ETH/slippage/deadline → live quote (at a named block, valid 30 s / 2 blocks) → capped simulation (`eth_call` + `estimateGas`, value = slippage maximum) → explicit `confirm()` → wallet → receipt verification.

- The receipt check requires an exact IMD output to the recipient, a single Swap on the pinned pool and a refund of the unused ETH.
- An account or chain change cancels the quote. Late results are dropped, and the swap client refuses the old wallet generation.
- No policy ships (`peperun-swap-policy` is empty). Without a valid published policy the swap is unavailable and nothing is quoted.

The policy is published as a same-origin JSON file. It holds **public data only**: unknown keys (secrets, prices, quotes) are refused.

```json
{
  "schema": "peperun-swap-policy/1",
  "chainId": 1,
  "enabled": true,
  "approvalRef": "<legal/eligibility approval id, [A-Za-z0-9._:/-]{3,128}>",
  "eligibility": { "endpoint": "/v1/<path on the peperun-api origin>" },
  "route": { "poolId": "…", "poolManager": "…", "stateView": "…", "quoter": "…", "router": "…", "imd": "…" },
  "limits": { "maxSlippageBps": 1-500, "maxDeadlineS": 60-1200, "maxAmountOutImd": "<decimal>" },
  "build": { "commit": "<40 hex>" }
}
```

- **`route`**: must equal `ROUTE_BINDING` (web/js/swap/policy.mjs, built from route.mjs pins), otherwise you get `SWAP_ROUTE_MISMATCH`. Assembly copies it from its validated build. The pins and code hashes in route.mjs are unchanged.
- **`limits`**: optional, and can only tighten the client limits.
- **`build`**: optional and informational.
- **Eligibility**: `POST {wallet}` with `credentials:'omit'` must answer `{"eligible": true|false}`.
  - Without `peperun-api` the check is missing (`ELIGIBILITY_CHECK_MISSING`).
  - No eligibility service or approval exists in this repository; the operator must provide both.

Check: `node web/tests/panels/check.mjs`.
- It mounts the real projection routes with scripted read models, plus the real SQLite `Projections` on the FakeChain indexer for the epoch contract.
- It drives the real swap client and wallet session against a scripted chain-1 provider.
- It also re-runs the app, session and swap suites.
- These are fixtures. It does not exercise a live wallet, a mainnet fork or Sepolia.
