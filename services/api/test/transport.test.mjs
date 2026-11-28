import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { WebSocket } from '../vendor/ws-8.23.1/wrapper.mjs';
import { createApi } from '../index.mjs';
import { createApiServer } from '../server.mjs';
import { fixture, browser, ORIGIN, proof } from './fixture.mjs';

function bounded(promise, ms = 3000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('test operation timed out')), ms); })]).finally(() => clearTimeout(timer));
}
async function listen(t, api) {
  const app = createApiServer({ api }); const address = await app.listen();
  t.after(() => app.close());
  return { app, url: 'http://127.0.0.1:' + address.port, wsUrl: 'ws://127.0.0.1:' + address.port, port: address.port };
}
function http(url, { method = 'GET', headers = {}, body, chunks } = {}) {
  return bounded(new Promise((resolve, reject) => {
    const req = request(url, { method, headers, agent: false }, res => {
      const parts = []; res.on('data', chunk => parts.push(chunk));
      res.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); resolve({ status: res.statusCode, headers: res.headers, body: text, data: text ? JSON.parse(text) : null }); });
    });
    req.on('error', reject);
    for (const part of chunks ?? []) req.write(part);
    req.end(body);
  }));
}
async function openWS(server, b, extra = {}) {
  const ws = new WebSocket(server.wsUrl + '/v1/ws', 'peperun.v1', { headers: b.headers(), perMessageDeflate: false, ...extra });
  await bounded(once(ws, 'open')); ws.on('error', () => {}); return ws;
}
function receive(ws) { return bounded(new Promise((resolve, reject) => { ws.once('message', data => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } }); })); }
async function command(ws, op, body, id = op) { const p = receive(ws); ws.send(JSON.stringify({ id, op, body })); return p; }
function closed(ws) { return bounded(new Promise(resolve => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })))); }
async function authenticate(ws, b) { const r = await command(ws, 'auth', { wallet: b.identity.wallet, csrfToken: b.csrfToken }); assert.equal(r.ok, true, JSON.stringify(r)); }

test('real HTTP serves free mode; enforces origin, content types, length, chunks and CORS', async t => {
  const api = createApi({ allowedOrigins: [ORIGIN] }); const s = await listen(t, api);
  const free = await http(s.url + '/v1/free-play'); assert.equal(free.status, 200); assert.equal(free.data.enabled, true);
  assert.equal(free.headers['cache-control'], 'no-store');
  assert.equal((await http(s.url + '/v1/ready')).data.paid.enabled, false);
  const body = JSON.stringify({ wallet: '0x' + randomBytes(20).toString('hex'), chainId: 1, action: 1, sku: 0 });
  assert.equal((await http(s.url + '/v1/auth/challenge', { method: 'POST', headers: { origin: 'https://evil.test', 'content-type': 'application/json' }, body })).status, 403);
  assert.equal((await http(s.url + '/v1/auth/challenge', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body })).status, 415);
  assert.equal((await http(s.url + '/v1/auth/challenge', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'content-length': '3000' }, body: 'x'.repeat(3000) })).status, 413);
  assert.equal((await http(s.url + '/v1/auth/challenge', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, chunks: ['x'.repeat(1024), 'x'.repeat(1024), 'x'] })).status, 413);
  const preflight = await http(s.url + '/v1/auth/challenge', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-csrf-token,x-wallet-address' } });
  assert.equal(preflight.status, 204); assert.equal(preflight.headers['access-control-allow-origin'], ORIGIN); assert.equal(preflight.headers['access-control-allow-credentials'], 'true');
  assert.equal((await http(s.url + '/v1/auth/challenge', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization' } })).status, 403);
  assert.equal((await http(s.url + '/v1/ready?token=never-echo-this')).status, 400);
});

test('real HTTP SIWE challenge/login/session/logout never exposes the admission bearer', async t => {
  const f = await fixture(t), s = await listen(t, f.api), b = browser(f.api);
  const h = { origin: ORIGIN, 'content-type': 'application/json' };
  const c = await http(s.url + '/v1/auth/challenge', { method: 'POST', headers: h, body: JSON.stringify({ wallet: b.identity.wallet, chainId: 1, action: 1, sku: 0 }) });
  assert.equal(c.status, 200);
  const login = await http(s.url + '/v1/auth/login', { method: 'POST', headers: { ...h, cookie: c.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': c.data.csrfToken },
    body: JSON.stringify({ wallet: b.identity.wallet, chainId: 1, challengeId: c.data.id, nonce: c.data.nonce, signature: await proof(c.data.message, b.identity) }) });
  assert.equal(login.status, 200, login.body); assert.ok(!('token' in login.data));
  const auth = { ...h, cookie: login.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': login.data.csrfToken, 'x-wallet-address': b.identity.wallet };
  assert.equal((await http(s.url + '/v1/auth/session', { method: 'POST', headers: auth, body: '{}' })).status, 200);
  assert.equal((await http(s.url + '/v1/auth/logout', { method: 'POST', headers: auth, body: '{}' })).status, 200);
  assert.equal((await http(s.url + '/v1/auth/session', { headers: auth })).status, 401);
});

test('real WS attaches, carries ordered ACKs/snapshots, cleans disconnect and reconnects', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  const s = await listen(t, f.api), ws = await openWS(s, b); await authenticate(ws, b);
  assert.equal(ws.protocol, 'peperun.v1'); assert.equal(ws.extensions, '');
  const attach = await command(ws, 'attach', { sessionId: o.sessionId, token: o.token }); assert.equal(attach.ok, true);
  const input = await command(ws, 'input', { sessionId: o.sessionId, token: o.token, events: [{ seq: 1, clientTick: 0, action: 'jump_start' }] });
  assert.deepEqual(input.data, [{ seq: 1, tick: 1 }]); assert.equal(f.store.getSession(o.sessionId).last_seq, 1);
  const snap = await command(ws, 'snapshot', { sessionId: o.sessionId, token: o.token }); assert.equal(snap.data.lastSeq, 1); assert.ok(!('seed' in snap.data));
  const closing = closed(ws); ws.close(1000); assert.equal((await closing).code, 1000);
  // The close callback awaits the runtime's serialized disconnect; wait on that actual completion.
  await f.api.close();
  assert.equal(f.runtime.inspect(o.sessionId).status, 'active');
  assert.equal(f.runtime.inspect(o.sessionId).disconnectedMs !== null, true);
  const replacement = createApi(f.apiOptions); t.after(() => replacement.close());
  const bb = browser(replacement, b.identity); await bb.login();
  const r = await bb.call('/v1/runs/reconnect', { sessionId: o.sessionId }); assert.equal(r.status, 200, r.body); assert.ok(r.data.generation > o.generation);
});

test('WS rejects origin attacks, URL tokens and unauthenticated messages', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const s = await listen(t, f.api);
  async function rejectUpgrade(path, headers, expected) {
    const ws = new WebSocket(s.wsUrl + path, 'peperun.v1', { headers });
    const status = await bounded(new Promise(resolve => { ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode); res.resume(); ws.terminate(); }); ws.on('error', () => {}); }));
    assert.equal(status, expected);
  }
  await rejectUpgrade('/v1/ws', b.headers({ origin: 'https://evil.test' }), 403);
  await rejectUpgrade('/v1/ws?token=should-never-work', b.headers(), 400);
  const noCookie = b.headers(); delete noCookie.cookie;
  await rejectUpgrade('/v1/ws', noCookie, 401);
  const ws = await openWS(s, b); const close = closed(ws);
  const r = await command(ws, 'result', { sessionId: '0x' + randomBytes(32).toString('hex') });
  assert.equal(r.error.code, 'UNAUTHENTICATED'); assert.equal((await close).code, 1008);
});

test('real WS remains live across same-wallet SIWE renewal and closes on logout', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const id = await f.buy(b), o = await f.start(b, id);
  const s = await listen(t, f.api), ws = await openWS(s, b); await authenticate(ws, b);
  await command(ws, 'attach', { sessionId: o.sessionId, token: o.token });
  await b.login(); await authenticate(ws, b);
  const snap = await command(ws, 'snapshot', { sessionId: o.sessionId, token: o.token });
  assert.equal(snap.ok, true); assert.equal(snap.data.generation, o.generation);
  const end = closed(ws); await b.call('/v1/auth/logout', {}); assert.equal((await end).code, 1008);
});

test('HTTP timeout keeps its concurrency slot until the actual pending adapter completes', async t => {
  let complete;
  const waiting = new Promise(resolve => { complete = resolve; });
  const api = createApi({ allowedOrigins: [ORIGIN], limits: { maxInFlight: 1, requestTimeoutMs: 50 },
    admission: { requestChallenge: () => waiting } });
  const s = await listen(t, api), b = browser(api);
  const response = await http(s.url + '/v1/auth/challenge', { method: 'POST', headers: b.headers(),
    body: JSON.stringify({ wallet: b.identity.wallet, chainId: 1, action: 1, sku: 0 }) });
  assert.equal(response.status, 503);
  assert.equal(api.stats().inFlight, 1);
  assert.equal((await http(s.url + '/v1/free-play')).status, 429);
  complete(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.stats().inFlight, 0);
});

test('RFC 6455 UTF8, fragmentation, ping/pong and oversized frames are handled by vendored ws', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const s = await listen(t, f.api);
  let ws = await openWS(s, b);
  const auth = JSON.stringify({ id: 'fragmented', op: 'auth', body: { wallet: b.identity.wallet, csrfToken: b.csrfToken } });
  const response = receive(ws); ws.send(auth.slice(0, 25), { fin: false }); ws.send(auth.slice(25), { fin: true }); assert.equal((await response).ok, true);
  const pong = bounded(once(ws, 'pong')); ws.ping('ping-data'); assert.equal((await pong)[0].toString(), 'ping-data');
  let done = closed(ws); ws.send('x'.repeat(2049)); assert.equal((await done).code, 1009);
  ws = await openWS(s, b); done = closed(ws); ws.send(Buffer.from([0xc0, 0xaf]), { binary: false }); assert.equal((await done).code, 1007);
  ws = await openWS(s, b); done = closed(ws); ws.send(Buffer.from('binary')); assert.equal((await done).code, 1003);
  ws = await openWS(s, b); done = closed(ws); ws.send('{'); assert.equal((await done).code, 1008);
  ws = await openWS(s, b); done = closed(ws);
  ws.send('x'.repeat(1025), { fin: false }); ws.send('x'.repeat(1024), { fin: true }); assert.equal((await done).code, 1009);
});

test('raw WS rejects unmasked and 64-bit oversized frame declarations without reading payload', async t => {
  const f = await fixture(t), b = browser(f.api); await b.login(); const s = await listen(t, f.api);
  async function raw(frame, expected) {
    const socket = connect(s.port, '127.0.0.1'); await once(socket, 'connect');
    const key = randomBytes(16).toString('base64');
    const cookie = b.headers().cookie;
    socket.write(`GET /v1/ws HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Protocol: peperun.v1\r\nOrigin: ${ORIGIN}\r\nCookie: ${cookie}\r\n\r\n`);
    let accumulated = Buffer.alloc(0);
    const result = bounded(new Promise((resolve, reject) => {
      let upgraded = false;
      socket.on('data', data => {
        accumulated = Buffer.concat([accumulated, data]);
        if (!upgraded) {
          const end = accumulated.indexOf('\r\n\r\n'); if (end < 0) return;
          assert.match(accumulated.subarray(0, end).toString(), /^HTTP\/1.1 101/);
          accumulated = accumulated.subarray(end + 4); upgraded = true; socket.write(frame);
        }
        if (accumulated.length >= 4) { resolve(accumulated.readUInt16BE(2)); socket.destroy(); }
      });
      socket.on('error', reject);
    }));
    try { assert.equal(await result, expected); } finally { socket.destroy(); }
  }
  await raw(Buffer.from([0x81, 0x02, 0x7b, 0x7d]), 1002);
  const huge = Buffer.alloc(14); huge[0] = 0x81; huge[1] = 0xff; huge.writeBigUInt64BE(1n << 32n, 2); randomBytes(4).copy(huge, 10);
  await raw(huge, 1009);
});

test('short configured auth and request deadlines free unused sockets and request slots', async t => {
  const f = await fixture(t, { limits: { authTimeoutMs: 30, requestTimeoutMs: 200 } }), b = browser(f.api); await b.login(); const s = await listen(t, f.api);
  const ws = await openWS(s, b); assert.equal((await closed(ws)).code, 1008);
  const socket = connect(s.port, '127.0.0.1'); await once(socket, 'connect');
  const ended = bounded(new Promise(resolve => { socket.on('close', resolve); socket.on('error', () => {}); }));
  socket.write(`POST /v1/auth/login HTTP/1.1\r\nHost: localhost\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{`);
  socket.resume(); await ended; assert.equal(f.api.stats().inFlight, 0);
});

test('public cleartext binds are refused; trusted proxy headers cannot bypass per-client quotas', async t => {
  const app = createApiServer(); assert.throws(() => app.listen({ host: '0.0.0.0' }), { code: 'INVALID_ARGUMENT' }); await app.close();
  const api = createApi({ limits: { clientPerSecond: 1 } }), s = await listen(t, api);
  assert.equal((await http(s.url + '/v1/free-play', { headers: { 'x-forwarded-for': '198.51.100.1' } })).status, 200);
  assert.equal((await http(s.url + '/v1/free-play', { headers: { 'x-forwarded-for': '198.51.100.2' } })).status, 429);
});
