# Free-site publication handoff

Target domain `peperun.imd.site`. The tested static source commit is
`4afe05a390d33395f58137fe9bba8ced7786dec2`. The handoff rebuild at source base
`52db9bef8bbff93e1ce0562384d6c95a0dbf9011` produces the same 71-file
[SHA256SUMS](../audit/browser/SHA256SUMS), whose SHA-256 is
`8b04fa297cf3c610c331710b1cd9332f85b1f5d0fd3da425512a95b17c27bb36`.
The review pins browser, app and build sources. The handoff changes aggregate
check orchestration outside the static build graph. The retained domain probe
and the handoff's HTTPS recheck returned HTTP 404 for root, manifest and main
module. Publication is blocked.
See [free-site gates](release-gate.md#free-site-evidence).

## Build and promote

1. Use Node >=22.13 in a clean checkout of the tested source commit. From the
   repository root run the following and keep the exact bytes as a staged
   static bundle. The manifest comparison uses the copy delivered with this
   handoff. If building the handoff checkout, run its operations checker first.

   ```sh
   node tools/build-site.mjs
   sha256sum dist/SHA256SUMS
   (cd dist && sha256sum -c SHA256SUMS)
   ```

2. Use the build with no arguments. Verify empty `peperun-api` and
   `peperun-swap-policy` in both HTML pages and null role and deployment fields
   in `dist/deployments/chain-1.json`. Keep API proxy routes, swap policy,
   wallets' deployment descriptors and paid credentials absent from the host.
   The practice score is local, with zero jackpot eligibility.
3. Have the authorized host/domain operator identify the reuse entitlement for
   the earlier site delivery. Configure a private staging version and a
   reproducible versioned promotion/rollback. Serve only the contents of
   `dist/` including the manifest, with `/` and `/web/` serving their respective
   index files. Preserve byte contents and relative URLs. Disable injected
   scripts, SPA fallbacks, auto-minification and rewrites of published files.
   Verify the required DNS record supplied by the host, certificate and full
   TLS chain for the exact hostname, renewal and HTTPS redirect.
4. On both HTML routes serve the built CSP meta policy as an HTTP header with
   `frame-ancestors 'none'` appended. Keep same-origin script/style/media and
   connections, the existing image `data:` allowance, and no inline script or
   broad connection allowances. Match `tools/static-server.mjs` headers including
   nosniff, DENY framing, same-origin resource policy, no-referrer, disabled
   camera/microphone/geolocation and revalidation for stable URLs. Serve modules
   as `text/javascript`, CSS as `text/css`, JSON as `application/json`,
   webmanifest as `application/manifest+json`, HTML as `text/html`, PNG as
   `image/png`, SVG as `image/svg+xml`, ICO as `image/x-icon`, Ogg as
   `audio/ogg`, WAV as `audio/wav` and SHA256SUMS as `text/plain`.
   Verify GET/HEAD, `Accept-Ranges: bytes`, valid single-range 206 and
   `Content-Range`, and out-of-bounds 416 on Ogg and WAV. Missing files should
   return 404 and never resolve to HTML.
5. Obtain staging evidence for every manifest file and run Chromium, Firefox,
   WebKit and real iOS/Android gameplay and listening checks. Exercise
   keyboard, touch hold/cancellation, landscape pause/resume, local best across
   reload, focus, reduced motion, alignment and transitions. Use the browser
   report's outstanding cases. Verify the browsing session cannot buy games,
   buy skins or Royal, start a paid run, or swap. After rights and release gates
   are approved, promote the exact staged version atomically. Fetch and
   compare HTTPS manifest and every resource byte, and repeat headers,
   ranges, play and closed-gate smoke tests on the public domain. Record source
   commit, manifest hash, UTC, operator, DNS/TLS and signed release decision.
6. On byte, host-header, gameplay, paid-gate or rights failure, switch the
   origin to the last explicitly approved free artifact by its manifest hash
   and purge CDN caches for this version. If no approved rollback bundle
   exists, unpublish. Recheck HTTPS bytes and the closed gate from a fresh
   client. Store both manifests and the incident record.

Media and original job reconciliation is in [reuse.md](reuse.md). This handoff
incurred no publication charge.
