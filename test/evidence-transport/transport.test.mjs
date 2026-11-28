// Terminal-evidence transport regressions over ACTUAL HTTP sockets (loopback, controlled clocks).
// Prints one JSON line "MEASURE {...}" with bytes/time/memory for the maximum envelope.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ScoreReservationStore } from '../../backend/store/score-reservations.mjs';
import { RULES_HASH, keccakText, initialInputCursor, advanceInputChain, domainSeparator } from '../../backend/protocol/index.mjs';
import { MAX_RUN_TICKS } from '../../game/replay-codec.mjs';
import { LiveWitness } from '../../services/verifier/witness.mjs';
import { AttestationService, createWitnessPager } from '../../services/verifier/service.mjs';
import { createPeerHandler, createPeerClient, createRuntimeEvidenceClient, createWitnessRecordClient, listen, MAX_RESPONSE_BYTES } from '../../services/verifier/transport.mjs';
import { createEvidencePager, paginate, MAX_PAGE_RESPONSE_BYTES, MAX_MANIFEST_RESPONSE_BYTES, PAGE_TARGET_BYTES } from '../../services/verifier/evidence-pages.mjs';
import { createApi } from '../../services/api/index.mjs';
import { createApiServer } from '../../services/api/server.mjs';
import { TICK_MS } from '../../services/verifier/util.mjs';

mkdirSync('test/scratch', { recursive: true });
const tmp = mkdtempSync('test/scratch/evidence-transport-'), closers = [], results = [];
const LEDGER = '0x' + '5a'.repeat(20), CONFIG = { chainId: 1, ledger: LEDGER }, CRED = 'transport-test-verifier-credential';
const secret = () => '0x' + randomBytes(32).toString('hex');
const sid = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const hex = t => keccakText(t);
const MEASURE = {};
async function test(name, fn) {
  const t0 = performance.now();
  try { const note = await fn(); results.push(true); console.log(`ok ${name} (${Math.round(performance.now() - t0)} ms)${note ? ': ' + note : ''}`); }
  catch (e) { results.push(false); console.log(`not ok ${name}\n${e.stack}`); }
}
const code = async (p, expected) => assert.rejects(p, e => { assert.equal(e.code, expected, e.stack); return true; });
async function serve(handle, port = 0) {
  const server = await listen(handle, { host: '127.0.0.1', port });
  closers.push({ close: () => { server.closeAllConnections?.(); server.close(); } });
  return { server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, stop() { server.closeAllConnections(); return new Promise(r => server.close(r)); } };
}
const client = (url, selfId, peerId, sec, extra = {}) => createPeerClient({ baseUrl: url, selfId, peerId, secret: sec, allowInsecureHttp: true, timeoutMs: 15000, ...extra });
const fastSleep = () => new Promise(r => setTimeout(r, 1));

/** Synthetic sealed witness record shape (used for adversarial cases). */
function witnessDoc(n, events, extra = {}) {
  const header = { chainId: 1, ledger: LEDGER, sessionId: sid(n), rulesHash: RULES_HASH, seedCommitment: hex('c' + n) };
  return { version: 'peperun-witness/1', sessionId: sid(n), header, anchor: { kind: 'open', ms: 1, tick: 0 }, cursor: { seq: events, tick: events * 3, root: hex('r' + n) },
    firstMs: 1, lastMs: 2, terminal: { finalTick: events * 3 + 1 }, terminalRoot: hex('t' + n), sealMs: 3,
    events: Array.from({ length: events }, (_, i) => ({ seq: i + 1, tick: 1 + i * 3, action: i % 2 ? 'jump_end' : 'jump_start', arrivalMs: 1700000000000 + n * 7 + i * 50 })), ...extra };
}
/** A peer server exposing a witness pager whose page/manifest bodies can be tampered with in flight (server-signed). */
async function pagedServer(docs, { tamperPage, tamperManifest, clock, ttlMs, maxBuilds, maxQueued, delayMs = 0 } = {}) {
  const sec = secret(), stats = { pageRequests: 0 };
  const pager = createWitnessPager({ record: async id => { if (delayMs) await new Promise(r => setTimeout(r, delayMs)); return docs.get(id) ?? null; } }, { clock, ttlMs, maxBuilds, maxQueued, maxCached: 64 });
  const routes = [
    { method: 'GET', path: /^\/v1\/witness\/sessions\/(0x[0-9a-f]{64})\/manifest$/, peers: ['score-authority'], run: async ({ params }) => {
      const r = await pager.manifest(params[0]); return tamperManifest ? tamperManifest(JSON.parse(r.text)) : r; } },
    { method: 'GET', path: /^\/v1\/witness\/sessions\/(0x[0-9a-f]{64})\/pages\/(0x[0-9a-f]{64})\/(\d+)$/, peers: ['score-authority'], run: async ({ params }) => {
      stats.pageRequests++; const i = Number(params[2]);
      const r = await pager.page(params[0], params[1], i); return tamperPage ? tamperPage(JSON.parse(r.text), i, pager) : r; } },
  ];
  const srv = await serve(createPeerHandler({ selfId: 'replay-verifier', peers: { 'score-authority': sec }, routes }));
  return { ...srv, sec, pager, stats, records: (opts = {}, extra = {}) => createWitnessRecordClient(client(srv.url, 'score-authority', 'replay-verifier', sec, extra), { domain: CONFIG, sleep: fastSleep, ...opts }) };
}

// ------------------------------------------------------------------ maximum envelope through both roles
await test(`maximum envelope over HTTP through replay-verifier and score-authority (MAX_RUN_TICKS=${MAX_RUN_TICKS}, 20 inputs/s)`, async () => {
  assert.equal(MAX_RUN_TICKS, 432000);
  const EVENTS = 20 * MAX_RUN_TICKS / 60; // runtime client limit 20/s for the whole 2 h run = 144000 inputs
  const id = sid(4242), header = { chainId: 1, ledger: LEDGER, sessionId: id, rulesHash: RULES_HASH, seedCommitment: hex('max-commit') };
  const events = Array.from({ length: EVENTS }, (_, i) => ({ seq: i + 1, tick: 1 + i * 3, action: i % 2 ? 'jump_end' : 'jump_start' }));
  let cursor = initialInputCursor(header);
  for (let i = 0; i < EVENTS; i += 16) cursor = advanceInputChain(cursor, events.slice(i, i + 16));
  // Real LiveWitness database: opened at tick 0 (witness-open-before-input), rows at real-time arrival, sealed on a controlled clock.
  const T0 = 1_800_000_000_000; let now = T0;
  const lw = new LiveWitness(`${tmp}/max-witness.sqlite`, { clock: () => now }); closers.push(lw);
  await lw.open({ header });
  const db = new DatabaseSync(`${tmp}/max-witness.sqlite`);
  db.exec('BEGIN');
  const ins = db.prepare('INSERT INTO witness_events VALUES (?,?,?,?,?)');
  for (const e of events) ins.run(id, e.seq, e.tick, e.action, T0 + Math.round(e.tick * TICK_MS));
  db.prepare('UPDATE witness_sessions SET seq=?,tick=?,root=?,first_ms=?,last_ms=? WHERE id=?').run(cursor.seq, cursor.tick, cursor.root, T0 + 17, T0 + Math.round(cursor.tick * TICK_MS), id);
  db.exec('COMMIT'); db.close();
  const terminal = { inputRoot: cursor.root, lastSeq: cursor.seq, lastTick: cursor.tick, finalTick: MAX_RUN_TICKS, appliedSeq: cursor.seq, reason: 'max_ticks', stateHash: hex('state'), replayHash: hex('replay') };
  now = T0 + Math.round(MAX_RUN_TICKS * TICK_MS) + 5; // controlled clock: two hours later, no wait
  const { terminalRoot } = await lw.seal({ header, terminal: { ...terminal }, terminalRoot: (await import('../../backend/protocol/index.mjs')).terminalInputRoot(header, terminal) });
  const witnessRecord = lw.record(id);
  assert.equal(witnessRecord.events.length, EVENTS);
  // Runtime verifier export at the same envelope (shape of PaidRuntime.revealForVerifier): inputs, receipts per 16-input batch, history.
  const engine = { tick: MAX_RUN_TICKS, alive: true, distanceMm: 987654321, obstacles: Array.from({ length: 24 }, (_, i) => ({ kind: 'crate', xPx: i * 40, w: 16 })) };
  const replayHeader = { sessionId: id, blockNumber: 1010, blockHash: hex('entry-block'), wallet: '0x' + '01'.repeat(20), epoch: 2900, royal: true, purchaseContract: LEDGER,
    seedCommitment: header.seedCommitment, initialCheckpoint: { engine, held: 0 }, checkpoint: { engine, held: 0 }, ackTick: MAX_RUN_TICKS, ackSeq: EVENTS, terminal: { distanceMm: engine.distanceMm, evidence: {} } };
  const receipts = []; for (let i = 16; i <= EVENTS; i += 16) receipts.push({ sessionId: id, previousSeq: i - 16, seq: i, tick: events[i - 1].tick, root: hex('rcpt' + i), witnessAck: { sessionId: id, seq: i, tick: events[i - 1].tick, root: hex('ack' + i) } });
  const runtimeDoc = { verifierId: 'independent-test-verifier', seedEvidence: { seedBlockHash: hex('seed-block'), seedBlockNumber: '1012' }, seedEvidenceHash: hex('se'),
    evidence: { session: { id, state: 'finished', checkpoint: { engine } }, purchase: { entry_key: 'k' }, replayHeader, inputs: events,
      events: receipts.map((r, i) => ({ id: i + 1, session_id: id, kind: 'input', details: JSON.stringify(r) })), attestation: null, disputes: [], operations: [],
      witness: { header, inputRoot: cursor.root, staged: null, manifest: terminal, terminalRoot, terminalReceipt: { witnessAck: { sessionId: id, terminalRoot } }, receipts } },
    runtimeEvents: receipts.map((r, i) => ({ kind: 'input', at_ms: T0 + i * 800, elapsed_ms: i * 800, details: JSON.stringify({ seq: r.seq, tick: r.tick }) })) };
  const runtimeBytes = Buffer.byteLength(JSON.stringify(runtimeDoc)), witnessBytes = Buffer.byteLength(JSON.stringify(witnessRecord));
  assert.ok(runtimeBytes > MAX_RESPONSE_BYTES && witnessBytes > MAX_RESPONSE_BYTES, 'maximal valid evidence exceeds the old 4 MiB single-response ceiling');

  // services/api over its real HTTP server, peers provisioned server-side for both verifier roles.
  const sec = { rvApi: secret(), saApi: secret(), saRv: secret() };
  let builds = 0;
  const runtime = { async revealForVerifier(sessionId, credential) { if (credential !== CRED) throw Object.assign(new Error('x'), { code: 'UNAUTHENTICATED' }); builds++;
    if (sessionId !== id) throw Object.assign(new Error('x'), { code: 'NOT_FOUND' }); return runtimeDoc; }, async terminalIndex() { return []; } };
  const api = createApi({ runtime, peerConfig: { selfId: 'api', peers: { 'replay-verifier': { secret: sec.rvApi, roles: ['verifier'], runtimeCredential: CRED }, 'score-authority': { secret: sec.saApi, roles: ['verifier'], runtimeCredential: CRED } } } });
  const app = createApiServer({ api }), addr = await app.listen(); closers.push({ close: () => app.close() });
  const apiUrl = `http://127.0.0.1:${addr.port}`;
  // replay-verifier role process surface (real AttestationService handler with the witness routes)
  const res = new ScoreReservationStore(`${tmp}/rv-res.sqlite`, { role: 'replay-verifier', domainSeparator: domainSeparator(CONFIG) }); closers.push(res);
  const rv = new AttestationService({ role: 'replay-verifier', address: '0x' + '7c'.repeat(20), signDigest: async () => { throw new Error('not used'); }, reservations: res,
    evidenceDbPath: `${tmp}/rv-ev.sqlite`, runtime: null, witness: lw, chain: null, config: CONFIG }); closers.push(rv);
  const rvSrv = await serve(rv.handler({ selfId: 'replay-verifier', peers: { 'score-authority': sec.saRv }, witness: lw, runtimePeers: [], scoreAuthorityPeers: ['score-authority'] }));

  let peakRss = process.memoryUsage().rss, peakHeap = process.memoryUsage().heapUsed; const baseRss = peakRss, baseHeap = peakHeap;
  const sampler = setInterval(() => { const m = process.memoryUsage(); peakRss = Math.max(peakRss, m.rss); peakHeap = Math.max(peakHeap, m.heapUsed); }, 10);
  const transfers = [];
  const opts = { domain: CONFIG, onTransfer: o => transfers.push(o.stats), backoffMs: 20 };
  const t0 = performance.now();
  const rvRuntime = await createRuntimeEvidenceClient(client(apiUrl, 'replay-verifier', 'api', sec.rvApi), opts).reveal(id);
  const t1 = performance.now();
  const saRuntime = await createRuntimeEvidenceClient(client(apiUrl, 'score-authority', 'api', sec.saApi), opts).reveal(id);
  const t2 = performance.now();
  const saWitness = await createWitnessRecordClient(client(rvSrv.url, 'score-authority', 'replay-verifier', sec.saRv), opts).record(id);
  const t3 = performance.now();
  clearInterval(sampler);
  assert.deepStrictEqual(rvRuntime, runtimeDoc); assert.deepStrictEqual(saRuntime, runtimeDoc); assert.deepStrictEqual(saWitness, witnessRecord);
  for (const s of transfers) assert.ok(s.maxResponseBytes <= MAX_MANIFEST_RESPONSE_BYTES, 'every response bounded');
  assert.ok(builds <= 2, 'manifest built once per verifier peer');
  Object.assign(MEASURE, { maxRunTicks: MAX_RUN_TICKS, inputs: EVENTS, runtimeDocumentBytes: runtimeBytes, witnessRecordBytes: witnessBytes,
    runtimePages: transfers[0].pages, witnessPages: transfers[2].pages, requests: transfers.map(s => s.requests), retries: transfers.map(s => s.retries),
    maxResponseBytes: Math.max(...transfers.map(s => s.maxResponseBytes)), pageTargetBytes: PAGE_TARGET_BYTES, pageCeilingBytes: MAX_PAGE_RESPONSE_BYTES,
    msReplayVerifierRuntime: Math.round(t1 - t0), msScoreAuthorityRuntime: Math.round(t2 - t1), msScoreAuthorityWitness: Math.round(t3 - t2),
    peakRssDeltaMiB: +((peakRss - baseRss) / 2 ** 20).toFixed(1), peakHeapDeltaMiB: +((peakHeap - baseHeap) / 2 ** 20).toFixed(1), witnessSealedAtControlledMs: now - T0 });
  return `runtime ${(runtimeBytes / 2 ** 20).toFixed(1)} MiB in ${transfers[0].pages} pages, witness ${(witnessBytes / 2 ** 20).toFixed(1)} MiB in ${transfers[2].pages} pages; max response ${MEASURE.maxResponseBytes} B`;
});

// ------------------------------------------------------------------ adversarial pages and manifests
const docs = new Map([[sid(1), witnessDoc(1, 30000)], [sid(2), witnessDoc(2, 30000)]]);
await test('valid small transfer and exact reassembly; deterministic manifest root', async () => {
  const s = await pagedServer(docs);
  assert.deepStrictEqual(await s.records().record(sid(1)), docs.get(sid(1)));
  assert.equal(paginate('witness', docs.get(sid(1)), sid(1)).root, paginate('witness', structuredClone(docs.get(sid(1))), sid(1)).root);
  assert.ok(paginate('witness', docs.get(sid(1)), sid(1)).pages.length >= 4);
});
await test('altered, mixed-session, reordered and duplicate pages are rejected', async () => {
  const other = paginate('witness', docs.get(sid(2)), sid(2));
  const cases = [
    ['altered item', p => { p.items[3].action = 'jump_end_x'; return p; }],
    ['mixed session (foreign page)', (p, i) => i === 1 ? JSON.parse(`{"version":"${p.version}","kind":"witness","sessionId":"${sid(2)}","manifestRoot":"${other.root}","index":1,"items":${other.pages[1]}}`) : p],
    ['mixed session (relabelled)', (p, i) => i === 1 ? { ...p, items: JSON.parse(other.pages[1]) } : p],
    ['reordered', (p, i, pager) => i === 1 ? { ...p, index: 2 } : p],
    ['reordered relabelled', (p, i) => { if (i === 1) p.items.reverse(); return p; }],
    ['truncated item list', (p, i) => { if (i === 2) p.items.pop(); return p; }],
  ];
  for (const [label, tamperPage] of cases) {
    const s = await pagedServer(docs, { tamperPage });
    await assert.rejects(s.records().record(sid(1)), e => { assert.equal(e.code, 'EVIDENCE_PAGE_INVALID', label + ' ' + e.stack); return true; }, label);
  }
  let first; const dup = await pagedServer(docs, { tamperPage: (p, i) => { if (i === 0) first = p.items; return i === 1 ? { ...p, items: first } : p; } });
  await code(dup.records({ concurrency: 1 }).record(sid(1)), 'EVIDENCE_PAGE_INVALID');
  const missing = await pagedServer(docs, { tamperPage: (p, i) => { if (i === 2) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' }); return p; } });
  await code(missing.records().record(sid(1)), 'EVIDENCE_PAGE_INVALID');
});
await test('manifest tampering: root, dropped/duplicated/reordered page entries, wrong session or domain', async () => {
  const resign = m => { const text = JSON.stringify(m); return { manifestRoot: '0x' + (awaitHash(text)), manifest: m }; };
  const cases = [
    ['root', b => ({ ...b, manifestRoot: hex('other') }), 'EVIDENCE_MANIFEST_INVALID'],
    ['dropped page', b => { b.manifest.pages.pop(); return resign(b.manifest); }, 'EVIDENCE_MANIFEST_INVALID'],
    ['duplicated page', b => { b.manifest.pages.splice(1, 0, b.manifest.pages[0]); return resign(b.manifest); }, 'EVIDENCE_MANIFEST_INVALID'],
    ['reordered pages', b => { const p = b.manifest.pages; [p[0], p[1]] = [p[1], p[0]]; return resign(b.manifest); }, 'EVIDENCE_MANIFEST_INVALID'],
    ['wrong session', b => { b.manifest.sessionId = sid(2); return resign(b.manifest); }, 'EVIDENCE_BINDING_MISMATCH'],
    ['wrong domain', b => { b.manifest.domain = { chainId: 11155111, ledger: LEDGER }; return resign(b.manifest); }, 'EVIDENCE_DOMAIN_MISMATCH'],
    ['re-rooted manifest (server never issued it)', b => { b.manifest.terminalRoot = hex('forged-root'); return resign(b.manifest); }, 'EVIDENCE_STALE'],
    ['oversized total', b => { b.manifest.totalBytes = 2 ** 40; return resign(b.manifest); }, 'EVIDENCE_MANIFEST_INVALID'],
  ];
  for (const [label, tamperManifest, expected] of cases) {
    const s = await pagedServer(docs, { tamperManifest });
    await assert.rejects(s.records().record(sid(1)), e => { assert.equal(e.code, expected, label + ' ' + e.stack); return true; });
  }
});
await test('a self-consistent manifest whose binding lies about the document is refused after reassembly', async () => {
  const built = paginate('witness', docs.get(sid(1)), sid(1));
  const m = structuredClone(built.manifest); m.terminalRoot = hex('forged-root'); m.anchor.sealMs = 999;
  const root = '0x' + awaitHash(JSON.stringify(m));
  const peer = { async request(method, path) {
    if (path.endsWith('/manifest')) return { manifestRoot: root, manifest: m };
    const i = Number(path.split('/').pop()); return { version: m.version, kind: 'witness', sessionId: sid(1), manifestRoot: root, index: i, items: JSON.parse(built.pages[i]) };
  } };
  await code(createWitnessRecordClient(peer, { domain: CONFIG }).record(sid(1)), 'EVIDENCE_BINDING_MISMATCH');
});
import { createHash } from 'node:crypto';
function awaitHash(text) { return createHash('sha256').update(text).digest('hex'); }

await test('in-flight alteration fails HMAC; truncated and oversized responses are bounded while reading', async () => {
  const s = await pagedServer(docs);
  const flip = async (url, init) => { const r = await fetch(url, init); const b = Buffer.from(await r.arrayBuffer()); if (url.includes('/pages/')) b[b.length - 5] ^= 1; return new Response(b, { status: r.status, headers: r.headers }); };
  await code(s.records({}, { fetchImpl: flip }).record(sid(1)), 'PEER_UNAUTHENTICATED');
  // raw servers that misbehave below the HMAC layer
  let sent = 0;
  const raw = createServer((req, res) => {
    if (req.url.includes('truncate')) { res.writeHead(200, { 'content-length': '50000' }); res.write('x'.repeat(1000)); setTimeout(() => res.socket.destroy(), 10); return; }
    if (req.url.includes('declared')) { res.writeHead(200, { 'content-length': String(64 * 1024 * 1024) }); res.write('x'); return; }
    res.writeHead(200); const chunk = 'y'.repeat(64 * 1024); let n = 0; // chunked, no length, endless
    const pump = () => { while (n < 4096 && res.write(chunk)) { n++; sent += chunk.length; } if (n < 4096 && !res.destroyed) res.once('drain', pump); }; res.on('close', () => { n = 1e9; }); pump();
  });
  await new Promise(r => raw.listen(0, '127.0.0.1', r)); closers.push({ close: () => { raw.closeAllConnections(); raw.close(); } });
  const p = client(`http://127.0.0.1:${raw.address().port}`, 'score-authority', 'replay-verifier', secret());
  await code(p.request('GET', '/truncate'), 'UNAVAILABLE');
  await code(p.request('GET', '/declared', undefined, { maxBytes: MAX_PAGE_RESPONSE_BYTES }), 'RESPONSE_TOO_LARGE');
  let read = 0;
  await code(p.request('GET', '/endless', undefined, { maxBytes: MAX_PAGE_RESPONSE_BYTES, onBytes: n => { read = n; } }), 'RESPONSE_TOO_LARGE');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(read, 0); assert.ok(sent < 64 * 1024 * 1024, `server stopped after the client cancelled (${sent} bytes sent)`);
  return `endless stream cancelled after ${(sent / 2 ** 20).toFixed(1)} MiB written by the server (socket buffers), client kept <= ${MAX_PAGE_RESPONSE_BYTES} B`;
});

await test('post-reorg: pages of a superseded manifest are refused; client restarts and never mixes manifests', async () => {
  let now = 1000; const d = new Map([[sid(1), witnessDoc(1, 30000)]]);
  let mutated = false;
  const s = await pagedServer(d, { clock: () => now, ttlMs: 500 });
  const reorged = witnessDoc(1, 30000, { terminalRoot: hex('t1-after-reorg') }); reorged.events[5].action = 'jump_end';
  const got = await s.records({ concurrency: 1, onPage: i => { if (i === 1 && !mutated) { mutated = true; d.set(sid(1), reorged); now += 1000; } } }).record(sid(1));
  assert.deepStrictEqual(got, reorged);
  // stale every time -> bounded restarts then EVIDENCE_STALE
  let k = 0; const flappy = new Map([[sid(1), witnessDoc(1, 30000)]]);
  const s2 = await pagedServer(flappy, { clock: () => now, ttlMs: 500 });
  await code(s2.records({ concurrency: 1, restarts: 1, onPage: () => { flappy.set(sid(1), witnessDoc(1, 30000, { sealMs: 10 + ++k })); now += 1000; } }).record(sid(1)), 'EVIDENCE_STALE');
  // the server itself refuses an old root directly
  const old = paginate('witness', witnessDoc(1, 30000), sid(1)).root;
  await code(s.pager.page(sid(1), old, 0), 'MANIFEST_STALE');
});

await test('cancellation and deadlines (controlled clock) stop all further requests', async () => {
  const s = await pagedServer(docs);
  const ac = new AbortController(); let after = 0, aborted = false;
  const counting = async (url, init) => { if (aborted) after++; return fetch(url, init); };
  await code(s.records({ concurrency: 1, onPage: i => { if (i === 0) { ac.abort(); aborted = true; } } }, { fetchImpl: counting }).record(sid(1), { signal: ac.signal }), 'CANCELLED');
  assert.equal(after, 0, 'no request after cancellation');
  let now = 0, calls = 0;
  const ticking = async (url, init) => { calls++; now += 1000; return fetch(url, init); };
  await code(s.records({ clock: () => now, deadlineMs: 2500, concurrency: 1 }, { fetchImpl: ticking }).record(sid(1)), 'DEADLINE_EXCEEDED');
  assert.ok(calls <= 3, `bounded work after deadline (${calls} requests)`);
});

await test('interrupted transfer retries the page; server restart mid-transfer resumes against the same root', async () => {
  const s = await pagedServer(docs); let cut = 0;
  const flaky = async (url, init) => {
    const r = await fetch(url, init);
    if (!/\/pages\/0x[0-9a-f]{64}\/1$/.test(url) || cut++) return r;
    const reader = r.body.getReader(); let sentBytes = 0;
    return new Response(new ReadableStream({ async pull(c) { const { done, value } = await reader.read(); if (done || sentBytes > 2000) { c.error(new Error('connection reset')); return; } sentBytes += value.length; c.enqueue(value.subarray(0, 2000)); } }), { status: r.status, headers: r.headers });
  };
  assert.deepStrictEqual(await s.records({ concurrency: 1 }, { fetchImpl: flaky }).record(sid(1)), docs.get(sid(1)));
  assert.equal(cut, 2);
  // restart: stop the server after page 1, start a fresh process surface (empty cache) on the same port
  const first = await pagedServer(docs); const port = first.port; let restarted = null;
  const got = await first.records({ concurrency: 1, backoffMs: 20, onPage: i => { if (i === 1 && !restarted) restarted = (async () => { await first.stop();
    const again = await serve(createPeerHandler({ selfId: 'replay-verifier', peers: { 'score-authority': first.sec }, routes: witnessRoutesFor(docs) }), port); return again; })(); } }).record(sid(1));
  await restarted;
  assert.deepStrictEqual(got, docs.get(sid(1)));
});
import { witnessRoutes } from '../../services/verifier/service.mjs';
function witnessRoutesFor(d) { return witnessRoutes({ record: id => d.get(id) ?? null, health: async () => true }, [], ['score-authority']).filter(r => /sessions/.test(r.path.source)); }

await test('concurrent requests: builds are serialized, excess is refused with BACKPRESSURE and clients back off to completion', async () => {
  const many = new Map(Array.from({ length: 12 }, (_, i) => [sid(100 + i), witnessDoc(100 + i, 8000)]));
  const s = await pagedServer(many, { maxBuilds: 1, maxQueued: 2, delayMs: 30 });
  const got = await Promise.all([...many.keys()].map(id => s.records({ backoffMs: 25, retries: 12, sleep: undefined }).record(id)));
  got.forEach((g, i) => assert.deepStrictEqual(g, many.get(sid(100 + i))));
  const st = s.pager.stats();
  assert.equal(st.peakActive, 1); assert.ok(st.refused > 0, 'some requests were shed');
  return `12 concurrent sessions, peak builds ${st.peakActive}, shed ${st.refused} requests, ${st.builds} builds`;
});

await test('live seed privacy: an unsealed witness record and a live runtime session never leave', async () => {
  let now = 1_800_000_000_000;
  const lw = new LiveWitness(`${tmp}/live.sqlite`, { clock: () => now }); closers.push(lw);
  const header = { chainId: 1, ledger: LEDGER, sessionId: sid(77), rulesHash: RULES_HASH, seedCommitment: hex('live') };
  const opened = await lw.open({ header }); assert.equal(opened.anchorKind, 'open'); // open-before-input anchor preserved
  const c0 = initialInputCursor(header), ev = [{ seq: 1, tick: 30, action: 'jump_start' }], next = advanceInputChain(c0, ev);
  now += 500; await lw.append({ header, previousRoot: c0.root, previousSeq: 0, events: ev, seq: next.seq, tick: next.tick, root: next.root });
  const sec = secret(), srv = await serve(createPeerHandler({ selfId: 'replay-verifier', peers: { 'score-authority': sec }, routes: witnessRoutes(lw, [], ['score-authority']) }));
  await code(createWitnessRecordClient(client(srv.url, 'score-authority', 'replay-verifier', sec)).record(sid(77)), 'WITNESS_UNSEALED');
  assert.equal(await createWitnessRecordClient(client(srv.url, 'score-authority', 'replay-verifier', sec)).record(sid(78)), null);
  const pager = createEvidencePager({ kind: 'runtime', load: async () => { throw Object.assign(new Error('x'), { code: 'SESSION_NOT_LIVE' }); } });
  await code(pager.manifest(sid(77)), 'SESSION_NOT_LIVE');
});

for (const c of closers.reverse()) { try { await c.close?.(); } catch {} }
rmSync(tmp, { recursive: true, force: true });
console.log('MEASURE ' + JSON.stringify(MEASURE));
const failed = results.filter(x => !x).length;
console.log(`${results.length - failed}/${results.length} evidence-transport checks passed`);
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(process.exitCode), 200).unref();
