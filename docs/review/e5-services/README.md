# E5 service review: persistence, verification and settlement boundary

This review is internal and adversarial. It changed no production code. Start commit: `82152a4c8d13a8eccb2af11a96a70c1ffd571555` (regenerated; first review started at `525be288`).

| File | Purpose |
|---|---|
| `report.json` | Machine-readable result: source hashes, lanes, measurements, findings with evidence, controls, operator inputs, gates. |
| `check.mjs` | Offline, read-only validator. It executes nothing (no child process, no import of repository code, no network). It validates the digest, every source hash, each excerpt at its line, the registry ids/titles/severities, and that every referenced test passed in the recorded run on the same hashed test-file bytes. It enforces the hold policy. |
| `test/review-e5-services/*.test.mjs` | Reproducible adversarial regression tests. Each `SR-*` test passes while its finding reproduces, and each `CTRL-*` test passes while its defence holds. `checker.test.mjs` shows that tampered reports are refused. |
| `test/review-e5-services/report.mjs` | Regenerates `report.json`. It reruns all lanes and the review tests, records per-test results with the sha256 of each test file, and resolves the lines. |

```
node test/review-e5-services/report.mjs   # regenerate (run twice after editing tests, so the checker self-test sees fresh hashes)
node docs/review/e5-services/check.mjs    # acceptance check: offline, read-only, executes nothing
node --test test/review-e5-services/fencing.test.mjs test/review-e5-services/wiring.test.mjs   # reproduce the findings yourself
```

The acceptance check deliberately does not run the tests. Reproduction is the separate, explicit command above (also stored as `reproduceWith` in `report.json`). A rerun on changed test bytes no longer matches `reviewTests.fileHashes`, so the check refuses it until the report is regenerated.

## Verdict

- `gates.services = hold`
- `gates.infrastructure = hold`
- Paid admission stays **closed**.

All evidence is **fixture** (local SQLite, in-process provider stubs, local EVM), **static** (a hashed source line) or **record** (a repository record comparison). There is no fork evidence and no live evidence.

Local drills are not counted as an operational backend. Distinct addresses and hostnames are not treated as proof of independent control.

## Findings (all open)

| ID | Sev | Summary |
|---|---|---|
| SR-04 | high | A lost-host restore trusts the generation number the operator types. The unfenced old host and the restored copy both pass `assertWriter`, and both write (split brain). |
| SR-10 | high | Portable input journal ingestion is unwired: there is no production caller of `appendWindow`, `recoverFromLogs` or `verifyExport`. LiveInputs is experimental and is not deployed. |
| SR-11 | high | Nothing publishes the seed opening, so third parties cannot replay production runs independently. |
| SR-12 | high | Independence rests on distinct addresses only. One origin can host every private peer and both KMS. The score authority depends on the replay verifier's verdict, and both obey one operator approvals gate. |
| SR-13 | high | Score censorship is possible: eligibility and approval gates sit before both signatures and before the relay. A score delayed past epoch close is lost for good. |
| SR-18 | high | No production evidence exists: no deployment, roles, RPC, hosting, tenancy, KMS, funded keeper or rehearsal. |
| SR-01 | medium | Deleting `writer.json` revives a fenced directory and the stale holder token. |
| SR-02 | medium | A stale `writer.lock` blocks both claim and fence. There is no recovery path for it. |
| SR-03 | medium | Any unclean crash ends in an irreversible fence plus restore, which leaves purchases on hold permanently. |
| SR-05 | medium | Restoring a signer journal does not fence its source. The two journals then reserve conflicting digests (forked sign-once). |
| SR-07 | medium | If portable evidence is lost before a backup, the default "complete" backup silently omits it. |
| SR-14 | medium | Bot limits are sessions plus socket-address rate limits. Behind a TLS ingress, all players share one bucket. There is no human verification. |
| SR-16 | medium | The standalone keeper has no recovery sink. After a finalized reorg it halts until an operator steps in. |
| SR-17 | medium | Seed custody returns a raw AES key to the main process. |
| SR-06 | low | SQLite guards are cooperative: `applyChangeset`, and connections first used after construction, bypass the fence. |
| SR-08 | low | A killed backup leaves `.partial` staging behind. Prune never removes it, and it blocks reuse of the backup id. |
| SR-09 | low | The writer gate re-reads `writer.json` on every statement. The measured overhead is in the report. |
| SR-15 | low | Settlement pricing and balance trust provider A alone, and one provider can halt the keeper. The shipped settlement tests never exercise the disagreement codes. |
| SR-19 | info | Record conflict: `results.json` still lists DA-06 as failing, but the assembly test now passes 6/6. |

## Controls that hold

- **CTRL-01:** after a fence, the next statement is refused, including cached statements, lazy steps and `COMMIT`.
- **CTRL-02:** settlement fails closed when the providers disagree on nonce or simulation.
- **CTRL-03:** pause and unset roles gate `purchase()` only. `settle()` and `claim()` stay permissionless, so valid payouts are never blocked.

The following are covered by the rerun lanes in `report.json`:
- pending ACK callbacks
- duplicate relay after restore
- reorg rollback
- the two-provider indexer quorum
- the keeper settling while paused or with roles unconfigured

## Limitations

These are stated explicitly and are not fixed:

- **Bots:** replay verification rejects runs that break the physics. It cannot tell a scripted player who stays within the physics from a human.
- **Censorship:** settlement and claims are permissionless. However, the operator can keep a score from ever being recorded.
