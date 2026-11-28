# Terminal-evidence transport (`peperun-evidence-pages/1`)

This replaces the single-response evidence read. That read called `res.text()` before it enforced the 4 MiB
ceiling, and a valid maximal run is larger than 4 MiB. The ceiling is **not** raised and gameplay is
**not** reduced. Evidence now moves as one immutable manifest plus hash-committed pages, and every HTTP
response is bounded while it is read. This change keeps the 1/5/10 IMD prices, the 50/25/25 split
(jackpot / sink `0x000000000000000000000000000000000000dEaD` / developer
`0x83027AD9d0D5374335086c539dADD1db983441B0`), the Sunday 20:00 UTC close, the cutoffs, ties and rollover,
the 20 permanent skins, the Royal extra life and its expiry. Tokens sent to the sink leave circulation, but
`totalSupply` does not change. The change adds no token, no NFT and no admin power. Paid play stays closed.

Code: `services/verifier/evidence-pages.mjs` (pager, client, manifest validation),
`services/verifier/transport.mjs` (`readBounded`, paged clients), `services/verifier/service.mjs` (witness
routes) and `services/api/peers.mjs` (runtime and witness routes). The runtime export
(`PaidRuntime.revealForVerifier`) is used unchanged. It is already a terminal-only, credential-gated
snapshot (`SESSION_NOT_LIVE` while a run is live). The pager wraps it at the API boundary.

## Wire contract

Every request and response uses the existing peer HMAC (request MAC over method/path/ts/nonce/body hash;
response MAC over status/ts/nonce/body hash). Each GET carries its own nonce.

| Route | Served by | Peers |
| --- | --- | --- |
| `GET /v1/verifier/sessions/<sid>/evidence/manifest` | services/api | `verifier` |
| `GET /v1/verifier/sessions/<sid>/evidence/<manifestRoot>/<index>` | services/api | `verifier` |
| `GET /v1/witness/sessions/<sid>/manifest` | replay verifier (and services/api when it hosts the witness) | `score-authority` / `witness-reader` |
| `GET /v1/witness/sessions/<sid>/pages/<manifestRoot>/<index>` | same | same |

The manifest response is `{"manifestRoot": "0x<sha256(manifest JSON)>", "manifest": {...}}`. The manifest
contains:

- `version`, `kind` (`runtime` or `witness`), `sessionId`
- `domain {chainId, ledger}` and `terminalRoot`
- `anchor`: runtime `{entryBlock, entryBlockHash, seedBlockHash, finalTick}`; witness `{sealMs, finalTick, lastSeq}`
- `base`: the document with each large array replaced by `{"$pages": k}`
- `arrays [{path, count}]`
- `pages [{array, from, count, bytes, sha256}]`
- `totalBytes`

A page response is `{"version","kind","sessionId","manifestRoot","index","items":[...]}`. Here
`sha256(JSON.stringify(items))` must equal `pages[index].sha256` and the byte length must equal
`pages[index].bytes`.

### Client rules (`fetchPagedEvidence`)

The client refuses all of the following:

- The manifest root does not recompute (`EVIDENCE_MANIFEST_INVALID`).
- Wrong version, kind, session (`EVIDENCE_BINDING_MISMATCH`) or domain (`EVIDENCE_DOMAIN_MISMATCH`).
- A page entry that is non-contiguous, duplicated, missing or reordered, or bytes above the bound (`EVIDENCE_MANIFEST_INVALID`).
- A page with the wrong session, manifest root, index, count, bytes or hash. This covers altered,
  mixed-session, reordered, duplicate and truncated pages (`EVIDENCE_PAGE_INVALID`).
- A missing page (`NOT_FOUND` on a page becomes `EVIDENCE_PAGE_INVALID`, never "no record").
- After reassembly, the binding recomputed from the document must equal the manifest binding
  (`EVIDENCE_BINDING_MISMATCH`).

Transfer behaviour:

- **Bounded responses.** Manifest responses are capped at 1 MiB and page responses at 512 KiB. The cap is
  enforced chunk by chunk while reading (`RESPONSE_TOO_LARGE`). A declared `content-length` above the cap
  is refused before any byte is read. A short body is `UNAVAILABLE`.
- **Retries.** `UNAVAILABLE`, `BACKPRESSURE`, `RATE_LIMITED` and `CAPACITY` are retried with exponential
  backoff (8 attempts, capped at 2 s each). Unauthenticated 429/503 responses only ever mean "retry later".
- **Post-reorg.** `MANIFEST_STALE` means the terminal evidence changed after the manifest was issued, for
  example after a reorg. The client discards **every** page of that manifest and starts over at most twice,
  then fails with `EVIDENCE_STALE`. Pages from two manifests are never mixed.
- **Cancellation and deadlines.** An `AbortSignal` (`CANCELLED`) and an absolute deadline on an injectable
  clock (`DEADLINE_EXCEEDED`, default 10 min) are checked before every request and while reading. No
  request is issued after either fires.
- **Concurrency.** At most 2 page requests are in flight per transfer (hard cap 8).
- **Attestation status.** Transport failures (`TRANSPORT_CODES`) are published as `incomplete`, never
  `rejected`. Independent replay from tick zero, the durable sign-once reservation and witness checks run
  unchanged on the reassembled document.

### Server rules (`createEvidencePager`)

- **Deterministic.** The same document always produces the same root. Arrays of 16 KiB or more, up to
  depth 4, are paged with a greedy split at a 256 KiB target. A reserved `$pages` key in source data is
  refused (`EVIDENCE_SHAPE`).
- **Hard limits.** Base ≤ 768 KiB, at most 1024 pages, at most 256 MiB of reassembled pages, and each item
  ≤ 256 KiB. Anything larger is `EVIDENCE_TOO_LARGE` (413).
- **Backpressure.** Builds run one at a time (`maxBuilds` 1) with a queue of 4. Beyond that the server
  answers `BACKPRESSURE` (429).
- **Cache.** Built manifests are cached for 30 s on the injectable clock, in an LRU of 2. Pages are served
  as pre-serialized text.
- **Stale pages.** When a page asks for a root the server no longer holds, the server rebuilds once. If the
  root still differs, it answers `MANIFEST_STALE` (409). `invalidate(sessionId)` drops the cache at once.
- **Keys.** Runtime manifests are keyed by (session, verifier peer), because the export names its verifier.
- **Live privacy.** Witness pages are served only for **sealed** records (`WITNESS_UNSEALED`, 409, while a
  run is live). The runtime keeps `SESSION_NOT_LIVE`. The live witness open-before-input anchor and the
  timing checks are unchanged.
- **Legacy route.** The old `GET /v1/verifier/sessions/<sid>/evidence` stays authenticated and bounded to
  4 MiB. Verifiers do not use it. The unbounded full witness-record route was removed.

## Measured (this machine, `node test/evidence-transport/check.mjs`)

Maximum envelope: `MAX_RUN_TICKS=432000` (2 h at 60 Hz) and 144 000 inputs (20/s for the whole run). The
witness is a real `LiveWitness` database, opened at tick 0 and sealed on a controlled clock 7 200 005 ms
later, with no real wait. Everything moved over real loopback HTTP: the services/api server for the runtime
export, and the replay verifier's `AttestationService` handler for the sealed witness.

| Item | Value |
| --- | --- |
| Runtime export | 16 588 015 B, 64 pages |
| Witness record | 10 796 981 B, 42 pages |
| Largest single response | 262 377 B (ceiling 512 KiB) |
| Replay verifier ← API (runtime) | about 1.0 s |
| Score authority ← API (runtime) | about 1.6 s, including about 54 rate-limit retries on the API's 40 req/s peer budget |
| Score authority ← replay verifier (witness) | about 1.0 s |
| Peak RSS growth, whole test process | about 265 MiB (heap about 165 MiB) |

The peak RSS figure covers the whole test process: synthetic source documents, both servers' page caches
and three reassembled copies.

Concurrency: 12 concurrent sessions against `maxBuilds=1` / `maxQueued=2`. The peak was 1 build at a time,
26 requests were shed with `BACKPRESSURE`, and every client finished.

## Remaining limits

- A client holds the whole reassembled document in memory, because replay needs it all. That is bounded by
  256 MiB of pages; the measured maximum is about 17 MiB. A server holds at most 2 cached documents.
- The maximum-envelope **runtime** export is synthetic in shape: it follows `revealForVerifier`, with one
  receipt and one history row per 16-input batch. It was not produced by playing a 2-hour run through
  `PaidRuntime`. The **witness** record is real database output with directly inserted event rows, and the
  sealed terminal's state and replay hashes are synthetic. So this test proves transport fidelity, not a
  score. End-to-end attestation over paged clients runs at normal run lengths in `services/verifier/check.mjs`
  and `services/api/test/handler.test.mjs`, which use in-process fetch.
- Server-side cache invalidation after a reorg happens through TTL expiry or `invalidate()`. No reorg
  listener calls `invalidate` yet. Verifiers still recheck the entry and seed blocks against their own chain
  providers (`ENTRY_REORGED` / `SEED_REORGED`).
- The API's per-client peer rate limit (40/s) dominates transfer time. Production should give verifier
  peers their own client identity.
- Passing this check is not release approval. Paid play stays closed until the release prerequisites are verified.
