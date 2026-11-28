# Vendored WebSocket transport

`ws-8.23.1/` contains the unmodified 19 regular files from the upstream MIT-licensed npm release of `ws@8.23.1`. The package's own `package.json` is retained to establish its CommonJS module boundary inside the repository's ESM package. No install scripts or npm commands are run. Optional native accelerators are not needed; the package has a JavaScript fallback.

- Source: https://registry.npmjs.org/ws/-/ws-8.23.1.tgz
- Upstream: https://github.com/websockets/ws/tree/8.23.1
- Tarball SHA-256: `86236e8c3cc4fd2d136d413670efb5b105ebddfbda975f1143b8b0429d584ade`
- npm SHA-512 integrity: `sha512-1rzWDSN0NOi3tpwgHsQExjWRoKUGtjCkJ2gZRaaRtzhYLboMytOI9pj9PU7yCgY37auqdd4OyLofZDbkeuZmPA==`
- License: [MIT text](ws-8.23.1/LICENSE)
- Per-file pins: [sha256.json](sha256.json)

The tarball integrity was checked before extraction. The local check verifies every vendored file against the manifest without network access. Transport limits, Origin/session authorization, backpressure and lifecycle handling live in the API adapter, not in edits to this dependency. The WS implementation handles framing, masking, fragmentation, UTF-8, control frames and close handshakes. `perMessageDeflate` is disabled.
