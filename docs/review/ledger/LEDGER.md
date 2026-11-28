# PEPE RUN trunk audit ledger

Started from trunk commit `c9a2083452dada411fa476537af6f965c7bcf424` (the
board's landed trunk). This ledger reconciles every unique ID in
`docs/audit/triage/index.json`, including the score-security aliases and
canonical-recovery IDs. `fixed` means the named current test passed and no
residual is described by the finding; `partial` means only the stated part is
covered; `open` means a current test still demonstrates the issue or required
evidence is absent; `disclosure` is an accepted-risk or release disclosure,
not a code closure.

## Files changed

- `docs/review/ledger/LEDGER.md`: this per-ID disposition, evidence, command
  record, and remaining-gate handoff.
- `docs/review/ledger/ledger.json`: the same 59 unique findings in the
  required machine-readable schema.

## Commands run

| Command | Result |
| --- | --- |
| `forge test` | PASS: 104 passed, 0 failed, 0 skipped. Includes verifier, arcade, audit PoCs/invariants, role/pause, and winner-delivery suites. Compiler emitted one mutability warning in `src/RunArcade.sol:235`; no test failure. |
| `node --test test/audit-system/attacks/*.test.mjs test/score-security/experiment.mjs test/canonical-recovery/recovery.test.mjs` | PASS: 48 passed, 0 failed, 0 skipped. Residual tests are intentionally passing reproductions of open findings. |
| `test -s docs/review/ledger/LEDGER.md && node -e "const f=JSON.parse(require('fs').readFileSync('docs/review/ledger/ledger.json','utf8'));if(!Array.isArray(f.rows))process.exit(1)"` | PASS, exit 0. |

The score-security and audit PoC tests are evidence of detection, not closure:
the passing tests named `RESIDUAL`, `POC`, or `CR-*` still reproduce the
corresponding weakness. Current source does fix CR-05: the dedicated
`test/launch/WinnerDelivery.t.sol` suite passes deferred, reverted,
false-return, short-delivery, claim, pause, and fuzz cases.

## Remaining release gates

Open findings require code changes, independent operators/services, fresh
deployment artifacts and live evidence, or security/legal approval as stated
per row. In particular, the verifier can still collude, score signatures can
be withheld, seed custody and timing are not independently committed, a
real-time bot is accepted, and the 300-second inclusion mismatch remains.
Production provider agreement, protected journal storage, complete mounted
recovery composition, live deployment evidence, current generated artifacts,
physical/browser coverage, rights, and legal/security approval remain outside
this documentation-only target.

