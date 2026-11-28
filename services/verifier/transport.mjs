// Authenticated peer transport (HTTP/HTTPS + HMAC-SHA256 request AND response authentication).
// Each peer pair shares one 32-byte secret provisioned out of band; peer identity is the configured id the
// secret belongs to, never a header the caller chose. Absent configuration -> null / UNAVAILABLE, never a stub.
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { canonicalJSON, fail, isHex, unavailable } from './util.mjs';
import { RawJson, fetchPagedEvidence } from './evidence-pages.mjs';

export { RawJson };

export const MAX_BODY_BYTES = 65536;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const CLOCK_SKEW_MS = 30000;
export const PUBLIC_RESPONSE_BYTES = 128 * 1024; // public attestation records are < 64 KiB
const ID = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const bodyHash = b => createHash('sha256').update(b).digest('hex');
const mac = (secret, parts) => createHmac('sha256', Buffer.from(secret.slice(2), 'hex')).update(parts.join('\n')).digest('hex');
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const checkSecret = s => { if (!isHex(s, 32) || /^0x(.)\1{63}$/.test(s)) fail('CONFIG_INVALID', 'peer secret must be 32 random bytes'); return s.toLowerCase(); };

const statusOf = code => code === 'NOT_FOUND' ? 404 : ['BACKPRESSURE', 'RATE_LIMITED', 'CAPACITY'].includes(code) ? 429 : 409;

/**
 * Read a fetch Response body with a hard byte ceiling enforced DURING reading (never res.text() first).
 * A declared content-length above the ceiling is refused before any body byte is read.
 */
export async function readBounded(res, maxBytes, signal, onBytes) {
  const declared = res.headers?.get?.('content-length');
  if (declared != null && (!/^[0-9]{1,12}$/.test(declared) || Number(declared) > maxBytes)) { try { await res.body?.cancel(); } catch {} fail('RESPONSE_TOO_LARGE', 'declared response too large'); }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader(), chunks = []; let n = 0;
  try {
    for (;;) {
      if (signal?.aborted) fail('CANCELLED', 'transfer cancelled');
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > maxBytes) fail('RESPONSE_TOO_LARGE', 'response exceeded its ceiling while reading');
      chunks.push(value);
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    if (e?.code) throw e;
    fail(signal?.aborted ? 'CANCELLED' : 'UNAVAILABLE', 'transfer interrupted');
  }
  if (declared != null && Number(declared) !== n) fail('UNAVAILABLE', 'truncated response');
  onBytes?.(n);
  return Buffer.concat(chunks, n);
}

/** Server side: handler({method,path,headers,body}) -> {status, headers, body}. routes: [{method, path: RegExp, peers: [ids]|'public', run}] */
export function createPeerHandler({ selfId, peers, routes, clock = Date.now }) {
  if (!ID.test(selfId ?? '')) fail('CONFIG_INVALID', 'selfId');
  const secrets = new Map(Object.entries(peers ?? {}).map(([id, s]) => { if (!ID.test(id) || id === selfId) fail('CONFIG_INVALID', 'peer id'); return [id, checkSecret(s)]; }));
  const seen = new Map(); // nonce -> expiry, bounded by the clock skew window
  const reply = (status, value, peer, nonce) => {
    const body = value instanceof RawJson ? value.text : JSON.stringify(value), ts = String(clock()), headers = { 'content-type': 'application/json', 'x-peer-id': selfId, 'x-peer-ts': ts };
    if (peer) headers['x-peer-sig'] = mac(secrets.get(peer), ['response', String(status), ts, nonce, bodyHash(body)]);
    return { status, headers, body };
  };
  return async function handle({ method, path, headers = {}, body = '' }) {
    const route = routes.find(r => r.method === method && r.path.test(path.split('?')[0]));
    if (!route) return reply(404, { error: { code: 'NOT_FOUND', message: 'no route' } });
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) return reply(413, { error: { code: 'PAYLOAD_TOO_LARGE', message: 'body' } });
    let peer = null;
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
    if (route.peers !== 'public') {
      peer = h['x-peer-id']; const ts = Number(h['x-peer-ts']), nonce = h['x-peer-nonce'] ?? '';
      const now = clock();
      if (!secrets.has(peer) || !route.peers.includes(peer) || !/^[0-9a-f]{32}$/.test(nonce) || !Number.isSafeInteger(ts) || Math.abs(now - ts) > CLOCK_SKEW_MS
        || !safeEq(h['x-peer-sig'], mac(secrets.get(peer), ['request', method, path, String(ts), nonce, bodyHash(body)])))
        return reply(401, { error: { code: 'UNAUTHENTICATED', message: 'peer authentication failed' } });
      for (const [k, exp] of seen) if (exp < now) seen.delete(k);
      if (seen.has(peer + nonce) || seen.size > 100000) return reply(401, { error: { code: 'UNAUTHENTICATED', message: 'replayed request' } });
      seen.set(peer + nonce, now + CLOCK_SKEW_MS);
      try {
        const m = route.path.exec(path.split('?')[0]);
        const value = await route.run({ peer, params: m.slice(1), body: body ? JSON.parse(body) : null });
        return reply(200, value, peer, nonce);
      } catch (e) {
        return reply(statusOf(e.code), { error: { code: String(e.code ?? 'INTERNAL').slice(0, 64), message: String(e.code ?? 'request refused').slice(0, 128) } }, peer, nonce);
      }
    }
    try { return reply(200, await route.run({ peer: null, params: route.path.exec(path.split('?')[0]).slice(1), body: null })); }
    catch (e) { return reply(statusOf(e.code), { error: { code: String(e.code ?? 'INTERNAL').slice(0, 64), message: 'request refused' } }); }
  };
}

/** Bind a handler to node:http(s). TLS {key, cert} is required unless the bind host is loopback. */
export function listen(handle, { host, port, tls } = {}) {
  if (!tls && !['127.0.0.1', '::1', 'localhost'].includes(host)) fail('CONFIG_INVALID', 'TLS is required for a non-loopback bind');
  const onRequest = (req, res) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY_BYTES) { res.writeHead(413).end(); req.destroy(); } else chunks.push(c); });
    req.on('end', async () => {
      const out = await handle({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(out.status, out.headers).end(out.body);
    });
  };
  const server = tls ? createHttpsServer({ key: tls.key, cert: tls.cert, ca: tls.ca }, onRequest) : createHttpServer(onRequest);
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve(server)); });
}

/** Client side: authenticates the request and requires an authenticated response from the expected peer. */
export function createPeerClient({ baseUrl, selfId, peerId, secret, fetchImpl = globalThis.fetch, timeoutMs = 5000, clock = Date.now, allowInsecureHttp = false }) {
  if (!baseUrl || !secret || !peerId || !selfId) return null;
  const u = new URL(baseUrl);
  if (u.protocol !== 'https:' && !(allowInsecureHttp && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))) fail('CONFIG_INVALID', 'peer endpoints must use https');
  if (u.username || u.password) fail('CONFIG_INVALID', 'credentials in URL');
  if (!ID.test(selfId) || !ID.test(peerId)) fail('CONFIG_INVALID', 'peer id');
  const key = checkSecret(secret), prefix = u.pathname.replace(/\/$/, '');
  return Object.freeze({
    peerId,
    async request(method, path, value, { maxBytes = MAX_RESPONSE_BYTES, signal, onBytes } = {}) {
      const body = value === undefined ? '' : canonicalJSON(value, MAX_BODY_BYTES);
      if (signal?.aborted) fail('CANCELLED', 'request cancelled');
      const ts = String(clock()), nonce = randomBytes(16).toString('hex'), fullPath = prefix + path;
      const headers = { 'content-type': 'application/json', 'x-peer-id': selfId, 'x-peer-ts': ts, 'x-peer-nonce': nonce,
        'x-peer-sig': mac(key, ['request', method, fullPath, ts, nonce, bodyHash(body)]) };
      const sig = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
      let res;
      try { res = await fetchImpl(new URL(fullPath, u.origin).toString(), { method, headers, body: body || undefined, signal: sig, redirect: 'error' }); }
      catch { if (signal?.aborted) fail('CANCELLED', 'request cancelled'); fail('UNAVAILABLE', `${peerId} unreachable`); }
      const raw = await readBounded(res, Math.min(maxBytes, MAX_RESPONSE_BYTES), sig, onBytes);
      const text = raw.toString('utf8');
      const get = k => res.headers.get(k);
      if (get('x-peer-id') !== peerId || !safeEq(get('x-peer-sig'), mac(key, ['response', String(res.status), get('x-peer-ts') ?? '', nonce, bodyHash(raw)]))) {
        if (res.status === 429 || res.status === 503) fail('BACKPRESSURE', `${peerId} is shedding load`); // unauthenticated: only ever "retry later"
        fail('PEER_UNAUTHENTICATED', `response not authenticated by ${peerId}`);
      }
      let parsed; try { parsed = JSON.parse(text); } catch { fail('UNAVAILABLE', 'malformed response'); }
      if (res.status !== 200) fail(parsed?.error?.code ?? 'UNAVAILABLE', `${peerId}: ${parsed?.error?.message ?? res.status}`);
      return parsed;
    },
  });
}

/** Public (unauthenticated) evidence read of another service, e.g. the replay verifier's published attestation. */
export function createPublicClient({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 5000 }) {
  if (!baseUrl) return null;
  const u = new URL(baseUrl);
  if (u.protocol !== 'https:') fail('CONFIG_INVALID', 'public evidence endpoint must use https');
  return Object.freeze({ async get(path) {
    let res; try { res = await fetchImpl(new URL(u.pathname.replace(/\/$/, '') + path, u.origin).toString(), { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' }); }
    catch { fail('UNAVAILABLE', 'evidence endpoint unreachable'); }
    const text = (await readBounded(res, PUBLIC_RESPONSE_BYTES)).toString('utf8');
    try { return JSON.parse(text); } catch { fail('UNAVAILABLE', 'malformed evidence'); }
  } });
}

// ----------------------------------------------------------------- concrete adapters over a peer client

/** Runtime-side witness object (health/open/append/seal) talking to the verifier's witness endpoint. */
export function createWitnessClient(peer) {
  if (!peer) return { async health() { unavailable('witness endpoint'); }, async append() { unavailable('witness endpoint'); }, async seal() { unavailable('witness endpoint'); } };
  return Object.freeze({
    async health() { return (await peer.request('GET', '/v1/witness/health')).ok === true; },
    async open(request) { return peer.request('POST', '/v1/witness/open', request); },
    async append(request) { return peer.request('POST', '/v1/witness/append', request); },
    async seal(request) { return peer.request('POST', '/v1/witness/seal', request); },
  });
}
export const witnessManifestPath = id => `/v1/witness/sessions/${id}/manifest`;
export const witnessPagePath = (id, root, i) => `/v1/witness/sessions/${id}/pages/${root}/${i}`;
export const runtimeManifestPath = id => `/v1/verifier/sessions/${id}/evidence/manifest`;
export const runtimePagePath = (id, root, i) => `/v1/verifier/sessions/${id}/evidence/${root}/${i}`;
const SESSION = /^0x[0-9a-f]{64}$/;
/** Paged-transfer options: { domain:{chainId,ledger}, deadlineMs, clock, concurrency, retries, restarts, sleep, signal }. */
const pagedOptions = (opts, extra) => {
  const clock = opts.clock ?? Date.now;
  return { domain: opts.domain, clock, deadline: clock() + (opts.deadlineMs ?? 600000), concurrency: opts.concurrency ?? 2, retries: opts.retries,
    restarts: opts.restarts, sleep: opts.sleep, backoffMs: opts.backoffMs, signal: extra?.signal ?? opts.signal, onPage: opts.onPage };
};
/** Score-authority read of the replay verifier's sealed witness record, in authenticated bounded pages. */
export const createWitnessRecordClient = (peer, opts = {}) => peer && Object.freeze({ async record(id, extra) {
  if (!SESSION.test(id)) fail('INVALID_ARGUMENT');
  try {
    const out = await fetchPagedEvidence(peer, { kind: 'witness', sessionId: id, manifestPath: witnessManifestPath(id), pagePath: (r, i) => witnessPagePath(id, r, i), ...pagedOptions(opts, extra) });
    opts.onTransfer?.(out);
    return out.document;
  } catch (e) { if (e.code === 'NOT_FOUND') return null; throw e; }
} });
/** Runtime evidence export over the runtime API (paths served by services/api); credential is the verifier's runtime credential. */
export function createRuntimeEvidenceClient(peer, opts = {}) {
  if (!peer) return null;
  return Object.freeze({
    async reveal(id, extra) {
      if (!SESSION.test(id)) fail('INVALID_ARGUMENT');
      const out = await fetchPagedEvidence(peer, { kind: 'runtime', sessionId: id, manifestPath: runtimeManifestPath(id), pagePath: (r, i) => runtimePagePath(id, r, i), ...pagedOptions(opts, extra) });
      opts.onTransfer?.(out);
      return out.document;
    },
    async index(page) { return peer.request('POST', '/v1/verifier/terminal', page); },
    async assertAttestable(id) {
      if (!SESSION.test(id)) fail('INVALID_ARGUMENT');
      if ((await peer.request('GET', '/v1/verifier/sessions/' + id + '/canonical')).ok !== true) fail('UNAVAILABLE');
    },
  });
}
/** In-process adapter for a PaidRuntime instance (same host deployments and tests). */
export const runtimeFromPaidRuntime = (rt, credential) => Object.freeze({
  async reveal(id) { return rt.revealForVerifier(id, credential); },
  async index(page) { return rt.terminalIndex(credential, page); },
});
/** Remote KMS/HSM signing endpoint for exactly one key. Returns the 65-byte r||s||v signature. */
export function createRemoteSigner(peer, keyId) {
  if (!peer || !keyId) return null;
  return async digest => { if (!isHex(digest, 32)) fail('INVALID_DIGEST'); return (await peer.request('POST', '/v1/sign', { keyId, digest })).signature; };
}

// ----------------------------------------------------------------- player-retrievable portable input record
// The sealed timed-transcript export (backend/store/portable-inputs.mjs) is public data: every window is on-chain
// in LiveInputs logs and the seed opening is released only after the seal. It is served unauthenticated in the
// same bounded, hash-committed pages as terminal evidence, so ANY mirror can serve it: integrity comes from the
// manifest root, the page hashes, the export hash and the wallet signatures (verifyExport), never the server.
export const portableManifestPath = id => `/v1/portable/sessions/${id}/manifest`;
export const portablePagePath = (id, root, i) => `/v1/portable/sessions/${id}/pages/${root}/${i}`;
const PORTABLE_MANIFEST = /^\/v1\/portable\/sessions\/(0x[0-9a-f]{64})\/manifest$/;
const PORTABLE_PAGE = /^\/v1\/portable\/sessions\/(0x[0-9a-f]{64})\/pages\/(0x[0-9a-f]{64})\/([0-9]{1,4})$/;

/** Public routes for createPeerHandler over a createEvidencePager({ kind: 'portable', ... }). */
export function portableEvidenceRoutes(pager) {
  if (!pager || pager.kind !== 'portable') fail('CONFIG_INVALID', 'portable pager');
  return Object.freeze([
    { method: 'GET', path: PORTABLE_MANIFEST, peers: 'public', run: ({ params: [id] }) => pager.manifest(id) },
    { method: 'GET', path: PORTABLE_PAGE, peers: 'public', run: ({ params: [id, root, i] }) => pager.page(id, root, Number(i)) },
  ]);
}

/** Unauthenticated bounded GET client shaped like a peer client (request(method, path, _, {maxBytes, signal, onBytes})). */
export function createPublicPagedClient({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 5000, allowInsecureHttp = false }) {
  if (!baseUrl) return null;
  const u = new URL(baseUrl);
  if (u.protocol !== 'https:' && !(allowInsecureHttp && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))) fail('CONFIG_INVALID', 'public evidence endpoint must use https');
  if (u.username || u.password) fail('CONFIG_INVALID', 'credentials in URL');
  const prefix = u.pathname.replace(/\/$/, '');
  return Object.freeze({ async request(method, path, value, { maxBytes = MAX_RESPONSE_BYTES, signal, onBytes } = {}) {
    if (method !== 'GET' || value !== undefined) fail('INVALID_ARGUMENT');
    if (signal?.aborted) fail('CANCELLED', 'request cancelled');
    const sig = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
    let res;
    try { res = await fetchImpl(new URL(prefix + path, u.origin).toString(), { method, signal: sig, redirect: 'error' }); }
    catch { if (signal?.aborted) fail('CANCELLED', 'request cancelled'); fail('UNAVAILABLE', 'evidence endpoint unreachable'); }
    const raw = await readBounded(res, Math.min(maxBytes, MAX_RESPONSE_BYTES), sig, onBytes);
    let parsed; try { parsed = JSON.parse(raw.toString('utf8')); } catch { fail('UNAVAILABLE', 'malformed response'); }
    if (res.status === 429 || res.status === 503) fail('BACKPRESSURE', 'endpoint is shedding load');
    if (res.status !== 200) fail(typeof parsed?.error?.code === 'string' ? parsed.error.code.slice(0, 64) : 'UNAVAILABLE', 'evidence refused');
    return parsed;
  } });
}

/** Player/auditor retrieval of a sealed portable record from any of `mirrors` (tried in order). Returns the export. */
export function createPortableEvidenceClient(mirrors, opts = {}) {
  const list = (Array.isArray(mirrors) ? mirrors : [mirrors]).filter(Boolean);
  if (!list.length) return null;
  return Object.freeze({ async record(id, extra) {
    if (!SESSION.test(id)) fail('INVALID_ARGUMENT');
    let last;
    for (const peer of list) {
      try {
        const out = await fetchPagedEvidence(peer, { kind: 'portable', sessionId: id, manifestPath: portableManifestPath(id), pagePath: (r, i) => portablePagePath(id, r, i), ...pagedOptions(opts, extra) });
        opts.onTransfer?.(out);
        return out.document;
      } catch (e) { last = e; if (['CANCELLED', 'DEADLINE_EXCEEDED'].includes(e.code)) throw e; }
    }
    throw last;
  } });
}
