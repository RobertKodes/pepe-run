# PEPE RUN API

This component wraps the landed admission service, paid runtime, chain indexer and independent verifier protocol. It does not deploy contracts or approve paid play. No prices, physics, score authority, skins, lives or payout selection are implemented again here.

```sh
node services/api/check.mjs
node services/api/main.mjs --port=8080 --origin=https://peperun.imd.site
```

The second command starts a real Node HTTP/WebSocket listener on loopback with free-play metadata and readiness available. Its paid operations are unavailable because it has no provisioned services. Serve the existing free-play website through the web/composition target; this API does not duplicate its static asset server. Production composition imports `createApi` from `index.mjs` and `createApiServer` from `server.mjs`. Node 22.13+ with `node:sqlite` is required. Dependencies are ordinary vendored files; no installation, submodule or root configuration change is needed.

Economics stay **1 / 5 / 10 IMD**, split **50% jackpot / 25% sink / 25% developer**. The sink is `0x000000000000000000000000000000000000dEaD`; transfers remove circulating tokens while **totalSupply remains unchanged**. The developer is `0x83027AD9d0D5374335086c539dADD1db983441B0`. The shared Sunday 20:00 UTC calendar, full-pot highest-verified-score payout, lower-entry-ID ties, rollover, permanent skins 1–20 and weekly Royal extra life remain authoritative in the existing modules. There is no NFT, new token, score upload, winner-selection, withdrawal or admin override route.

## Browser contract

Use HTTPS, `credentials: 'include'`, and `Content-Type: application/json` for POSTs. JSON bodies and complete WS messages are at most **2,048 UTF-8 bytes**. Input arrays contain **1–16 events**. Schemas reject extra fields, duplicate JSON keys, escaped key aliases, noncanonical numeric encodings and invalid UTF-8. IDs representing uint256 values are canonical decimal strings; session IDs are lowercase `0x` plus 64 hexadecimal digits. Request IDs use 1–128 letters, digits, `.`, `_`, `:`, or `-`.

All authenticated browser requests require:

- An exact configured HTTPS `Origin` and no `Sec-Fetch-Site: cross-site`.
- The `__Host-peperun` cookie: Secure, HttpOnly, SameSite=Strict, Path=/, no Domain.
- `X-CSRF-Token`, taken from the latest successful login.
- `X-Wallet-Address`, matching the signed wallet (case-insensitive comparison).

Use POST `/v1/auth/session` from the browser: same-origin GET requests may omit Origin. GET is also accepted for clients that supply Origin. Public free/readiness/indexer reads may omit Origin; a supplied Origin must still be approved. CORS permits only the exact origin, credentials, GET/POST and the content-type/CSRF/wallet headers. There are no query parameters on **any** route. Authorization bearer headers and credentials in WS subprotocols are refused. Keep CSRF and runtime tokens in memory, out of URLs, logs, local storage and analytics.

### Authentication and quotes

| Method and route | Exact request body | Success response |
| --- | --- | --- |
| POST `/v1/auth/challenge` | `{wallet,chainId:1,action,sku}` | Existing admission challenge `{id,nonce,wallet,origin,chainId,action,sku,issuedAt,expiry,message}`, plus `csrfToken`; sets a separate HttpOnly challenge cookie. Times here are UNIX seconds. |
| POST `/v1/auth/login` | `{wallet,chainId:1,challengeId,nonce,signature}` | `{wallet,origin,chainId,action,sku,expiresAtMs,csrfToken}`; sets a fresh session cookie and clears the challenge cookie. |
| POST `/v1/auth/session` | `{}` | `{wallet,origin,chainId,action,sku,expiresAtMs}` |
| POST `/v1/auth/logout` | `{}` | `{loggedOut:true}`; revokes this browser session, closes its WS transports and expires its cookie. |
| POST `/v1/admission/quote` | `{action,sku,claims?}` | The actual `AdmissionService.requestAdmission` response: `{quoteId,ledger,chainId,admission,digest,signature}`. |

Action/SKU pairs are game `(1,0)`, skin `(2,1..20)` and Royal `(3,21)`. Login is scoped to one pair. Claims, if provided, are an opaque untrusted object limited to 1,024 bytes inside the 2,048-byte request; the independent eligibility assessor must authenticate its decision. A boolean claim cannot open the paid gate.

Challenge and login use the challenge's CSRF token and cookie. The server also binds the challenge to the observed client identity, origin and wallet, allows at most three signature attempts, and delegates nonce consumption and signature recovery to the real admission service. Present **the exact returned SIWE message** to `personal_sign`. Do not reconstruct it, supply a different message, or sign the quote digest. Only the existing EOA SIWE recovery flow is supported; EIP-1271 contract-wallet login is not implemented by admission. The upstream admission bearer is never returned to a browser.

A browser session expires no later than the upstream admission session and 15 minutes. An independent monotonic deadline prevents a backward wall-clock step extending it. Expiry is exclusive. Only hashes of browser cookies and CSRF tokens are retained; the upstream credential is held privately in memory. Logout invalidates the wrapper immediately, so the retained upstream bearer cannot be used as an alternative HTTP credential. Restart invalidates browser wrappers and pending browser challenges; durable admission nonce consumption still prevents replay.

For a run lasting longer than a browser session, repeat challenge/login **before expiry**, using the same wallet, origin, action and SKU. Keep the current WS open, finish pending commands before completing login, then send another WS `auth` frame with the newly returned CSRF token within five seconds. Cookie rotation makes the old wrapper invalid and suspends its WS command authorization until that frame. The run, generation, Royal state and reconnect allowance do not change. A wallet/scope change or logout closes the old transport. If the CSRF token is lost on page reload, repeat SIWE; no endpoint exposes it using only a cookie.

### Paid runtime

All routes below are POSTs and require browser authentication. Each paid command is gated server-side. `result` and `disconnect` remain available for an authenticated owner during a paid halt; they cannot admit inputs or create an attestation. Ownership is checked against the actual indexer entry even when a caller presents another wallet's runtime bearer.

| Route `/v1/runs/…` | Exact body | Response from the actual runtime |
| --- | --- | --- |
| `start` | `{entryId,requestId}` | `{sessionId,token,generation,royal,epoch,tickRate,cutoffAtMs,limits,snapshot}` |
| `input` | `{sessionId,token,events}` | `[{seq,tick,duplicate?},…]`; these are assigned ticks, after witness ACK **and** local durable commit. |
| `snapshot` | `{sessionId,token}` | Redacted authoritative snapshot: geometry, visible obstacles, distance, tick, generation, lives, held buttons and acknowledged sequence; no seed, RNG or engine checkpoint. |
| `disconnect` | `{sessionId,token}` | `{status:'disconnected',graceDeadlineMs}` or terminal/expired result. Invalidates that runtime token. |
| `reconnect` | `{sessionId}` | Rotated start-shaped response, or terminal result; the runtime enforces the single reconnect and grace period. |
| `refresh` | `{sessionId}` | Rotated start-shaped response without consuming reconnect. |
| `finish` | `{sessionId,token}` | Runtime forfeit result after terminal sealing; no browser-supplied score. |
| `result` | `{sessionId}` | `{state,reason?,distanceMm,distanceM,royalUsed,replayDigest}`. `finished` does **not** mean independently verified, on-chain accepted or paid out. |

An event is exactly `{seq,clientTick,action}`; actions are `jump_start`, `jump_end`, `duck_start`, `duck_end`. The runtime assigns ticks and enforces sequence, rate, button state, timing and generation. Retry uncertain inputs with the same sequences/actions; never infer acknowledgement from sending a frame or from an HTTP timeout. Never use browser distance to select winners. Poll `result` after natural death or an uncertain finish; terminal tokens are invalidated by the runtime. `start` retries use the same `requestId`; returned tokens rotate. Replace old tokens immediately after start/reconnect/refresh.

The landed runtime's token TTL defaults to 300,000 ms, separate from the 15-minute SIWE session. Composition must communicate any different runtime TTL to the wallet and refresh before it expires. Snapshots refresh the runtime heartbeat; the default idle deadline is 3 seconds. In normal gameplay use one snapshot poll per second and send input edges as they occur. The server does not invent a token expiry that the runtime does not expose.

`startWitness` must be the authenticated independent witness client used by the runtime. The API opens its tick-zero anchor **before returning a start token**. It checks the anchor on reconnect, refresh and WS attach, rejecting retrospective anchors more than 350 ms from the start implied by the current authoritative snapshot. Runtime/API and witness clocks therefore require validated synchronization. An anchor failure returns `WITNESS_UNAVAILABLE` and disconnects a newly issued bearer. The API never exposes custody or calls `runtime.inspect`.

### WebSocket

Connect to `wss://<configured API host>/v1/ws` with the single subprotocol **`peperun.v1`**. The browser automatically sends its cookie and Origin. The handshake checks both; the first text message within five seconds must be:

```js
{ id: 'auth-1', op: 'auth', body: { wallet, csrfToken } }
```

Messages are `{id,op,body}`. `id` is a 1–64 character correlation ID with the same character set as HTTP request IDs. Operations use the HTTP runtime bodies above. `attach` additionally accepts `{sessionId,token}` to bind a run started over HTTP. Once bound, use that WS for run commands, including refresh; another transport cannot control the run concurrently. A socket can bind one run at a time. After finish/disconnect it can start a later run. Use `reconnect` to bind a disconnected run to a fresh authenticated socket.

Replies are `{id,ok:true,data}` or `{id,ok:false,error:{code,message,reasons?}}`; malformed envelopes have `id:null`. Accepted commands execute serially per socket and the runtime preserves its own durable ordering. On socket close, the controller waits for admitted work to complete before disconnecting the latest bearer. A close racing with start/refresh cannot leave the newly issued token attached to an orphaned transport. The simulation continues during disconnect according to runtime rules.

Binary frames close with 1003, invalid UTF-8 with 1007, oversized complete/fragmented messages with 1009, and RFC violations such as unmasked client frames with 1002. Auth/schema-fatal or quota failures close with 1008. Output backpressure closes with 1013. Ping/pong and close handshakes use the vendored RFC 6455 implementation; compression is disabled. Pending command count and output buffers are bounded. Closing is not a pause, free life or admission cancellation.

### Free play and chain reads

| Route | Body | Response |
| --- | --- | --- |
| GET `/v1/free-play` | none | Local free-play capability, rules hash/version, tick rate, prices/split/sink disclosure, skin/Royal metadata and current Sunday window. It issues no entry or score. |
| GET `/v1/ready` | none | `{freePlay:{enabled:true,mode:'local'},paid:{enabled,reasons:[{code,component}]}}` |
| POST `/v1/read/inventory` | `{wallet}` | `indexer.readModels.inventory(wallet)` |
| POST `/v1/read/entry` | `{entryId}` | `indexer.readModels.entry(entryId)` |
| POST `/v1/read/entries` | `{wallet,after?,limit?}` | `indexer.readModels.entriesByWallet(wallet,{after,limit})` |
| POST `/v1/read/week` | `{epoch}` | `indexer.readModels.week(epoch)` |
| POST `/v1/read/leaderboard` | `{epoch,after?,limit?}` | `indexer.readModels.leaderboard(epoch,{after,limit})` |

Read pages are capped at 100. Entry pagination uses integer `after`; leaderboard pagination uses `{distanceMeters,entryId}`. The indexer's `{status:'ok'|'stale'|'unavailable',asOf,data}` wrapper is preserved. Missing services return `unavailable` with `data:null`, never a fictitious empty inventory, zero jackpot or synthetic leaderboard. Reads use the existing finalized on-chain projections; projection/achievement extensions belong to their target.

## Trusted composition

Construct and manage the real services according to their own READMEs, then call:

```js
const api = createApi({
  allowedOrigins, admission, runtime, indexer, readiness,
  startWitness: independentWitnessClient,
  peerConfig, clock: timeSource.now,
});
const listener = createApiServer({ api, tls });
await listener.listen({ host, port });
// Composition owns indexer.syncOnce(), runtime.run(), health probes and supervisor recovery.
// During shutdown: await listener.close(), then close the runtime and service databases.
```

There are no fabricated defaults for those variables. The admission/runtime bridge can use the landed `createRuntimeEntryResolver({indexer,admission})` with `admission.authenticateSession` and the same live eligibility gate. Share the time-source-created SessionStore with the indexer; do not substitute an unprotected store or permissive authorization callback. The API does not start another runtime timer or chain writer. The composition must run/recover the runtime before exposing paid starts and probe the witness again when an outage is resolved.

`readiness` is a **trusted operator adapter**, not HTTP input. It implements:

- `check({operation:'readiness'}) -> {expiresAtMs,checks:{security,infrastructure,legal,rights,services}}`. Each check must be exactly `true`, and expiry must be strictly future and no more than 30 seconds away. The adapter verifies current approval evidence/revocations, real service health, finality/indexer delivery, independent signers/witness, storage and infrastructure readiness. Do not implement this by returning constants. The API bounds one shared outstanding probe and reports disabled after one second if it stalls.
- `assertAllowed(session) -> true` only after checking the **current wallet-bound** legal/age/location/sanctions/terms eligibility. It receives the real private admission credential, action, SKU and session expiry. Its I/O must have an operational deadline. Admission still independently assesses and verifies quote eligibility.

Absent services or approvals produce structured disabled reasons, and every paid action rechecks the gate. Free mode does not require them. A global report does not establish a visitor's individual eligibility. There is no `paidEnabled` flag, environment override or admin HTTP route. Browser authentication may itself be unavailable if the underlying admission policy is not provisioned; free play remains available without signing in.

Bind publicly only with real TLS; cleartext binds are restricted to loopback for an authenticated TLS ingress. `clientIdentity(req)` defaults to the socket's remote address. It never trusts `X-Forwarded-For` or `Forwarded`. For a reverse proxy, explicitly supply an extractor that first authenticates a fixed trusted ingress and uses a header that ingress **overwrites**, or keep the conservative shared proxy-IP quota. Do not trust arbitrary forwarded headers. Ingress logs must suppress query strings, bodies, cookies, CSRF, signatures, peer headers and bearer tokens, including rejected traffic. The API's optional `onEvent` emits only `{event,status,code}`, never paths, wallets, headers, bodies, exceptions or credentials.

Default limits (overrides may only tighten them): 600 requests/s globally; 60/s per client; 40/s per operation category/client; 120 auth requests/min globally and 12/min/client; 64 requests in flight and 4/client; 128 TCP sockets and 8/client; 50 WS sockets and 2/client; 4 pending WS messages; 32 KiB WS buffered output; 5-second HTTP/auth deadlines; 20-second ping interval; 4,096 browser sessions and pending challenges. Buckets and pending work stay bounded. Timed-out HTTP work retains its concurrency slot until the actual adapter completes, preventing timeout/retry amplification. Private transports must enforce their own I/O deadlines. `api.cleanup()` runs every second under `createApiServer`; injectable hosts must call it themselves. Browser sessions and transport ownership are per-process: route one active runtime and its browser traffic to the same worker. Multiworker admission retains its own durable nonce/rate protections; distributed ingress must additionally enforce aggregate quotas.

## Authenticated verifier and witness routes

These use the existing `services/verifier/transport.mjs` HMAC-SHA256 request **and response** authentication. They accept no browser cookie/Origin/Authorization fallback. Configure `{selfId,peers:{[peerId]:{secret,roles,runtimeCredential?}}}`. Each peer has a distinct 32-byte secret and server-assigned roles. A `verifier` requires the credential that the real runtime's `verifierAuth.authenticate` accepts. A runtime writer cannot also be a verifier or witness reader. Provision no more than 32 peer identities. The identities/credentials are not returned by readiness or logs.

| Method / path | Authorized role | Actual method |
| --- | --- | --- |
| GET `/v1/verifier/sessions/<sessionId>/evidence` | `verifier` | `runtime.revealForVerifier(sessionId, runtimeCredential)` |
| POST `/v1/verifier/terminal` | `verifier` | `runtime.terminalIndex(runtimeCredential, page)` |
| GET `/v1/witness/health` | `runtime` | `witness.health()` |
| POST `/v1/witness/open` | `runtime` | `witness.open({header})` |
| POST `/v1/witness/append` | `runtime` | `witness.append(request)` |
| POST `/v1/witness/seal` | `runtime` | `witness.seal(request)` |
| GET `/v1/witness/sessions/<sessionId>/manifest` and `/v1/witness/sessions/<sessionId>/pages/<manifestRoot>/<index>` | `witness-reader` | sealed `witness.record(sessionId)` as bounded hash-committed pages, **only after sealing** (docs/evidence-transport/README.md) |
| GET `/v1/verifier/sessions/<sessionId>/evidence/manifest` and `/v1/verifier/sessions/<sessionId>/evidence/<manifestRoot>/<index>` | `verifier` | terminal `revealForVerifier` export as bounded hash-committed pages (docs/evidence-transport/README.md) |

Terminal page: `{state?,after?:{at,id},limit?}`, with state `finished` (default), `expired` or `invalidated`, integer millisecond cursor `at`, session ID cursor `id` (empty string initially) and limit 1–100. Response is the actual store page array. Evidence response is the full runtime export **only** for the authenticated verifier; the runtime refuses live/unsealed runs. Witness payloads are exactly those in `backend/protocol/witness.mjs`, with strict shape/hash-chain validation before service calls and the same 2,048-byte/16-event ingress caps.

The routes work with `createRuntimeEvidenceClient`, `createWitnessClient` and `createWitnessRecordClient` without inventing another wire protocol. Only configure the optional `witness` server object on a separately operated witness deployment; cohosting it with the paid runtime does not establish independence. `startWitness` on the runtime/API host should be the authenticated remote client to that deployment.

Errors on browser routes are `{error:{code,message,reasons?}}`, with finite codes and a message equal to the code. Validation/JSON errors are 400, unauthenticated/expired sessions 401, origin/CSRF/wallet/eligibility failures 403, not-found 404, unsupported method 405, runtime conflicts 409, oversize 413, media type 415, quotas/capacity 429 (`Retry-After: 1`), unavailable/paid-disabled 503, and unexpected failures 500 `INTERNAL`. No adapter message or stack is exposed. Authenticated peer method failures retain the verifier transport's **signed 409** envelope and sanitized code; authentication failure is unsigned 401. Malformed/oversized requests rejected at ingress cannot carry a peer response signature and are treated by clients as unauthenticated transport failures.

Public responses are capped at 128 KiB. Peer evidence responses retain the landed verifier client's **4 MiB** limit and return a signed `UNAVAILABLE` failure when too large. Long, high-input runs can exceed that existing protocol limit. Compatible paginated/streamed evidence export and consumption must be completed jointly with the verifier/runtime owners before maximum-envelope paid play is approved; silently truncating evidence is forbidden. This is an explicit remaining integration limit, not a claim that arbitrary two-hour exports pass.

## Checks, review and missing inputs

`check.mjs` runs the injectable and real-network tests in `test/`. They construct the actual AdmissionService, SessionStore, ChainIndexer, PaidRuntime, LiveWitness and independent replay verifier with generated ephemeral keys and a **simulated** two-provider chain. All SQLite files are under `test/scratch/api/`. There is no RPC access, installation, sleep schedule or production signing. The tests are not Ethereum fork, Sepolia, browser UI or deployment validation.

See [AUDIT.md](AUDIT.md) for fixed transport findings and remaining integration limits. The source set is `index.mjs`, `server.mjs`, `main.mjs`, `schema.mjs`, `sessions.mjs`, `limits.mjs`, `readiness.mjs`, `peers.mjs`, `errors.mjs`, `check.mjs`, `test/{fixture,handler.test,transport.test}.mjs`, this README, AUDIT.md and the pinned vendor files/manifest. No files in other components or root configuration are changed.

Required real inputs remain: deployed RunArcade/RunVerifier addresses and deployment block; independently operated RPCs (plus Sepolia test-token deployment for rehearsal); approved browser/API origins and TLS/ingress hosting; durable encrypted database/WAL/backup storage and independently validated clock/recovery services; admission signer and custody key-provider bindings; independent replay/score/witness operators, signer endpoints and role-pinned credentials/peer secrets; current security/infrastructure/IP-rights/legal approvals and authentic age/location/sanctions eligibility service; and successful integrated, maximum-evidence-size and Sepolia/fork validations. No production credential, address or approval is synthesized. No deployment or media job was purchased or charged by this component.
