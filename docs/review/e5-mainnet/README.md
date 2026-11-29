# PEPE RUN real IMD compatibility rehearsal

The [report](report.json) records the candidate source and artifact SHA-256 hashes, the Ethereum block and hash, observed IMD state, test counts, and local gas measurements. The recorded run used the assigned read-only transport for chain 1. The public source field gives the default endpoint for reproducing the reads. The public archival fallback is https://eth.drpc.org.

## Reproduce

Run from the repository root with Node.js, Foundry and solc 0.8.26 available locally.

```sh
node test/mainnet-compat/check.mjs --offline
node test/mainnet-compat/check.mjs --fork
```

The offline command verifies source and artifact hashes, checks the compiled creation bytecode and runtime templates against the committed candidate, and runs the two fixture tests. It reports the recorded fork status separately. The fork command also needs curl, Cast and archival Ethereum RPC access. It checks the recorded block hash and reads its timestamp, parent, token runtime, decimals, supply and funding balance. Forge runs at that block with its state cache disabled. The Solidity harness checks the chain, height, timestamp, parent and IMD runtime before impersonating the historical holder for a local transfer. The runner rechecks the block hash after execution.

Set `IMD_READ_RPC` to select a read-only transport for replay. Use `node test/mainnet-compat/check.mjs --record-fork <block-number>` to refresh the report. Choose a finalized block with at least 20 IMD in the harness funding account and enough time before its entry cutoff. Archival access failure exits 2 with the block, failing RPC stage and diagnostic category. In record mode that path writes a blocked report with a skipped fork and still records the executed fixture results. A failing contract assertion exits with an error.

## Evidence scope

- Live reads establish the pinned chain and token state. No mainnet transaction was submitted.
- The local fork funds the buyer by calling real IMD, deploys RunVerifier followed by RunArcade, and configures distinct test signers. The 1, 5 and 10 IMD purchases check exact payer, allowance, ledger, sink, developer, pot and liability deltas, with stable total supply. A score relayed while paused enables the permissionless 8 IMD payout. The next week retains the purchased skin and expires Royal. After unpausing, another entry costs 1 IMD.
- The isolated fixture exercises the same lifecycle and separately injects a successful ERC-20 return with a short credit. Settlement rolls back that partial delivery, leaves 0.5 IMD fully backed, and advances the week. A failing retry preserves the debt. A permissionless retry after restoring exact transfer behavior clears it while purchases are still paused.
- Independent replay verification, automated settlement infrastructure, and live deployment remain outside this target. Paid admission stays closed.
