// The operator setup page: login protection, and the path from "contracts deployed by someone else" to live.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localChain } from '../../test/integration/local-chain.mjs';
import { encodeWord } from '../../backend/protocol/hashing.mjs';
import { MAINNET_IMD } from '../../services/indexer/abi.mjs';
import { createHttp } from '../http.mjs';
import { createAdmin, inspect, launchBrief } from '../admin.mjs';
import { saveAdmin, loadAdmin, checkAdmin, loadKeys } from '../secrets.mjs';
import { createChain } from '../chain.mjs';
import { createStore } from '../store.mjs';
import { createArcade } from '../arcade.mjs';
import { newKey } from './harness.mjs';

const LOGIN = { name: 'operator', password: 'correct horse battery' };

async function site({ keys, runtime, rpc, now }) {
  const dir = mkdtempSync(join(tmpdir(), 'peperun-admin-'));
  saveAdmin(join(dir, 'admin.json'), LOGIN);
  const admin = createAdmin({ admin: loadAdmin(join(dir, 'admin.json')), keys, runtime, now, makeRpc: () => rpc });
  const server = createHttp({ arcade: () => runtime.arcade ?? null, practice: { board: () => [], submit() {} }, staticHandler: async (req, res) => res.end('site'), admin,
    deployment: () => runtime.descriptor ?? null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  const post = async (path, body = {}, headers = { 'x-peperun-admin': '1' }) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null), setCookie: set };
  };
  return { base, post, dir, forget() { cookie = ''; }, close: () => new Promise((r) => server.close(() => { rmSync(dir, { recursive: true, force: true }); r(); })) };
}

test('login: hashed at rest, wrong logins throttled, session cookie locked down, no cross-site requests', async () => {
  let clock = 1_000_000;
  const keys = { admission: newKey(), score: newKey(), replay: newKey(), relay: newKey() };
  const s = await site({ keys, runtime: { live: () => false, config: () => null }, rpc: async () => { throw new Error('unused'); }, now: () => clock });
  try {
    const stored = readFileSync(join(s.dir, 'admin.json'), 'utf8');
    assert.ok(!stored.includes(LOGIN.password), 'the password is never stored');
    const record = loadAdmin(join(s.dir, 'admin.json'));
    assert.equal(checkAdmin(record, LOGIN.name, LOGIN.password), true);
    assert.equal(checkAdmin(record, LOGIN.name, LOGIN.password + 'x'), false);
    assert.equal(checkAdmin(record, 'someone', LOGIN.password), false);
    assert.throws(() => saveAdmin(join(s.dir, 'weak.json'), { name: 'operator', password: 'short' }), /at least 10/);

    assert.equal((await s.post('/admin/status')).status, 401, 'nothing without a session');
    assert.equal((await s.post('/admin/login', LOGIN, {})).status, 403, 'a request without the custom header is refused (cross-site form)');
    assert.equal((await s.post('/admin/login', LOGIN, { 'x-peperun-admin': '1', origin: 'https://evil.example' })).status, 403, 'a foreign Origin is refused');
    assert.equal((await fetch(s.base + '/admin/status')).status, 405, 'GET never reaches an admin action');

    for (let i = 0; i < 5; i++) assert.equal((await s.post('/admin/login', { name: LOGIN.name, password: 'guess number ' + i })).status, 401);
    assert.equal((await s.post('/admin/login', LOGIN)).status, 429, 'after five failures even the right password waits');
    clock += 16 * 60 * 1000;
    const ok = await s.post('/admin/login', LOGIN);
    assert.equal(ok.status, 200);
    assert.match(ok.setCookie, /^peperun_admin=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=7200$/);

    const status = await s.post('/admin/status');
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.signers, { admissionAuthority: keys.admission.address, scoreAuthority: keys.score.address, replayVerifier: keys.replay.address });
    assert.ok(!JSON.stringify(status.body).includes(Buffer.from(keys.score.priv).toString('hex')), 'no private key in any response');
    assert.match(status.body.brief, /Do not call configureRoles/);

    clock += 2 * 60 * 60 * 1000 + 1;
    assert.equal((await s.post('/admin/status')).status, 401, 'the session expires after two hours');
    clock += 1;
    await s.post('/admin/login', LOGIN);
    assert.equal((await s.post('/admin/logout')).status, 200);
    assert.equal((await s.post('/admin/status')).status, 401, 'signed out');

    const page = await fetch(s.base + '/setup');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
  } finally { await s.close(); }
});

test('contracts deployed by a third party: checked, roles set by the owner, then go live and lock', async () => {
  const evm = await localChain(1_800_000_000);
  const owner = newKey(), launcher = newKey();
  const keys = { admission: newKey(), score: newKey(), replay: newKey(), relay: newKey() };
  for (const k of [owner, launcher, keys.relay]) await evm.fund(k);
  // The launch platform deploys from its own wallet and names the client's wallet as owner. No roles are set.
  const verifier = (await evm.deploy(launcher, 'RunVerifier')).contractAddress;
  const arcade = (await evm.deploy(launcher, 'RunArcade', [verifier, owner.address, MAINNET_IMD])).contractAddress;

  const runtime = {
    arcade: null, descriptor: null, saved: null,
    live() { return !!this.arcade; }, config() { return this.saved; },
    async goLive(config) {
      const chain = createChain({ rpc: evm.rpc, arcade: config.arcade });
      const a = createArcade({ chain, store: createStore(null), keys, deploymentBlock: config.deploymentBlock, reorgDepth: 0 });
      const info = await a.init();
      this.arcade = a; this.saved = config;
      this.descriptor = { schema: 'peperun.deployment-config/1', chainId: 1, token: { address: MAINNET_IMD }, roles: info.roles, deployed: { RunArcade: config.arcade, RunVerifier: verifier } };
    },
  };
  const s = await site({ keys, runtime, rpc: evm.rpc, now: () => Date.now() });
  try {
    await s.post('/admin/login', LOGIN);
    const form = { rpcUrl: 'https://rpc.example/', arcade };
    assert.equal((await s.post('/admin/check', { ...form, rpcUrl: 'http://rpc.example/' })).body.error.code, 'INVALID_RPC_URL');
    assert.equal((await s.post('/admin/check', { ...form, arcade: owner.address })).body.report.ok, false, 'an address without the contract is refused');

    let r = (await s.post('/admin/check', form)).body.report;
    const byId = (id) => r.steps.find((x) => x.id === id);
    assert.equal(byId('code').ok, true, 'bytecode matches this build');
    assert.equal(r.owner, owner.address);
    assert.equal(byId('roles').ok, false);
    assert.equal(r.ok, false);
    const early = await s.post('/admin/golive', form);
    assert.equal(early.status, 409, 'cannot go live before the roles are set');
    assert.equal(runtime.live(), false);
    assert.equal((await fetch(s.base + '/v1/deployment')).status, 503);

    // The owner sends exactly the transaction the page describes.
    assert.equal(r.configureRoles.from, owner.address);
    await evm.tx(owner, arcade, r.configureRoles.calldata);
    r = (await s.post('/admin/check', form)).body.report;
    assert.equal(r.ok, true, JSON.stringify(r.steps.filter((x) => !x.ok)));
    assert.ok(r.deploymentBlock > 0, 'deployment block found automatically');

    const live = await s.post('/admin/golive', form);
    assert.equal(live.status, 200);
    assert.equal(runtime.live(), true);
    const published = await (await fetch(s.base + '/v1/deployment')).json();
    assert.equal(published.deployed.RunArcade, arcade);
    assert.equal((await (await fetch(s.base + '/v1/state')).json()).paid, true);
    assert.equal((await s.post('/admin/golive', form)).status, 409, 'locked once live');
    assert.equal((await s.post('/admin/status')).body.live, true);
  } finally { await s.close(); }
});

test('a contract whose roles belong to other keys can never go live on this server', async () => {
  const evm = await localChain(1_800_000_000);
  const owner = newKey();
  await evm.fund(owner);
  const verifier = (await evm.deploy(owner, 'RunVerifier')).contractAddress;
  const arcade = (await evm.deploy(owner, 'RunArcade', [verifier, owner.address, MAINNET_IMD])).contractAddress;
  const others = [newKey(), newKey(), newKey()];
  await evm.tx(owner, arcade, '0x' + (await inspect({ rpc: evm.rpc, arcade, keys: { admission: others[0], score: others[1], replay: others[2], relay: null } })).configureRoles.calldata.slice(2));
  const mine = { admission: newKey(), score: newKey(), replay: newKey(), relay: null };
  const report = await inspect({ rpc: evm.rpc, arcade, keys: mine });
  assert.equal(report.steps.find((x) => x.id === 'roles').ok, false);
  assert.equal(report.ok, false);
  assert.match(launchBrief({ url: 'https://example/repo', commit: 'abc' }), new RegExp(encodeWord('address', MAINNET_IMD).slice(24), 'i'));
});

test('server keys are created once, privately, and reloaded unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peperun-keys-'));
  try {
    const first = loadKeys({ file: join(dir, 'keys.json'), env: {} });
    assert.equal(first.created, true);
    const again = loadKeys({ file: join(dir, 'keys.json'), env: {} });
    assert.equal(again.created, false);
    assert.equal(again.keys.score.address, first.keys.score.address);
    assert.equal(new Set(Object.values(first.keys).map((k) => k.address)).size, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
