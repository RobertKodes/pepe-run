# Offline EVM fixture dependency

The integration check executes the real compiled contracts with EthereumJS VM 10.1.0.
This CommonJS bundle belongs to the test fixture. The site build never copies it.

`provenance.json` lists the exact source tarball URL and npm integrity for each included
upstream package, and the generated bundle's SHA-256. The packages are unmodified.
The source for the MPL-2.0 portions is available in the corresponding source tarballs.
`THIRD_PARTY.txt` contains their licenses and notices.

To reproduce the bundle, install the pinned dependencies corresponding to the provenance in
an isolated directory, then save this input as `entry.mjs`:

```js
export { createVM, runTx } from '@ethereumjs/vm';
export { createBlock } from '@ethereumjs/block';
export { Common, Mainnet, Hardfork } from '@ethereumjs/common';
export { createLegacyTx, createTxFromRLP } from '@ethereumjs/tx';
export { createAccount, createAddressFromString, bytesToHex, hexToBytes } from '@ethereumjs/util';
```

Use esbuild 0.25.12 with
`entry.mjs --bundle --platform=node --target=node22 --format=cjs --legal-comments=linked --outfile=ethereumjs.cjs`.
