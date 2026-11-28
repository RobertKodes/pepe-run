# Portable player evidence (target `player-evidence`)

All evidence here is **fixture** evidence: local SQLite files, fixture wallet keys, fixture chain/ledger/journal
addresses (`0x11…11` journal, `0x22…22` ledger) and fixture block hashes. There is no fork and no live evidence.

- `backend/store/portable-inputs.mjs`: durable SQLite (`node:sqlite`) store of the timed transcript produced with
  the `backend/protocol/portable-inputs.mjs` codec. It hands out per-window receipts, accepts the wallet-signed seal,
  accepts the seed opening only after the seal, and builds a bounded export (`exportRecord`). `verifyExport` checks
  that export without the store, any signer, RPC or score service.
- `services/verifier/evidence-pages.mjs`: new pager kind `portable` that binds the export to its domain, terminal prefix,
  window count, export hash and opening state.
- `services/verifier/transport.mjs`: public routes `/v1/portable/sessions/<id>/manifest|pages/<root>/<i>`, a bounded
  public paged client, and a multi-mirror retrieval client.
- `services/api/sessions.mjs`: `portableReceipts` hands receipts to the authenticated wallet, with CSRF and wallet proof.

Run: `node --test test/portable-evidence/*.test.mjs`

Operator dependencies (also copied into every export as `dependencies`):
1. Seed opening: only the admission seed custodian holds `seedSecret` and must call `releaseOpening` after the seal.
2. Seed block hash: to derive the engine seed you need the finalized hash of block `entryBlock+2` from any Ethereum RPC.
3. Journal observation: `observedAt`/`observedBlock` come from LiveInputs logs, so a relayer must have submitted each window.

Not wired yet: `services/api/index.mjs` routes and `services/main/application.mjs` composition. Production paid admission stays closed.
