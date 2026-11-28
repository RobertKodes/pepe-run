// Bounded, authenticated terminal-evidence pages (wire contract: docs/evidence-transport/README.md).
// A terminal document (runtime verifier export or sealed witness record) is split into an immutable manifest
// and hash-committed pages. Every HTTP response is bounded WHILE it is read, every page is bound to one
// manifest root that commits to the kind, session, domain, terminal root and anchor, and the client
// reassembles the exact document only after every page has been checked. No page is ever trusted alone.
import { createHash } from 'node:crypto';
import { fail } from './util.mjs';

export const PAGES_VERSION = 'peperun-evidence-pages/1';
export const PAGE_TARGET_BYTES = 256 * 1024;            // items bytes per page (each page response < 512 KiB)
export const MAX_PAGE_RESPONSE_BYTES = 512 * 1024;
export const MAX_MANIFEST_RESPONSE_BYTES = 1024 * 1024;
export const MAX_BASE_BYTES = 768 * 1024;               // the non-paged remainder of a document
export const MAX_PAGES = 1024;
export const MAX_DOCUMENT_BYTES = MAX_PAGES * PAGE_TARGET_BYTES; // 256 MiB hard ceiling on reassembled pages
export const SPLIT_MIN_BYTES = 16 * 1024;
export const KINDS = Object.freeze(['runtime', 'witness', 'portable']); // portable: the player's sealed timed-transcript export
/** Transport failures say nothing about the score; attestation reports them as incomplete, never rejected. */
export const TRANSPORT_CODES = Object.freeze(['EVIDENCE_MANIFEST_INVALID', 'EVIDENCE_PAGE_INVALID', 'EVIDENCE_BINDING_MISMATCH', 'EVIDENCE_DOMAIN_MISMATCH',
  'EVIDENCE_TOO_LARGE', 'EVIDENCE_SHAPE', 'EVIDENCE_STALE', 'MANIFEST_STALE', 'RESPONSE_TOO_LARGE', 'CANCELLED', 'DEADLINE_EXCEEDED', 'BACKPRESSURE',
  'RATE_LIMITED', 'CAPACITY', 'PEER_UNAUTHENTICATED']);
const RETRYABLE = new Set(['UNAVAILABLE', 'BACKPRESSURE', 'RATE_LIMITED', 'CAPACITY']);
const KEY = /^[A-Za-z0-9_]{1,64}$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const MAX_DEPTH = 4;
const sha = s => '0x' + createHash('sha256').update(s).digest('hex');
const bytes = s => Buffer.byteLength(s);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nat = (v, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= 0 && v <= max;
const low = v => typeof v === 'string' ? v.toLowerCase() : v;

/** Binding of a document to one terminal manifest. Recomputed by the client over the reassembled document. */
export function bindingOf(kind, doc, sessionId) {
  if (kind === 'witness') {
    const h = doc?.header ?? {};
    return { sessionId, domain: { chainId: h.chainId ?? null, ledger: low(h.ledger ?? null) }, terminalRoot: doc?.terminalRoot ?? null,
      anchor: { sealMs: doc?.sealMs ?? null, finalTick: doc?.terminal?.finalTick ?? null, lastSeq: doc?.cursor?.seq ?? null } };
  }
  if (kind === 'portable') {
    // backend/store/portable-inputs.mjs exportRecord(): bound to the journal domain, terminal prefix and opening state
    const c = doc?.chain ?? {}, t = doc?.terminal ?? {};
    return { sessionId, domain: { chainId: c.chainId ?? null, ledger: low(c.ledger ?? null) }, terminalRoot: t.terminalPrefix ?? null,
      anchor: { journal: low(c.journal ?? null), finalTick: t.finalTick ?? null, windows: Array.isArray(doc?.prefix?.windows) ? doc.prefix.windows.length : null,
        exportHash: doc?.exportHash ?? null, opening: doc?.opening ? 'released' : 'withheld' } };
  }
  if (kind === 'runtime') {
    const ev = doc?.evidence ?? {}, h = ev.witness?.header ?? {}, rh = ev.replayHeader ?? {};
    return { sessionId, domain: { chainId: h.chainId ?? null, ledger: low(h.ledger ?? null) }, terminalRoot: ev.witness?.terminalRoot ?? null,
      anchor: { entryBlock: rh.blockNumber == null ? null : String(rh.blockNumber), entryBlockHash: rh.blockHash ?? null,
        seedBlockHash: doc?.seedEvidence?.seedBlockHash ?? null, finalTick: ev.witness?.manifest?.finalTick ?? null } };
  }
  fail('EVIDENCE_SHAPE', 'kind');
}

/** Split a JSON document into {root, manifest, pages[]}. Deterministic: equal documents give equal roots. */
export function paginate(kind, doc, sessionId) {
  if (!KINDS.includes(kind) || !HEX32.test(sessionId ?? '')) fail('EVIDENCE_SHAPE');
  const arrays = [];
  const walk = (v, path) => {
    if (Array.isArray(v)) {
      if (path.length) { const s = JSON.stringify(v); if (bytes(s) >= SPLIT_MIN_BYTES) { arrays.push({ path, items: v }); return { $pages: arrays.length - 1 }; } }
      return v;
    }
    if (isObj(v)) {
      if (Object.hasOwn(v, '$pages')) fail('EVIDENCE_SHAPE', 'reserved key');
      if (path.length >= MAX_DEPTH) return v;
      const o = {}; for (const [k, x] of Object.entries(v)) o[k] = KEY.test(k) ? walk(x, [...path, k]) : x; return o;
    }
    return v;
  };
  if (!isObj(doc)) fail('EVIDENCE_SHAPE');
  const base = walk(doc, []);
  let marks = 0; const scan = v => { if (Array.isArray(v)) v.forEach(scan); else if (isObj(v)) { if (Object.hasOwn(v, '$pages')) marks++; else Object.values(v).forEach(scan); } };
  scan(base); if (marks !== arrays.length) fail('EVIDENCE_SHAPE', 'reserved key');
  if (bytes(JSON.stringify(base)) > MAX_BASE_BYTES) fail('EVIDENCE_TOO_LARGE', 'base');
  const pages = [], strings = []; let total = 0;
  arrays.forEach((a, k) => {
    let parts = [], size = 2, from = 0;
    const close = () => { const s = '[' + parts.join(',') + ']'; pages.push({ array: k, from, count: parts.length, bytes: bytes(s), sha256: sha(s) }); strings.push(s); total += bytes(s); from += parts.length; parts = []; size = 2; };
    for (const item of a.items) {
      const s = JSON.stringify(item), b = bytes(s) + 1;
      if (b + 2 > PAGE_TARGET_BYTES) fail('EVIDENCE_TOO_LARGE', 'item');
      if (size + b > PAGE_TARGET_BYTES) close();
      parts.push(s); size += b;
    }
    if (parts.length) close();
  });
  if (pages.length > MAX_PAGES || total > MAX_DOCUMENT_BYTES) fail('EVIDENCE_TOO_LARGE', 'pages');
  const manifest = { version: PAGES_VERSION, kind, ...bindingOf(kind, doc, sessionId), base, arrays: arrays.map(a => ({ path: a.path, count: a.items.length })), pages, totalBytes: total };
  const text = JSON.stringify(manifest);
  if (bytes(text) + 128 > MAX_MANIFEST_RESPONSE_BYTES) fail('EVIDENCE_TOO_LARGE', 'manifest');
  return { root: sha(text), manifest, manifestText: text, pages: strings };
}

/** A response value whose JSON text is already serialized (pages are not re-encoded per request). */
export class RawJson { constructor(text) { this.text = text; Object.freeze(this); } }

/**
 * Server half. load(sessionId, ctx) returns the full terminal document (or throws its coded refusal).
 * Builds are serialized (maxBuilds) with a bounded queue -> BACKPRESSURE; built manifests are cached for ttlMs
 * (controlled clock) in an LRU of maxCached entries so memory is bounded by maxCached * MAX_DOCUMENT_BYTES.
 */
export function createEvidencePager({ kind, load, keyOf = (id, ctx) => id + '|' + (ctx?.peer ?? ''), clock = Date.now, ttlMs = 30000, maxCached = 2, maxBuilds = 1, maxQueued = 4, version = () => 0 }) {
  if (!KINDS.includes(kind) || typeof load !== 'function') fail('CONFIG_INVALID', 'pager');
  const cache = new Map(), building = new Map(), queue = [];
  let active = 0, peakActive = 0, builds = 0, refused = 0, revision = 0;
  const stamp = id => [version(id), revision];
  function assertCurrent(id, expected) {
    const current = stamp(id);
    if (current[0] !== expected[0] || current[1] !== expected[1]) fail('MANIFEST_STALE');
  }
  const acquire = () => {
    if (active < maxBuilds) { active++; peakActive = Math.max(peakActive, active); return Promise.resolve(); }
    if (queue.length >= maxQueued) { refused++; fail('BACKPRESSURE', 'evidence build queue full'); }
    return new Promise(r => queue.push(r));
  };
  const release = () => { const next = queue.shift(); if (next) next(); else active--; };
  async function entry(sessionId, ctx, fresh, expected) {
    if (!HEX32.test(sessionId ?? '')) fail('INVALID_ARGUMENT');
    assertCurrent(sessionId, expected);
    const key = JSON.stringify([keyOf(sessionId, ctx), ...expected]), now = clock();
    for (const [k, e] of cache) if (e.expires <= now) cache.delete(k);
    const hit = cache.get(key);
    if (hit && !fresh) { cache.delete(key); cache.set(key, hit); return hit; }
    if (building.has(key)) return building.get(key);
    const p = (async () => {
      await acquire();
      try {
        assertCurrent(sessionId, expected);
        builds++;
        const document = await load(sessionId, ctx);
        assertCurrent(sessionId, expected);
        const built = paginate(kind, document, sessionId);
        const e = { ...built, expires: clock() + ttlMs };
        cache.set(key, e); while (cache.size > maxCached) cache.delete(cache.keys().next().value);
        return e;
      } finally { release(); }
    })();
    building.set(key, p);
    try { return await p; } finally { building.delete(key); }
  }
  return Object.freeze({
    kind,
    stats: () => ({ active, queued: queue.length, cached: cache.size, peakActive, builds, refused }),
    invalidate() { revision++; cache.clear(); },
    async manifest(sessionId, ctx = {}) {
      if (!HEX32.test(sessionId ?? '')) fail('INVALID_ARGUMENT');
      const expected = stamp(sessionId);
      const e = await entry(sessionId, ctx, false, expected);
      assertCurrent(sessionId, expected);
      return new RawJson(`{"manifestRoot":"${e.root}","manifest":${e.manifestText}}`);
    },
    async page(sessionId, root, index, ctx = {}) {
      if (!HEX32.test(sessionId ?? '') || !HEX32.test(root ?? '') || !nat(index, MAX_PAGES - 1)) fail('INVALID_ARGUMENT');
      const expected = stamp(sessionId);
      let e = await entry(sessionId, ctx, false, expected);
      if (e.root !== root) e = await entry(sessionId, ctx, true, expected); // a cache miss/expiry rebuilds; the root must still match
      assertCurrent(sessionId, expected);
      if (e.root !== root) fail('MANIFEST_STALE', 'terminal evidence changed since this manifest');
      if (index >= e.pages.length) fail('NOT_FOUND');
      return new RawJson(`{"version":"${PAGES_VERSION}","kind":"${kind}","sessionId":"${sessionId}","manifestRoot":"${root}","index":${index},"items":${e.pages[index]}}`);
    },
  });
}

/** Strict structural validation of a received manifest. Returns the placeholder slots per array. */
export function validateManifest(body, { kind, sessionId, domain }) {
  const bad = m => fail('EVIDENCE_MANIFEST_INVALID', m);
  if (!isObj(body) || !HEX32.test(body.manifestRoot ?? '') || !isObj(body.manifest)) bad('envelope');
  const m = body.manifest;
  if (sha(JSON.stringify(m)) !== body.manifestRoot) bad('root');
  if (m.version !== PAGES_VERSION || m.kind !== kind) bad('version/kind');
  if (m.sessionId !== sessionId) fail('EVIDENCE_BINDING_MISMATCH', 'session');
  if (domain && m.domain?.chainId !== null && (m.domain?.chainId !== domain.chainId || low(m.domain?.ledger) !== low(domain.ledger))) fail('EVIDENCE_DOMAIN_MISMATCH');
  if (!Array.isArray(m.arrays) || !Array.isArray(m.pages) || m.pages.length > MAX_PAGES || m.arrays.length > MAX_PAGES || !nat(m.totalBytes, MAX_DOCUMENT_BYTES)) bad('bounds');
  // every array path must resolve to exactly its own placeholder in base, through own plain-object keys only
  m.arrays.forEach((a, k) => {
    if (!isObj(a) || !Array.isArray(a.path) || !a.path.length || a.path.length > MAX_DEPTH || !a.path.every(p => typeof p === 'string' && KEY.test(p)) || !nat(a.count)) bad('array');
    let v = m.base; for (const p of a.path) { if (!isObj(v) || !Object.hasOwn(v, p)) bad('path'); v = v[p]; }
    if (!isObj(v) || Object.keys(v).length !== 1 || v.$pages !== k) bad('placeholder');
  });
  let placeholders = 0; const count = v => { if (Array.isArray(v)) v.forEach(count); else if (isObj(v)) { if (Object.hasOwn(v, '$pages')) placeholders++; else Object.values(v).forEach(count); } };
  count(m.base); if (placeholders !== m.arrays.length) bad('placeholders');
  const next = m.arrays.map(() => 0); let total = 0;
  m.pages.forEach((p, i) => {
    if (!isObj(p) || !nat(p.array, m.arrays.length - 1) || !nat(p.from) || !nat(p.count) || p.count < 1 || !nat(p.bytes, PAGE_TARGET_BYTES) || !HEX32.test(p.sha256 ?? '')) bad('page ' + i);
    if (p.from !== next[p.array] || p.count * 2 > p.bytes) bad('page order ' + i); // contiguous, no gaps, overlaps or duplicates
    if (i && m.pages[i - 1].array > p.array) bad('page order ' + i);
    next[p.array] += p.count; total += p.bytes;
  });
  if (next.some((n, k) => n !== m.arrays[k].count) || total !== m.totalBytes) bad('coverage');
  return m;
}

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms); signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' })); }, { once: true });
});

/**
 * Client half over an authenticated peer client. Fetches the manifest, then every page (bounded concurrency,
 * each response bounded while read), verifies each page against the manifest, and reassembles the document.
 * A MANIFEST_STALE (terminal evidence changed, e.g. after a reorg) discards every page and restarts at most
 * `restarts` times. `deadline` is an absolute time on `clock`; `signal` cancels; both stop all further requests.
 */
export async function fetchPagedEvidence(peer, { kind, sessionId, manifestPath, pagePath, domain, signal, deadline, clock = Date.now,
  concurrency = 2, retries = 8, restarts = 2, backoffMs = 50, sleep = defaultSleep, onPage } = {}) {
  if (!peer || typeof peer.request !== 'function') fail('UNAVAILABLE', 'evidence peer');
  const stats = { requests: 0, retries: 0, restarts: 0, pages: 0, bytes: 0, maxResponseBytes: 0 };
  const guard = () => {
    if (signal?.aborted) fail('CANCELLED', 'evidence transfer cancelled');
    if (deadline !== undefined && clock() > deadline) fail('DEADLINE_EXCEEDED', 'evidence transfer deadline');
  };
  const call = async (path, maxBytes) => {
    for (let attempt = 0; ; attempt++) {
      guard(); stats.requests++;
      try { return await peer.request('GET', path, undefined, { maxBytes, signal, onBytes: n => { stats.maxResponseBytes = Math.max(stats.maxResponseBytes, n); } }); }
      catch (e) {
        if (!RETRYABLE.has(e.code) || attempt >= retries) throw e;
        stats.retries++; guard(); await sleep(Math.min(2000, backoffMs * 2 ** attempt), signal);
      }
    }
  };
  for (let round = 0; ; round++) {
    const body = await call(manifestPath, MAX_MANIFEST_RESPONSE_BYTES);
    const m = validateManifest(body, { kind, sessionId, domain }), root = body.manifestRoot;
    const slots = new Array(m.pages.length); let nextIndex = 0, stale = false;
    const worker = async () => {
      while (!stale && nextIndex < m.pages.length) {
        const i = nextIndex++, want = m.pages[i];
        let p;
        try { p = await call(pagePath(root, i), MAX_PAGE_RESPONSE_BYTES); }
        catch (e) {
          if (e.code === 'MANIFEST_STALE') { stale = true; return; }
          if (e.code === 'NOT_FOUND') fail('EVIDENCE_PAGE_INVALID', 'missing page ' + i); // never "no record"
          throw e;
        }
        if (!isObj(p) || p.version !== PAGES_VERSION || p.kind !== kind || p.sessionId !== sessionId) fail('EVIDENCE_PAGE_INVALID', 'binding ' + i);
        if (p.manifestRoot !== root) fail('EVIDENCE_PAGE_INVALID', 'page bound to another manifest ' + i); // servers answer the asked root or MANIFEST_STALE
        if (p.index !== i || !Array.isArray(p.items) || p.items.length !== want.count) fail('EVIDENCE_PAGE_INVALID', 'index/count ' + i);
        const s = JSON.stringify(p.items);
        if (bytes(s) !== want.bytes || sha(s) !== want.sha256) fail('EVIDENCE_PAGE_INVALID', 'hash ' + i);
        if (slots[i]) fail('EVIDENCE_PAGE_INVALID', 'duplicate ' + i);
        slots[i] = p.items; stats.pages++; stats.bytes += want.bytes; onPage?.(i, m.pages.length);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 8, m.pages.length || 1)) }, worker));
    if (stale) {
      if (round >= restarts) fail('EVIDENCE_STALE', 'terminal evidence kept changing during transfer');
      stats.restarts++; continue; // discard every page of the superseded manifest
    }
    if (slots.some(s => !s) || slots.length !== m.pages.length) fail('EVIDENCE_PAGE_INVALID', 'missing page');
    const doc = JSON.parse(JSON.stringify(m.base));
    m.arrays.forEach((a, k) => {
      const items = []; m.pages.forEach((p, i) => { if (p.array === k) for (const x of slots[i]) items.push(x); });
      let v = doc; for (const p of a.path.slice(0, -1)) v = v[p];
      v[a.path[a.path.length - 1]] = items;
    });
    const b = bindingOf(kind, doc, sessionId), mb = { sessionId: m.sessionId, domain: m.domain, terminalRoot: m.terminalRoot, anchor: m.anchor };
    if (JSON.stringify(b) !== JSON.stringify(mb)) fail('EVIDENCE_BINDING_MISMATCH', 'document does not match its manifest binding');
    return { document: doc, manifestRoot: root, terminalRoot: m.terminalRoot, stats };
  }
}
