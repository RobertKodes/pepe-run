# PEPE RUN independent replay verifier and live witness

`services/verifier/` is the independent half of score attestation. It does not change prices (1 / 5 / 10 IMD),
the 50% jackpot / 25% sink `0x000000000000000000000000000000000000dEaD` / 25% developer
`0x83027AD9d0D5374335086c539dADD1db983441B0` split, Sunday weeks, full-pot payout with lower-entry-ID ties,
rollover, the 20 permanent skins or the one weekly Royal revive. The sink transfer takes tokens out of
circulation but leaves `totalSupply` unchanged. There are no NFTs, no new token, no admin veto and no
withdrawal path. The code is plain ESM for Node 22.13+ (`node:sqlite`) with no npm dependencies. It reuses
`backend/protocol`, `backend/store/score-reservations.mjs`, `backend/admission/secp256k1.mjs` and the
`services/indexer` RPC quorum and ABI.

## Roles and entry points

| Process | Signing adapter | Holds |
| --- | --- | --- |
| `node services/verifier/bin/replay-verifier.mjs` | `createReplayVerifierAdapter` only | the live witness DB, its own reservation DB and public-evidence DB |
| `node services/verifier/bin/score-authority.mjs` | `createScoreAuthorityAdapter` only | its own reservation DB and public-evidence DB |

- Each process reads only its own environment prefix: `PEPERUN_REPLAY_VERIFIER_*` or `PEPERUN_SCORE_AUTHORITY_*`.
- A process refuses to start (`COMBINED_SCORE_AUTHORITY`) if it can see the other role's `SIGNER_*` settings.
  `assertServiceRoles` also runs on its single adapter.
- Keys never enter this code. Each role signs through one remote KMS/HSM endpoint (`createRemoteSigner`).
  The address recovered from every returned signature must equal the configured `SIGNER_ADDRESS`; otherwise
  the result is `SIGNER_MISMATCH` and nothing is published.
- The score authority refuses to use the replay verifier's address as its own, and the reverse.
- Without configuration, each entry point prints `{"status":"unavailable","missing":[...]}` and exits 2.

## Attestation flow (`service.mjs` `AttestationService.attest(sessionId)`)

1. **Evidence.** Fetch the runtime's authenticated terminal export (`runtime.reveal`) and this service's own
   witness record. The score authority reads the replay verifier's sealed record over an authenticated peer link.
2. **`replay.mjs` `verifyTerminal`.** Any mismatch throws a coded error. It checks, in order:
   - **Header:** the witness header (chain, ledger, session, `RULES_HASH`, commitment) must equal the runtime's header.
   - **Entry:** the canonical entry comes from `chain.entry(entryId)`, fetched independently. The runtime's purchase
     block number and hash must be the canonical entry block (`ENTRY_REORGED`). Wallet, epoch and Royal must match.
   - **Seed:** `verifySeedEvidence` checks the commitment opening and the derivation. Nonce, entry and ledger come
     from the chain. `chain.finalizedBlock(entryBlock+2)` must exist (`SEED_NOT_FINAL`) and its hash must equal the
     evidence (`SEED_REORGED`).
   - **Inputs:** the input chain is recomputed from `initialInputCursor` over **the witness's own events**. The
     runtime's inputs must be byte-identical (`INPUT_SUBSTITUTED`). The witness's own record must recompute
     (`WITNESS_CONFLICT`).
   - **Terminal:** the terminal manifest sealed by the witness must equal the runtime's manifest. The terminal
     root is recomputed and compared with the runtime's root and its terminal receipt.
   - **Replay:** `createPaidRun(seed, chainRoyal)` is rebuilt over the witnessed masks for exactly `finalTick` ticks.
     It never starts from a supplied checkpoint. The following must match the rebuilt run: state hash, death
     reason, initial / terminal / session checkpoints, `ackTick`/`ackSeq`, `distanceMm`, Royal use, and the
     runtime's terminal evidence tick and state.
   - **Replay hash:** `replayDigest` (the store's sha256 frame format) is recomputed over the published header and
     the witnessed events (`REPLAY_HASH_MISMATCH`).
   - **Timing:** the witness seal must be before the week end, and no input may arrive after the final checkpoint.
3. **Score struct.** Built with `expiry = week end − 1`. This is deterministic, so both roles derive one digest.
4. **Score authority only.** The replay verifier's public evidence must be `verified` and signed by the configured
   replay-verifier address (checked by recovering the signer). It must carry the same digest, terminal root and score.
5. **Reserve, then sign.** `signScore` calls `claimScore` first. `ScoreReservationStore` holds one durable
   `(domainSeparator, sessionId) → digest, terminalRoot` per session. A different digest fails with
   `SCORE_CONFLICT`, and the KMS is never reached without that claim (`RESERVATION_REQUIRED`).
6. **Recover and publish.** The signer address is recovered and checked, then the result is published. A
   published `verified` record is final: a conflicting later digest fails with `SCORE_CONFLICT`.

Public evidence (`GET /v1/evidence/<sessionId>`, unauthenticated) has these statuses:

| Status | Meaning | Fields |
| --- | --- | --- |
| `verified` | attestation published | `signer`, `digest`, `signature`, `domainSeparator`, `score`, `terminalRoot`, `replayHash`, `stateHash`, `finalTick`, `distanceMm`, `royalUsed`, `witnessAnchor`, `seedBlock` |
| `withheld` | the run is live or unsealed; nothing is revealed | — |
| `incomplete` | witness missing, not final, or peer not yet verified | — |
| `rejected` | evidence was wrong, with a `reason` code | `reason` |
| `unknown` | no record for this session | — |

`assertRedacted` guarantees that no seed, secret, mix or RNG field is ever published.

## Live witness (`witness.mjs` `LiveWitness`)

The runtime uses this object (or `createWitnessClient` over HTTPS) as its `witness`. The methods are
`health()`, `open({header})`, `append(request)`, `seal(request)` and `record(id)`.

- **Durability and chain.** Every append is committed with `synchronous=FULL` before it returns. It must extend
  the stored root and seq exactly. Exact retries return the same ACK. Forks and appends after the seal fail.
- **Timing.** The witness uses its own clock. An event at tick `t` is expected at `anchorMs + (t − anchorTick)·1000/60`.
  - An append whose highest tick is more than 350 ms ahead of that time is refused as accelerated.
  - An append whose lowest tick is more than 2500 ms behind it is refused as backdated.
  - More than 20 events/s plus a burst of 32 is refused.
  - A seal whose `finalTick` is ahead of real time is refused.
  - All of these return `WITNESS_TIMING`, so the runtime cannot ACK the client.
- **Anchors.**
  - `open` anchors tick 0 at the start.
  - **The landed runtime does not call `open` yet.** Without it, the first input anchors the timeline, and its
    tick must be ≤ 3600 (60 s).
  - A run with no inputs is anchored at its seal with `finalTick ≤ 3600`.
  - The anchor kind is published as `witnessAnchor`.
- **Seal.** The seal checks the terminal against the witness's own stream, not against a runtime export.

## Transports (`transport.mjs`)

- **Peer authentication.** Every peer request and response carries HMAC-SHA256 over method, path, timestamp,
  nonce and body hash, with ±30 s skew and a nonce replay cache.
  - The key is a 32-byte secret provisioned per peer pair.
  - The server's response signature binds the request nonce, so a forged or relayed response fails with
    `PEER_UNAUTHENTICATED`.
  - The URL must be HTTPS. A non-loopback listener requires TLS.
  - An absent configuration returns `null` / `UNAVAILABLE`.
- **Adapters:**
  - `createWitnessClient`: runtime → witness, at `POST /v1/witness/{open,append,seal}` and `GET /v1/witness/health`.
  - `createWitnessRecordClient`: score authority → `GET /v1/witness/sessions/<id>`, sealed sessions only.
  - `createRuntimeEvidenceClient`: verifier → runtime API, at `GET /v1/verifier/sessions/<id>/evidence` and
    `POST /v1/verifier/terminal`. **These are the paths services/api must serve.** They wrap
    `PaidRuntime.revealForVerifier` and `terminalIndex`.
  - `runtimeFromPaidRuntime`: an in-process adapter.
  - `createRemoteSigner`: `POST /v1/sign {keyId, digest} → {signature}`.
- **Chain (`chain.mjs`).** `createChainEvidence` reads through two independent JSON-RPC providers using
  `ProviderQuorum`; any disagreement fails. It reads:
  - `entryOf(entryId)` at the agreed finalized head hash;
  - the matching `AdmissionConsumed` log (which supplies the nonce);
  - the canonical entry block hash;
  - the finalized `entryBlock+2` hash.

## Check

`node services/verifier/check.mjs` runs offline with no credentials. It runs real runtime sessions through
`PaidRuntime` and store schema 3, with this `LiveWitness` as the runtime's witness. It uses the real HMAC
transports and KMS signer adapter over an in-memory fetch. It uses keys generated fresh for each run; they are
never persisted and are not production identities. It covers:

- valid end-to-end evidence, for a Royal revive run and an autopilot run, with both role signatures recovered;
- forged distance, terminal state, Royal flag and seed (secret, seed, non-canonical block);
- modified initial, terminal and session checkpoints;
- missing or substituted witness chains;
- accelerated, backdated, forked, over-rate and post-seal inputs, including a runtime running at 2× real time;
- duplicate conflicting signatures: the reservation conflict happens before the KMS, wrong-key KMS
  signatures, and forged peer publications;
- entry and seed reorgs and non-finality;
- the real two-provider chain adapter;
- transport authentication and replay protection, absent providers, and role isolation;
- a measured maximum-length replay.

**Maximum-length replay.** The longest run is `MAX_RUN_TICKS = 432000` ticks (2 h). The runtime allows at most
20 inputs/s, so at most 144,000 events. The check measures engine and chain throughput and extrapolates the
time to replay such a run. On the authoring machine the engine replay took about 0.4 s. Two chain
recomputations at about 20k links/s took about 15 s. The replay digest took under 1 s. The total was about
16 s per role, and the check fails if the extrapolated total exceeds 600 s.

## Not eliminated, and missing inputs

- **Bots.** A bot that plays within real-time bounds is indistinguishable from a person.
- **Collusion.** The replay hash and witness prove that inputs arrived live, not who sent them. If the operators
  of both signing keys collude, or a runtime operator also runs the witness, they can attest a fabricated run.
  Independent operators, KMS custody and separate hosts are deployment requirements.
- **Missing inputs:** the deployed `RunArcade` and `RunVerifier` addresses and chain; two independent RPC
  endpoints; the two signer operators with their KMS endpoints, key IDs and addresses; peer secrets and TLS
  certificates; the runtime/API verifier credential and the `/v1/verifier/*` routes in services/api.
- **Runtime integration.** The runtime must also call `witness.open` at session start for the strong anchor.
- **Paid play** stays unavailable until these inputs exist and the security, infrastructure and legal approvals
  are given.

## Terminal evidence transport

Runtime exports and sealed witness records move between the roles as an immutable manifest plus
hash-committed pages (`evidence-pages.mjs`). Every response is bounded while it is read. The wire contract,
measurements and remaining limits are in `docs/evidence-transport/README.md`.
