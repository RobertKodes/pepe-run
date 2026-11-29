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

Wired (this run):
- `services/api/index.mjs`: `POST /v1/portable/receipts` `{entryId, after?, ack?}` (authenticated session, CSRF, wallet proof;
  the wallet is never taken from the body) and public, origin-free, credential-free `GET /v1/portable/sessions/<id>/manifest`
  and `/pages/<root>/<i>`. Store/pager codes map to public codes (`NOT_SEALED` -> 409 `TERMINAL_UNSEALED`). Not configured -> 503.
- `services/api/schema.mjs`: `receipts` body schema. `services/api/sessions.mjs`: `receiptsFor(session, store, ...)`.
- `services/main/application.mjs`: `createPortableEvidence({path, journal, ledger})` opens `<dataDir>/portable-inputs.sqlite`
  and the pager, and is passed to the API, only when the owner sets `config.portableEvidence.journal` (the LiveInputs
  journal address; it is not in the deployment config and is not guessed). Production paid admission stays closed.
- `backend/store/portable-inputs.mjs`: `close()` no longer relies on `DatabaseSync#isOpen` (Node >= 22.15 only).
- Each test file creates a unique run directory under `test/scratch/portable-evidence/`, with one subdirectory per
  SQLite store. Suite teardown closes fixture handles and removes that run directory, including SQLite sidecars.
  The restart child opens the parent's existing store and closes its own connection. The parent removes the files
  after the synchronous child returns.
- The legacy-score-services-unavailable case connects the paged client to the same portable route handler using
  an in-process fetch adapter. This keeps all 17 cases runnable where socket binding is denied and retains their
  assertions. Real HTTP listener behavior remains outside this fixture check.

What these fixtures do not establish: ingestion of real LiveInputs journal logs, signer-independent scoring, a third
journal deployment, or live availability. They depend on the real journal logs (relay) and the seed custodian's
`releaseOpening` in production, which remain operator dependencies.

Still operator-driven: nothing in the composition yet calls `begin/appendWindow/seal` from LiveInputs logs (relay job) or
`releaseOpening` (seed custodian); `api.test.mjs` drives the store directly, as the relay would.
