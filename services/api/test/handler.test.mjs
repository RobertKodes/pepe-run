import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../index.mjs';
import { fixture, browser, ORIGIN, proof, key, unwrap } from './fixture.mjs';
import { createPeerClient, createRuntimeEvidenceClient, createWitnessClient, createWitnessRecordClient } from '../../verifier/transport.mjs';
import { createChainEvidence } from '../../verifier/chain.mjs';
import { ProviderQuorum } from '../../indexer/rpc.mjs';
import { verifyTerminal } from '../../verifier/replay.mjs';
import { advanceInputChain, initialInputCursor, RULES_HASH, keccakText } from '../../../backend/protocol/index.mjs';
import { sendBounded } from '../server.mjs';

const assertError = (out, status, code) => { assert.equal(out.status, status, out.body); assert.equal(out.data.error.code, code, out.body); };
function ws(f, b) { return f.api.upgrade({ path: '/v1/ws', headers: b.headers({ 'sec-websocket-protocol': 'peperun.v1' }), clientId: b.clientId }); }
const msg = (f, c, op, body, id = op) => f.api.message(c, JSON.stringify({ id, op, body }));
async function wsAuth(f, b, c) { const r = await msg(f, c, 'auth', { wallet: b.identity.wallet, csrfToken: b.csrfToken }); assert.equal(r.ok, true, JSON.stringify(r)); }

test('unprovisioned free play, immutable economics and structured readiness remain available', async () => {
  const api = createApi();
  const b = browser(api);
  const ready = await b.call('/v1/ready', undefined, { headers: {} });
  assert.equal(ready.status, 200); assert.equal(ready.data.freePlay.enabled, true); assert.equal(ready.data.paid.enabled, false);
  assert.ok(ready.data.paid.reasons.some(r => r.code === 'APPROVALS_UNAVAILABLE'));
  const free = await b.call('/v1/free-play', undefined, { headers: {} });
  assert.deepEqual(free.data.pricesIMD, { game: '1', skin: '5', royal: '10' });
  assert.deepEqual(free.data.splitBps, { jackpot: 5000, sink: 2500, developer: 2500 });
  assert.match(free.data.sinkDisclosure, /totalSupply remains unchanged/);
  const inv = await b.call('/v1/read/inventory', { wallet: b.identity.wallet }, { headers: { 'content-type': 'application/json' } });
  assert.equal(inv.data.status, 'unavailable'); assert.equal(inv.data.data, null);
  await api.close();
});

test('real SIWE login is wallet-bound, single-use, CSRF-bound, expiring and revocable', async t => {
  const f = await fixture(t), b = browser(f.api);
  const c = await b.challenge();
  assert.match(c.message, /Chain ID: 1/); assert.match(c.message, /peperun.imd.site wants/);
  const loginBody = { wallet: b.identity.wallet, chainId: 1, challengeId: c.id, nonce: c.nonce, signature: await proof(c.message, b.identity) };
  assertError(await b.call('/v1/auth/login', loginBody, { headers: b.headers({ 'x-csrf-token': 'x'.repeat(43) }) }), 403, 'CSRF_INVALID');
  assertError(await b.call('/v1/auth/login', { ...loginBody, signature: await proof(c.message, key()) }), 401, 'WALLET_SIGNATURE_MISMATCH');
  const good = await b.call('/v1/auth/login', loginBody); assert.equal(good.status, 200, good.body);
  assert.ok(!('token' in good.data)); assert.match(good.headers['set-cookie'][0], /Secure; HttpOnly; SameSite=Strict/);
  assertError(await b.call('/v1/auth/login', loginBody), 401, 'UNAUTHENTICATED');
  assert.equal((await b.call('/v1/auth/session')).data.wallet, b.identity.wallet);
  assertError(await b.call('/v1/auth/session', undefined, { headers: b.headers({ 'x-wallet-address': key().wallet }) }), 403, 'WALLET_MISMATCH');
  const stolen = b.headers();
  assert.equal((await b.call('/v1/auth/logout', {})).status, 200);
  assertError(await b.call('/v1/auth/session', undefined, { headers: stolen }), 401, 'UNAUTHENTICATED');
  await b.login(); f.c.advance(900000);
  assertError(await b.call('/v1/auth/session'), 401, 'EXPIRED');
});

test('origin, login CSRF, IP binding and URL credential attacks fail before signature recovery', async t => {
  const f = await fixture(t), b = browser(f.api), c = await b.challenge();
  let calls = 0; const original = f.admission.createSession.bind(f.admission);
  f.admission.createSession = v => { calls++; return original(v); };
  const p = { wallet: b.identity.wallet, chainId: 1, challengeId: c.id, nonce: c.nonce, signature: await proof(c.message, b.identity) };
  for (const origin of ['https://evil.example', ORIGIN + '.evil.example', 'null', 'http://peperun.imd.site', ORIGIN + '/']) {
    assertError(await b.call('/v1/auth/login', p, { clientId: origin, headers: b.headers({ origin }) }), 403, 'ORIGIN_DENIED');
  }
  const noOrigin = b.headers(); delete noOrigin.origin;
  assertError(await b.call('/v1/auth/login', p, { headers: noOrigin }), 403, 'ORIGIN_DENIED');
  assertError(await b.call('/v1/auth/login', p, { headers: b.headers({ 'sec-fetch-site': 'cross-site' }) }), 403, 'ORIGIN_DENIED');
  assertError(await b.call('/v1/auth/login', p, { clientId: 'other-client' }), 401, 'UNAUTHENTICATED');
  const noCookie = b.headers(); delete noCookie.cookie;
  assertError(await b.call('/v1/auth/login', p, { headers: noCookie }), 401, 'UNAUTHENTICATED');
  assertError(await b.call('/v1/auth/login?token=do-not-log-me', p), 400, 'INVALID_PATH');
  assert.equal(calls, 0);
  assert.ok(!JSON.stringify(f.state.events).includes('do-not-log-me'));
});

test('schema and byte limits reject duplicate keys, bad UTF8, bad JSON, wrong chain and excess events before work', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login();
  const id = await f.buy(b), o = await f.start(b, id); let calls = 0;
  const original = f.runtime.input.bind(f.runtime); f.runtime.input = (...v) => { calls++; return original(...v); };
  const input = { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, action: 'jump_start', clientTick: 0 }] };
  for (const body of ['{', '{"events":[],"events":[]}', '{"__proto__":{}}', ' '.repeat(2049), Buffer.from([0xff])]) {
    const out = await b.call('/v1/runs/input', {}, { body }); assert.ok([400, 413].includes(out.status), out.body);
  }
  assertError(await b.call('/v1/runs/input', { ...input, events: Array.from({ length: 17 }, (_, i) => ({ seq: i + 1, clientTick: i, action: 'jump_start' })) }), 400, 'INVALID_ARGUMENT');
  assertError(await b.call('/v1/runs/input', { ...input, admin: true }), 400, 'INVALID_ARGUMENT');
  assertError(await b.call('/v1/runs/input', { ...input, events: [{ seq: 1, action: 'set_score', clientTick: 0 }] }), 400, 'INVALID_ARGUMENT');
  assertError(await b.call('/v1/runs/input', input, { headers: b.headers({ 'content-type': 'text/plain' }) }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  assertError(await b.call('/v1/auth/challenge', { wallet: b.identity.wallet, chainId: 11155111, action: 1, sku: 0 }), 400, 'INVALID_ARGUMENT');
  assert.equal(calls, 0);
});

test('global, client, auth-specific and concurrent limits run before signature recovery', async t => {
  const f = await fixture(t, { limits: { authClientPerMinute: 2 } }), b = browser(f.api);
  const c = await b.challenge(); let calls = 0; const original = f.admission.createSession.bind(f.admission);
  f.admission.createSession = p => { calls++; return original(p); };
  const p = { wallet: b.identity.wallet, chainId: 1, challengeId: c.id, nonce: c.nonce, signature: await proof(c.message, b.identity) };
  assertError(await b.call('/v1/auth/login', { ...p, signature: 'bad' }), 400, 'INVALID_ARGUMENT');
  assertError(await b.call('/v1/auth/login', p), 429, 'RATE_LIMITED'); assert.equal(calls, 0);
  const global = createApi({ limits: { globalPerSecond: 2 } });
  for (let i = 0; i < 3; i++) {
    const out = unwrap(await global.handle({ method: 'GET', path: '/v1/free-play', clientId: 'unique-' + i }));
    assert.equal(out.status, i === 2 ? 429 : 200);
  }
  const client = createApi({ limits: { clientPerSecond: 1 } }); const bb = browser(client);
  assert.equal((await bb.call('/v1/free-play', undefined, { headers: {} })).status, 200);
  assertError(await bb.call('/v1/ready', undefined, { headers: {} }), 429, 'RATE_LIMITED');
  let release; const wait = new Promise(resolve => { release = resolve; });
  const capacity = createApi({ allowedOrigins: [ORIGIN], limits: { maxInFlight: 1 }, admission: { requestChallenge: () => wait } });
  const first = browser(capacity).call('/v1/auth/challenge', { wallet: b.identity.wallet, chainId: 1, action: 1, sku: 0 });
  assertError(await browser(capacity, key(), 'other').call('/v1/free-play', undefined, { headers: {} }), 429, 'CAPACITY');
  release(null); await first;
  await global.close(); await client.close(); await capacity.close();
});

test('paid-gate revocation cannot be bypassed through HTTP, WS, headers or asserted request flags', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  const c = ws(f, b); await wsAuth(f, b, c); f.state.approved = false;
  for (const [op, body] of [['start', { entryId: id, requestId: 'request-' + id }], ['input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] }],
    ['snapshot', { sessionId: o.sessionId, token: o.token }], ['refresh', { sessionId: o.sessionId }], ['finish', { sessionId: o.sessionId, token: o.token }], ['reconnect', { sessionId: o.sessionId }]]) {
    assertError(await b.call('/v1/runs/' + op, body, { headers: b.headers({ 'x-paid-enabled': 'true' }) }), 503, 'PAID_DISABLED');
    const response = await msg(f, c, op, body); assert.equal(response.error.code, 'PAID_DISABLED');
  }
  assertError(await b.call('/v1/admission/quote', { action: 1, sku: 0 }), 503, 'PAID_DISABLED');
  assert.equal((await b.call('/v1/runs/result', { sessionId: o.sessionId })).status, 200);
  assert.equal((await b.call('/v1/free-play')).status, 200);
  assertError(await b.call('/v1/admission/quote', { action: 1, sku: 0, approved: true }), 400, 'INVALID_ARGUMENT');
  f.state.approved = true; f.state.eligible = false;
  assertError(await b.call('/v1/runs/refresh', { sessionId: o.sessionId }), 503, 'PAID_DISABLED');
  await f.api.closeConnection(c);
});

test('wrong wallet cannot read or control another paid run even with its runtime bearer', async t => {
  const f = await fixture(t), alice = browser(f.api), bob = browser(f.api, key(), 'bob');
  await alice.login(); await bob.login(); const id = await f.buy(alice), o = await f.start(alice, id);
  for (const [op, body] of [['snapshot', { sessionId: o.sessionId, token: o.token }], ['result', { sessionId: o.sessionId }], ['reconnect', { sessionId: o.sessionId }],
    ['input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, action: 'jump_start', clientTick: 0 }] }]]) {
    assertError(await bob.call('/v1/runs/' + op, body), 401, 'UNAUTHENTICATED');
  }
  const missingCookie = alice.headers(); delete missingCookie.cookie;
  assertError(await alice.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token }, { headers: missingCookie }), 401, 'UNAUTHENTICATED');
});

test('real witness and local durable commit precede ACK; witness failure never acknowledges inputs', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  let unblock, arrived; const arrival = new Promise(r => { arrived = r; }); const block = new Promise(r => { unblock = r; });
  const append = f.witness.append.bind(f.witness);
  f.witness.append = async v => { arrived(); await block; return append(v); };
  let answered = false;
  const pending = b.call('/v1/runs/input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, action: 'jump_start', clientTick: 0 }] }).then(out => { answered = true; return out; });
  await arrival; assert.equal(answered, false); assert.equal(f.store.getSession(o.sessionId).last_seq, 0);
  unblock(); const ack = await pending; assert.equal(ack.status, 200, ack.body); assert.deepEqual(ack.data, [{ seq: 1, tick: 1 }]);
  assert.equal(f.witness.record(o.sessionId).cursor.seq, 1); assert.equal(f.store.getSession(o.sessionId).last_seq, 1);
  f.state.witnessFailure = true;
  const failed = await b.call('/v1/runs/input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 2, action: 'jump_end', clientTick: 0 }] });
  assert.equal(failed.status, 500); assert.equal(failed.data.error.code, 'INTERNAL'); assert.ok(!failed.body.includes('private-custody-details'));
  assert.equal(f.store.getSession(o.sessionId).last_seq, 1);
  f.state.witnessFailure = false; await f.runtime.probeWitness();
  const retried = await b.call('/v1/runs/input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 2, action: 'jump_end', clientTick: 0 }] });
  assert.equal(retried.status, 200, retried.body); assert.equal(f.store.getSession(o.sessionId).last_seq, 2);
  assert.ok(!JSON.stringify(f.state.events).includes(o.token));
});

test('WS close cleans binding, disconnects once, reconnect rotates generation and refresh rotates bearer', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  const c = ws(f, b); await wsAuth(f, b, c);
  assert.equal((await msg(f, c, 'attach', { sessionId: o.sessionId, token: o.token })).ok, true);
  assert.equal(f.api.stats().transports, 1);
  const second = ws(f, b); await wsAuth(f, b, second);
  assert.equal((await msg(f, second, 'attach', { sessionId: o.sessionId, token: o.token })).error.code, 'TRANSPORT_IN_USE');
  await f.api.closeConnection(c); assert.equal(f.api.stats().transports, 0);
  const reconnected = await b.call('/v1/runs/reconnect', { sessionId: o.sessionId }); assert.equal(reconnected.status, 200, reconnected.body);
  assert.ok(reconnected.data.generation > o.generation); assert.notEqual(reconnected.data.token, o.token);
  assertError(await b.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token }), 409, 'STALE_GENERATION');
  const refreshed = await b.call('/v1/runs/refresh', { sessionId: o.sessionId }); assert.equal(refreshed.status, 200, refreshed.body);
  assert.notEqual(refreshed.data.token, reconnected.data.token);
  await f.api.closeConnection(second);
  await b.call('/v1/runs/disconnect', { sessionId: o.sessionId, token: refreshed.data.token });
  const again = await b.call('/v1/runs/reconnect', { sessionId: o.sessionId }); assert.notEqual(again.status, 200, 'only one player reconnect');
});

test('SIWE renewal reauthenticates the same live WS without consuming a reconnect or reviving', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  const c = ws(f, b); await wsAuth(f, b, c);
  await msg(f, c, 'attach', { sessionId: o.sessionId, token: o.token });
  const oldHeaders = b.headers(), oldCsrf = b.csrfToken, generation = o.generation;
  f.c.advance(100); await f.runtime.tickAll();
  await b.login(); assert.equal(c.closed, false); assert.equal(c.authenticated, false);
  assertError(await b.call('/v1/auth/session', undefined, { headers: oldHeaders }), 401, 'UNAUTHENTICATED');
  assert.equal((await msg(f, c, 'auth', { wallet: b.identity.wallet, csrfToken: oldCsrf })).error.code, 'CSRF_INVALID');
  await wsAuth(f, b, c);
  const snap = await msg(f, c, 'snapshot', { sessionId: o.sessionId, token: o.token });
  assert.equal(snap.ok, true, JSON.stringify(snap)); assert.equal(snap.data.generation, generation);
  assert.equal(f.runtime.inspect(o.sessionId).disconnectedMs, null); assert.equal(f.store.getSession(o.sessionId).reconnect_used, false);
  await f.api.closeConnection(c);
});

test('monotonic session expiry survives a backwards wall clock', async t => {
  const f = await fixture(t, { limits: { sessionTtlMs: 1000 } }), b = browser(f.api); await b.login();
  f.c.mono += 1000; f.c.now -= 10000;
  assertError(await b.call('/v1/auth/session'), 401, 'EXPIRED');
});

test('failed or retrospective witness anchors cannot be bypassed by reconnect/refresh', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b);
  const open = f.witness.open.bind(f.witness); f.witness.open = () => { throw new Error('anchor unavailable'); };
  const refused = await b.call('/v1/runs/start', { entryId: id, requestId: 'request-' + id }); assertError(refused, 503, 'WITNESS_UNAVAILABLE');
  f.witness.open = open;
  for (let i = 0; i < 6; i++) { f.c.advance(100); await f.runtime.tickAll(); }
  const sid = '0x' + BigInt(id).toString(16).padStart(64, '0');
  const retry = await b.call('/v1/runs/reconnect', { sessionId: sid }); assertError(retry, 503, 'WITNESS_UNAVAILABLE');
  assert.ok(!retry.body.includes('token'));
});

test('peer HMAC routes use real runtime and verifier, with role isolation and no live seed disclosure', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { method: init.method, path: new URL(url).pathname, headers: init.headers, body: init.body ?? '', clientId: 'peer-test' };
    const r = await f.api.handle(captured); return new Response(r.body, { status: r.status, headers: r.headers });
  };
  const peer = who => createPeerClient({ baseUrl: 'https://api.test', selfId: who, peerId: 'api', secret: f.secrets[who], fetchImpl, clock: f.clock });
  const runtime = createRuntimeEvidenceClient(peer('verifier'));
  await assert.rejects(runtime.reveal(o.sessionId), { code: 'SESSION_NOT_LIVE' });
  assertError(unwrap(await f.api.handle(captured)), 401, 'UNAUTHENTICATED');
  await assert.rejects(createRuntimeEvidenceClient(peer('reader')).index({}), { code: 'PEER_UNAUTHENTICATED' });
  const publicRequest = await b.call('/v1/verifier/sessions/' + o.sessionId + '/evidence'); assertError(publicRequest, 401, 'UNAUTHENTICATED');
  assert.equal((await createWitnessClient(peer('runtime')).health()), true);
  await assert.rejects(createWitnessRecordClient(peer('reader')).record(o.sessionId), { code: 'WITNESS_UNSEALED' });
  const input = await b.call('/v1/runs/input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, action: 'jump_start', clientTick: 0 }] }); assert.equal(input.status, 200);
  f.c.advance(100); await f.runtime.tickAll();
  const finished = await b.call('/v1/runs/finish', { sessionId: o.sessionId, token: o.token }); assert.equal(finished.status, 200, finished.body);
  assert.equal(finished.data.state, 'finished'); assert.ok(!finished.body.includes('seedSecret'));
  const evidence = await runtime.reveal(o.sessionId); assert.ok(evidence.seedEvidence.seedSecret);
  const list = await runtime.index({ limit: 1 }); assert.equal(list[0].id, o.sessionId); assert.equal(list[0].sealed, true);
  const record = await createWitnessRecordClient(peer('reader')).record(o.sessionId); assert.equal(record.anchor.kind, 'open');
  const chain = createChainEvidence({ arcade: f.chain.arcade, quorum: new ProviderQuorum([f.chain.provider('one'), f.chain.provider('two')]) });
  const verified = await verifyTerminal({ sessionId: o.sessionId, runtime: evidence, witness: record, chain, config: { chainId: 1, ledger: f.chain.arcade } });
  assert.equal(verified.finalTick, 6);
});

test('authenticated witness append schema is bounded and preserves the actual hash chain', async t => {
  const f = await fixture(t);
  const p = createPeerClient({ baseUrl: 'https://api.test', selfId: 'runtime', peerId: 'api', secret: f.secrets.runtime, clock: f.clock,
    fetchImpl: async (url, init) => { const r = await f.api.handle({ method: init.method, path: new URL(url).pathname, headers: init.headers, body: init.body ?? '', clientId: 'runtime-peer' }); return new Response(r.body, { status: r.status, headers: r.headers }); } });
  const client = createWitnessClient(p), header = { chainId: 1, ledger: f.chain.arcade, sessionId: keccakText('test-witness-id'), rulesHash: RULES_HASH, seedCommitment: keccakText('test-commitment') };
  await client.open({ header }); let cursor = initialInputCursor(header);
  for (const [seq, action] of [[1, 'jump_start'], [2, 'jump_end']]) {
    const events = [{ seq, tick: seq, action }], next = advanceInputChain(cursor, events);
    const ack = await client.append({ header, previousRoot: cursor.root, previousSeq: cursor.seq, events, ...next });
    assert.equal(ack.seq, seq); cursor = next;
  }
  await assert.rejects(client.append({ header, anything: 'not-a-witness-request' }), { code: 'INVALID_ARGUMENT' });
});

test('WS auth, queue, capacity, huge messages and injected backpressure are bounded', async t => {
  const f = await fixture(t, { limits: { maxClientWebSockets: 1 } }), b = browser(f.api); await b.login();
  const c = ws(f, b);
  assert.throws(() => ws(f, b), { code: 'CAPACITY' });
  assert.equal((await msg(f, c, 'result', { sessionId: keccakText('x') })).error.code, 'UNAUTHENTICATED');
  assert.equal((await f.api.message(c, '{')).error.code, 'BAD_JSON');
  assert.equal((await f.api.message(c, 'x'.repeat(2049))).error.code, 'PAYLOAD_TOO_LARGE');
  await wsAuth(f, b, c);
  const id = await f.buy(b), o = await f.start(b, id); await msg(f, c, 'attach', { sessionId: o.sessionId, token: o.token });
  let unblock, arrived; const arrival = new Promise(r => { arrived = r; }), block = new Promise(r => { unblock = r; });
  const append = f.witness.append.bind(f.witness); f.witness.append = async x => { arrived(); await block; return append(x); };
  const body = { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] };
  const first = msg(f, c, 'input', body, 'first'); await arrival;
  const queued = Array.from({ length: 3 }, (_, i) => msg(f, c, 'snapshot', { sessionId: o.sessionId, token: o.token }, 'q' + i));
  const over = await msg(f, c, 'snapshot', { sessionId: o.sessionId, token: o.token }, 'over'); assert.equal(over.error.code, 'CAPACITY');
  unblock(); assert.equal((await first).ok, true); await Promise.all(queued);
  let closeCode;
  const fakeSocket = { readyState: 1, bufferedAmount: 32768, close: c => { closeCode = c; }, send: () => assert.fail('should not enqueue a write') };
  assert.equal(sendBounded(fakeSocket, { test: true }, 32768), false); assert.equal(closeCode, 1013);
  await f.api.closeConnection(c); assert.equal(f.api.stats().webSockets, 0); assert.equal(f.api.stats().inFlight, 0);
});

test('unknown adapter errors and accidental seed/custody returns are sanitized', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  f.runtime.snapshot = () => { throw Object.assign(new Error('seedSecret=private-value'), { code: 'custody-secret-value' }); };
  const err = await b.call('/v1/runs/snapshot', { sessionId: o.sessionId, token: o.token });
  assertError(err, 500, 'INTERNAL'); assert.ok(!err.body.includes('private-value'));
  f.runtime.result = () => ({ state: 'finished', secret: 'private-value' });
  const leak = await b.call('/v1/runs/result', { sessionId: o.sessionId }); assertError(leak, 500, 'INTERNAL');
  assert.ok(!JSON.stringify(f.state.events).includes('private-value'));
});
