// FIXTURE evidence: local SQLite files, fixture wallet keys, fixture admission adapter (no signer, RPC or KMS),
// fixture chain/ledger/journal addresses. Exercises the composed HTTP surface (services/api/index.mjs through
// services/main/public.mjs and services/main/application.mjs#createPortableEvidence). No fork, no live endpoint.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createAssembledApi } from '../../services/main/public.mjs';
import { createPortableEvidence } from '../../services/main/application.mjs';
import { PORTABLE_RECEIPTS_PATH } from '../../services/api/index.mjs';
import { createPublicPagedClient, createPortableEvidenceClient, portableManifestPath } from '../../services/verifier/transport.mjs';
import { sessionIdOf } from '../../backend/protocol/hashing.mjs';
import { verifyExport } from '../../backend/store/portable-inputs.mjs';
import { DOMAIN, makeRun, tempPath, playWindows, sealRun, keyOf, cleanupScratch } from './fixture.mjs';

after(cleanupScratch);

const ORIGIN = 'https://peperun.imd.site';
const hex = n => randomBytes(n).toString('hex');
/** FIXTURE admission adapter: accepts one login per challenge for the wallet it was asked about. */
function fixtureAdmission() {
  const challenges = new Map(), tokens = new Map();
  return {
    async requestChallenge({ wallet }) { const c = { id: hex(16), nonce: hex(16), wallet, expiry: Math.floor(Date.now() / 1000) + 300 }; challenges.set(c.id, c); return c; },
    async createSession({ wallet, challengeId, origin }) {
      const c = challenges.get(challengeId); if (!c || c.wallet !== wallet.toLowerCase()) throw Object.assign(new Error('x'), { code: 'UNAUTHENTICATED' });
      challenges.delete(challengeId);
      const token = hex(32); tokens.set(token, wallet.toLowerCase());
      return { origin, chainId: 1, token, expiresAt: Math.floor(Date.now() / 1000) + 600, wallet, action: 1, sku: 0 };
    },
    async authenticateSession(credential) {
      const wallet = tokens.get(credential.token); if (!wallet) throw Object.assign(new Error('x'), { code: 'UNAUTHENTICATED' });
      return { wallet, action: 1, sku: 0, chainId: 1 };
    },
  };
}
const post = (api, path, body, headers = {}) => api.handle({ method: 'POST', path, clientId: 'fixture-client',
  headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = (api, path, headers = {}) => api.handle({ method: 'GET', path, clientId: 'fixture-client', headers });
const parse = out => JSON.parse(out.body);
async function login(api, wallet) {
  const ch = await post(api, '/v1/auth/challenge', { wallet, chainId: 1, action: 1, sku: 0 });
  assert.equal(ch.status, 200, ch.body);
  const c = parse(ch), challengeCookie = [ch.headers['set-cookie']].flat()[0].split(';')[0];
  const lg = await post(api, '/v1/auth/login', { wallet, chainId: 1, challengeId: c.id, nonce: c.nonce, signature: '0x' + '11'.repeat(65) },
    { cookie: challengeCookie, 'x-csrf-token': c.csrfToken });
  assert.equal(lg.status, 200, lg.body);
  return { cookie: [lg.headers['set-cookie']].flat()[0].split(';')[0], 'x-csrf-token': parse(lg).csrfToken, 'x-wallet-address': wallet };
}
const keysOf = (v, out = new Set()) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysOf(x, out); } return out; };
const mirror = api => async (url, init) => { const out = await get(api, new URL(url).pathname); return new Response(out.body, { status: out.status, headers: out.headers }); };

test('composed API: receipts to the authenticated wallet during play; sealed export over public pages; other sessions refused', async t => {
  const path = tempPath();
  const portable = createPortableEvidence({ path, ...DOMAIN });
  t.after(() => portable.close());
  const api = createAssembledApi({ admission: fixtureAdmission(), portable }, { allowedOrigins: [ORIGIN] });
  t.after(() => api.close());
  const live = makeRun({ entryId: '7', sizes: [600, 600, 600, 300] }), other = makeRun({ entryId: '8', key: keyOf(0xb0b), sizes: Array(20).fill(3600), salt: 5 });
  playWindows(portable.store, live, 0, 3); playWindows(portable.store, other); sealRun(portable.store, other);
  const auth = await login(api, live.wallet);
  // during play: receipts, resume and acknowledgement are idempotent; no seed material is handed out
  let out = await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7' }, auth);
  assert.equal(out.status, 200, out.body);
  const first = parse(out);
  assert.deepEqual(first.items.map(r => r.number), [0, 1, 2]); assert.equal(first.seal, null); assert.equal(first.acked, -1);
  for (const k of ['seedSecret', 'opening', 'seedCiphertext', 'secret']) assert.ok(!keysOf(first).has(k), k);
  out = await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7', after: 1, ack: 1 }, auth);
  assert.deepEqual(parse(out).items, first.items.slice(2)); assert.equal(parse(out).acked, 1);
  out = await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7', after: 1, ack: 0 }, auth);
  assert.equal(parse(out).acked, 1); // acks never rewind
  // the live run is never paged publicly while it is open
  out = await get(api, portableManifestPath(sessionIdOf('7')));
  assert.equal(out.status, 409); assert.equal(parse(out).error.code, 'TERMINAL_UNSEALED');
  // other sessions: the same NOT_FOUND as a missing entry; CSRF and wallet proof are required
  assert.equal((await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '8' }, auth)).status, 404);
  assert.equal((await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '99' }, auth)).status, 404);
  assert.equal((await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7' }, { ...auth, 'x-csrf-token': 'x'.repeat(43) })).status, 403);
  assert.equal((await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7' }, { ...auth, 'x-wallet-address': other.wallet })).status, 403);
  assert.equal((await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7' }, { cookie: auth.cookie })).status, 403);
  assert.equal((await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7', wallet: other.wallet }, auth)).status, 400); // a caller can never name a wallet
  assert.equal((await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7' }, { ...auth, origin: 'https://evil.example' })).status, 403);
  // after terminal sealing: anyone retrieves the sealed export, no origin and no credential, from the composed API
  const doc = await createPortableEvidenceClient(createPublicPagedClient({ baseUrl: 'https://peperun.imd.site', fetchImpl: mirror(api) }),
    { domain: { chainId: 1, ledger: DOMAIN.ledger }, sleep: async () => {} }).record(sessionIdOf('8'));
  assert.deepEqual(doc, portable.store.exportRecord('8'));
  assert.equal(verifyExport(doc, DOMAIN).finalTick, 72000);
  assert.equal((await get(api, portableManifestPath(sessionIdOf('8')), { cookie: auth.cookie })).status, 400); // public data never rides a credential
  assert.equal((await post(api, portableManifestPath(sessionIdOf('8')), {})).status, 405);
  assert.equal((await get(api, '/v1/portable/sessions/8/manifest')).status, 404);
});

test('composed API: nothing configured answers UNAVAILABLE, never a stub; createPortableEvidence needs the owner journal address', async t => {
  assert.equal(createPortableEvidence({ path: tempPath(), journal: undefined, ledger: DOMAIN.ledger }), null);
  const api = createAssembledApi({ admission: fixtureAdmission() }, { allowedOrigins: [ORIGIN] });
  t.after(() => api.close());
  const run = makeRun();
  const auth = await login(api, run.wallet);
  let out = await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7' }, auth);
  assert.equal(out.status, 503); assert.equal(parse(out).error.code, 'UNAVAILABLE');
  out = await get(api, portableManifestPath(sessionIdOf('7')));
  assert.equal(out.status, 503);
});

test('composed API: process restart of the composition keeps receipts and the export retrievable from the same SQLite file', async t => {
  const path = tempPath(), run = makeRun({ sizes: [600, 600, 600] });
  let portable = createPortableEvidence({ path, ...DOMAIN });
  t.after(() => portable.close());
  const before = playWindows(portable.store, run, 0, 2);
  portable.close(); // restart: a new composition over the same durable file
  portable = createPortableEvidence({ path, ...DOMAIN });
  const api = createAssembledApi({ admission: fixtureAdmission(), portable }, { allowedOrigins: [ORIGIN] });
  t.after(() => api.close());
  const auth = await login(api, run.wallet);
  assert.deepEqual(parse(await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7' }, auth)).items, before);
  playWindows(portable.store, run, 2); const seal = sealRun(portable.store, run);
  assert.deepEqual(parse(await post(api, PORTABLE_RECEIPTS_PATH, { entryId: '7', after: 2 }, auth)).seal, seal);
  portable.store.releaseOpening({ entryId: '7', nonce: run.nonce, seedSecret: run.seedSecret });
  const doc = await createPortableEvidenceClient(createPublicPagedClient({ baseUrl: 'https://peperun.imd.site', fetchImpl: mirror(api) }), { sleep: async () => {} })
    .record(sessionIdOf('7'));
  const v = verifyExport(doc, DOMAIN);
  assert.equal(v.opening, 'verified'); assert.equal(v.finalTick, 1800);
  portable.close();
  assert.throws(() => createPortableEvidence({ path, ...DOMAIN, ledger: '0x' + '9'.repeat(40) }), { code: 'DOMAIN_MISMATCH' });
});
