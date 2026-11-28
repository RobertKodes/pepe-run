// Attacks through the real API composition (services/api/test/fixture.mjs wires real AdmissionService, PaidRuntime,
// ChainIndexer+FakeChain and LiveWitness). Closed-gate bypass, authentication, WS ACK, reconnect, crash fencing, seed secrecy.
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { fixture, browser, key } from '../../../services/api/test/fixture.mjs';
import { createApi } from '../../../services/api/index.mjs';
import { createPeerClient, createRuntimeEvidenceClient } from '../../../services/verifier/transport.mjs';
import { createApplication } from '../../../services/main/application.mjs';

const err = (out, status, code) => { assert.equal(out.status, status, out.body); assert.equal(out.data.error.code, code, out.body); };
const ws = (f, b) => f.api.upgrade({ path: '/v1/ws', headers: b.headers({ 'sec-websocket-protocol': 'peperun.v1' }), clientId: b.clientId });
const msg = (f, c, op, body, id = op) => f.api.message(c, JSON.stringify({ id, op, body }));

test('closed gate: unprovisioned production composition serves free play only, every paid route refused', async () => {
  const app = await createApplication({}, { publicRoot: new URL('../../../web/', import.meta.url).pathname });
  assert.ok(app.missing.length > 0, 'missing paid prerequisites are reported');
  const b = browser(app.api);
  const ready = await b.call('/v1/ready', undefined, { headers: {} });
  assert.equal(ready.data.paid.enabled, false);
  for (const h of [{ 'x-paid-enabled': 'true' }, { 'x-admin': '1' }, { authorization: 'Bearer admin' }]) {
    const r = await b.call('/v1/admission/quote', { action: 1, sku: 0 }, { headers: b.headers(h) });
    assert.notEqual(r.status, 200, 'quote refused with header ' + JSON.stringify(h));
  }
  for (const op of ['start', 'input', 'finish', 'reconnect']) assert.notEqual((await b.call('/v1/runs/' + op, { sessionId: '0x' + '0'.repeat(63) + '1' })).status, 200);
  for (const p of ['/v1/admin/withdraw', '/v1/admin/winner', '/v1/settlement/force', '/v1/approvals/set', '/v1/scores/set']) {
    const r = await b.call(p, { epoch: '1', winner: b.identity.wallet }); assert.ok([401, 403, 404, 405, 503].includes(r.status), p + ' -> ' + r.status);
  }
  await app.close?.();
});

test('closed gate: revoking any single approval or eligibility closes quote and runs; flags in body/header do not reopen', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login();
  for (const k of ['security', 'infrastructure', 'legal', 'rights', 'services']) {
    f.state.checks = Object.fromEntries(['security', 'infrastructure', 'legal', 'rights', 'services'].map(x => [x, x !== k]));
    err(await b.call('/v1/admission/quote', { action: 1, sku: 0 }, { headers: b.headers({ 'x-paid-enabled': 'true' }) }), 503, 'PAID_DISABLED');
  }
  f.state.checks = null; f.state.eligible = false;
  assert.notEqual((await b.call('/v1/admission/quote', { action: 1, sku: 0 })).status, 200);
  f.state.eligible = true;
  err(await b.call('/v1/admission/quote', { action: 1, sku: 0, approved: true }), 400, 'INVALID_ARGUMENT');
  // stale approval report (expiresAtMs in the past) closes the gate
  const check = f.apiOptions.readiness.check; f.apiOptions.readiness.check = () => ({ ...check(), expiresAtMs: f.clock() - 1 });
  assert.notEqual((await b.call('/v1/admission/quote', { action: 1, sku: 0 })).status, 200);
  f.apiOptions.readiness.check = check;
});

test('authentication: no cookie, wrong CSRF, wrong wallet header, bearer header and cross-wallet tokens are refused', async t => {
  const f = await fixture(t), alice = browser(f.api), mallory = browser(f.api, key(), 'mallory');
  await alice.login(); await mallory.login(); const id = await f.buy(alice), o = await f.start(alice, id);
  const noCookie = alice.headers(); delete noCookie.cookie;
  err(await alice.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token }, { headers: noCookie }), 401, 'UNAUTHENTICATED');
  assert.notEqual((await alice.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token }, { headers: alice.headers({ 'x-csrf-token': 'forged' }) })).status, 200);
  assert.notEqual((await alice.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token }, { headers: alice.headers({ 'x-wallet-address': mallory.identity.wallet }) })).status, 200);
  err(await alice.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token }, { headers: alice.headers({ authorization: 'Bearer x' }) }), 401, 'UNAUTHENTICATED');
  for (const [op, body] of [['snapshot', { sessionId: o.sessionId, token: o.token }], ['finish', { sessionId: o.sessionId, token: o.token }], ['reconnect', { sessionId: o.sessionId }],
    ['input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] }]]) err(await mallory.call('/v1/runs/' + op, body), 401, 'UNAUTHENTICATED');
  // Public caller cannot hit peer evidence routes; a peer with the wrong role cannot reveal runtime evidence.
  err(await alice.call('/v1/verifier/sessions/' + o.sessionId + '/evidence'), 401, 'UNAUTHENTICATED');
  const fetchImpl = async (url, init) => { const r = await f.api.handle({ method: init.method, path: new URL(url).pathname, headers: init.headers, body: init.body ?? '', clientId: 'peer' }); return new Response(r.body, { status: r.status, headers: r.headers }); };
  const reader = createPeerClient({ baseUrl: 'https://api.test', selfId: 'reader', peerId: 'api', secret: f.secrets.reader, fetchImpl, clock: f.clock });
  await assert.rejects(createRuntimeEvidenceClient(reader).reveal(o.sessionId), e => /UNAUTH|PEER/.test(e.code));
  const forged = createPeerClient({ baseUrl: 'https://api.test', selfId: 'verifier', peerId: 'api', secret: '0x' + randomBytes(32).toString('hex'), fetchImpl, clock: f.clock });
  await assert.rejects(createRuntimeEvidenceClient(forged).reveal(o.sessionId), e => /UNAUTH|PEER/.test(e.code));
});

test('seed secrecy: no API response before or during the run contains the seed opening; live reveal to verifier refused', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login();
  const bodies = []; const call = b.call; b.call = async (...a) => { const r = await call(...a); bodies.push(r.body); return r; };
  const id = await f.buy(b), o = await f.start(b, id);
  const fetchImpl = async (url, init) => { const r = await f.api.handle({ method: init.method, path: new URL(url).pathname, headers: init.headers, body: init.body ?? '', clientId: 'peer' }); return new Response(r.body, { status: r.status, headers: r.headers }); };
  const verifier = createRuntimeEvidenceClient(createPeerClient({ baseUrl: 'https://api.test', selfId: 'verifier', peerId: 'api', secret: f.secrets.verifier, fetchImpl, clock: f.clock }));
  await assert.rejects(verifier.reveal(o.sessionId), { code: 'SESSION_NOT_LIVE' });
  await b.call('/v1/runs/input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] });
  await b.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token });
  f.c.advance(100); await f.runtime.tickAll();
  await b.call('/v1/runs/finish', { sessionId: o.sessionId, token: o.token });
  await b.call('/v1/runs/result', { sessionId: o.sessionId });
  const ev = await verifier.reveal(o.sessionId); const secret = ev.seedEvidence.seedSecret; assert.match(secret, /^0x[0-9a-f]{64}$/);
  for (const body of bodies) { assert.ok(!body.includes(secret.slice(2)), 'opening leaked to browser'); assert.ok(!/seedSecret|ciphertext|seedKeyRef/.test(body)); }
});

test('WS ACK: no ACK until witness append and durable commit; witness failure yields no ACK and no commit', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  const c = ws(f, b); assert.equal((await msg(f, c, 'auth', { wallet: b.identity.wallet, csrfToken: b.csrfToken })).ok, true);
  assert.equal((await msg(f, c, 'attach', { sessionId: o.sessionId, token: o.token })).ok, true);
  f.state.witnessFailure = true;
  const r = await msg(f, c, 'input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] });
  assert.equal(r.ok, false); assert.equal(f.store.getSession(o.sessionId).last_seq, 0);
  f.state.witnessFailure = false; await f.runtime.probeWitness();
  const ok = await msg(f, c, 'input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] });
  assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(f.witness.record(o.sessionId).cursor.seq, 1);
  const dup = await msg(f, c, 'input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] });
  assert.equal(dup.ok, true); assert.equal(f.store.getSession(o.sessionId).last_seq, 1, 'retry is idempotent');
  const fork = await msg(f, c, 'input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'duck_start' }] });
  assert.equal(fork.ok, false, 'conflicting retry of an acknowledged seq is refused');
  await f.api.closeConnection(c);
});

test('reconnect + crash fencing: second transport refused, old generation fenced, one reconnect only', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  const c1 = ws(f, b); await msg(f, c1, 'auth', { wallet: b.identity.wallet, csrfToken: b.csrfToken }); await msg(f, c1, 'attach', { sessionId: o.sessionId, token: o.token });
  const c2 = ws(f, b); await msg(f, c2, 'auth', { wallet: b.identity.wallet, csrfToken: b.csrfToken });
  assert.equal((await msg(f, c2, 'attach', { sessionId: o.sessionId, token: o.token })).error.code, 'TRANSPORT_IN_USE');
  await f.api.closeConnection(c1);
  const re = await b.call('/v1/runs/reconnect', { sessionId: o.sessionId }); assert.equal(re.status, 200, re.body);
  assert.ok(re.data.generation > o.generation);
  err(await b.call('/v1/runs/input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] }), 409, 'STALE_GENERATION');
  // Crash fencing at the durable store: a resurrected writer holding the old generation cannot stage or commit.
  assert.throws(() => f.store.stageInputs(o.sessionId, o.generation, [{ seq: 1, tick: 1, action: 'jump_start' }]), e => ['STALE_GENERATION', 'NOT_ACTIVE', 'LEASE_EXPIRED'].includes(e.code));
  await b.call('/v1/runs/disconnect', { sessionId: o.sessionId, token: re.data.token });
  assert.notEqual((await b.call('/v1/runs/reconnect', { sessionId: o.sessionId })).status, 200, 'second reconnect refused');
  await f.api.closeConnection(c2);
});

test('envelope: oversize HTTP body and WS frame are refused before parsing', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login();
  const big = await f.api.handle({ method: 'POST', path: '/v1/runs/input', headers: b.headers(), body: JSON.stringify({ pad: 'x'.repeat(70_000) }), clientId: b.clientId });
  assert.ok([400, 413].includes(big.status), 'status ' + big.status);
  const c = ws(f, b); assert.equal((await f.api.message(c, 'x'.repeat(4096))).error.code, 'PAYLOAD_TOO_LARGE'); await f.api.closeConnection(c);
});
