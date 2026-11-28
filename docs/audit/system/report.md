# PEPE RUN integrated system re-audit (system-retest)

**Verdict: NOT_ELIGIBLE_FOR_PAID_PLAY. paidRelease=false.** Independent of check.mjs exit status. Executable attacks show the two score signers acting together can still crown any entry on the real contract bytecode, real-time bots pass, and legal, rights, signer-operator, infrastructure, Sepolia and mainnet-fork evidence is absent. Paid play must stay closed.

Audited commit: `4afe05a390d33395f58137fe9bba8ced7786dec2`. Prior review preserved: [report-prior-5acf65c.md](report-prior-5acf65c.md) (base 5acf65cc641bbc1f5951f361d6c7a6027a8990c9).

## Reviewer and authorship conflict
Automated reviewer (repair-e3/system-retest worker). Every repository commit, including the code under review, the prior system review and score-security-path, is authored by the shared 'IdentityMD' account. This reviewer cannot prove separation from the authors of the reviewed targets. CONFLICT RECORDED: this is not an independent human or third-party audit.

## How to reproduce
- `node docs/audit/system/check.mjs`
- `node --test test/audit-system/attacks/*.test.mjs`
- `node test/audit-system/render.mjs --pin   (re-pin hashes and re-render report.md after a re-audit)`

## Executable attacks (23)
| id | attack | test | outcome | status |
| --- | --- | --- | --- | --- |
| A01 | Seed secrecy: scan every browser response for the seed opening; live verifier reveal | api-gate.test.mjs :: seed secrecy: no API response before or during the run contains the seed opening; live reveal to verifier refused | Opening never appears in quote/start/input/snapshot/finish/result bodies; verifier reveal refused with SESSION_NOT_LIVE until terminal; after terminal the verifier receives it. | DEFENDED |
| A02 | Witness anchoring: forked stream at an acknowledged seq; terminal that disagrees with the witnessed stream | score-path.test.mjs :: witness anchoring: a forked stream (same seq, different events) and a mismatched terminal are conflicts | WITNESS_CONFLICT / WITNESS_SEALED; seal with altered finalTick refused. | DEFENDED |
| A03 | Witness timing: accelerated (ahead of real time) inputs and early seal | score-path.test.mjs :: accelerated replay: a precomputed transcript delivered faster than real time is refused by the witness clock | WITNESS_TIMING on append 350+ ms ahead and on a seal before real time. | DEFENDED |
| A04 | Withheld-then-replayed (backdated) inputs | score-path.test.mjs :: backdated/withheld delivery: inputs arriving past late tolerance are refused (withholding then replaying later fails) | WITNESS_TIMING beyond lateToleranceMs 2500. | DEFENDED |
| A05 | Fabricated replay: inflated distance, substituted input, forged seed opening, reorged seed block, unfinalized seed, whole alternative transcript | score-path.test.mjs :: fabricated replay: inflated distance, substituted input, forged seed opening and reorged seed are all rejected | DISTANCE_MISMATCH, INPUT_SUBSTITUTED, COMMITMENT_MISMATCH, SEED_REORGED, SEED_NOT_FINAL; alternative transcript rejected against the witness. | DEFENDED |
| A06 | Bot replay: frame-perfect autopilot streamed in real time | score-path.test.mjs :: RESIDUAL: a real-time bot transcript (frame-perfect autopilot) is accepted exactly like a human run | verifyTerminal accepts; distance equals engine result. | RESIDUAL (SR-02) |
| A07 | Timing commitment: same transcript at different arrival times | score-path.test.mjs :: RESIDUAL: witness timing is not committed; differently-timed arrivals give identical terminal/replay commitments | terminalRoot identical; arrival times exist only in the private witness DB. | RESIDUAL (SR-07) |
| A08 | Digest equivocation inside one signer journal; role confusion on the same file | score-path.test.mjs :: digest equivocation: a signer journal refuses a second digest/terminal for the same session | SCORE_CONFLICT on second digest or terminal root; POLICY_MISMATCH when reopened under the other role. | DEFENDED |
| A09 | Digest equivocation across journals (operator restarts with a fresh file) | score-path.test.mjs :: RESIDUAL: equivocation protection is per-operator file; a signer with a fresh journal can sign a second digest | Second digest claimed; on-chain once-per-entry (AlreadyScored) limits impact to whichever lands first. | RESIDUAL (SR-08) |
| A10 | Maximum/oversize HTTP evidence: declared oversize, endless stream, oversize item, manifest root mismatch | envelope.test.mjs :: endless chunked stream is cut at the ceiling, not buffered | RESPONSE_TOO_LARGE while reading; EVIDENCE_TOO_LARGE; EVIDENCE_MANIFEST_INVALID. Full 144000-input envelope through both roles reproduced by lane node test/evidence-transport/check.mjs. | DEFENDED |
| A11 | Oversize HTTP body and WS frame | api-gate.test.mjs :: envelope: oversize HTTP body and WS frame are refused before parsing | HTTP 413/400; WS PAYLOAD_TOO_LARGE. | DEFENDED |
| A12 | API authentication: missing cookie, forged CSRF, wallet header swap, bearer header, cross-wallet control, public and wrong-role peer evidence access, forged peer HMAC | api-gate.test.mjs :: authentication: no cookie, wrong CSRF, wrong wallet header, bearer header and cross-wallet tokens are refused | 401 UNAUTHENTICATED / non-200 for each; peer reveal refused for reader role and forged secret. | DEFENDED |
| A13 | WS ACK before durability; conflicting retry of an acknowledged seq | api-gate.test.mjs :: WS ACK: no ACK until witness append and durable commit; witness failure yields no ACK and no commit | Witness failure gives no ACK and last_seq unchanged; identical retry idempotent; conflicting retry refused. | DEFENDED |
| A14 | Reconnect hijack and crash fencing: second transport, stale generation over HTTP and directly at the durable store, second reconnect | api-gate.test.mjs :: reconnect + crash fencing: second transport refused, old generation fenced, one reconnect only | TRANSPORT_IN_USE, STALE_GENERATION (HTTP 409 and SessionStore.stageInputs), second reconnect refused. | DEFENDED |
| A15 | Closed-gate bypass on the unprovisioned production composition (createApplication({})), admin-style headers and invented admin/winner/withdraw routes | api-gate.test.mjs :: closed gate: unprovisioned production composition serves free play only, every paid route refused | paid.enabled=false; quote and runs refused; /v1/admin/*, /v1/settlement/force, /v1/scores/set do not exist (401/404/405). | DEFENDED |
| A16 | Closed-gate bypass with one approval revoked at a time, eligibility false, stale report, body/header flags | api-gate.test.mjs :: closed gate: revoking any single approval or eligibility closes quote and runs; flags in body/header do not reopen | 503 PAID_DISABLED for each of five approvals; stale expiresAtMs closes; approved:true is a 400 schema error. | DEFENDED |
| A17 | Common-mode omitted logs: both providers hide ScoreRecorded | chain.test.mjs :: common-mode omission: both providers hide the ScoreRecorded log; indexer fails closed | Sync rejects; canonicalStatus().ready=false until honest data returns. | DEFENDED |
| A18 | Colluding providers remove the score log from logs AND receipts consistently | chain.test.mjs :: colluding providers: score log removed consistently from logs AND receipts; outcome recorded | CONTRACT_VIEW_MISMATCH (weekOf view). Not tested: providers that also forge eth_call views. | DEFENDED / RESIDUAL (SR-09) |
| A19 | Purchase reorg: projection ghosts and seed reopening | chain.test.mjs :: purchase reorg: orphaned entry leaves no projection ghost and its seed is never reopened | Entry removed from index; no leaderboard row; entry not resolvable for play. | DEFENDED |
| A20 | Settlement reorg: ghost winner in projections and store | chain.test.mjs :: settlement reorg: orphaned JackpotSettled is withdrawn from projections; re-mined settlement reconciles | settled_epochs cleared, projection settlement null, re-mined settlement reconciles. | DEFENDED |
| A21 | Archival safety: provider without historical state | chain.test.mjs :: archival safety: a provider that cannot serve historical state stops sync; cursor and readiness do not advance | Sync rejects, cursor unchanged, resumes when the provider recovers. | DEFENDED |
| A22 | Settlement outbox restart while broadcast is not approved | chain.test.mjs :: settlement outbox restart with closed gate: relay job is durable across restart and never broadcast | Job persists across restart; zero signed attempts while broadcast is unapproved. The crash window between durable signing and send (same bytes re-sent after reopen) is covered by the component lane node services/settlement/check.mjs, rerun here. | DEFENDED |
| A23 | EVM: admission bypass, admission replay, single-key/rogue scoring, mis-bound score, over-max score, colluding signers, admin/withdraw/winner selectors, early settle, late score, settle caller payout | evm.test.mjs :: EVM: ABI surface, split, closed admission gate, collusion residual, cutoff, admin/winner manipulation | All rejected except the two configured signers co-signing 129600 m for an unplayed entry with an invented replayHash, which is ACCEPTED and wins 100% of the pot. 50/25/25 exact, totalSupply unchanged, caller of settle gets nothing. | DEFENDED / RESIDUAL (SR-01) |

## Findings
| id | severity | status | title | evidence | residual trust |
| --- | --- | --- | --- | --- | --- |
| SR-01 | high | open | Colluding score signers fully control the winner | A23 (evm.test.mjs) | SCORE_AUTHORITY and REPLAY_VERIFIER operators jointly |
| SR-02 | high | open | Automated play indistinguishable from humans | A06 | none possible technically; disclosure and policy |
| SR-03 | medium | open | Signer censorship / cutoff starvation | A04, A23 (late score reverts) | each signer alone (veto) |
| SR-04 | medium | open | Operator seed foresight | A01 | seed custody key holder |
| SR-05 | medium | partially-fixed | No cross-service end-to-end test | lane node test/integration/check.mjs exit 0; A23 | fixture IMD token stands in for real IMD |
| SR-06 | info | fixed | Sink transfer disclosure | A23 | none |
| SR-07 | medium | open | Arrival timing is not committed in any signed or on-chain value | A07 | witness operator |
| SR-08 | low | open | Sign-once journal is per operator file | A09 | each signer operator's storage |
| SR-09 | medium | open | RPC provider quorum is agreement, not proof | A17, A18 | two independent RPC operators |
| SR-10 | medium | open | The only on-chain paid gate is the admission signer | A15, A16, A23 | admission authority key custody |
| SR-11 | info | open | Stale hashes in other evidence | pinnedSources | n/a |

- **SR-01** RunArcade.submitScore checks only two ECDSA signatures; nothing on-chain checks the replay, seed opening or witness. Reproduced on the compiled bytecode. Affected: `src/RunArcade.sol` b345572c61ed69b8, `src/RunVerifier.sol` 39ca7f88291f27d2. Next: Independent custody for each key; publish witness logs and replays for public challenge; on-chain validity path from score-security F-01 is not implemented.
- **SR-02** A real-time autopilot transcript passes the witness and replay. Affected: `services/verifier/witness.mjs` 29cf6d2907a1f218, `services/verifier/replay.mjs` e6851f78cd375128. Next: Disclose; any identity/rate policy is a legal/product decision.
- **SR-03** Either signer can withhold; scores after epochEnd revert; withheld inputs cannot be replayed later. Affected: `src/RunArcade.sol` b345572c61ed69b8, `services/settlement/index.mjs` c2cae2e59479b8ca. Next: Publish signed receipts at run end; relay margin before Sunday 20:00 UTC; monitoring.
- **SR-04** Browser never receives the opening (A01), but the custody/admission operator can decrypt it and predict the course. Affected: `backend/admission/index.mjs` f7e34ca65cce92fa, `backend/admission/custody.mjs` 39e850c71bab0e6d. Next: Separate seed custody from score signers; disclose.
- **SR-05** Fixed for the local EVM lane: test/integration lifecycle runs admission->runtime->witness->replay->indexer->settlement on EthereumJS. Open: no mainnet fork (IMD_FORK_RPC absent) and no Sepolia run. Affected: `test/integration/lifecycle.mjs` cb3ceb0682b66376, `services/main/application.mjs` 050249e68ea12317. Next: Run forks with an archive RPC; Sepolia rehearsal.
- **SR-06** 25% to 0x000000000000000000000000000000000000dEaD removes circulating tokens; totalSupply is unchanged (measured). Affected: `src/RunArcade.sol` b345572c61ed69b8. Next: none
- **SR-07** Two witnesses with different arrival times produce identical terminal and replay commitments, so the anti-acceleration evidence is private to the witness operator. Affected: `services/verifier/witness.mjs` 29cf6d2907a1f218, `backend/protocol/witness.mjs` ab3aa845138b9a4d. Next: Commit arrival times (or a timing root) into the terminal root or publish the witness log.
- **SR-08** A signer that loses or replaces its journal can sign a second digest for the same session; on-chain AlreadyScored keeps only the first landed score. Affected: `backend/store/score-reservations.mjs` c9e8c94ce78badf0. Next: Durable, backed-up journal under operator custody; monitor for conflicting publications.
- **SR-09** Consistent log+receipt omission is caught by contract views (A18), but two providers that also forge eth_call results consistently are not detected (matches CR-PROVIDER-TRUST). Affected: `services/indexer/index.mjs` 4a1c070623d8a2c7, `services/indexer/rpc.mjs` 6eb1e971b65e66c4. Next: Independent providers, ideally a light client or own node.
- **SR-10** The contract has no paid switch; once deployed, any holder of the ADMISSION_AUTHORITY key can open paid play regardless of off-chain readiness. Rogue admissions are rejected (A23). Affected: `src/RunArcade.sol` b345572c61ed69b8, `services/main/application.mjs` 050249e68ea12317. Next: Do not deploy or provision the admission key until every gate is approved.
- **SR-11** docs/audit/contracts and deployments/manifest.json record RunArcade.sol 10b30e7b..., current is b345572c... (contracts-retest owns the re-audit). Affected: `src/RunArcade.sol` b345572c61ed69b8. Next: release-handoff must use the re-pinned hashes.

## score-security-path challenged independently
score-security-path (docs/audit/score-security) keeps F-01/F-02/F-03 and SR-01..SR-04 open and changes no contract. This review checked that independently. It did not rely on its booleans. On the compiled bytecode (A23), a score signed by both configured keys for an entry with no run, no witness and an invented replayHash is accepted and wins the full pot. The off-chain readiness booleans (checks.security/legal/rights/... = true) only gate the API, admission and settlement processes (A15, A16). The contract never reads them, so setting them true does not fix collusion. Verdict: collusion is NOT fixed.

## Reproduced lanes
| command | exit | covers | does not cover |
| --- | --- | --- | --- |
| node --test test/audit-system/attacks/*.test.mjs | 0 | 27 attacks A01-A23 (this target) | live RPC, live signer processes |
| node test/arcade/check.mjs | 0 | forge offline RunArcadeTest 43 passed | FORK: NOT RUN (IMD_FORK_RPC absent) |
| node test/integration/check.mjs | 0 | assembled local EthereumJS lifecycle with role child processes, readiness, migrations | MAINNET FORK NOT RUN; fixture IMD token, not the real token |
| node test/canonical-recovery/check.mjs | 0 | reorg/recovery with real SQLite sinks, settlement outbox, external signer | real chain |
| node test/evidence-transport/check.mjs | 0 | maximum 144000-input envelope over real loopback HTTP through replay-verifier and score-authority; api and runtime checks | cross-host network, TLS deployment |
| node docs/audit/score-security/check.mjs | 0 | score-security vectors and experiment | on-chain validity proof (unimplemented) |
| node services/settlement/check.mjs | 0 | settlement outbox: durable signed attempt before send, close/reopen re-sends the same bytes, replacement at same nonce, unknown nonce refusal | real mempool and relayer key custody |

## Capacity limits
- HTTP request body 65536 B (PAYLOAD_TOO_LARGE); WS frame 2048 B
- Witness: 20 events/s, burst 32, ahead tolerance 350 ms, late tolerance 2500 ms, append request 8192 B
- Run length MAX_RUN_TICKS 432000 (2 h at 60 Hz); max envelope about 144000 inputs
- Evidence pages: 256 KiB target, 512 KiB page response, 1 MiB manifest, 1024 pages, 256 MiB document; legacy single response 4 MiB
- Peer HMAC clock skew 30 s; peer rate limit 40/s (evidence-transport README)
- MAX_SCORE_METERS 129600 on-chain
- No load test against real hosting was run; concurrency limits are measured only in-process

## Eligibility gate matrix
| gate | state | evidence |
| --- | --- | --- |
| contract security | PARTIAL | A23 + forge offline 43 passed; SR-01 open; no third-party human audit |
| signer operators/custody | MISSING | deployments/chain-1.json roles and operators null |
| infrastructure (RPC, DB, hosting) | NOT TESTED | no hosting, RPC or KMS supplied |
| Sepolia deployment & mainnet fork e2e | NOT TESTED | deployments/evidence/sepolia-rehearsal.json status not-run; IMD_FORK_RPC absent |
| physical desktop/mobile devices | NOT TESTED | no devices on this machine (browser-retest owns) |
| legal (prize/gambling eligibility per jurisdiction) | MISSING | no legal approval supplied |
| IP/rights (PEPE name/art) | MISSING | no rights grant supplied |
| paidRelease | false | docs/operations/readiness.json paidRelease.enabled=false; this review keeps it false |

## Missing inputs
- Independent operators and addresses for SCORE_AUTHORITY, REPLAY_VERIFIER and ADMISSION_AUTHORITY, with separate key custody
- Archive mainnet RPC (IMD_FORK_RPC) and Sepolia RPC, Sepolia token and funded deployer
- Hosting, database and KMS credentials for peperun.imd.site
- Legal opinion on paid skill-prize play per jurisdiction
- IP/rights clearance for PEPE branding and media
- Requester decision on public timing evidence (score-security missing input)

## Explicitly untested
- Mainnet fork and Sepolia transactions (no RPC); the real IMD token behaviour beyond the fixture token
- Providers that forge eth_call views consistently (SR-09)
- Process kill -9 during a live paid run across separate hosts (only in-process fencing and the runtime crash-child lane)
- Real network partitions, TLS, CDN and load
- Physical desktop/mobile gameplay
- Human review of these attacks by someone outside the IdentityMD account

## Pinned sources (sha256)
- `src/RunArcade.sol` b345572c61ed69b836b34f6eb0a19fa4f2fe84490c6136f81bb0fb45bd3288b3
- `src/RunVerifier.sol` 39ca7f88291f27d2c8394248be158248c2b2b27cba5eea1b9d09fc7a92adcd7d
- `deployments/compiled/RunArcade.json` 75e5e0d6ae09b2d68987773f0580337c72d42d5bebf69a8ed38e597a14f9faf0
- `deployments/compiled/RunVerifier.json` 9eab580c52f5e38e8edcd4b2d0c846bfcf7a2e01815e4d07d0f163044ad2c44b
- `services/api/index.mjs` 4c652cb29d8a89e261baf7e5c54e288d47ef78b5ac8c9cf1072a36b1b4293069
- `services/api/readiness.mjs` e5f56a9159303309d7f357d61fac8e91bc123262a6b2fc18792226da31e9c95d
- `services/api/sessions.mjs` 38d7fab9d556d562f66df1d0a9abddea1cd0df40ba6827098ef006c8b3862a8e
- `services/api/server.mjs` 477c140ec9972dded982bf47f879956ff368c989dcc739cdbbf716e924f32886
- `services/verifier/witness.mjs` 29cf6d2907a1f218b4df1b2d45e2791c3683c9fc82c959d0803112b29cd6febf
- `services/verifier/replay.mjs` e6851f78cd375128940775a9dd9ff296134ae90cf5db4e34cd7b68671ebfc54e
- `services/verifier/service.mjs` 5e8836bc00d76b30614c494f357b38da6b7745bca0c60f52d61c80be35e2e973
- `services/verifier/transport.mjs` 4722615a834755ce358b9b20eb4fc40e4e19a8d69e6489cc7ab47b2677df14a0
- `services/verifier/evidence-pages.mjs` 53b8c5669f2bf6f62e7e834bf8e11e08a0f1bfd91834b7b8197a179f6619e8b5
- `backend/protocol/witness.mjs` ab3aa845138b9a4d76667d50a39e2a35c57dda652690e951a771d9de90ff99f3
- `backend/protocol/hashing.mjs` 0a91daf5abc8f357ff711febeff54208c55d849375e60859515517f96079f083
- `backend/admission/index.mjs` f7e34ca65cce92fa9f7b36ab5e66fef7a9be91e1a2034b623e104d422002f671
- `backend/admission/custody.mjs` 39e850c71bab0e6d7f8d1cdbe3089b88e8f404ee2932a0d93a650df99ccd5b9f
- `backend/runtime/index.mjs` 7b271d4d2323adda579284efe38cabd75d81df85d7ed7211bb21c0723cc6376b
- `backend/store/index.mjs` 580ecb5ab1a8cc6270c7b7bc779a6641fd22b730b15eb5551a3d7fd312cdb0a1
- `backend/store/score-reservations.mjs` c9e8c94ce78badf0de48ab32527b4788dadff79728ba9318e78b9abce1032f1a
- `services/indexer/index.mjs` 4a1c070623d8a2c713b632e62c3e6fc712a1b35fefc11384686ed2918319b904
- `services/indexer/rpc.mjs` 6eb1e971b65e66c4642abf081255c0892dc0b13352b26fbc564a2b4bdeb2a751
- `services/projections/index.mjs` 08292eec7a019c8b12b78fa9e72e6b7116389c2a98a8eeb33588d267cf189e79
- `services/settlement/index.mjs` c2cae2e59479b8caf375b87fc2f6f7510c09cfc7ebd638375ddccacb9fbfe9d8
- `services/settlement/application.mjs` 7b0a2e36ea428e88d3661a9e1797a61de590fe04311ca58b224e9f32057102e3
- `services/main/application.mjs` 050249e68ea123172cae4f609794ba4936ad0557b2683338d5229feed782343e
- `web/js/chain/api.mjs` e5d6f2a7fa28301d1d17b746a0d7bff81cdf8c890fc9d7e7b20ad5cb76ff395f
- `game/engine.mjs` ff86b317423b0a05dc7df6f7520ada3c3df4e1c001afc386d45e4692e171074f
- `test/integration/lifecycle.mjs` cb3ceb0682b6637610ca1c08a80e6bdc13dcd513f5683f6bd37c7554b64f13ae
- `test/integration/local-chain.mjs` ddf311c78ea5e20dc0c3c8518c53b4eed0cf15e15262c4b761c4452458ce11b0

A passing `node docs/audit/system/check.mjs` means this review is delivered and its attacks still reproduce. It is not release approval.
