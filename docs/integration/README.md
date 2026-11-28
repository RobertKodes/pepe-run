# Running PEPE RUN

## Guest site

Use Node 22.13 or later from the repository root.

```sh
node tools/build-site.mjs
node services/main/main.mjs
```

Open `http://127.0.0.1:8080/`. The loader also serves `/web/`. `npm run serve` starts the
same process after a build. Pass `--port=PORT` to change the local port. Send SIGTERM or
press Ctrl-C to shut down. The server stops accepting traffic, drains application work
and closes service storage.

The build copies the public closure. The server verifies its SHA-256 manifest at startup. Both page URLs work
under `base-uri 'none'`. Only files in the public allowlist can be served. Put a read-only
copy of `dist/` on the web host. Serve its CSP and security headers if using a static host
instead of the Node listener. The local listener binds loopback. For an approved public
host, use TLS ingress and route the page, API and WebSocket through the same HTTPS
origin. Restrict peer endpoints to private ingress. Preserve signed request paths and
WebSocket upgrade headers, limit request and connection rates at ingress, and omit
credentials, raw bodies and query strings from access logs.

| Public surface | Interface |
| --- | --- |
| Liveness and readiness | `GET /v1/health` contains guest liveness and paid reasons. `GET /v1/ready` is the wallet client's authoritative gate. |
| Public configuration | `GET /v1/config` contains chain, Rules hash and published deployment identity when configured. `GET /v1/free-play` supplies public rules, prices, split and disclosures. |
| Wallet and paid runtime | The landed `/v1/auth/*`, `/v1/admission/quote`, `/v1/runs/*` and `/v1/ws` interfaces. |
| Indexed data | The landed `/v1/read/*` and `/v1/projections/*` routes. |
| Relay journal | Read-only `GET /v1/settlement/runs`, `/v1/settlement/runs/<session-id>`, `/history` under a run, and `/v1/settlement/weeks/<epoch>`. |
| Private evidence | Authenticated `/v1/verifier/*` on private ingress. The replay process serves HMAC-protected `/v1/witness/*`. Both independent roles serve public health and signed `/v1/evidence/<session-id>`. |

All purchases split 50% to the weekly jackpot, 25% to the irrecoverable sink at
`0x000000000000000000000000000000000000dEaD`, and 25% to the developer at
`0x83027AD9d0D5374335086c539dADD1db983441B0`. Sink transfers remove tokens from circulation.
`totalSupply` remains unchanged.

## Approved paid environment

The default build and process start in guest mode. Null owner settings leave paid functions
unavailable. Obtain the approvals and Sepolia evidence described in [deployment](../deployment.md)
before provisioning paid services. The current browser and admission composition is pinned to chain 1.
Use the separate deployment rehearsal harness for Sepolia.

1. Provision the protected main runtime volume, private service identities, TLS ingress and three
   independent process identities. Use independent operators, hosts, SQLite files and KMS policies
   for the replay verifier and score authority. Use a separate admission signer and a funded relay
   signer. Bind each KMS policy to its service and its specific key. On encrypted volumes set a
   restrictive umask, protect WAL files, backups and crash dumps, and configure trusted clocks.
2. Build with the actual HTTPS site origin and the verified public deployment descriptor. Set
   `PEPERUN_SITE_ORIGIN` and `PEPERUN_PUBLIC_DEPLOYMENT` in the operator's launch environment.
   The build validates the public descriptor and emits its chain ID, token address, contract
   addresses and role addresses. Private fields from the input are stripped.

   ```sh
   node tools/build-site.mjs --origin="$PEPERUN_SITE_ORIGIN" --deployment-file="$PEPERUN_PUBLIC_DEPLOYMENT"
   ```

3. Set `PEPERUN_MAIN_CONFIG`, `PEPERUN_REPLAY_CONFIG` and `PEPERUN_SCORE_CONFIG` to the private
   JSON file paths for the corresponding process. Under separate service identities, run the
   two role commands on their own hosts, then start the main process. Peer routes become
   usable when the main listener binds.

   ```sh
   node services/main/run-role.mjs replay-verifier "$PEPERUN_REPLAY_CONFIG"
   node services/main/run-role.mjs score-authority "$PEPERUN_SCORE_CONFIG"
   node services/main/main.mjs --config="$PEPERUN_MAIN_CONFIG"
   ```

4. Check `/v1/health`, `/v1/ready` and the role health endpoints. The indexer must catch up with
   both RPC providers, drain its outbox, and synchronize projections. Recovery, witness, custody,
   signer health and fresh approvals are required before paid readiness. Main starts an
   automatic relay worker. `relayBroadcast: true` and current authenticated relay approval
   are both required for broadcasting.
5. To shut down, stop admission at ingress, keep peers reachable while the main process drains,
   send SIGTERM to main, then to each role process. Preserve all custody, outbox, live witness
   and sign-once databases. Stop a failed runtime before a supervisor authorizes takeover.
   Investigate stale readiness, reorgs and a missing runtime/store claim before reopening traffic.

### Main private file

Each peer setting has `baseUrl` (HTTPS), `selfId`, `peerId`, a distinct 32-byte random hex
`secret` with the `0x` prefix, and optionally `timeoutMs` in 100–10,000 ms. Supply secrets
through a protected configuration mount. Exclude the private file and service state from
static hosting.

| Setting | Required value |
| --- | --- |
| `allowedOrigins` | Approved HTTPS browser origins. Include the same origin used for the build. |
| `dataDir` | Verified durable encrypted volume outside `dist`. Holds separate admission, store, runtime, indexer, projections and settlement databases. |
| `deployment` | Chain-1 descriptor matching the browser build. Schema, chain, token, both contract addresses and all three deployed role addresses are required. |
| `arcadeCodeHash`, `verifierCodeHash` | Keccak-256 of the actual finalized deployed runtime bytes, including immutables. Startup also verifies the compiled code pins and signer getters. |
| `indexer.deploymentBlock` and `indexer.providers` | Exact finalized creation block of RunArcade and two archive/finality providers on different hosts and operators. Each provider entry has `name` and `url`. |
| `runtimePeers` | `selfId` and `peers`, a map of the two verifier peer IDs to objects with their separate `secret`. |
| `witness`, `witnessRecord` | Two peer channels to the replay verifier, one for live runtime witness operations and one for sealed record reads. |
| `authorities` | `replay` and `score` HTTPS publication bases on distinct hostnames. The replay origin also serves the witness. |
| `approvals`, `eligibility`, `custody`, `supervisor` | Operator service peers using the contracts below. |
| `admissionSigner` | `peer` and `keyId` for the immutable admission authority. |
| `relaySigner` | `peer`, `keyId` and the dedicated funded relay EOA `address`. |
| `relayLimits` | Positive decimal string `gas` and `fee` caps for gas units and wei per gas. |
| `relayBroadcast`, `maxSessions` | Explicit relay opt-in. Session cap defaults to 10 and can be lowered after load testing. |

### Role private files

Each role file has `verifierEnv`, `approvals` and `eligibility`. Use only the settings for
its role in `verifierEnv`. Their complete names and secret-file references are enumerated
in the [verifier configuration](../../services/verifier/config.mjs) and [verifier guide](../../services/verifier/README.md).
Each process uses its own RPC pair, KMS peer, private data directory, runtime evidence
credential and approval/eligibility peers. The replay process owns live witness storage.
The score process receives a sealed witness read credential and reads the replay role's
public evidence. The main process holds neither scoring key. Each role retains up to
128 pending terminal jobs and retries up to five per poll, recording its cursor separately
from its signature reservations. A full queue refuses new readiness.

### Authenticated operator calls

Operator endpoints use the existing signed request and response transport in
[`services/verifier/transport.mjs`](../../services/verifier/transport.mjs). The POSTs below
take `{domain:{chainId,ledger},input:{…}}`. Bind approvals and eligibility to this exact
domain, authenticated peer identity, request scope and current revocation state.

| Service and operation | Reply and binding |
| --- | --- |
| `POST /v1/approvals/report` | `{expiresAtMs,checks}`. The deadline must be in the next 30 seconds. `checks` has true values for `security`, `infrastructure`, `legal`, `rights` and `services`. |
| `POST /v1/approvals/policy` | Current policy matching the [admission schema](../../backend/admission/index.mjs), with fresh approvals, legal limits, eligibility rules, terms and disclosures. |
| `POST /v1/approvals/relay` | `{allowed:true}` for the exact dedicated signer and domain while broadcast is approved. |
| `POST /v1/eligibility/player` | Verify the wallet, origin, chain, action, SKU and session expiry. No browser bearer is forwarded. |
| `POST /v1/eligibility/assess`, `/verify` | Issue and independently verify the admission assessment. The verification reply is `{allowed:true}`. |
| `POST /v1/eligibility/attest` | `{allowed:true}` after checking the role, terminal session, digest and current eligibility. Each signer asks before reaching KMS. |
| `POST /v1/eligibility/score` | `{allowed:true}` for the exact score, session, terminal root and current eligibility. |
| `POST /v1/custody/active`, `/key` | `{keyRef}` for the active key and `{keyRef,key}` for a requested version, with `key` encoded as 64 lowercase hex digits. Deploy the custody peer on a private protected channel and retain key versions. |
| `POST /v1/infrastructure/storage`, `/recover` | Storage approval for the calling workload. Recovery returns `{allowed:true,sessionId,generation,nowMs,elapsedMs}` after verifying worker fencing and trusted elapsed time. |
| `GET /v1/health`, `POST /v1/sign` on each signer | Authenticated `{ok:true,signer}` for the configured key and `{signature}` for `{keyId,digest}`. Sign only through the correct role's ACL with low-`s` recoverable signatures. |

No launch credentials, deployed addresses, policy approvals, eligibility service, protected
storage attestations, hosted origins or production signer operators were provided to this item.
See [integration verification](AUDIT.md) for the remaining launch blockers and test results.

## repair-e3 assemble (2026-11-28)
- Public allowlist (`tools/site-graph.mjs`) now includes `web/js/app/panels.mjs` and `web/js/swap/policy.mjs` (swap policy mounted from browser panels).
- Local fixture chain receipts now carry `transactionIndex`, required by the indexer's complete-block receipt audit.
- Integration lifecycle reads the sealed witness record through the paginated manifest/page client (`createWitnessRecordClient`), replacing the removed single-response route.
- Result: `node test/integration/check.mjs` exits 0 on local chain-1 EVM. Mainnet fork NOT RUN (no `IMD_FORK_RPC`); live Sepolia NOT RUN (blocked: requester-designated token/operators/receipts absent). Artifacts and `web/js/chain/pinned.mjs` were not regenerated in this run; no deployment descriptors written.

See [assembled canonical recovery](ASSEMBLED-RECOVERY.md) for the running application's recovery gates, offline evidence and storage and provider assumptions.
