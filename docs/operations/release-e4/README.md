# Episode 4 release review (closeout-e4 / release-review)

This review was done by an AI worker of the IdentityMD network. It is **not independent** and **not an external audit**. This worker changed `tools/check.mjs`, so it reviews runs of its own harness change. The reviewed contracts and services were written by other workers.

Tested base: `982a6db7e557d4a1742fb461145cba5b48521fd1`. That trunk includes the prepared-artifacts, native-browser and assembled-recovery repairs. The handoff is `../release-e4.json`, and `node docs/operations/episode4-check.mjs` validates it. The check confirms that the evidence is consistent. It does **not** approve security or release.

## Lane outcomes

| Lane | Result | Evidence |
|---|---|---|
| Offline aggregate `node tools/check.mjs` | FAIL (exit 1, finished on its own in 277 s, no transport hang). 215 node tests pass, 0 fail, 0 skip. Forge offline passes. | `offline.log` |
| Retained failure | `docs/operations/check.mjs`: the episode-3 gate pins the episode-3 browser snapshot, and this host cannot re-probe it | `offline.log` |
| Fork `--lane fork` | PASS: arcade purchases and settlement, integration, audit collusion PoC on real IMD, and the swap fork | `fork.log`, `fork-block.txt` |
| Historical block | 26511406, hash `0x93631a0b503fc9593bc0dc9c9b3482a4f2feada79e9e305bc914e661aed7f7b9` | `fork-block.txt` |
| Browser engines | NOT RUN: Chromium, Firefox and WebKit downloaded but cannot launch (missing `libglib-2.0.so.0`) | `browser-attempt.log` |
| Emulation, real wallets, physical devices, human listening | NOT RUN | |
| Sepolia | NOT RUN: no receipts exist | |
| Publication | NOT PUBLISHED: `https://peperun.imd.site/` returns 404 | `browser-attempt.log` |

The first RPC tried was `https://ethereum-rpc.publicnode.com`. It refuses historical state without a personal token, so the historical suites used `https://eth.drpc.org`. The swap fork at the latest block passed on publicnode.

## Findings

- CR-10 is **fixed**. The prepared artifacts, `deployments/compiled/*` and `web/js/chain/pinned.mjs` now match the forge-compiled current source.
- F-01, F-02 and F-03 stay **open**. Their PoCs still pass, and F-01 also reproduces on the real-IMD fork. The SR blockers stay open.
- BR-04 and BR-05 stay open in triage. This review could not re-reproduce them because no browser engine launches here.
- The CR-ASSEMBLY composition-boundary faults pass offline (`node test/assembled-recovery/check.mjs`). Live infrastructure was not tested.

Paid play stays closed: `paidRelease=false`. Sink transfers remove tokens from circulation, but IMD `totalSupply` does not change; the fork confirms this. This item did not publish, deploy or order anything.

## Harness changes (`tools/check.mjs`)

- The forge lanes now pin `FOUNDRY_SOLC` to the committed solc in `script/vendor`, which is checked against the upstream hash. Before this, the fork lane failed with `can't install missing solc 0.8.26 in offline mode`.
- The aggregate `node --test` step now has a deadline, plus `--test-timeout` and `--test-force-exit`, so a leaked socket cannot hold the aggregate open. No tests are skipped.

## Reproduce

```sh
node tools/check.mjs
IMD_FORK_RPC=https://eth.drpc.org SWAP_FORK_RPC_URL=https://ethereum-rpc.publicnode.com node tools/check.mjs --lane fork
node tools/build-site.mjs && node test/release-e4/handoff.mjs 982a6db7e557d4a1742fb461145cba5b48521fd1
node docs/operations/episode4-check.mjs
```
