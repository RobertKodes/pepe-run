import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ChainIndexer } from '../../services/indexer/index.mjs';
import { PaidRuntime } from '../../backend/runtime/index.mjs';
import { Settlement, SettlementChain } from '../../services/settlement/index.mjs';
import { SessionStore } from '../../backend/store/index.mjs';
import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../../services/main/application.mjs';
import { APPROVALS } from '../../services/main/operator.mjs';
import { createPeerHandler, createPeerClient, createWitnessRecordClient } from '../../services/verifier/transport.mjs';
import { PREFIX } from '../../services/verifier/config.mjs';
import { epochOf, epochWindow, keccak256, keccakText } from '../../backend/protocol/index.mjs';
import { MAINNET_IMD, DEV, SINK } from '../../services/indexer/abi.mjs';
import { newKey } from '../../web/js/chain/test/fixture.mjs';
import { testKey } from '../../services/settlement/check-chain.mjs';
import { browser, key, ORIGIN, sign } from '../../services/api/test/fixture.mjs';
import { missingPaid } from '../../services/main/config.mjs';
import { localChain } from './local-chain.mjs';
import { encodeCall, selector } from '../../web/js/chain/abi.mjs';

const secret = () => '0x' + randomBytes(32).toString('hex');
const roles = ['replay-verifier', 'score-authority'];
const json = out => new Response(out.body, out);
const UNIT = 10n ** 18n;

async function spawnRole(role, clock, fetchFixture) {
  const child = fork(fileURLToPath(new URL('./role-child.mjs', import.meta.url)), [role], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const address = await Promise.race([once(child, 'message').then(([message]) => message.ready), exited.then(() => {
    throw new Error('Role fixture exited at start');
  })]);
  const waiting = new Map();
  let next = 0, closed = false;
  child.on('message', async message => {
    if ('outgoing' in message) {
      try {
        const out = await fetchFixture(message.target, message.request);
        child.send({ outgoing: message.outgoing, response: { status: out.status, headers: Object.fromEntries(out.headers), body: await out.text() } });
      } catch { if (child.connected) child.send({ outgoing: message.outgoing, error: 'Fixture route unavailable' }); }
      return;
    }
    const callbacks = waiting.get(message.id);
    if (message.error) callbacks.reject(new Error(message.error));
    else callbacks.resolve(message.data);
    waiting.delete(message.id);
  });
  child.once('exit', () => {
    for (const p of waiting.values()) p.reject(new Error('Role fixture exited'));
    waiting.clear();
  });
  const request = (operation, data) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    child.send({ id, operation, data, now: clock() });
  });
  return {
    address, pid: child.pid, request, async close() {
      if (closed) return;
      closed = true;
      if (child.connected) {
        try { await request('close'); } finally { child.kill(); }
      }
      await exited;
    },
  };
}

function peerNet(clock, chain) {
  const routes = new Map(), peers = new Map();
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === 'rpc-a.test' || u.hostname === 'rpc-b.test') return chain.network(init.body, init.signal);
    const route = routes.get(u.hostname);
    assert.ok(route, 'Unknown fixture route ' + u.hostname);
    return json(await route({ method: init.method ?? 'GET', path: u.pathname, headers: init.headers ?? {}, body: init.body ?? '' }));
  };
  function link(host, selfId, peerId = host) {
    const p = { baseUrl: 'https://' + host + '.test', selfId, peerId, secret: secret() };
    const serverPeers = peers.get(host) ?? {};
    peers.set(host, { ...serverPeers, [selfId]: p.secret });
    return p;
  }
  function server(host, endpoints) {
    const registered = peers.get(host);
    const handler = createPeerHandler({ selfId: host, peers: registered, clock,
      routes: Object.entries(endpoints).map(([path, run]) => ({
        method: path.endsWith('/health') ? 'GET' : 'POST', path: new RegExp('^' + path + '$'), peers: Object.keys(registered), run,
      })) });
    routes.set(host + '.test', handler);
  }
  return { fetch, routes, link, server, peers };
}

export async function lifecycle(dir, publicRoot, { recovery = false } = {}) {
  const epoch = epochOf(1_795_900_000);
  const week = epochWindow(epoch);
  const genesis = week.start + 3600;
  const chain = await localChain(genesis);
  const auth = testKey(), relay = testKey(), keeperSigner = testKey(), deploymentKey = await newKey();
  const deployer = { ...deploymentKey, signDigest: digest => sign(digest, deploymentKey.priv) };
  const identity = key(), player = { address: identity.wallet, signDigest: digest => sign(digest, identity.secret) };
  let now = genesis * 1000;
  let online = true, custodyOnline = true, kmsOnline = true, stale = false, storage = true, eligible = true, roleEligible = true, relayAllowed = true;
  const approvals = Object.fromEntries(APPROVALS.map(name => [name, true]));
  const clock = () => now, move = ms => { now += ms; };
  async function catchUpClock() {
    const head = await chain.rpc('eth_getBlockByNumber', ['latest', false]);
    now = Math.max(now, (Number(head.timestamp) + 1) * 1000);
  }
  const net = peerNet(clock, chain);
  const active = [];
  let app;
  try {
    for (const role of roles) active.push(await spawnRole(role, clock, net.fetch));
    const [replay, score] = active;
    assert.equal(new Set([process.pid, replay.pid, score.pid]).size, 3);
    assert.notEqual(replay.address, score.address);
    for (const signer of [deployer, relay, keeperSigner, player]) await chain.fund(signer);
    const verifier = (await chain.deploy(deployer, 'RunVerifier')).contractAddress;
    const contract = await chain.deploy(deployer, 'RunArcade', [verifier, deployer.address, MAINNET_IMD]);
    const ledger = contract.contractAddress;
    assert.ok(ledger);
    const roleFlag = () => chain.rpc('eth_call', [{ to: ledger, data: encodeCall('rolesConfigured()') }, 'latest']).then(BigInt);
    assert.equal(await roleFlag(), 0n);
    const configure = encodeCall('configureRoles(address,address,address)',
      ['address', 'address', 'address'], [auth.address, score.address, replay.address]);
    await chain.tx(deployer, ledger, configure);
    assert.equal(await roleFlag(), 1n);
    await assert.rejects(chain.rpc('eth_call', [{ from: deployer.address, to: ledger, data: configure }, 'latest']),
      { message: 'Fixture eth_call reverted ' + selector('RolesAlreadyConfigured()') });
    await chain.mint(deployer, player.address, 30n * UNIT);
    await chain.finalize();
    await catchUpClock();
    const timeAnchor = now;
    const providerEntries = [{ name: 'rpc-a', url: 'https://rpc-a.test' }, { name: 'rpc-b', url: 'https://rpc-b.test' }];
    const domain = { chainId: 1, ledger };
    function checkDomain({ body }) { assert.deepEqual(body.domain, domain); return body.input; }
    const fromMain = host => net.link(host, 'main');
    const runtimePeers = Object.fromEntries(roles.map(role => [role, { secret: net.link('runtime', role).secret }]));
    const replayLink = net.link('replay-verifier', 'score-authority');
    const options = {
      allowedOrigins: [ORIGIN], dataDir: join(dir, 'main'), relayBroadcast: true,
      deployment: { schema: 'peperun.deployment-config/1', chainId: 1, token: { address: MAINNET_IMD },
        roles: { admissionAuthority: auth.address, scoreAuthority: score.address, replayVerifier: replay.address },
        deployed: { RunArcade: ledger, RunVerifier: verifier } },
      indexer: { deploymentBlock: Number(contract.blockNumber), providers: providerEntries },
      runtimePeers: { selfId: 'runtime', peers: runtimePeers },
      witness: fromMain('replay-verifier'), witnessRecord: net.link('replay-verifier', 'main-read'),
      authorities: { replay: 'https://replay-verifier.test', score: 'https://score-authority.test' },
      approvals: fromMain('approvals'), eligibility: fromMain('eligibility'), custody: fromMain('custody'), supervisor: fromMain('supervisor'),
      admissionSigner: { peer: fromMain('admission-kms'), keyId: 'admission-fixture' },
      relaySigner: { peer: fromMain('relay-kms'), keyId: 'relay-fixture', address: relay.address },
      relayLimits: { gas: '1000000', fee: '100000000000' },
      arcadeCodeHash: keccak256(await chain.rpc('eth_getCode', [ledger, 'latest'])),
      verifierCodeHash: keccak256(await chain.rpc('eth_getCode', [verifier, 'latest'])),
    };
    const rolePeers = Object.fromEntries(roles.map(role => [role, { approvals: net.link('approvals', role), eligibility: net.link('eligibility', role) }]));
    const termsHash = keccakText('test terms');
    const approval = () => ({ status: 'approved', reference: 'fixture-review', hash: keccakText('test approval'),
      approvedAt: genesis, expiresAt: week.end + 604800, approver: 'fixture-operator' });
    const policy = {
      policyId: 'fixture-policy', operator: 'fixture operator', version: '1', status: 'approved',
      provisionedAt: genesis, approvedAt: genesis, expiresAt: week.end + 604800, allowedOrigins: [ORIGIN], jurisdictions: ['US'],
      eligibility: { minAge: 18, requiredAssessments: ['age', 'location', 'sanctions'] },
      termsHash, privacyHash: keccakText('test privacy'),
      pepeRightsEvidence: approval(), legalApproval: approval(), securityApproval: approval(),
      royal: { samePaidRanking: true, expiresWeekly: true, advantageDisclosureHash: keccakText('test Royal disclosure') },
    };
    net.server('approvals', {
      '/v1/approvals/report': request => { checkDomain(request); return { expiresAtMs: stale ? now : now + 15000, checks: approvals }; },
      '/v1/approvals/policy': request => { checkDomain(request); return policy; },
      '/v1/approvals/relay': request => { checkDomain(request); return { allowed: relayAllowed }; },
    });
    const attestations = [];
    let attestHook;
    net.server('eligibility', {
      '/v1/eligibility/player': request => { const facts = checkDomain(request); assert.equal(facts.wallet, player.address); return { allowed: eligible }; },
      '/v1/eligibility/assess': request => { checkDomain(request); return {
        decision: 'approved', expiresAt: epochWindow(epochOf(Math.floor(now / 1000))).end, providerId: 'fixture', assessmentId: 'fixture-eligibility',
        evidenceHash: keccakText('test evidence'), ageAtLeast: 18, jurisdiction: 'US',
        assessments: { age: 'approved', location: 'approved', sanctions: 'approved' },
      }; },
      '/v1/eligibility/verify': request => { checkDomain(request); return { allowed: eligible }; },
      '/v1/eligibility/score': request => { checkDomain(request); return { allowed: eligible }; },
      '/v1/eligibility/attest': async request => {
        const input = checkDomain(request);
        assert.equal(input.role, request.peer);
        attestations.push(input);
        await attestHook?.(input);
        return { allowed: roleEligible };
      },
    });
    const seedKey = randomBytes(32).toString('hex');
    net.server('custody', {
      '/v1/custody/active': request => { checkDomain(request); return { keyRef: custodyOnline ? 'fixture-v1' : null }; },
      '/v1/custody/key': request => { const { keyRef } = checkDomain(request); return { keyRef, key: seedKey }; },
    });
    net.server('supervisor', {
      '/v1/infrastructure/storage': request => { checkDomain(request); return { allowed: storage }; },
      '/v1/infrastructure/recover': request => {
        const input = checkDomain(request);
        return { allowed: true, sessionId: input.sessionId, generation: input.generation, elapsedMs: now - input.startedMs, nowMs: now };
      },
    });
    for (const [name, signer] of [['admission', auth], ['relay', relay]]) {
      net.server(name + '-kms', { '/v1/health': () => ({ ok: kmsOnline, signer: signer.address }), '/v1/sign': async ({ body }) => {
        assert.equal(body.keyId, name + '-fixture');
        return { signature: await signer.signDigest(body.digest) };
      } });
    }
    const verifiedOut = () => ({ status: 503, body: '{}', headers: {} });
    const originalFetch = net.fetch;
    const fetchImpl = async (url, init) => (!online && new URL(url).hostname === 'replay-verifier.test')
      ? json(verifiedOut()) : originalFetch(url, init);
    function start(overrides = {}) {
      return createApplication({ ...options, ...overrides }, { publicRoot, clock, monotonicClock: () => now - timeAnchor, fetchImpl,
        onFault(name, code) { console.error('Fixture worker fault', name, code); } });
    }
    for (const [i, role] of roles.entries()) {
      const p = PREFIX[role], replace = Object.fromEntries(Object.entries({
        CHAIN_ID: '1', LEDGER: ledger, RPC_A_NAME: 'rpc-a', RPC_A_URL: providerEntries[0].url,
        RPC_B_NAME: 'rpc-b', RPC_B_URL: providerEntries[1].url, SELF_ID: role,
        BIND_HOST: '127.0.0.1', BIND_PORT: '8080', DATA_DIR: join(dir, role),
        RUNTIME_URL: 'https://runtime.test', RUNTIME_PEER_ID: 'runtime', RUNTIME_SECRET_FILE: 'runtime',
        ...(i === 0 ? { WITNESS_PEERS_FILE: 'witness-peers', WITNESS_RUNTIME_PEERS: 'main', WITNESS_RECORD_PEERS: 'main-read,score-authority' }
          : { REPLAY_VERIFIER_URL: options.authorities.replay, REPLAY_VERIFIER_PEER_ID: 'replay-verifier',
            REPLAY_VERIFIER_SECRET_FILE: 'witness-record', REPLAY_VERIFIER_ADDRESS: replay.address }),
      }).map(([k, v]) => [p + k, v]));
      const proc = active[i];
      await proc.request('configure', {
        config: { verifierEnv: replace, ...rolePeers[role] },
        files: { runtime: runtimePeers[role].secret, 'witness-peers': JSON.stringify(net.peers.get('replay-verifier')), 'witness-record': replayLink.secret },
      });
      net.routes.set(role + '.test', request => proc.request('handle', request));
    }
    net.routes.set('runtime.test', input => app.api.handle({ ...input, clientId: input.headers?.['x-peer-id'] ?? 'anonymous' }));

    // Every missing owner-controlled configuration field keeps free play available.
    for (const path of missingPaid({})) {
      const cfg = structuredClone(options);
      const parts = path.split('.');
      const target = parts.slice(0, -1).reduce((obj, key) => obj[key], cfg);
      delete target[parts.at(-1)];
      const incomplete = await createApplication(cfg, { publicRoot, clock, fetchImpl });
      const guest = browser(incomplete.api, identity);
      assert.ok(incomplete.missing.includes(path));
      assert.equal((await guest.call('/v1/ready', undefined, { headers: {} })).data.paid.enabled, false, path);
      assert.equal((await guest.call('/v1/free-play', undefined, { headers: {} })).data.enabled, true, path);
      await incomplete.close();
    }
    storage = false;
    const unprotected = await start();
    assert.deepEqual(unprotected.missing, ['verified encrypted storage']);
    await unprotected.close();
    storage = true;

    const paused = await start({ relayBroadcast: false });
    paused.start({ schedule: false });
    try {
      await paused.jobs.sync();
      await paused.jobs.probe();
      const guest = browser(paused.api, identity);
      assert.equal((await guest.call('/v1/ready')).data.paid.enabled, false);
    } finally { await paused.close(); }

    app = await start();
    app.start({ schedule: false });
    const browserFor = () => browser(app.api, identity, randomUUID());
    const readiness = async (b, expected, reason) => {
      const out = await b.call('/v1/ready');
      assert.equal(out.status, 200, out.body);
      assert.equal(out.data.paid.enabled, expected, out.body);
      if (reason) assert.ok(out.data.paid.reasons.some(item => item.code === reason), out.body);
    };
    assert.equal(app.portable, null, 'no experimental journal in the two-contract fixture');
    await readiness(browserFor(), false, 'SERVICES_NOT_APPROVED');
    await app.jobs.sync();
    await app.jobs.probe();
    for (const name of APPROVALS) {
      approvals[name] = false;
      const guest = browserFor();
      await readiness(guest, false, name.toUpperCase() + '_NOT_APPROVED');
      const denied = await guest.call('/v1/auth/challenge', { wallet: player.address, chainId: 1, action: 1, sku: 0 });
      assert.equal(denied.data.error?.code, 'PAID_DISABLED', denied.body);
      approvals[name] = true;
    }
    stale = true;
    await readiness(browserFor(), false, 'READINESS_STALE');
    stale = false;
    storage = false;
    await readiness(browserFor(), false, 'INFRASTRUCTURE_NOT_APPROVED');
    storage = true;
    online = false;
    assert.equal(app.portable, null, 'no experimental journal in the two-contract fixture');
    await readiness(browserFor(), false, 'SERVICES_NOT_APPROVED');
    online = true;
    custodyOnline = false;
    assert.equal(app.portable, null, 'no experimental journal in the two-contract fixture');
    await readiness(browserFor(), false, 'SERVICES_NOT_APPROVED');
    custodyOnline = true;
    kmsOnline = false;
    assert.equal(app.portable, null, 'no experimental journal in the two-contract fixture');
    await readiness(browserFor(), false, 'SERVICES_NOT_APPROVED');
    kmsOnline = true;
    await readiness(browserFor(), true);
    const playerBrowser = browserFor();
    await playerBrowser.login(2, 7);
    eligible = false;
    assert.equal((await playerBrowser.call('/v1/admission/quote', { action: 2, sku: 7 })).data.error?.code, 'PAID_DISABLED');
    eligible = true;
    async function buy(b, action, sku, tokens) {
      const quote = await b.call('/v1/admission/quote', { action, sku });
      assert.equal(quote.status, 200, quote.body);
      const wallets = [player.address, ledger, SINK, DEV];
      const balances = () => Promise.all(wallets.map(wallet => chain.tokenRead('balanceOf', ['address'], [wallet])));
      const before = await balances();
      const cost = tokens * UNIT;
      await chain.approve(player, ledger, cost);
      const receipt = await chain.buy(player, ledger, quote.data);
      assert.deepEqual((await balances()).map((balance, i) => balance - before[i]),
        [-cost, cost / 2n, cost / 4n, cost / 4n]);
      return { quote: quote.data, receipt };
    }
    await buy(playerBrowser, 2, 7, 5n);
    await playerBrowser.login(3, 21);
    await buy(playerBrowser, 3, 21, 10n);
    await playerBrowser.login(1, 0);
    const game = await buy(playerBrowser, 1, 0, 1n);
    await chain.finalize();
    await catchUpClock();
    await app.jobs.sync();
    await app.jobs.probe();
    const inv = await playerBrowser.call('/v1/projections/inventory', { wallet: player.address });
    assert.deepEqual(inv.data.data.skins, [0, 7], inv.body);
    assert.equal(inv.data.data.royal.active, true, inv.body);
    assert.equal(await chain.tokenRead('totalSupply'), 30n * UNIT);
    for (const recipient of [SINK, DEV]) {
      assert.equal(await chain.tokenRead('balanceOf', ['address'], [recipient]), 4n * UNIT);
    }

    const opened = await playerBrowser.call('/v1/runs/start', { entryId: '1', requestId: 'integration-start' });
    assert.equal(opened.status, 200, opened.body);
    assert.equal(opened.data.royal, true);
    assert.equal(opened.data.snapshot.livesLeft, 1);
    const run = { sessionId: opened.data.sessionId, token: opened.data.token };
    const witnessReader = createWitnessRecordClient(createPeerClient({ ...options.witnessRecord, fetchImpl, clock }), { domain: { chainId: 1, ledger }, clock });
    await assert.rejects(witnessReader.record(run.sessionId), { code: 'WITNESS_UNSEALED' });
    const originalReplay = net.routes.get('replay-verifier.test');
    const witnessed = Promise.withResolvers();
    const releaseAck = Promise.withResolvers();
    net.routes.set('replay-verifier.test', async request => {
      const response = await originalReplay(request);
      if (request.path === '/v1/witness/append') {
        witnessed.resolve(response.status);
        await releaseAck.promise;
      }
      return response;
    });
    const input = { ...run, events: [{ seq: 1, action: 'jump_start', clientTick: 0 }] };
    let ackSent = false;
    const inFlight = playerBrowser.call('/v1/runs/input', input).then(result => { ackSent = true; return result; });
    try {
      const holdSignal = AbortSignal.timeout(2000);
      const timedOut = new Promise((_, reject) => holdSignal.addEventListener('abort', () => reject(holdSignal.reason)));
      assert.equal(await Promise.race([witnessed.promise, timedOut]), 200);
      assert.equal(ackSent, false);
      const contenders = await Promise.all(Array.from({ length: 20 }, () => playerBrowser.call('/v1/runs/input', input)));
      assert.ok(contenders.every(out => [409, 429].includes(out.status)), contenders.map(out => out.status).join(', '));
      assert.equal(ackSent, false);
    } finally {
      net.routes.set('replay-verifier.test', originalReplay);
      releaseAck.resolve();
    }
    const ack = await inFlight;
    assert.equal(ack.status, 200, ack.body);
    assert.deepEqual(ack.data, [{ seq: 1, tick: 1 }]);
    // Advance the actual simulation in bounded ticks until a first collision consumes
    // Royal and a second ends the run. Snapshot heartbeats retain the player transport.
    let ended;
    for (let i = 0; i < 120; i++) {
      move(150);
      await app.jobs.tickRuntime();
      if (i % 5 === 0) {
        const status = await playerBrowser.call('/v1/runs/result', { sessionId: run.sessionId });
        assert.equal(status.status, 200, status.body);
        if (status.data.state === 'finished') { ended = status.data; break; }
        const snapshot = await playerBrowser.call('/v1/runs/snapshot', run);
        assert.equal(snapshot.status, 200, snapshot.body);
      }
    }
    assert.equal(ended?.reason, 'death');
    assert.equal(ended.royalUsed, true);
    assert.ok(ended.distanceM > 0);
    const record = await witnessReader.record(run.sessionId);
    assert.equal(record.events[0].seq, 1);
    assert.ok(record.terminalRoot);

    roleEligible = false;
    assert.deepEqual(await replay.request('step'), ['unavailable']);
    assert.deepEqual(await score.request('step'), ['incomplete']);
    assert.equal(attestations.length, 1);
    roleEligible = true;
    move(5001);
    if (recovery) {
      const signedBefore = await replay.request('signatures');
      attestHook = async () => {
        await chain.advance(Math.floor(now / 1000) - 4);
      };
      try {
        assert.deepEqual(await replay.request('step'), ['unavailable']);
        assert.equal(await replay.request('signatures'), signedBefore, 'no KMS request with an unindexed head during approvals');
      } finally {
        attestHook = undefined;
      }
      await app.jobs.sync();
      move(5001);
    }
    assert.deepEqual(await replay.request('step'), ['verified']);
    assert.deepEqual(await score.request('step'), ['verified']);
    assert.equal(new Set(attestations.map(row => row.role)).size, 2);
    assert.equal(new Set(attestations.map(row => row.digest)).size, 1);
    await app.jobs.project();
    const pending = await playerBrowser.call('/v1/projections/leaderboard', { epoch: String(epoch), finality: 'pending' });
    assert.equal(pending.data.data.items[0].entryId, '1', pending.body);
    const achievements = await playerBrowser.call('/v1/projections/achievements', { wallet: player.address });
    assert.ok(achievements.data.data.items.find(item => item.id === 'royal-revive')?.unlocked, achievements.body);
    const relayPath = '/v1/settlement/runs/' + run.sessionId + '/relay';
    assert.equal((await playerBrowser.call(relayPath)).status, 405);
    assert.equal((await playerBrowser.call(relayPath, {})).status, 400);
    await chain.tx(deployer, ledger, encodeCall('setPurchasesPaused(bool)', ['bool'], [true]));
    await chain.finalize();
    await catchUpClock();
    await app.jobs.sync();
    const pauseFlag = await chain.rpc('eth_call', [{ to: ledger, data: encodeCall('purchasesPaused()') }, 'finalized']);
    assert.equal(BigInt(pauseFlag), 1n);
    approvals.security = false;
    await readiness(browserFor(), false);
    const queued = await playerBrowser.call(relayPath, undefined, { method: 'POST' });
    assert.equal(queued.status, 200, queued.body);
    assert.equal(queued.data.status, 'queued', queued.body);
    relayAllowed = false;
    await app.jobs.relay();
    assert.equal(await chain.rpc('eth_getTransactionCount', [relay.address, 'latest']), '0x0');
    relayAllowed = true;
    await app.jobs.relay();
    assert.equal(await chain.rpc('eth_getTransactionCount', [relay.address, 'latest']), '0x1');
    await chain.finalize();
    await catchUpClock();
    await app.jobs.relay();
    await app.jobs.sync();
    const leaderboard = await playerBrowser.call('/v1/projections/leaderboard', { epoch: String(epoch) });
    assert.equal(leaderboard.data.data.items[0].wallet, player.address, leaderboard.body);
    assert.equal(leaderboard.data.data.items[0].distanceMeters, ended.distanceM, leaderboard.body);
    const relayStatus = await playerBrowser.call('/v1/settlement/runs/' + run.sessionId);
    assert.equal(relayStatus.data.status, 'recorded', relayStatus.body);

    const priorWriter = app.writer;
    await app.close();
    assert.equal(priorWriter.check(), false);
    // Reopen the fenced SQLite databases and continue the original saga by durable cursors.
    app = await start();
    app.start({ schedule: false });
    await app.jobs.sync();
    await app.jobs.probe();
    assert.equal(app.writer.token.generation, priorWriter.token.generation + 1);
    const returning = browserFor();
    const retained = await returning.call('/v1/projections/inventory', { wallet: player.address });
    assert.deepEqual(retained.data.data.skins, [0, 7], retained.body);
    await chain.advance(week.end + 1);
    now = (week.end + 15) * 1000;
    await app.jobs.sync();
    const keeperOptions = {
      path: join(dir, 'keeper.sqlite'), keeperStart: options.indexer.deploymentBlock,
      chain: new SettlementChain({ ...domain, arcade: ledger, verifier, rpc: providerEntries, fetchImpl,
        arcadeCodeHash: options.arcadeCodeHash, verifierCodeHash: options.verifierCodeHash }),
      signer: keeperSigner, limits: options.relayLimits, broadcast: true, allowMainnet: true,
      approveBroadcast: async () => true, now: () => Math.floor(now / 1000),
    };
    const keeper = new Settlement(keeperOptions);
    let settlementBlock;
    try {
      await keeper.tick();
      settlementBlock = Number((await chain.rpc('eth_getBlockByNumber', ['latest', false])).number);
      await chain.finalize();
      await keeper.tick();
    } finally { keeper.close(); }
    await app.jobs.sync();
    const payout = await returning.call('/v1/projections/week', { epoch: String(epoch) });
    assert.equal(payout.data.data.winner, player.address, payout.body);
    assert.equal(payout.data.data.settlement.amount, String(8n * UNIT), payout.body);
    assert.equal(await chain.tokenRead('balanceOf', ['address'], [player.address]), 22n * UNIT);
    assert.equal(await chain.tokenRead('totalSupply'), 30n * UNIT);
    const expired = await returning.call('/v1/projections/inventory', { wallet: player.address });
    assert.equal(expired.data.data.royal.active, false, expired.body);
    assert.deepEqual(expired.data.data.skins, [0, 7], expired.body);

    if (!recovery) {
      await chain.tx(player, MAINNET_IMD, encodeCall('transfer(address,uint256)', ['address', 'uint256'], [ledger, UNIT]));
      await chain.tx(player, ledger, encodeCall('absorbDonations()'));
      await chain.advance(epochWindow(epoch + 1).end);
      await catchUpClock();
      const restartedKeeper = new Settlement(keeperOptions);
      try {
        await restartedKeeper.tick();
        await chain.finalize();
        await restartedKeeper.tick();
      } finally { restartedKeeper.close(); }
      await catchUpClock();
      await app.jobs.sync();
      const empty = await returning.call('/v1/projections/week', { epoch: String(epoch + 1) });
      const next = await returning.call('/v1/projections/week', { epoch: String(epoch + 2) });
      assert.equal(empty.data.data.scoredRuns, 0, empty.body);
      assert.equal(empty.data.data.winner, null, empty.body);
      assert.equal(next.data.data.rolledIn, String(UNIT), next.body);
      assert.equal(await chain.tokenRead('balanceOf', ['address'], [ledger]), UNIT);
      console.log('PASS keeper restart and no-winner rollover of 1 IMD while purchases are paused');
    }

    if (recovery) {
      approvals.security = true;
      // Use the mounted coordinator and durable databases, injecting a lost ACK
      // only after the real sink has committed its work.
      const inspect = (file, sql) => {
        const db = new DatabaseSync(join(dir, 'main', file + '.sqlite'), { readOnly: true });
        try { return db.prepare(sql).all(); } finally { db.close(); }
      };
      const openAgain = async () => {
        await app.close();
        app = await start();
        app.start({ schedule: false });
      };
      const attach = ChainIndexer.prototype.attachRecoverySinks;
      const revoke = SessionStore.prototype.reconcileCanonicalRecovery;
      const complete = SessionStore.prototype.completeCanonicalRecovery;
      const settlementRevoke = Settlement.prototype.reconcileCanonicalRecovery;
      const reveal = PaidRuntime.prototype.revealForVerifier;
      let lose = 'revoke';
      let capturedStore;
      SessionStore.prototype.reconcileCanonicalRecovery = function (record) {
        capturedStore = this;
        assert.throws(() => this.prepareArchive(run.sessionId), { code: 'RETENTION_HOLD' });
        const result = revoke.call(this, record);
        if (lose === 'revoke') throw new Error('Fixture lost revoke ACK');
        return result;
      };
      SessionStore.prototype.completeCanonicalRecovery = function (record) {
        capturedStore = this;
        const result = complete.call(this, record);
        assert.throws(() => this.pruneArchivedOperations(run.sessionId, '0x' + '00'.repeat(32)), { code: 'RETENTION_HOLD' });
        if (lose === 'complete') throw new Error('Fixture lost completion ACK');
        return result;
      };
      const lastRecovery = () => inspect('indexer', 'SELECT * FROM recoveries ORDER BY generation DESC LIMIT 1')[0];
      const ackCount = () => inspect('indexer', 'SELECT * FROM recovery_acks WHERE recovery_id=(SELECT id FROM recoveries ORDER BY generation DESC LIMIT 1)').length;
      try {
        await chain.rewind(settlementBlock - 1);
        await chain.advance(week.end + 10);
        await chain.tx(deployer, ledger, encodeCall('setPurchasesPaused(bool)', ['bool'], [false]));
        await chain.finalize();
        await catchUpClock();
        await app.jobs.sync();
        const recoveryId = lastRecovery().id;
        assert.equal(inspect('store', 'SELECT id FROM canonical_recoveries')[0]?.id, recoveryId, 'store revoke committed before lost ACK');
        assert.equal(inspect('store', 'SELECT * FROM settled_epochs').length, 0);
        assert.equal(lastRecovery().status, 'pending');
        await readiness(browserFor(), false);

        lose = 'complete';
        await openAgain();
        await app.jobs.sync();
        await app.jobs.probe();
        assert.equal(lastRecovery().status, 'pending');
        assert.equal(inspect('store', 'SELECT complete FROM canonical_recoveries')[0].complete, 1);
        assert.equal(ackCount(), 7);
        await readiness(browserFor(), false);

        lose = null;
        await openAgain();
        await app.jobs.sync();
        await app.jobs.probe();
        assert.equal(lastRecovery().status, 'done');
        assert.equal(ackCount(), 8);
        await readiness(browserFor(), true);
        assert.throws(() => capturedStore.prepareArchive(run.sessionId), { code: 'RETENTION_HOLD' });

        const originalHeight = Number((await chain.rpc('eth_getBlockByNumber', ['finalized'])).number);
        // Use authenticated real peer requests on opposite sides of the reorg.
        // One peer has a cached manifest while another build holds an old export.
        const peer = role => createPeerClient({ baseUrl: 'https://runtime.test', selfId: role, peerId: 'runtime',
          secret: runtimePeers[role].secret, clock, fetchImpl: net.fetch });
        const replayPeer = peer('replay-verifier');
        const scorePeer = peer('score-authority');
        const evidence = '/v1/verifier/sessions/' + run.sessionId + '/evidence';
        const loaded = Promise.withResolvers(), resume = Promise.withResolvers();
        let holdFill = false;
        PaidRuntime.prototype.revealForVerifier = async function (...args) {
          const out = await reveal.apply(this, args);
          // Add fixture-only diagnostic history to reach the existing page threshold.
          out.runtimeEvents = Array.from({ length: 512 }, (_, index) => ({ index, detail: 'fixture diagnostic history' }));
          if (holdFill) {
            loaded.resolve();
            await resume.promise;
          }
          return out;
        };
        const { manifestRoot, manifest } = await replayPeer.request('GET', evidence + '/manifest');
        assert.ok(manifest.pages.length > 0);
        await replayPeer.request('GET', evidence + '/' + manifestRoot + '/0');
        holdFill = true;
        const pending = assert.rejects(scorePeer.request('GET', evidence + '/manifest'), { code: 'UNAVAILABLE' });
        try {
          await Promise.race([loaded.promise, pending.then(() => { throw new Error('Pager fill did not reach the export barrier'); })]);
          // Remove the seed and its signed score while keeping the purchase block.
          const gameBlock = Number(game.receipt.blockNumber);
          await chain.rewind(gameBlock);
          await chain.advance(week.end + 20, { minHeight: originalHeight });
          now = (week.end + 30) * 1000;
          Settlement.prototype.reconcileCanonicalRecovery = undefined;
          await app.jobs.sync();
          await app.jobs.probe();
          assert.equal(lastRecovery().status, 'pending');
          await readiness(browserFor(), false);
          await assert.rejects(replayPeer.request('GET', evidence + '/' + manifestRoot + '/0'), { code: 'UNAVAILABLE' });
        } finally {
          resume.resolve();
          await pending;
          PaidRuntime.prototype.revealForVerifier = reveal;
          Settlement.prototype.reconcileCanonicalRecovery = settlementRevoke;
        }
        ChainIndexer.prototype.attachRecoverySinks = function ({ settlement, ...sinks }) {
          return attach.call(this, sinks);
        };
        await openAgain();
        await app.jobs.sync();
        assert.equal(lastRecovery().status, 'pending');
        await readiness(browserFor(), false);
        ChainIndexer.prototype.attachRecoverySinks = attach;
        await openAgain();
        await app.jobs.sync();
        await app.jobs.probe();
        assert.equal(lastRecovery().status, 'done');
        assert.equal(inspect('store', 'SELECT * FROM replay_quarantines').length, 1);
        assert.equal((await browserFor().call('/v1/settlement/runs/' + run.sessionId)).data.status, 'orphaned');
        await assert.rejects(replayPeer.request('GET', evidence + '/manifest'), { code: 'REORGED' });
        await readiness(browserFor(), true);

        // Re-mine the actual same purchase transaction on a different branch.
        await chain.rewind(Number(game.receipt.blockNumber) - 1);
        const remined = await chain.buy(player, ledger, game.quote);
        assert.equal(remined.logs[0].transactionHash, game.receipt.logs[0].transactionHash);
        assert.notEqual(remined.blockHash, game.receipt.blockHash);
        await chain.advance(week.end + 40, { minHeight: originalHeight });
        now = (week.end + 50) * 1000;
        await app.jobs.sync();
        assert.equal(lastRecovery().status, 'done');
        const occurrence = inspect('store', 'SELECT body,replay_eligible FROM canonical_purchases WHERE entry_id=1')[0];
        assert.equal(JSON.parse(occurrence.body).blockHash, remined.blockHash);
        assert.equal(occurrence.replay_eligible, 0);
        await assert.rejects(replayPeer.request('GET', evidence + '/' + manifestRoot + '/0'), { code: 'REORGED' });
        await readiness(browserFor(), true);

        const newPlayer = browserFor();
        await newPlayer.login(1, 0);
        const unexposed = await buy(newPlayer, 1, 0, 1n);
        await chain.finalize();
        now = Math.max(now, (Number((await chain.rpc('eth_getBlockByNumber', ['latest'])).timestamp) + 1) * 1000);
        await app.jobs.sync();
        await chain.rewind(Number(unexposed.receipt.blockNumber) - 1);
        const replacement = await chain.buy(player, ledger, unexposed.quote);
        await chain.finalize();
        await app.jobs.sync();
        assert.equal(lastRecovery().status, 'done');
        assert.notEqual(replacement.blockHash, unexposed.receipt.blockHash);
        const admitted = inspect('store', 'SELECT body,replay_eligible FROM canonical_purchases WHERE entry_id=2')[0];
        assert.equal(JSON.parse(admitted.body).blockHash, replacement.blockHash);
        assert.equal(admitted.replay_eligible, 1);
        const started = await newPlayer.call('/v1/runs/start', { entryId: '2', requestId: 'remine-start' });
        assert.equal(started.status, 200, started.body);
      } finally {
        ChainIndexer.prototype.attachRecoverySinks = attach;
        PaidRuntime.prototype.revealForVerifier = reveal;
        Settlement.prototype.reconcileCanonicalRecovery = settlementRevoke;
        SessionStore.prototype.reconcileCanonicalRecovery = revoke;
        SessionStore.prototype.completeCanonicalRecovery = complete;
      }
      console.log('PASS assembled SQLite recovery with lost revoke and completion ACKs, missing sink, settlement rollback, seed/purchase reorgs, re-mining, stale page/build refusal and quarantine');
    }

    console.log(`PASS local chain-1 EVM: independent replay of ${ended.distanceM} m, two attestations, relay, 8 IMD payout, Royal revive and expiry, persistent skin`);
    console.log('PASS readiness and backpressure: missing settings, approvals, storage, witness, custody, signer, eligibility, broadcast and pre-ACK concurrency');
  } finally {
    await app?.close();
    await Promise.allSettled(active.map(proc => proc.close()));
  }
}
