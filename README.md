# PEPE RUN

RUN. SURVIVE. WIN. One frog. One champion. Every week.

A competitive endless runner with free practice and a weekly IMD jackpot on Ethereum.

- **Play it locally:** `npm run dev`, then open http://127.0.0.1:8080/ (local test chain, test IMD, no real money).
- **Launch it:** [SETUP.md](SETUP.md) is the checklist of who does what; [LAUNCH.md](LAUNCH.md) has the commands.
- **Tests:** `npm run test:server` (end to end against the compiled contracts) and `npm run test:game`.

The game costs 1 IMD per jackpot run, 5 IMD per permanent skin and 10 IMD for Royal Pepe (one extra life per
run for the week). Every purchase is split by the contract: 50% weekly jackpot, 25% dead wallet, 25% developer
wallet. The highest verified distance of the week wins the whole jackpot at Sunday 20:00 UTC.

The sections below are the original build notes of the earlier automated build and describe parts of
the repository that the current game no longer uses (the multi-service backend under `backend/` and `services/`).

---

## Earlier build notes

PEPE RUN is a deterministic browser endless runner with free practice and an
Ethereum weekly-jackpot system. This checkout continues the existing project
from [the previous trunk](https://github.com/identity-md-launches/goal-3502-build-audit-deploy-pepe/tree/6083f1b5db4c14344351876ca9d2d057b768ad85).
Practice uses local scores with zero jackpot eligibility. The free build is a
reproducible, unpublished candidate. Paid play remains closed, with critical
browser input defects, score-integrity risks, stale deployment artifacts and
unverified release prerequisites. See the [release gates](docs/operations/release-gate.md)
and [audit triage](docs/audit/triage/ledger.md).

Game, permanent skin and weekly Royal prices are 1, 5 and 10 IMD. The contract
routes purchases 50% to the weekly jackpot, 25% by direct transfer to
`0x000000000000000000000000000000000000dEaD` and 25% to
`0x83027AD9d0D5374335086c539dADD1db983441B0`. The sink removes tokens from
circulation and **totalSupply remains unchanged**. The highest verified score
wins the pot at weekly close, Sunday 20:00 UTC. Ties go to the lower entry ID.
The pot rolls over when no score qualifies. Royal gives one extra life per run
during its purchase week, alongside the 20 permanent skins.

| Path | Contents |
| --- | --- |
| `src/`, `test/` | Solidity and Foundry suites, integrated lifecycle and review harnesses |
| `game/`, `shared/` | Deterministic engine, replay fixtures and shared achievements |
| `backend/`, `services/` | Protocol, SQLite, admission, runtime, replay, indexer, projections, API and settlement |
| `web/`, `media/` | Browser client, wallet and swap UI, six reusable media packs and checks |
| `deployments/`, `script/` | Deployment preparation and evidence tools, with stale prepared artifacts tracked under CR-10 |
| `docs/` | [Operations](docs/operations/release-gate.md), [publication](docs/operations/publication.md) and reviews |
| `tools/`, `dist/`, `test/scratch/` | Entry points, generated static output and disposable check staging |

## Local checks

Use Node >=22.13 with `node:sqlite`, Python 3 for the background pack,
Foundry and pinned solc `0.8.26`. Core scripts use vendored dependencies.
Install or cache the pinned compiler before offline Foundry commands.

| Command | Evidence |
| --- | --- |
| `npm test` | All discovered Node `*.test.mjs` suites outside scratch and dependencies |
| `npm run check` | Offline Node tests, component checks and Forge regression tests excluding the three explicitly RPC-required fork contracts |
| `node docs/operations/check.mjs` | Report/source pin freshness, rebuilt published-file manifest and closed release gates |
| `npm run test:game` | Game-only tests |
| `npm run fixtures:game` | Replay fixture regeneration. Review the resulting diff. |
| `npm run site` | Default practice-only build under `dist/` |
| `npm run serve` | Local preview at `http://127.0.0.1:8080/` after the build |

The offline aggregate checks the retained episode-3 browser evidence against
its audited snapshot and checks that current audited source bytes still match,
with the handoff orchestration change explicitly pinned. Historical episode-2
results are archived. The aggregate excludes generated directories from test
discovery. The transport suite runs once through its own component harness,
which applies its existing deadline. A timeout, test failure or missing
required test counts as a failed step. Release-lane outcomes are separate.

## Mandatory release lanes

- `node tools/check.mjs --lane fork` needs `IMD_FORK_RPC` for the pinned arcade,
  contract audit and integration transactions and `SWAP_FORK_RPC_URL` plus
  Anvil for swap execution. The episode-3 contract-review fork exercised real
  IMD at block 26,511,406. CR-02 fixed the earlier EIP-7702 fork signer fixture
  failure. Earlier fork evidence and fresh runs are recorded separately.
- `node tools/check.mjs --lane browser --driver /path/to/playwright-core/index.mjs`
  builds the default bundle, executes Chromium, Firefox and WebKit checks and
  probes exact hosted content. The paid cases use isolated fixtures. Device
  play, real wallet tests and listening have separate evidence requirements.
- `node tools/check.mjs --lane sepolia` needs `RPC_URL` for Sepolia and actual
  finalized receipts for both contracts and the lifecycle. It verifies through
  the read-only rehearsal command. A missing prerequisite, zero tests or
  incomplete evidence cannot pass a required lane.

## Static build

```sh
node tools/build-site.mjs
(cd dist && sha256sum -c SHA256SUMS)
```

The build follows the explicit public graph in `tools/site-graph.mjs`.
It rewrites root HTML asset paths for direct root serving and preserves the
strict CSP. Both HTML entry points ship closed by default with empty API/swap
settings and unset contract/role addresses. Private service code, SQLite,
fixture data and generators are excluded. For MIME, CSP, range handling,
domain, manifest and rollback, see the [publication handoff](docs/operations/publication.md).
