// Assembled HTTP surface: documented POST score relay (services/settlement/README.md) and the live canonical
// retention guard / recovery sinks of services/main/application.mjs (docs/audit/triage/ledger.md CR-ASSEMBLY).
// Offline: real PaidRuntime, LiveWitness, verifyTerminal, Settlement and SessionStore over a simulated chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256 } from '../../../backend/protocol/index.mjs';
import { createRuntimeClock } from '../../../backend/runtime/index.mjs';
import { makeEnv, testClock, EPOCH, LEDGER, WALLETS } from '../../../backend/runtime/test/fixtures.mjs';
import { LiveWitness } from '../../verifier/witness.mjs';
import { verifyTerminal } from '../../verifier/replay.mjs';
import { runtimeFromPaidRuntime } from '../../verifier/transport.mjs';
import { Settlement, SettlementChain } from '../../settlement/index.mjs';
import { arcadeCode, verifierCode, TestChain, testKey } from '../../settlement/check-chain.mjs';
import { createApiServer } from '../../api/server.mjs';
import { createApplication } from '../application.mjs';
import { createAssembledApi, RELAY_ROUTE } from '../public.mjs';
import { createRelayPolicy } from '../relay.mjs';
import { attachRecovery, createCanonicalGuard, RECOVERY_SINKS } from '../canonical.mjs';
import { createProofs } from '../proofs.mjs';

const ORIGIN = 'https://peperun.imd.site';
const dir = mkdtempSync(join(tmpdir(), 'peperun-assembly-'));
const parse = out => ({ ...out, data: JSON.parse(out.body || '{}') });
const relayPath = id => '/v1/settlement/runs/' + id + '/relay';
const post = (api, path, extra = {}) => api.handle({ method: 'POST', path, headers: {}, body: '', clientId: 'relayer', ...extra }).then(parse);
const get = (api, path, extra = {}) => api.handle({ method: 'GET', path, headers: {}, body: '', clientId: 'reader', ...extra }).then(parse);
const refused = (out, status, code) => { assert.equal(out.status, status, out.body); assert.equal(out.data.error.code, code, out.body); };

// One shared world: four paid runs finished on the real runtime; three published with both attestations.
const verifier = '0x' + keccak256(Buffer.from('assembly verifier')).slice(-40);
const keys = { authority: testKey(), replay: testKey(), admission: testKey() };
const signer = testKey();
const clock = testClock();
const env = makeEnv(dir, clock);
const witness = new LiveWitness(join(dir, 'live.sqlite'), { clock: () => clock.now });
const rt = env.runtime({}, { witness });
const runtime = runtimeFromPaidRuntime(rt, 'verifier-fixture-credential');
const network = new TestChain({ ledger: LEDGER, verifier, roles: keys, sender: signer, epoch: EPOCH, entryFixtureHash: env.blockHash });
const chainConfig = () => ({ chainId: 1, arcade: LEDGER, verifier, arcadeCodeHash: keccak256(arcadeCode),
  verifierCodeHash: keccak256(verifierCode), rpc: [{ name: 'first', url: 'https://first.test' }, { name: 'second', url: 'https://second.test' }],
  fetchImpl: network.fetch });
const certs = new Map();
const reads = { authority: 0, replay: 0 };
let publicationsOnline = true;
const publication = key => ({ async get(id) {
  reads[key]++;
  if (!publicationsOnline) throw Object.assign(new Error('offline'), { code: 'AUTHORITY_UNAVAILABLE' });
  return certs.get(id)?.[key];
} });
// The composition's relay policy, with operator approvals present and NO paid readiness anywhere.
const approvals = { score: true, broadcast: true };
const operator = { allowScore: async () => approvals.score, allowBroadcast: async () => approvals.broadcast };
let canonical = true;
const policy = createRelayPolicy({ canonicalReady: () => canonical, assertCurrentHead: async () => {}, operator,
  domain: { chainId: 1, ledger: LEDGER }, address: signer.address, sign: digest => signer.signDigest(digest) });
const settlementPath = join(dir, 'settlement.sqlite');
const openSettlement = () => new Settlement({ chain: new SettlementChain(chainConfig()), path: settlementPath,
  sources: { runtime, witness, authority: publication('authority'), replay: publication('replay'), eligibility: policy.eligibility },
  signer: policy.signer, approveBroadcast: policy.approveBroadcast, limits: { gas: 500000n, fee: 10000n },
  broadcast: true, allowMainnet: true, now: () => network.blocks.get(network.latest).timestamp, replacementSeconds: 2 });

const runs = [];
let settlement, api;

test.before(async () => {
  for (let i = 1; i <= 4; i++) {
    const p = env.buy(i, { wallet: WALLETS[(i - 1) % WALLETS.length] });
    network.addEntry(p);
    const started = await rt.start({ credential: p.credential, entryId: p.entryId, requestId: 'assembly-' + i });
    await rt.finish(started.sessionId, started.token);
    const checked = await verifyTerminal({ sessionId: p.sessionId, runtime: await runtime.reveal(p.sessionId),
      witness: witness.record(p.sessionId), chain: new SettlementChain(chainConfig()).evidence, config: { chainId: 1, ledger: LEDGER } });
    const record = {};
    for (const [key, role] of [['authority', 'score-authority'], ['replay', 'replay-verifier']]) {
      record[key] = { ...checked, status: 'verified', role, signer: keys[key].address, signature: await keys[key].signDigest(checked.digest) };
    }
    if (i === 3) certs.set(p.sessionId, {}); // unsigned: no attestation published
    else if (i === 4) certs.set(p.sessionId, { authority: record.authority }); // singly signed
    else certs.set(p.sessionId, record);
    runs.push(p.sessionId);
    clock.advance(1);
  }
  settlement = openSettlement();
  // Paid play is closed: no admission, runtime, indexer, approvals or witness anchor in this surface.
  api = createAssembledApi({ settlement }, { allowedOrigins: [ORIGIN] });
});

test.after(async () => {
  await api?.close();
  try { settlement?.close(); } catch {}
  try { witness.close?.(); } catch {}
  rmSync(dir, { recursive: true, force: true });
});

test('finding 1 reproduced on the composition: POST relay was refused by the GET-only public journal', async () => {
  // Unprovisioned production composition: no settlement worker. Before the fix this answered 405
  // METHOD_NOT_ALLOWED because the read-only check ran first; now the route is reached and reports UNAVAILABLE.
  const app = await createApplication({}, { publicRoot: dir });
  try {
    refused(await post(app.api, relayPath(runs[0])), 503, 'UNAVAILABLE');
    refused(await post(app.api, '/v1/settlement/runs'), 405, 'METHOD_NOT_ALLOWED');
  } finally { await app.close(); }
});

test('relay: a valid doubly signed score is relayed while paid play / purchases are closed', async () => {
  const health = await get(api, '/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.paidReady, false, 'purchase readiness is closed in this surface');
  assert.ok(health.data.paidReasons.length > 0);
  const out = await post(api, relayPath(runs[0]));
  assert.equal(out.status, 200, out.body);
  assert.equal(out.data.status, 'queued');
  assert.match(out.data.calldata, /^0x[0-9a-f]+$/);
  assert.equal(out.headers['cache-control'], 'no-store');
  // An approved browser origin may relay too, and gets CORS for reading the reply.
  const browser = await post(api, relayPath(runs[1]), { headers: { origin: ORIGIN } });
  assert.equal(browser.status, 200, browser.body);
  assert.equal(browser.headers['access-control-allow-origin'], ORIGIN);
  const status = await get(api, '/v1/settlement/runs/' + runs[0]);
  assert.equal(status.data.calldata, out.data.calldata);
  // The policy the composition gives Settlement depends on canonical state and its own approvals only.
  const input = { chainId: 1, ledger: LEDGER, sessionId: runs[0] };
  assert.equal(await policy.eligibility.check(input), true);
  canonical = false;
  assert.equal(await policy.eligibility.check(input), false);
  assert.equal(await policy.approveBroadcast(input), false);
  await assert.rejects(policy.signer.signDigest('0x' + '11'.repeat(32)), { code: 'UNAVAILABLE' });
  canonical = true;
  approvals.broadcast = false;
  await assert.rejects(policy.signer.signDigest('0x' + '11'.repeat(32)), { code: 'RELAY_NOT_APPROVED' });
  approvals.broadcast = true;
  assert.match(await policy.signer.signDigest('0x' + '11'.repeat(32)), /^0x[0-9a-f]{130}$/);
});

test('relay: refused cases (wrong method, unsigned, singly signed, body, oversized, query, origin)', async () => {
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    refused(await api.handle({ method, path: relayPath(runs[0]), headers: {}, body: '', clientId: 'm' }).then(parse), 405, 'METHOD_NOT_ALLOWED');
  }
  refused(await post(api, '/v1/settlement/runs/' + runs[0]), 405, 'METHOD_NOT_ALLOWED');
  refused(await post(api, '/v1/settlement/weeks/' + EPOCH), 405, 'METHOD_NOT_ALLOWED');
  refused(await post(api, relayPath(runs[2])), 503, 'ATTESTATION_UNAVAILABLE');
  refused(await post(api, relayPath(runs[3])), 503, 'ATTESTATION_UNAVAILABLE');
  assert.equal(settlement.status(runs[2])?.calldata, undefined);
  assert.equal(settlement.status(runs[3])?.calldata, undefined);
  refused(await post(api, relayPath(runs[0]), { body: '{}' }), 400, 'INVALID_ARGUMENT');
  refused(await post(api, relayPath(runs[0]), { body: Buffer.alloc(4096, 0x61) }), 413, 'PAYLOAD_TOO_LARGE');
  refused(await post(api, relayPath(runs[0]) + '?force=1'), 400, 'INVALID_ARGUMENT');
  refused(await post(api, relayPath(runs[0]), { headers: { origin: 'https://evil.example' } }), 403, 'ORIGIN_DENIED');
  refused(await post(api, relayPath(runs[0]), { headers: { origin: ORIGIN, 'sec-fetch-site': 'cross-site' } }), 403, 'ORIGIN_DENIED');
  assert.ok(RELAY_ROUTE.test(relayPath(runs[0])) && !RELAY_ROUTE.test(relayPath('0x' + 'AB'.repeat(32))), 'only canonical lowercase IDs');
  refused(await post(api, relayPath('0x' + 'AB'.repeat(32))), 405, 'METHOD_NOT_ALLOWED');
  refused(await post(api, '/v1/settlement/runs/0xABC/relay'), 405, 'METHOD_NOT_ALLOWED');
});

test('relay: repeated requests reuse the stored record; concurrent duplicates and floods are refused', async () => {
  const before = { ...reads };
  const first = await post(api, relayPath(runs[0]));
  const again = await post(api, relayPath(runs[0]));
  assert.equal(again.status, 200);
  assert.equal(again.body, first.body, 'repeat returns the same stored relay');
  assert.deepEqual(reads, before, 'repeat does not revalidate or reach the attestation publishers');
  // Two concurrent validations of one fresh run: the second is refused while the first runs.
  const [a, b] = await Promise.all([post(api, relayPath(runs[2]), { clientId: 'x' }), post(api, relayPath(runs[2]), { clientId: 'y' })]);
  assert.deepEqual([a.status, b.status].sort(), [429, 503]);
  assert.equal([a, b].find(r => r.status === 429).data.error.code, 'VALIDATION_IN_PROGRESS');
  // The API quota lease applies to the relay route: a fixed clock and 3/s operation budget refuses the 4th.
  const limited = createAssembledApi({ settlement }, { allowedOrigins: [ORIGIN], monotonicClock: () => 0, limits: { operationPerSecond: 3 } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await post(limited, relayPath(runs[0]))).status, 200);
    refused(await post(limited, relayPath(runs[0])), 429, 'RATE_LIMITED');
  } finally { await limited.close(); }
});

test('relay over the real HTTP server: no body accepted, oversized refused before buffering', async () => {
  const server = createApiServer({ api });
  const { port } = await server.listen({ host: '127.0.0.1', port: 0 });
  const url = 'http://127.0.0.1:' + port + relayPath(runs[1]);
  try {
    const ok = await fetch(url, { method: 'POST' });
    assert.equal(ok.status, 200);
    assert.match((await ok.json()).calldata, /^0x/);
    const big = await fetch(url, { method: 'POST', body: 'x'.repeat(5000) });
    assert.equal(big.status, 413);
    const wrong = await fetch(url, { method: 'GET' });
    assert.equal(wrong.status, 405);
  } finally {
    // Close only the listener and sockets; the shared API stays open for later tests.
    await new Promise(resolve => { server.server.closeAllConnections?.(); server.server.close(resolve); });
  }
});

test('restart: relayed calldata survives a worker restart without the publishers', async () => {
  const before = (await get(api, '/v1/settlement/runs/' + runs[0])).data;
  await api.close();
  settlement.close();
  publicationsOnline = false;
  settlement = openSettlement();
  api = createAssembledApi({ settlement }, { allowedOrigins: [ORIGIN] });
  const after = await post(api, relayPath(runs[0]));
  assert.equal(after.status, 200, after.body);
  assert.equal(after.data.calldata, before.calldata);
  assert.equal((await get(api, '/v1/settlement/runs/' + runs[0])).data.status, before.status);
  // A run that was never validated cannot be relayed while the publishers are offline.
  refused(await post(api, relayPath(runs[2])), 503, 'AUTHORITY_UNAVAILABLE');
  publicationsOnline = true;
});

test('CR-ASSEMBLY: live canonical retention guard and all recovery sinks are wired (regression)', async () => {
  let accepting = false, ready = true, indexer;
  const guard = createCanonicalGuard({ indexer: () => indexer, accepting: () => accepting });
  assert.equal(guard(), false, 'no indexer, not started');
  indexer = { canonicalStatus: () => ({ ready }), attachRecoverySinks(sinks) { this.sinks = sinks; } };
  assert.equal(guard(), false, 'not accepting before start');
  accepting = true;
  assert.equal(guard(), true);
  ready = false;
  assert.equal(guard(), false, 'pending recovery closes the guard live');
  indexer.canonicalStatus = () => { throw new Error('db closed'); };
  assert.equal(guard(), false, 'a failing coordinator view is not ready');
  indexer.canonicalStatus = () => ({ ready });

  // The guard is honoured by the real SessionStore across a restart of its database.
  const storePath = join(dir, 'store.sqlite');
  const open = () => createRuntimeClock({ initialUnixMs: Date.now() }).openStore(storePath, {
    purchaseContract: LEDGER, authorize: () => false, canonicalGuard: guard });
  for (let restart = 0; restart < 2; restart++) {
    const store = open();
    try {
      ready = false;
      assert.throws(() => store.listArchiveCandidates(String(EPOCH)), { code: 'RETENTION_HOLD' });
      ready = true;
      assert.deepEqual(store.listArchiveCandidates(String(EPOCH)), []);
      accepting = false;
      assert.throws(() => store.listArchiveCandidates(String(EPOCH)), { code: 'RETENTION_HOLD' });
      accepting = true;
    } finally { store.close(); }
  }

  // All four sinks must expose revoke and complete; a missing one is an assembly fault.
  const store = open();
  try {
    const sink = createProofs().indexerSink(store);
    const stub = name => ({ name, reconcileCanonicalRecovery() {}, completeCanonicalRecovery() {} });
    attachRecovery(indexer, { store: sink, admission: stub('admission'), projections: stub('projections'), settlement });
    assert.deepEqual(Object.keys(indexer.sinks).sort(), [...RECOVERY_SINKS].sort());
    assert.equal(indexer.sinks.settlement, settlement);
    assert.throws(() => attachRecovery(indexer, { store: sink, admission: stub('a'), projections: stub('p') }), /settlement/);
    assert.throws(() => attachRecovery(indexer, { store, admission: stub('a'), projections: stub('p'), settlement: { reconcileCanonicalRecovery() {} } }), /settlement/);
  } finally { store.close(); }

  // The composition uses exactly these: store constructed with the live guard, sinks through attachRecovery.
  const source = readFileSync(new URL('../application.mjs', import.meta.url), 'utf8');
  assert.match(source, /const canonicalReady = createCanonicalGuard\(\{ indexer: \(\) => indexer, accepting: \(\) => accepting \}\);/);
  assert.match(source, /openStore\(db\('store'\), \{[^}]*canonicalGuard: canonicalReady/);
  assert.match(source, /attachRecovery\(indexer, \{ store: proofs\.indexerSink\(store\), admission, projections, settlement \}\);/);
  assert.doesNotMatch(source, /eligibility: \{ async check\(input\) \{\s*try \{ await assertReady\(\)/, 'relay eligibility no longer waits for paid readiness');
});
