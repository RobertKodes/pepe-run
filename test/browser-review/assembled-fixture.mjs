// TEST ONLY. Derived from test/integration/lifecycle.mjs at assembled baseline.
// Real application, SQLite, contract EVM and separate verifier processes; synthetic RPC, custody, approvals and signer transport.
import assert from 'node:assert/strict';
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
import { localChain } from '../integration/local-chain.mjs';

const secret = () => '0x' + randomBytes(32).toString('hex');
const roles = ['replay-verifier', 'score-authority'];
const json = out => new Response(out.body, out);
const UNIT = 10n ** 18n;

async function spawnRole(role, clock, fetchFixture) {
  const child = fork(fileURLToPath(new URL('../integration/role-child.mjs', import.meta.url)), [role], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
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

export async function assembledFixture(dir, publicRoot, review) {
  const epoch = epochOf(1_795_900_000);
  const week = epochWindow(epoch);
  const genesis = week.start + 3600;
  const chain = await localChain(genesis);
  const auth = testKey(), relay = testKey(), deploymentKey = await newKey();
  const deployer = { ...deploymentKey, signDigest: digest => sign(digest, deploymentKey.priv) };
  const identity = key(), player = { address: identity.wallet, signDigest: digest => sign(digest, identity.secret) };
  let now = genesis * 1000;
  let online = true, custodyOnline = true, kmsOnline = true, stale = false, storage = true, eligible = true, roleEligible = true, relayAllowed = true;
  const approvals = Object.fromEntries(APPROVALS.map(name => [name, true]));
  const clock = () => now, move = ms => { now += ms; };
  const net = peerNet(clock, chain);
  const active = [];
  let app;
  try {
    for (const role of roles) active.push(await spawnRole(role, clock, net.fetch));
    const [replay, score] = active;
    assert.equal(new Set([process.pid, replay.pid, score.pid]).size, 3);
    assert.notEqual(replay.address, score.address);
    for (const signer of [deployer, relay, player]) await chain.fund(signer);
    const verifier = (await chain.deploy(deployer, 'RunVerifier')).contractAddress;
    const contract = await chain.deploy(deployer, 'RunArcade', [verifier, auth.address, score.address, replay.address, MAINNET_IMD]);
    const ledger = contract.contractAddress;
    assert.ok(ledger);
    await chain.mint(deployer, player.address, 30n * UNIT);
    await chain.finalize();
    now = (Number((await chain.rpc('eth_getBlockByNumber', ['latest', false])).timestamp) + 1) * 1000;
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
    net.server('eligibility', {
      '/v1/eligibility/player': request => { const facts = checkDomain(request); assert.equal(facts.wallet, player.address); return { allowed: eligible }; },
      '/v1/eligibility/assess': request => { checkDomain(request); return {
        decision: 'approved', expiresAt: week.end, providerId: 'fixture', assessmentId: 'fixture-eligibility',
        evidenceHash: keccakText('test evidence'), ageAtLeast: 18, jurisdiction: 'US',
        assessments: { age: 'approved', location: 'approved', sanctions: 'approved' },
      }; },
      '/v1/eligibility/verify': request => { checkDomain(request); return { allowed: eligible }; },
      '/v1/eligibility/score': request => { checkDomain(request); return { allowed: eligible }; },
      '/v1/eligibility/attest': request => {
        const input = checkDomain(request);
        assert.equal(input.role, request.peer);
        attestations.push(input);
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
    await readiness(browserFor(), false, 'SERVICES_NOT_APPROVED');
    online = true;
    custodyOnline = false;
    await readiness(browserFor(), false, 'SERVICES_NOT_APPROVED');
    custodyOnline = true;
    kmsOnline = false;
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
      await chain.approve(player, ledger, tokens * UNIT);
      await chain.buy(player, ledger, quote.data);
    }
    await buy(playerBrowser, 2, 7, 5n);
    await playerBrowser.login(3, 21);
    await buy(playerBrowser, 3, 21, 10n);
    await playerBrowser.login(1, 0);
    await buy(playerBrowser, 1, 0, 1n);
    await chain.finalize();
    now = (Number((await chain.rpc('eth_getBlockByNumber', ['latest', false])).timestamp) + 1) * 1000;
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
    const record = await witnessReader.record(run.sessionId);
    assert.equal(record.events[0].seq, 1);
    assert.ok(record.terminalRoot);

    roleEligible = false;
    assert.deepEqual(await replay.request('step'), ['unavailable']);
    assert.deepEqual(await score.request('step'), ['incomplete']);
    assert.equal(attestations.length, 1);
    roleEligible = true;
    move(5001);
    assert.deepEqual(await replay.request('step'), ['verified']);
    assert.deepEqual(await score.request('step'), ['verified']);
    assert.equal(new Set(attestations.map(row => row.role)).size, 2);
    assert.equal(new Set(attestations.map(row => row.digest)).size, 1);
    await app.jobs.project();
    const pending = await playerBrowser.call('/v1/projections/leaderboard', { epoch: String(epoch), finality: 'pending' });
    assert.equal(pending.data.data.items[0].entryId, '1', pending.body);
    const achievements = await playerBrowser.call('/v1/projections/achievements', { wallet: player.address });
    assert.ok(achievements.data.data.items.find(item => item.id === 'royal-revive')?.unlocked, achievements.body);
    await app.jobs.discover();
    relayAllowed = false;
    await app.jobs.relay();
    assert.equal(await chain.rpc('eth_getTransactionCount', [relay.address, 'latest']), '0x0');
    relayAllowed = true;
    await app.jobs.relay();
    assert.equal(await chain.rpc('eth_getTransactionCount', [relay.address, 'latest']), '0x1');
    await chain.finalize();
    await app.jobs.relay();
    await app.jobs.sync();
    const leaderboard = await playerBrowser.call('/v1/projections/leaderboard', { epoch: String(epoch) });
    assert.equal(leaderboard.data.data.items[0].wallet, player.address, leaderboard.body);
    const relayStatus = await playerBrowser.call('/v1/settlement/runs/' + run.sessionId);
    assert.equal(relayStatus.data.status, 'recorded', relayStatus.body);
    assert.equal((await playerBrowser.call('/v1/settlement/runs/' + run.sessionId + '/relay', {})).status, 405);

    await review({ app, chain, player, identity, deployment: options.deployment, clock, move, epoch, week, APPROVALS, approvals });
  } finally {
    await app?.close();
    await Promise.allSettled(active.map(proc => proc.close()));
  }
}
