import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { AdmissionService, createSeedCustody } from '../../backend/admission/index.mjs';
import { PaidRuntime, createRuntimeClock } from '../../backend/runtime/index.mjs';
import { SEED_BLOCK_OFFSET } from '../../backend/protocol/index.mjs';
import { RULES_HASH } from '../../backend/protocol/rules.mjs';
import { ApiError, createApi } from '../api/index.mjs';
import { createPaidGate } from '../api/readiness.mjs';
import { ChainIndexer, createRuntimeEntryResolver, JsonRpcClient, ProviderQuorum, validateConfig } from '../indexer/index.mjs';
import { mountProjectionReads } from '../projections/api.mjs';
import { Projections, createVerifiedTerminalSource } from '../projections/index.mjs';
import { Settlement, SettlementChain } from '../settlement/index.mjs';
import { createSettlementHandler } from '../settlement/application.mjs';
import { createRemoteSigner, createPublicClient, createWitnessClient, createWitnessRecordClient,
  runtimeFromPaidRuntime } from '../verifier/transport.mjs';
import { maskImmutables } from '../../web/js/chain/contract.mjs';
import { PINNED } from '../../web/js/chain/pinned.mjs';
import { missingPaid, validatePaid } from './config.mjs';
import { APPROVALS, createOperatorAdapters } from './operator.mjs';
import { createProofs } from './proofs.mjs';

const componentCode = code => /^[A-Z_]{1,64}$/.test(code ?? '') ? code : 'UNAVAILABLE';
const boundedLoop = (interval, step, fault) => {
  let stopped = false, timer, pending;
  function next() {
    pending = Promise.resolve().then(step).catch(error => fault(componentCode(error.code))).finally(() => {
      if (!stopped) timer = setTimeout(next, interval);
    });
  }
  next();
  return async () => { stopped = true; clearTimeout(timer); await pending; };
};

function mountPublic(api, { settlement, status, deployment }) {
  const relay = settlement && createSettlementHandler(settlement);
  return {
    ...api,
    async handle(request, existingLease) {
      const path = request.path.split('?')[0];
      if (!['/v1/health', '/v1/config'].includes(path) && !path.startsWith('/v1/settlement/')) {
        return api.handle(request, existingLease);
      }
      let lease = existingLease;
      try {
        lease ??= api.begin(request);
        // The public journal is read-only. Discovery and verification run in bounded workers.
        if (request.method !== 'GET' || request.body?.length) throw new ApiError('METHOD_NOT_ALLOWED');
        if (path.startsWith('/v1/settlement/')) {
          if (!relay) throw new ApiError('UNAVAILABLE');
          return await relay(request);
        }
        const ready = await status();
        return {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
          body: JSON.stringify(path === '/v1/health'
            ? { ok: true, freePlay: true, paidReady: ready.enabled, paidReasons: ready.reasons }
            : { chainId: 1, rulesHash: RULES_HASH, deployment, freePlay: true, paidReady: ready.enabled }),
        };
      } catch (error) { return api.errorReply(error); }
      finally { lease?.release(); }
    },
  };
}

export async function createApplication(config = {}, {
  publicRoot, fetchImpl = globalThis.fetch, clock = Date.now,
  monotonicClock = () => performance.now(), onFault = () => {},
} = {}) {
  config ??= {};
  const allowedOrigins = (config.allowedOrigins ?? []).filter(origin => origin != null);
  const missing = missingPaid(config);
  let api;
  const finishApi = options => {
    const underlying = createApi({ ...options, allowedOrigins, clock, monotonicClock });
    let closed;
    const base = { ...underlying, close: () => closed ??= underlying.close() };
    const projections = mountProjectionReads(base, { projections: options.projections, allowedOrigins });
    const gate = createPaidGate({ ...options, clock });
    const mounted = mountPublic(projections, {
      settlement: options.settlement, deployment: options.deployment ?? null,
      async status() {
        const result = await gate.inspect();
        if (!options.startWitness) {
          result.enabled = false;
          result.reasons.push({ code: 'WITNESS_ANCHOR_UNAVAILABLE', component: 'witness' });
        }
        return result;
      },
    });
    const pending = new Set();
    const track = handle => async (...args) => {
      const task = handle(...args);
      pending.add(task);
      try { return await task; } finally { pending.delete(task); }
    };
    return {
      ...mounted,
      handle: track(mounted.handle),
      message: track(mounted.message),
      async close() {
        await mounted.close();
        await Promise.allSettled(pending);
      },
    };
  };
  if (missing.length) {
    api = finishApi({});
    return { api, missing, start() {}, async close() { await api.close(); } };
  }

  const { deployment, peerConfig, dataDir } = validatePaid(config, publicRoot);
  const domain = { chainId: 1, ledger: deployment.arcade };
  const operator = createOperatorAdapters(config, domain, fetchImpl, clock);
  if (!await operator.protectedStorage().catch(() => false)) {
    api = finishApi({});
    return { api, missing: ['verified encrypted storage'], start() {}, async close() { await api.close(); } };
  }
  const closeResources = [];
  const own = object => { closeResources.push(() => object.close()); return object; };
  const stops = [];
  let closing, started = false, accepting = false;
  const close = () => closing ??= (async () => {
    accepting = false;
    await api?.close();
    await Promise.allSettled(stops.map(stop => stop()));
    const failures = [];
    for (const release of closeResources.reverse()) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Database shutdown failed');
  })();
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const physicalData = await realpath(dataDir);
    const physicalPublic = await realpath(publicRoot);
    if (physicalData === physicalPublic || physicalData.startsWith(physicalPublic + '/')) {
      throw new Error('Private data directory must be outside the built tree');
    }
    const db = file => join(dataDir, file + '.sqlite');
    const indexConfig = validateConfig({ ...config.indexer, chainId: 1, arcade: deployment.arcade,
      verifier: deployment.verifier, databasePath: db('indexer') });
    const quorum = new ProviderQuorum(indexConfig.providers.map(p => new JsonRpcClient({ ...p, fetchImpl, allowInsecureHttp: false })));
    const chain = new SettlementChain({ ...domain, arcade: deployment.arcade, verifier: deployment.verifier,
      arcadeCodeHash: config.arcadeCodeHash, verifierCodeHash: config.verifierCodeHash, rpc: indexConfig.providers, fetchImpl });
    const proofs = createProofs();
    const timeSource = createRuntimeClock({ initialUnixMs: clock(), wallClock: clock, monotonicClock });
    let indexer;
    const canonicalReady = () => accepting && indexer?.canonicalStatus().ready === true;
    function assertCanonicalReady() {
      if (!canonicalReady()) throw new ApiError('UNAVAILABLE');
    }
    async function assertCurrentHead() {
      assertCanonicalReady();
      if ((await indexer.getFinalizedHead()).status !== 'agreed') throw new ApiError('UNAVAILABLE');
      assertCanonicalReady();
    }
    const send = chain.send.bind(chain);
    chain.send = async attempt => {
      await assertCurrentHead();
      return send(attempt);
    };
    const store = own(timeSource.openStore(db('store'), {
      purchaseContract: deployment.arcade, authorize: proofs.authorize, canonicalGuard: canonicalReady,
    }));
    const admissionKms = operator.client(config.admissionSigner.peer);
    const relayKms = operator.client(config.relaySigner.peer);
    const sign = createRemoteSigner(admissionKms, config.admissionSigner.keyId);
    const relaySign = createRemoteSigner(relayKms, config.relaySigner.keyId);
    const admission = own(new AdmissionService({
      databasePath: db('admission'), ledger: deployment.arcade, rulesHash: RULES_HASH,
      authority: { role: 'admission-authority', address: deployment.roles.admissionAuthority,
        async sign(digest) { await assertReady(); await assertCurrentHead(); return sign(digest); } },
      policySource: operator.policySource, evidenceProvider: operator.evidenceProvider,
      finalitySource: { getFinalizedHead: () => indexer.getFinalizedHead() },
      seedCustody: createSeedCustody({ keyProvider: operator.keyProvider }), clock: () => Math.floor(clock() / 1000),
    }));
    indexer = own(new ChainIndexer({ config: indexConfig, quorum, clock }));
    const witness = proofs.witness(createWitnessClient(operator.client(config.witness)));
    const witnessRecord = createWitnessRecordClient(operator.client(config.witnessRecord));
    const authority = createPublicClient({ baseUrl: config.authorities.score, fetchImpl });
    const replay = createPublicClient({ baseUrl: config.authorities.replay, fetchImpl });
    const verifierCredentials = new Map(Object.entries(peerConfig.peers).map(([id, p]) => [p.runtimeCredential, id]));
    const localReader = Symbol('local evidence reader');
    verifierCredentials.set(localReader, 'local-evidence');
    const resolver = createRuntimeEntryResolver({ indexer, admission });
    let chainReady = false, checkedAt = 0;
    let reportPending;
    function readyReport() {
      reportPending ??= (async () => {
        const [external, storage, a, r, custodyStatus, admissionKey, relayKey, witnessed] = await Promise.allSettled([
          operator.approvalReport(), operator.protectedStorage(), authority.get('/v1/health'), replay.get('/v1/health'),
          operator.keyProvider.activeKeyRef(),
          admissionKms.request('GET', '/v1/health'),
          relayKms.request('GET', '/v1/health'),
          runtime.probeWitness(),
        ]);
        const valid = result => result.status === 'fulfilled' ? result.value : null;
        const report = valid(external), now = clock();
        const signerHealthy = (value, address) => value?.ok === true && value.signer?.toLowerCase() === address.toLowerCase();
        const health = (value, role, address) => value?.role === role && signerHealthy(value, address);
        const infrastructure = valid(storage) === true;
        const components = accepting && config.relayBroadcast === true && chainReady && canonicalReady() && now - checkedAt <= indexConfig.staleAfterMs &&
          recovered && valid(witnessed) === true && runtime.admissionReady && typeof valid(custodyStatus) === 'string' &&
          signerHealthy(valid(admissionKey), deployment.roles.admissionAuthority) &&
          signerHealthy(valid(relayKey), config.relaySigner.address) && health(valid(a), 'score-authority', deployment.roles.scoreAuthority) &&
          health(valid(r), 'replay-verifier', deployment.roles.replayVerifier);
        const expiresAtMs = report?.expiresAtMs;
        return { expiresAtMs, checks: Object.fromEntries(APPROVALS.map(key => [key, report?.checks?.[key] === true &&
          (key !== 'infrastructure' || infrastructure) && (key !== 'services' || components)])) };
      })().finally(() => { reportPending = null; });
      return reportPending;
    }
    async function assertReady() {
      const report = await readyReport();
      const now = clock();
      if (!canonicalReady() || !Number.isSafeInteger(report.expiresAtMs) || report.expiresAtMs <= now || report.expiresAtMs > now + 30000 ||
          APPROVALS.some(key => report.checks[key] !== true)) throw new ApiError('PAID_DISABLED');
    }
    const readiness = { check: readyReport, async assertAllowed(session) {
      try { await assertReady(); return await operator.allowPlayer(session) === true && canonicalReady(); } catch { return false; }
    } };
    const runtime = own(new PaidRuntime({
      runtimeDbPath: db('runtime'), store, purchaseContract: deployment.arcade, chain: indexer, witness, timeSource,
      maxSessions: config.maxSessions ?? 10,
      admission: {
        async authenticate(credential) {
          const session = admission.authenticateSession(credential);
          if (session.chainId !== 1 || session.action !== 1 || session.sku !== 0 || !await readiness.assertAllowed(session)) {
            throw new ApiError('NOT_ELIGIBLE');
          }
          return session;
        },
        async resolveEntry(input) {
          assertCanonicalReady();
          const entry = await resolver.resolveEntry(input);
          if (entry) {
            const block = await indexer.finalizedBlock(BigInt(entry.entryBlock) + BigInt(SEED_BLOCK_OFFSET));
            if (!block?.finalized || block.hash !== entry.seedBlockHash) throw new ApiError('SEED_NOT_READY');
            assertCanonicalReady();
            proofs.seed(entry, block);
          }
          return entry;
        },
      },
      verifierAuth: { async authenticate(credential) { return { verifierId: verifierCredentials.get(credential) }; } },
      storageProtection: { assertProtected: operator.protectedStorage },
      recoveryAuthority: { async authorize(input) {
        const time = await operator.recovery(input);
        const session = input.session;
        if (time?.allowed !== true || time.sessionId !== session?.id || time.generation !== session?.generation) {
          throw new ApiError('UNAVAILABLE');
        }
        if (session.state === 'active') proofs.record('recovery', {
          sessionId: session.id, generation: session.generation, leaseUntil: session.lease_until,
        });
        return time;
      } },
    }));
    const runtimeApi = Object.fromEntries(['start', 'input', 'snapshot', 'disconnect', 'reconnect', 'refresh', 'finish', 'result']
      .map(name => [name, (...args) => proofs.run(() => runtime[name](...args))]));
    function evidenceVersion(id) {
      if (!accepting) throw new ApiError('UNAVAILABLE');
      const version = indexer.canonicalVersion();
      if (version === null) throw new ApiError('UNAVAILABLE');
      if (id) {
        const purchase = store.canonicalPurchase(BigInt(id).toString());
        // Audited pre-upgrade purchases may predate the canonical occurrence registry.
        if (purchase?.replayEligible === false || (!purchase && store.getSession(id).attestation_status === 'revoked')) {
          throw new ApiError('REORGED');
        }
      }
      return version;
    }
    runtimeApi.evidenceVersion = evidenceVersion;
    runtimeApi.revealForVerifier = async (id, credential) => {
      const version = evidenceVersion(id);
      const result = await runtime.revealForVerifier(id, credential);
      if (evidenceVersion(id) !== version) throw new ApiError('MANIFEST_STALE');
      return result;
    };
    runtimeApi.terminalIndex = async (...args) => {
      const version = evidenceVersion();
      const result = await runtime.terminalIndex(...args);
      if (evidenceVersion() !== version) throw new ApiError('MANIFEST_STALE');
      return result;
    };
    runtimeApi.assertAttestable = async id => {
      const version = evidenceVersion(id);
      await assertCurrentHead();
      if (evidenceVersion(id) !== version) throw new ApiError('MANIFEST_STALE');
      if (store.getSession(id).state !== 'finished') throw new ApiError('TERMINAL_UNSEALED');
      return { ok: true };
    };
    const runtimeReader = runtimeFromPaidRuntime(runtimeApi, localReader);
    const terminalSource = createVerifiedTerminalSource({
      config: { ...domain, authorityAddress: deployment.roles.scoreAuthority, replayVerifierAddress: deployment.roles.replayVerifier },
      runtime: runtimeReader, chain: chain.evidence, witness: witnessRecord, authority, replay,
    });
    const projections = own(new Projections({ indexer, databasePath: db('projections'), terminalSource, clock }));
    const publication = client => ({ get: id => client.get('/v1/evidence/' + id) });
    const settlement = own(new Settlement({
      path: db('settlement'), chain,
      sources: { runtime: runtimeReader, witness: witnessRecord, authority: publication(authority), replay: publication(replay),
        eligibility: { async check(input) {
          try { await assertReady(); return await operator.allowScore(input) === true && canonicalReady(); } catch { return false; }
        } } },
      signer: { address: config.relaySigner.address, async signDigest(digest) {
        await assertReady();
        if (!await operator.allowBroadcast({ ...domain, signer: config.relaySigner.address })) throw new ApiError('PAID_DISABLED');
        await assertCurrentHead();
        return relaySign(digest);
      } },
      limits: config.relayLimits, broadcast: config.relayBroadcast === true, allowMainnet: config.relayBroadcast === true,
      now: () => Math.floor(clock() / 1000),
      async approveBroadcast(input) {
        try { await assertReady(); return await operator.allowBroadcast(input) === true && canonicalReady(); } catch { return false; }
      },
    }));
    indexer.attachRecoverySinks({ store: proofs.indexerSink(store), admission, projections, settlement });
    const admissionApi = Object.fromEntries(['requestChallenge', 'createSession', 'authenticateSession', 'requestAdmission'].map(name =>
      [name, async (...args) => {
        if (name === 'authenticateSession') return admission[name](...args);
        await assertReady();
        const result = await admission[name](...args);
        assertCanonicalReady();
        return result;
      }]));
    admissionApi.cleanup = () => admission.cleanup();
    api = finishApi({ admission: admissionApi, runtime: runtimeApi, indexer, readiness, startWitness: witness, peerConfig,
      projections, settlement, deployment });
    let identityReady = false, recovered = false;
    async function sync() {
      try {
        if (!identityReady) {
          const { head } = await indexer.start();
          const roles = await chain.identity(head);
          if (roles.admission !== deployment.roles.admissionAuthority || roles.authority !== deployment.roles.scoreAuthority ||
              roles.replay !== deployment.roles.replayVerifier) throw new ApiError('ROLE_MISMATCH');
          if (chain.verifierCodeHash !== PINNED.RunVerifier.runtimeBytecodeKeccak256 ||
              maskImmutables(await chain.quorum.code(deployment.arcade, head.hash)).maskedHash !== PINNED.RunArcade.runtimeBytecodeKeccak256) {
            throw new ApiError('CODE_MISMATCH');
          }
          identityReady = true;
        }
        const result = await indexer.syncOnce({ maxPages: Math.min(indexConfig.maxPagesPerSync, 2) });
        const projection = projections.sync({ limit: 500 });
        chainReady = result.caughtUp && projection.caughtUp === true && canonicalReady();
        checkedAt = clock();
      } catch (error) { chainReady = false; throw error; }
    }
    async function tickRuntime() { return proofs.run(() => runtime.tickAll()); }
    async function probe() {
      await runtime.probeWitness();
      if (!recovered && chainReady && canonicalReady()) {
        try { await proofs.run(() => runtime.recover()); recovered = true; }
        catch (error) { onFault('recovery', componentCode(error.code)); }
      }
    }
    const jobs = { sync, tickRuntime, probe, project: () => projections.refreshTerminals({ limit: 5 }),
      discover: () => settlement.discover({ limit: 10, pages: 1 }), relay: () => settlement.tick() };
    return { api, missing, close, jobs,
      start({ schedule = true } = {}) {
        if (started || closing) throw new Error('Composition already started or closed');
        started = true;
        accepting = true;
        if (schedule) {
          const intervals = { sync: 4000, tickRuntime: 16, probe: 2000, project: 2500, discover: 2500, relay: 5000 };
          for (const [name, step] of Object.entries(jobs)) {
            stops.push(boundedLoop(intervals[name], step, code => onFault(name, code)));
          }
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
