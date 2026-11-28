# Runtime repair review

This is the implementer's component review and test record, not the goal's independent system audit. Changes are confined to `backend/runtime/`. Contracts, shared physics/rules, store schema, admission service, deployment and public API were not edited.

## Findings addressed

The brief groups the required repairs as F5/F6/F10/F11/F16. At this component boundary:

| Issue | Repair and evidence |
| --- | --- |
| Bearer disclosure/reuse | Random 256-bit bearer, SHA-256 wallet/session/generation binding, exclusive TTL, timing-safe comparison, wallet-authenticated rotation, no raw bearer in local map/DB. Tests inspect DB/WAL bytes and cross-wallet/session/generation use. |
| Plaintext seed persistence | Removed runtime seed table and serialized-engine persistence; refuse legacy plaintext runtime DBs. The landed store still requires full logical seed/engine rows. Mandatory verified encrypted storage is the deployment boundary; this module is **not** a SQLite column-encryption implementation. Paid operation without that real boundary fails. Admission custody uses its landed encrypted envelopes through the concrete bridge. |
| Crash and Royal re-grant | Separate supervisor recovery and player reconnect; independent elapsed-time proof and store authorization; generation fencing; exact checkpoint plus witnessed input replay. SIGKILL tests cover witnessed-before-local-commit, after client ACK, both sides of player reconnect, after reconnect with Royal already consumed, and terminal prepared before reply. |
| Timer/SQLite faults | Guarded non-overlapping scheduler, caught per-session and sweep exceptions, bounded request queues, late-timeout commit guards, exact finish journal and ambiguous input-commit reconciliation. Rejected operations stay rejected; failed checks are not hidden. |
| Clock/disconnect manipulation | Shared monotonic UNIX source for runtime **and store leases**, wall drift latch, monotonic regression errors, continuous simulation/checkpointing during disconnect, bounded grace and one reconnect, no client views/tokens while recovery catches up. Disconnected/expired runs are not promoted to qualifying finishes. |
| Unwitnessed transcript/fork | Persist `stageInputs` before authenticated independent ACK; protocol helper validates exact chain; commit local receipt before ACKing client. Disagreement latches admission until reconciliation; outages prevent new paid starts. A callback calculating a root is not sufficient infrastructure. |
| Evidence/replay secrecy and timing | Explicit visible-only snapshot projection; seed never in live responses. Verifier-authenticated terminal index and replay/seed export; finished seed export blocked until terminal receipt. Next-tick checkpoint semantics, Keccak serialized-state hash and replay-equality checks. Strict late-cutoff disputes, measured completion/relay slack and seal events; expired runs remain non-attestable. |

The authoritative transcript is the shared protocol header and ordered assigned inputs, remote receipts and sealed terminal manifest. Runtime transport/recovery/relay events are additional private operational evidence. Their hash is not independently sealed by the protocol; they must not substitute for the independent witness's own observation times or chain receipts. Runtime cannot appoint a winner, sign a score, bypass the store's proof gates or withdraw funds.

## Residual risks and required independent checks

- A malicious runtime still knows the live seed; a compromised operator could leak it to a bot. No bot-proofness claim is made. Independent replay plus timely durable witnessing proves consistency and bounds backdating; it does not prove human play, prevent computer vision, collusion or leaked-course strategies. Do not weaken the existing admission/legal eligibility or score-verifier policy.
- A runtime, witness, network or either score verifier can withhold service or a terminal receipt. There is no substitute signer, automatic timeout winner, admin withdrawal or manufactured ACK. Monitor independent cursors, missing terminals and deadlines, retain the transcript, and apply the separately approved incident policy. This target does not solve availability incentives or enable funds recovery.
- Production witness authentication, independent durability, live timing, anti-fork rules and retention must be validated by the service/operator. The protocol ACK shape itself has no signature/timestamp; authenticated transport and independent retained observations are essential. Local fixture SQLite is not evidence of independent production infrastructure.
- Store proof authorization and recovery supervision are trusted composition boundaries. A permissive `authorize` or `assertProtected` adapter defeats them. The fixture's permissive adapters are test-only. Verify encrypted volumes, WAL/backup/swap/dump coverage, key separation, restoration, least privilege and fresh independent time before enabling paid admission. Store file writes use a high-water monotonic clock; restoring old snapshots while signers/workers are active is unsafe.
- Only the runtime metadata database eliminates plaintext seed material in its logical schema. The store's logical rows contain it. Without actual protected at-rest storage, the at-rest finding is **not operationally closed**. No encryption setup or credentials have been fabricated by this target.
- Completion later than the Sunday checkpoint is held, even with an otherwise valid replay. A production scheduler will often process a cutoff on its next timer iteration; this implementation intentionally does not silently relax that deadline. Agree and independently implement any different timing policy in protocol/verifier work before changing it. A five-minute relay envelope is not permission to extend gameplay.
- Snapshot redaction prevents direct off-screen course disclosure, not seed disclosure by compromised server memory or side channels. Keep `inspect`, raw store exports and custody private. Transport must enforce body/concurrency/IP limits before parsing, enforce origin and authorization binding, and redact all credentials from logs.
- Local fsync tail latency remains above a single 60 Hz frame. The default 50-session ceiling is a hard bound, not a supported production load promise. Re-measure protected storage, remote witness latency, burst inputs, recovery and simultaneous terminal seals. Scheduler fairness across remote witness outages is a remaining availability concern: sequential session processing can delay other sessions by up to the witness timeout per stalled session. Admission halts on outages, but current runs still require operational supervision.
- This component does not certify contract payout rules, Ethereum canonicality, public API access control, browser rendering, intellectual property rights or legal eligibility. The batch's independent verifier, integration and review targets must check those. No actual mainnet/Sepolia transaction, publishing, wallet signing or paid enablement was performed.

## Verification

`node backend/runtime/check.mjs` runs real engine/protocol/store code against synthetic finality/admission/readiness adapters and a separate durable fixture witness file, plus child processes killed at precise boundaries. The suite reports benchmark timings and a nonzero exit for any failed assertion. See README for a reference measured run and the required result artifact for the final command outcome. Dependencies are ordinary existing source modules; there are no new packages, build configuration changes, vendor bundles or submodules.

Final local checks (all exit 0):

- `node backend/runtime/check.mjs`: 23/23, including crash/reconnect, witness timeout/disagreement, clock drift, encryption gate, seed redaction, replay equality, timer/SQLite faults and queue limits.
- `node backend/store/check.mjs`: 15/15.
- `node backend/admission/check.mjs`: 12/12.
- `node --test game/test/*.test.mjs backend/protocol/test/*.test.mjs`: 54/54.
- `node --check backend/runtime/index.mjs` and `git diff --check`: passed.

Latest measured runtime run: 10 sessions p50/p99 3.315/37.650 ms, maximum input ACK 11.233 ms; 50 sessions p50/p99 7.279/47.216 ms, maximum ACK 15.113 ms. Live 50-session run: 2,046.47 ms elapsed, 120 ticks each, 94 scheduler loops, maximum loop 46.160 ms and recorded backlog 0. Fixture witness is local and the stepped benchmark uses a synthetic game clock; these are measurements, not production independence or capacity certification.
