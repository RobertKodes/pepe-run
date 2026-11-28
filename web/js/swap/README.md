# web/js/swap — verified ETH → IMD exact-output swap client

See `docs/swap.md` for sources, route, flow and risks.

```js
import { createSwapClient, parseUnits } from './js/swap/index.mjs';
const swap = createSwapClient({ wallet /* web/js/chain createWalletSession() */, policy /* operator-supplied; none ships */ });
const r = await swap.readiness();            // {available:false, reasons} -> show "Swap unavailable", no amounts
if (r.available) {
  const q = await swap.quote({ amountOut: parseUnits('10'), maxEth: userCapWei }); // live, block-bound
  const res = await swap.execute(q, { confirm: askUser }); // simulate -> confirm -> wallet -> receipt verification
}
```

Files: `route.mjs` (verified pins, no prices), `encode.mjs` (strict ABI codec, plan builder + independent plan
verifier, math), `swap.mjs` (client), `check.mjs` (offline tests + optional fork), `test/fork.mjs` (anvil mainnet
fork), `test/fixtures/` (cast-built vectors, recorded runtime code).
