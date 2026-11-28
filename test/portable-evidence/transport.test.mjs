// FIXTURE evidence: in-process and loopback HTTP transport over a local SQLite store. No fork, no live endpoint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvidencePager } from '../../services/verifier/evidence-pages.mjs';
import { createPeerHandler, listen, portableEvidenceRoutes, createPublicPagedClient, createPortableEvidenceClient,
  createWitnessClient, createWitnessRecordClient, createRuntimeEvidenceClient, portableManifestPath } from '../../services/verifier/transport.mjs';
import { sessionIdOf, entryIdOf } from '../../backend/protocol/hashing.mjs';
import { verifyExport } from '../../backend/store/portable-inputs.mjs';
import { BrowserSessions, portableReceipts, SESSION_COOKIE } from '../../services/api/sessions.mjs';
import { DOMAIN, makeRun, openStore, tempPath, playWindows, sealRun, keyOf } from './fixture.mjs';

const ID = sessionIdOf('7');
function serve(store, { clock = Date.now } = {}) {
  const pager = createEvidencePager({ kind: 'portable', load: id => store.exportRecord(entryIdOf(id)), version: id => store.version(entryIdOf(id)), clock });
  const handle = createPeerHandler({ selfId: 'portable-mirror', peers: {}, routes: portableEvidenceRoutes(pager), clock });
  const fetchImpl = async (url, init) => {
    const out = await handle({ method: init.method, path: new URL(url).pathname, headers: {} });
    return new Response(out.body, { status: out.status, headers: out.headers });
  };
  return { pager, handle, fetchImpl };
}
const client = (fetchImpl, base = 'https://mirror.example') => createPublicPagedClient({ baseUrl: base, fetchImpl });
const noSleep = async () => {};
function sealedStore(sizes = Array(120).fill(3600), release = true) {
  const store = openStore(tempPath()), run = makeRun({ sizes });
  playWindows(store, run); sealRun(store, run);
  if (release) store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: run.seedSecret });
  return { store, run };
}

test('bounded paged export: multiple pages, each response under its ceiling, reassembled exactly and verified', async () => {
  const { store } = sealedStore();
  const { fetchImpl } = serve(store);
  let stats;
  const doc = await createPortableEvidenceClient(client(fetchImpl), { domain: { chainId: 1, ledger: DOMAIN.ledger }, sleep: noSleep, onTransfer: o => { stats = o.stats; } }).record(ID);
  assert.deepEqual(doc, store.exportRecord('7'));
  assert.equal(verifyExport(doc, DOMAIN).opening, 'verified');
  assert.ok(stats.pages >= 2, JSON.stringify(stats));
  assert.ok(stats.maxResponseBytes <= 512 * 1024);
  console.log(`# measurement: pages=${stats.pages} bytes=${stats.bytes} maxResponseBytes=${stats.maxResponseBytes} requests=${stats.requests}`);
  store.close();
});

test('interrupted delivery retries, a dead mirror falls through, a tampering mirror is refused', async () => {
  const { store } = sealedStore();
  const { fetchImpl } = serve(store);
  let n = 0;
  const flaky = async (url, init) => { if (++n % 2 === 0) throw new TypeError('connection reset'); return fetchImpl(url, init); };
  let stats;
  const doc = await createPortableEvidenceClient(client(flaky), { sleep: noSleep, onTransfer: o => { stats = o.stats; } }).record(ID);
  assert.ok(stats.retries >= 1); assert.equal(verifyExport(doc, DOMAIN).finalTick, 432000);
  // cut mid-body: the bounded reader refuses a truncated page and the transfer resumes on retry
  let cut = 0;
  const truncating = async (url, init) => {
    const res = await fetchImpl(url, init);
    if (url.includes('/pages/') && cut++ === 0) { const t = await res.text(); return new Response(t.slice(0, 100), { status: 200, headers: { ...Object.fromEntries(res.headers), 'content-length': String(Buffer.byteLength(t)) } }); }
    return res;
  };
  assert.deepEqual(await createPortableEvidenceClient(client(truncating), { sleep: noSleep }).record(ID), doc);
  const dead = async () => { throw new TypeError('down'); };
  const tamper = async (url, init) => {
    const res = await fetchImpl(url, init); if (!url.includes('/pages/')) return res;
    const body = JSON.parse(await res.text()); body.items[0].observedBlock += 1;
    return new Response(JSON.stringify(body), { status: 200 });
  };
  assert.deepEqual(await createPortableEvidenceClient([client(dead), client(fetchImpl)], { sleep: noSleep, retries: 1 }).record(ID), doc);
  await assert.rejects(createPortableEvidenceClient(client(tamper), { sleep: noSleep }).record(ID), { code: 'EVIDENCE_PAGE_INVALID' });
  store.close();
});

test('opening released during a transfer: stale manifest restarts and the client gets the released record', async () => {
  const { store, run } = sealedStore(Array(120).fill(3600), false);
  const { fetchImpl } = serve(store);
  let released = false;
  const racing = async (url, init) => {
    if (url.includes('/pages/') && !released) { released = true; store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: run.seedSecret }); }
    return fetchImpl(url, init);
  };
  let stats;
  const doc = await createPortableEvidenceClient(client(racing), { sleep: noSleep, onTransfer: o => { stats = o.stats; } }).record(ID);
  assert.equal(stats.restarts, 1);
  assert.equal(verifyExport(doc, DOMAIN).opening, 'verified');
  store.close();
});

test('unsealed and unknown sessions are not exported; the live run is never paged', async () => {
  const store = openStore(tempPath()), run = makeRun();
  playWindows(store, run);
  const { handle, fetchImpl } = serve(store);
  const out = await handle({ method: 'GET', path: portableManifestPath(ID), headers: {} });
  assert.equal(out.status, 409); assert.equal(JSON.parse(out.body).error.code, 'NOT_SEALED');
  await assert.rejects(createPortableEvidenceClient(client(fetchImpl), { sleep: noSleep }).record(sessionIdOf('8')), { code: 'NOT_FOUND' });
  assert.equal((await handle({ method: 'GET', path: '/v1/portable/sessions/7/manifest', headers: {} })).status, 404);
  assert.throws(() => createPublicPagedClient({ baseUrl: 'http://mirror.example' }), { code: 'CONFIG_INVALID' });
  store.close();
});

test('both legacy score services unavailable: retrieval and verification still succeed over real loopback HTTP', async () => {
  // runtime verifier export and sealed witness record: not configured -> null clients / UNAVAILABLE, never stubs
  assert.equal(createWitnessRecordClient(null), null);
  assert.equal(createRuntimeEvidenceClient(null), null);
  await assert.rejects(createWitnessClient(null).append({}), { code: 'UNAVAILABLE' });
  const { store } = sealedStore(Array(30).fill(3600));
  const { handle } = serve(store);
  const server = await listen(handle, { host: '127.0.0.1', port: 0 });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const doc = await createPortableEvidenceClient(createPublicPagedClient({ baseUrl: base, allowInsecureHttp: true }), { sleep: noSleep }).record(ID);
    store.close(); // the verifier needs nothing but the document
    assert.equal(verifyExport(doc, DOMAIN).finalTick, 108000);
  } finally { await new Promise(r => server.close(r)); }
});

test('receipts are handed to the authenticated wallet during play and resume idempotently', () => {
  const store = openStore(tempPath()), run = makeRun({ sizes: Array(5).fill(120) }), other = makeRun({ entryId: '8', key: keyOf(0xb0b) });
  playWindows(store, run, 0, 3); playWindows(store, other, 0, 1);
  const origin = 'https://peperun.imd.site';
  const sessions = new BrowserSessions({ maxSessions: 10, sessionTtlMs: 600000 });
  const { session, csrfToken, cookies } = sessions.issue({ origin, chainId: 1, token: 'a'.repeat(64), expiresAt: Math.floor(Date.now() / 1000) + 600,
    wallet: run.wallet, action: 'play', sku: 'game' }, { origin, headers: {} });
  const token = cookies[0].split(';')[0];
  assert.ok(token.startsWith(SESSION_COOKIE + '='));
  const headers = { cookie: token, 'x-csrf-token': csrfToken, 'x-wallet-address': session.wallet };
  const page = portableReceipts(sessions, store, { headers, origin, entryId: '7' });
  assert.deepEqual(page.items.map(r => r.number), [0, 1, 2]); assert.equal(page.seal, null);
  const resumed = portableReceipts(sessions, store, { headers, origin, entryId: '7', after: 0, ack: 0 });
  assert.deepEqual(resumed.items.map(r => r.number), [1, 2]); assert.equal(resumed.acked, 0);
  assert.deepEqual(portableReceipts(sessions, store, { headers, origin, entryId: '7', after: 0 }).items, resumed.items);
  assert.throws(() => portableReceipts(sessions, store, { headers, origin, entryId: '8' }), { code: 'NOT_FOUND' });
  assert.throws(() => portableReceipts(sessions, store, { headers: { ...headers, 'x-csrf-token': 'x'.repeat(43) }, origin, entryId: '7' }), { code: 'CSRF_INVALID' });
  assert.throws(() => portableReceipts(sessions, store, { headers: { cookie: headers.cookie, 'x-csrf-token': csrfToken, 'x-wallet-address': other.wallet }, origin, entryId: '7' }), { code: 'WALLET_MISMATCH' });
  store.close();
});
