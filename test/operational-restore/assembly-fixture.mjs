// FIXTURE ONLY. Real assembly and SQLite over the committed local EVM and authenticated in-process
// transports. Ephemeral signers, synthetic approvals/custody, no sockets, accounts or live services.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { localChain } from '../integration/local-chain.mjs';
import { createApplication } from '../../services/main/application.mjs';
import { APPROVALS } from '../../services/main/operator.mjs';
import { createPeerHandler, createPeerClient, createRuntimeEvidenceClient } from '../../services/verifier/transport.mjs';
import { witnessRoutes } from '../../services/verifier/service.mjs';
import { LiveWitness } from '../../services/verifier/witness.mjs';
import { verifyTerminal } from '../../services/verifier/replay.mjs';
import { SettlementChain } from '../../services/settlement/chain.mjs';
import { testKey } from '../../services/settlement/check-chain.mjs';
import { signTransaction } from '../../services/settlement/codec.mjs';
import { encodeCall } from '../../web/js/chain/abi.mjs';
import { newKey } from '../../web/js/chain/test/fixture.mjs';
import { browser, key, ORIGIN, sign } from '../../services/api/test/fixture.mjs';
import { epochOf, epochWindow, keccak256, keccakText } from '../../backend/protocol/index.mjs';
import { domainSeparator, seedCommitment } from '../../backend/protocol/hashing.mjs';
import { packMasks, windowDigest, sealDigest } from '../../backend/protocol/portable-inputs.mjs';
import { ScoreReservationStore } from '../../backend/store/score-reservations.mjs';
import { MAINNET_IMD } from '../../services/indexer/abi.mjs';

const secret = () => '0x' + randomBytes(32).toString('hex');
export const readRows = (dir, name, sql, ...values) => {
  const db = new DatabaseSync(join(dir, name + '.sqlite'), { readOnly: true });
  try { return db.prepare(sql).all(...values).map(r => ({ ...r })); } finally { db.close(); }
};

export async function assemblyFixture(t) {
  const scratch = join(process.cwd(), 'test/scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'durable-assembly-'));
  const publicRoot = join(root, 'public'), dataDir = join(root, 'main'), signerDir = join(root, 'signer');
  for (const path of [publicRoot, dataDir, signerDir]) mkdirSync(path);
  const resources = [], holds = [], routes = new Map(), peers = new Map(), publications = new Map(), sends = [];
  t.after(async () => {
    for (const hold of holds) hold.release.resolve();
    const errors = [];
    for (const resource of resources.reverse()) { try { await resource.close(); } catch (e) { errors.push(e); } }
    rmSync(root, { recursive: true, force: true });
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup');
  });
  const own = resource => { resources.push(resource); return resource; };
  const epoch = epochOf(1_795_900_000), week = epochWindow(epoch), genesis = week.start + 3600;
  const chain = await localChain(genesis);
  let now = genesis * 1000, app;
  const clock = () => now;
  const align = async () => { now = Math.max(now, (Number((await chain.rpc('eth_getBlockByNumber', ['latest'])).timestamp) + 1) * 1000); };
  const auth = testKey(), relay = testKey(), score = testKey(), replay = testKey();
  const deploymentKey = await newKey(), deployer = { ...deploymentKey, signDigest: digest => sign(digest, deploymentKey.priv) };
  const identity = key(), player = { address: identity.wallet, signDigest: digest => sign(digest, identity.secret) };
  for (const signer of [deployer, relay, player]) await chain.fund(signer);
  const verifier = (await chain.deploy(deployer, 'RunVerifier')).contractAddress;
  const deployed = await chain.deploy(deployer, 'RunArcade', [verifier, deployer.address, MAINNET_IMD]);
  const ledger = deployed.contractAddress, domain = { chainId: 1, ledger };
  const rolesTx = await signTransaction({ chainId: 1,
    nonce: BigInt(await chain.rpc('eth_getTransactionCount', [deployer.address, 'latest'])),
    tip: 1000000000n, fee: 10000000000n, gas: 1000000n, to: ledger,
    data: encodeCall('configureRoles(address,address,address)', ['address', 'address', 'address'], [auth.address, score.address, replay.address]) }, deployer);
  const rolesHash = await chain.rpc('eth_sendRawTransaction', [rolesTx.raw]);
  assert.equal((await chain.rpc('eth_getTransactionReceipt', [rolesHash])).status, '0x1');
  await chain.mint(deployer, player.address, 20n * 10n ** 18n);
  await chain.finalize(); await align();
  const timeAnchor = now;
  const link = (host, selfId = 'main') => {
    const p = { baseUrl: 'https://' + host + '.test', selfId, peerId: host, secret: secret() };
    peers.set(host, { ...peers.get(host), [selfId]: p.secret });
    return p;
  };
  const runtimePeer = link('runtime', 'fixture-verifier');
  const runtimePeer2 = link('runtime', 'fixture-score');
  const config = {
    allowedOrigins: [ORIGIN], dataDir, relayBroadcast: true,
    deployment: { schema: 'peperun.deployment-config/1', chainId: 1, token: { address: MAINNET_IMD },
      roles: { admissionAuthority: auth.address, scoreAuthority: score.address, replayVerifier: replay.address },
      deployed: { RunArcade: ledger, RunVerifier: verifier } },
    indexer: { deploymentBlock: Number(deployed.blockNumber), providers: [
      { name: 'rpc-a', url: 'https://rpc-a.test' }, { name: 'rpc-b', url: 'https://rpc-b.test' }] },
    runtimePeers: { selfId: 'runtime', peers: { 'fixture-verifier': { secret: runtimePeer.secret }, 'fixture-score': { secret: runtimePeer2.secret } } },
    witness: link('replay'), witnessRecord: link('replay', 'main-read'),
    authorities: { replay: 'https://replay.test', score: 'https://score.test' },
    approvals: link('approvals'), eligibility: link('eligibility'), custody: link('custody'), supervisor: link('supervisor'),
    admissionSigner: { peer: link('admission-kms'), keyId: 'fixture-admission' },
    relaySigner: { peer: link('relay-kms'), keyId: 'fixture-relay', address: relay.address },
    relayLimits: { gas: '1000000', fee: '100000000000' },
    arcadeCodeHash: keccak256(await chain.rpc('eth_getCode', [ledger, 'latest'])),
    verifierCodeHash: keccak256(await chain.rpc('eth_getCode', [verifier, 'latest'])),
    // Portable relay ingestion is driven directly below; this fixture does not deploy LiveInputs.
    portableEvidence: { journal: testKey().address },
  };
  function server(host, endpoints, extra = []) {
    const registered = peers.get(host) ?? {};
    routes.set(host + '.test', createPeerHandler({ selfId: host, peers: registered, clock,
      routes: [...Object.entries(endpoints).map(([path, run]) => ({
        method: path.endsWith('/health') ? 'GET' : 'POST', path: new RegExp('^' + path + '$'), peers: Object.keys(registered), run,
      })), ...extra] }));
  }
  const approval = { reference: 'fixture-only', hash: keccakText('restore fixture approval'), status: 'approved',
    approvedAt: genesis, expiresAt: week.end + 604800 };
  server('approvals', {
    '/v1/approvals/report': () => ({ expiresAtMs: now + 15000, checks: Object.fromEntries(APPROVALS.map(n => [n, true])) }),
    '/v1/approvals/relay': () => ({ allowed: true }),
    '/v1/approvals/policy': () => ({ policyId: 'fixture-only', operator: 'fixture', version: '1', status: 'approved',
      provisionedAt: genesis, approvedAt: genesis, expiresAt: week.end + 604800, allowedOrigins: [ORIGIN], jurisdictions: ['DE'],
      eligibility: { minAge: 18, requiredAssessments: ['age', 'location', 'sanctions'] },
      termsHash: keccakText('fixture terms'), privacyHash: keccakText('fixture privacy'), pepeRightsEvidence: approval,
      legalApproval: approval, securityApproval: approval,
      royal: { samePaidRanking: true, expiresWeekly: true, advantageDisclosureHash: keccakText('fixture royal') } }),
  });
  server('eligibility', {
    '/v1/eligibility/player': () => ({ allowed: true }), '/v1/eligibility/score': () => ({ allowed: true }),
    '/v1/eligibility/verify': () => ({ allowed: true }),
    '/v1/eligibility/assess': () => ({ decision: 'approved', expiresAt: week.end, providerId: 'fixture', assessmentId: 'fixture',
      evidenceHash: keccakText('fixture evidence'), ageAtLeast: 18, jurisdiction: 'DE',
      assessments: { age: 'approved', location: 'approved', sanctions: 'approved' } }),
  });
  const seedKey = randomBytes(32).toString('hex');
  server('custody', { '/v1/custody/active': () => ({ keyRef: 'fixture' }), '/v1/custody/key': ({ body }) => ({ keyRef: body.input.keyRef, key: seedKey }) });
  server('supervisor', { '/v1/infrastructure/storage': () => ({ allowed: true }),
    '/v1/infrastructure/recover': ({ body: { input } }) => ({ allowed: true, sessionId: input.sessionId,
      generation: input.generation, elapsedMs: now - input.startedMs, nowMs: now }) });
  for (const [name, signer] of [['admission', auth], ['relay', relay]]) {
    server(name + '-kms', { '/v1/health': () => ({ ok: true, signer: signer.address }),
      '/v1/sign': async ({ body }) => ({ signature: await signer.signDigest(body.digest) }) });
  }
  const witness = own(new LiveWitness(join(root, 'independent-witness.sqlite'), { clock }));
  server('replay', {}, witnessRoutes(witness, ['main'], ['main-read'], { clock }));
  const publicResponse = (hostname, path) => {
    const signer = hostname === 'replay.test' ? replay : score, role = hostname === 'replay.test' ? 'replay-verifier' : 'score-authority';
    if (path === '/v1/health') return Response.json({ ok: true, role, signer: signer.address });
    if (path.startsWith('/v1/evidence/')) return Response.json(publications.get(path.split('/').at(-1))?.[role] ?? null);
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : {};
    let response;
    if (u.hostname.startsWith('rpc-')) {
      if (body.method === 'eth_sendRawTransaction') sends.push(body.params[0]);
      response = await chain.network(init.body);
    } else if (['replay.test', 'score.test'].includes(u.hostname) && (response = publicResponse(u.hostname, u.pathname))) {
      // Public health/attestations from fixture independent replay results.
    } else {
      const route = routes.get(u.hostname);
      assert.ok(route, 'Unexpected fixture route ' + u.hostname);
      const out = await route({ method: init.method ?? 'GET', path: u.pathname, headers: init.headers ?? {}, body: init.body ?? '', clientId: 'fixture-peer' });
      response = new Response(out.body, out);
    }
    const hold = holds.find(h => !h.used && h.match({ url: u, body }));
    if (hold) {
      hold.used = true;
      const bytes = new Uint8Array(await response.arrayBuffer());
      // Fetch has returned successfully before the fence; suspend body delivery to exercise the
      // actual post-await store/ACK boundary, not just the network response guard.
      response = new Response(new ReadableStream({ async start(controller) {
        hold.reached.resolve(); await hold.release.promise; controller.enqueue(bytes); controller.close();
      } }), { status: response.status, headers: response.headers });
    }
    return response;
  };
  const options = { publicRoot, fetchImpl, clock, monotonicClock: () => now - timeAnchor };
  const mount = a => { app = a; routes.set('runtime.test', r => app.api.handle(r)); return a; };
  mount(own(await createApplication(config, options)));
  app.start({ schedule: false }); await app.jobs.sync(); await app.jobs.probe();
  const reader = createRuntimeEvidenceClient(createPeerClient({ ...runtimePeer, fetchImpl, clock }), { clock, domain });
  const chainConfig = { ...domain, arcade: ledger, verifier, arcadeCodeHash: config.arcadeCodeHash,
    verifierCodeHash: config.verifierCodeHash, rpc: config.indexer.providers, fetchImpl };
  const evidenceChain = new SettlementChain(chainConfig).evidence;
  const separator = domainSeparator(domain);
  const journals = Object.fromEntries(['score-authority', 'replay-verifier'].map(role => [role,
    new ScoreReservationStore(join(signerDir, role + '.sqlite'), { role, domainSeparator: separator })]));
  let signersClosed = false;
  const closeSigners = () => { if (!signersClosed) { signersClosed = true; for (const journal of Object.values(journals)) journal.close(); } };
  own({ close: closeSigners });
  const guest = () => browser(app.api, identity, randomUUID());
  const startRun = async () => {
    const b = guest(); await b.login();
    const quote = await b.call('/v1/admission/quote', { action: 1, sku: 0 });
    assert.equal(quote.status, 200, quote.body);
    await chain.approve(player, ledger, 10n ** 18n); await chain.buy(player, ledger, quote.data);
    await chain.finalize(); await align(); await app.jobs.sync(); await app.jobs.probe();
    const id = readRows(app.writer.token.dir, 'store', 'SELECT entry_id FROM purchases ORDER BY CAST(entry_id AS INTEGER) DESC LIMIT 1')[0].entry_id;
    const opened = await b.call('/v1/runs/start', { entryId: id, requestId: 'restore-' + id });
    assert.equal(opened.status, 200, opened.body);
    const run = { sessionId: opened.data.sessionId, token: opened.data.token };
    const ack = await b.call('/v1/runs/input', { ...run, events: [{ seq: 1, action: 'jump_start', clientTick: 0 }] });
    assert.equal(ack.status, 200, ack.body);
    return { b, run, id, ack: ack.data };
  };
  const finish = async active => {
    const out = await active.b.call('/v1/runs/finish', active.run); assert.equal(out.status, 200, out.body);
    const document = await reader.reveal(active.run.sessionId), records = {};
    for (const [role, signer] of [['score-authority', score], ['replay-verifier', replay]]) {
      const verified = await verifyTerminal({ sessionId: active.run.sessionId, runtime: document,
        witness: witness.record(active.run.sessionId), chain: evidenceChain, config: domain });
      journals[role].claimScore({ domainSeparator: separator, sessionId: active.run.sessionId,
        digest: verified.digest, terminalRoot: witness.record(active.run.sessionId).terminalRoot });
      records[role] = { ...verified, role, status: 'verified', signer: signer.address, signature: await signer.signDigest(verified.digest) };
    }
    publications.set(active.run.sessionId, records);
    return document;
  };
  async function portableRecord(entryId) {
    const store = app.portable.store, d = store.domain, nonce = '1', seedSecret = secret(), startTime = Math.floor(now / 1000) - 3;
    const commitment = seedCommitment({ chainId: 1, ledger, wallet: player.address, nonce, seedSecret });
    const initial = store.begin({ entryId, wallet: player.address, seedCommitment: commitment, startTime, startBlock: 20,
      purchase: { sku: 'game', txHash: keccakText('fixture portable purchase'), logIndex: 0, blockNumber: 19 } });
    const window = { ...d, entryId, number: 0, fromTick: 0, ticks: 60, packedMasks: packMasks(new Uint8Array(60)),
      previousPrefix: initial.initialPrefix, deadline: startTime + 30 };
    const receipt = store.appendWindow({ ...window, signature: await player.signDigest(windowDigest(window)), observedAt: startTime + 1, observedBlock: 21 });
    store.acknowledge(entryId, player.address, 0);
    const seal = { ...d, entryId, finalTick: 60, previousPrefix: receipt.prefix, deadline: startTime + 30 };
    store.seal({ ...seal, signature: await player.signDigest(sealDigest(seal)), observedAt: startTime + 2, observedBlock: 22 });
    store.releaseOpening({ entryId, nonce, seedSecret });
    return store.exportRecord(entryId);
  }
  return { root, publicRoot, dataDir, signerDir, config, options, chain, chainConfig, ledger, domain, week, epoch, player, relay,
    clock, align, reader, guest, startRun, finish, portableRecord, separator, journals, closeSigners, own, mount, witness, sends,
    get app() { return app; },
    hold(match) { const h = { match, reached: Promise.withResolvers(), release: Promise.withResolvers() }; holds.push(h); return h; },
  };
}
