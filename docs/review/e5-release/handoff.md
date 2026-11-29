# PEPE RUN e5 release handoff

Start commit `9576aaf`. Matrix: `report.json`; current-lane rerun: `checks.json`; validator: `node docs/review/e5-release/check.mjs` (`--release` exits 2 while a gate holds).

## Verdict
- **gates.launch: HOLD** — **gates.paid: HOLD** — paid admission stays closed.
- No deployment order issued. Two-contract chain-1 order (RunVerifier, then RunArcade, current constructors) is withheld until gates pass.

## Evidence
- Reviewed hashes (e5-contracts 15, e5-game 351, e5-services 51, e5-mainnet 9 files): **no drift**.
- Current lane (fixture): 10 pass / 2 fail. `payment` failed locally because solc 0.8.26 could not be installed offline. `artifact` had 12 failures in the offline Forge build. Neither counts as a pass.
- Fork: e5-mainnet read-only pin 26517200 (local execution only).
- Live (checked 2026-11-29): `https://peperun.imd.site/`, `/web/` and `/SHA256SUMS` all return **404 No such site**. Job 6c283b0c is `completed` but was delivered only to the repository launch-3523 @ `0cffce2e`. 0 of the 71 files could be compared. **Publication blocked.**
- Ledger: 59 IDs carried unchanged (32 fixed, 2 partial, 21 open, 4 disclosure). No open PoC was converted to fixed.

## Blockers and owners
- F-01 verifier collusion, F-02 score censorship, F-03 seed custody, CR-03 cutoff: open (protocol envelope blocked). Owners: independent security auditor plus contract/protocol work.
- Service findings SR-* are open. No backend, database, KMS, independent verifiers, funded keeper or RPC contract is provisioned. Owners: requester and operators.
- Security, infrastructure and legal approvals are absent. Owner: requester.
- Website: the requester must re-run the publisher **in place** on the spent allocation. Use launch-3523 `0cffce2e`, bind exactly `peperun.imd.site`, at zero incremental charge, then check the 71 files against SHA256SUMS `f30483fd…531a`.

## Allocations and costs
- Contracts: 2 allocated, 0 used.
- Website: 1 allocated, spent, not live.
- No spend was incurred by this target. Infrastructure cost is unquoted and has no authorized cap, so it must be disclosed before spending.

## Preserved
- physics/2 and the original media.
- 20 cosmetic skins.
- Royal: one extra life, weekly, no stacking.
- Prices: 1/5/10 IMD.
- Immutable 50/25/25 split to jackpot / 0x…dEaD / developer 0x83027AD9….
