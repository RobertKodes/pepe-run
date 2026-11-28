# Operations runbook

## Start, check, restore

Use Node >=22.13. Run `node docs/operations/check.mjs` and the aggregate lanes
in the [README](../../README.md). Serve local practice with `npm run serve` and
follow the [publication handoff](publication.md) for staging, cutover and rollback.
Start the paid composition in observer mode. Provision signing/broadcast only
after all [paid release prerequisites](release-gate.md#paid-play-evidence) clear. Keep logs, manifests, receipts,
finality proofs, witness streams, RPC responses and approval hashes in the
evidence store; do not log keys, seeds, bearer tokens or eligibility details.

SQLite is single-writer: one process owns WAL writes, with bounded queues and
transactional outbox/idempotency keys. Daily encrypted backup plus a weekly
restore drill must record backup hash, schema version, WAL checkpoint state,
last indexed finalized block number/hash, restore duration and row-count/digest
comparison. Restore to an isolated database, fence the old writer, reconcile
finalized chain facts, then resume. Never repair by deleting unsettled rows or
replaying a player reconnect.

## Capacity, alerts and finality

Alert at 70%/85%/95% of SQLite size, WAL, queue, witness retention and RPC rate
limits; page on writer lock, outbox age, signer errors, clock drift, missing
finalized blocks, verifier backlog, disagreement, reorg quarantine, backup
failure, or evidence retention failure. Limits are bounded in the existing API,
admission and verifier modules; measure maximum-input replay and mobile/browser
load before raising them.

A finalized head is accepted only when both RPC providers agree on block number
and hash and the configured finality budget has elapsed. On disagreement, stop
new paid admission and settlement, retain both responses, query a third
independent provider, and resume only after the documented quorum and chain
continuity recover. Never choose the provider that makes a payout convenient.

## Witnesses, signers and keeper

Replay, score, witness, admission and settlement operators are separate named
people/organizations with separate keys, custody policies and audit logs. A
signer signs only its role/domain and refuses stale epoch, non-final, mismatched
rules, wallet, Royal, score or payout facts. Keeper settlement is permissionless:
publish a bounded funding policy for gas, monitor latency from Sunday close,
and allow any keeper to submit the same canonical settlement. No keeper or owner
can alter the winner or veto a valid payout. On key loss, revoke the key in the
service policy, freeze affected operations, preserve evidence, rotate through
the approved custody ceremony, re-derive no secrets, and re-run Sepolia/fork
checks. Contract immutability means lost signer authority may require a new
deployment and a fresh legal review; do not add an escape hatch.

## Incident, reorg and evidence response

On outage or suspected compromise: fail closed, record UTC timeline and hashes,
fence writers/signers, preserve WAL and witness append-only evidence, and notify
the designated incident and legal contacts. For a shallow reorg, quarantine
affected entries/seeds/receipts and rebuild only from canonical finalized facts.
For a finalized disagreement, halt and obtain independent chain evidence; never
rewrite a score or pay a discretionary winner. Retain operational evidence for
seven years (or longer legal hold): deployment bytecode, approvals, RPC proofs,
signatures, replay inputs/checkpoints, backups, alerts, incident reports and
publication manifests. Access is audited and least-privilege.
