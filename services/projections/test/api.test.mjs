import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createApiServer } from '../../api/server.mjs';
import { createProjectionApi, READ_ENDPOINTS } from '../api.mjs';
import { fixture, game, EPOCH, alice } from './fixture.mjs';

const ORIGIN = 'https://peperun.imd.site';
const call = (api, path, data, extra = {}) => api.handle({ method: 'POST', path, clientId: 'projection-test',
  headers: { 'content-type': 'application/json', ...(extra.headers ?? {}) }, body: JSON.stringify(data), ...extra });
test('all public read endpoints are mounted through the real API contract; paid gate stays closed', async t => {
  const f = await fixture(t); game(f.chain); f.chain.mine(); await f.sync();
  const api = createProjectionApi({ projections: f.projections, indexer: f.indexer, allowedOrigins: [ORIGIN] }); t.after(() => api.close());
  const bodies = { leaderboard: { epoch: String(EPOCH) }, week: { epoch: String(EPOCH) }, jackpot: {}, hallOfFame: {}, history: {},
    profile: { wallet: alice }, inventory: { wallet: alice }, achievements: { wallet: alice }, entriesByWallet: { wallet: alice }, entry: { entryId: '1' },
    launchStatus: {}, unpaid: { wallet: alice } };
  for (const [path, operation] of Object.entries(READ_ENDPOINTS)) {
    const response = await call(api, path, bodies[operation]);
    assert.equal(response.status, 200, path + ': ' + response.body);
    assert.equal(JSON.parse(response.body).status, operation === 'achievements' ? 'unavailable' : 'ok');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal(JSON.parse((await api.handle({ method: 'GET', path: '/v1/ready', headers: {}, clientId: 'ready' })).body).paid.enabled, false);
  const existing = await call(api, '/v1/read/entry', { entryId: '1' }); assert.equal(existing.status, 200);
  assert.equal(JSON.parse(existing.body).data.wallet, alice);
});

test('strict bodies, no query credential aliases, origin checks, output bounds and shared quota', async t => {
  const api = createProjectionApi({ allowedOrigins: [ORIGIN] }); t.after(() => api.close());
  assert.equal(JSON.parse((await call(api, '/v1/projections/jackpot', {})).body).status, 'unavailable');
  const errors = [
    ['/v1/projections/jackpot', { winner: alice }, 400],
    ['/v1/projections/jackpot?token=bad', {}, 404],
    ['/v1/projections/leaderboard', { epoch: '01' }, 400],
    ['/v1/projections/leaderboard', { epoch: String(EPOCH), limit: 101 }, 400],
    ['/v1/projections/profile', { wallet: 'bad' }, 400],
    ['/v1/projections/entry', { entryId: '9007199254740992' }, 400],
    ['/v1/projections/achievements', { wallet: alice, practiceAwards: ['first-finish'] }, 400],
  ];
  for (const [path, data, status] of errors) assert.equal((await call(api, path, data)).status, status, path);
  assert.equal((await call(api, '/v1/projections/jackpot', {}, { headers: { origin: 'https://evil.invalid' } })).status, 403);
  assert.equal((await call(api, '/v1/projections/jackpot', {}, { headers: { authorization: 'Bearer forbidden' } })).status, 401);
  assert.equal((await call(api, '/v1/projections/jackpot', {}, { body: '{"x":1,"x":2}' })).status, 400);
  assert.equal((await call(api, '/v1/projections/jackpot', {}, { body: ' '.repeat(2049) })).status, 413);
  const good = await call(api, '/v1/projections/jackpot', {}, { headers: { origin: ORIGIN, 'content-type': 'application/json' } });
  assert.equal(good.headers['access-control-allow-origin'], ORIGIN);
  const lease = api.begin({ path: '/v1/projections/jackpot', clientId: 'lease' });
  assert.equal(api.stats().inFlight, 1);
  await api.handle({ path: '/v1/projections/jackpot', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', clientId: 'lease' }, lease);
  assert.equal(api.stats().inFlight, 0);
});

test('projection extension preserves redaction, response size caps and the base API request quota', async t => {
  for (const value of [{ seedSecret: 'never public' }, { credential: 'never public' }, { privateKey: 'never public' }, { data: 'x'.repeat(128 * 1024) }]) {
    const api = createProjectionApi({ projections: { jackpot: () => value } }); t.after(() => api.close());
    const response = await call(api, '/v1/projections/jackpot', {});
    assert.ok([500, 503].includes(response.status)); assert.ok(!response.body.includes('never public'));
  }
  const api = createProjectionApi({ limits: { globalPerSecond: 1 }, monotonicClock: () => 0 }); t.after(() => api.close());
  assert.equal((await call(api, '/v1/projections/jackpot', {})).status, 200);
  assert.equal((await api.handle({ path: '/v1/free-play', method: 'GET', headers: {}, clientId: 'other' })).status, 429);
});

async function transportRequest(listener, path, data) {
  const req = new PassThrough();
  Object.assign(req, { method: 'POST', url: path, headers: { 'content-type': 'application/json' },
    rawHeaders: ['Content-Type', 'application/json'], socket: { remoteAddress: 'transport-fixture', destroy() {} } });
  const res = new EventEmitter();
  Object.assign(res, { destroyed: false, writableFinished: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = JSON.parse(body); this.writableFinished = true; this.emit('finish'); } });
  const handling = listener.server.listeners('request')[0](req, res);
  req.end(JSON.stringify(data)); await handling;
  return res;
}
test('landed HTTP request pipeline serves mounted reads with bounded in-memory streams (no sockets)', async t => {
  const f = await fixture(t); await f.sync();
  const api = createProjectionApi({ projections: f.projections });
  const listener = createApiServer({ api });
  t.after(() => listener.close());
  const response = await transportRequest(listener, '/v1/projections/inventory', { wallet: alice });
  assert.equal(response.status, 200); assert.deepEqual(response.body.data.skins, [0]);
  assert.equal((await transportRequest(listener, '/v1/projections/history', { limit: 500 })).status, 400);
});
