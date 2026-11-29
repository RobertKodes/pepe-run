import { mkdir, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { AdmissionService, createSeedCustody } from '../../backend/admission/index.mjs';
import { PaidRuntime, createRuntimeClock } from '../../backend/runtime/index.mjs';
import { SEED_BLOCK_OFFSET } from '../../backend/protocol/index.mjs';
import { RULES_HASH } from '../../backend/protocol/rules.mjs';
import { ApiError } from '../api/index.mjs';
import { ChainIndexer, createRuntimeEntryResolver, JsonRpcClient, ProviderQuorum, validateConfig } from '../indexer/index.mjs';
import { Projections, createVerifiedTerminalSource } from '../projections/index.mjs';
import { Settlement, SettlementChain } from '../settlement/index.mjs';
import { createRemoteSigner, createPublicClient, createWitnessClient, createWitnessRecordClient,
  runtimeFromPaidRuntime } from '../verifier/transport.mjs';
import { createEvidencePager } from '../verifier/evidence-pages.mjs';
import { PortableInputStore } from '../../backend/store/portable-inputs.mjs';
import { entryIdOf } from '../../backend/protocol/hashing.mjs';
import { maskImmutables } from '../../web/js/chain/contract.mjs';
import { PINNED } from '../../web/js/chain/pinned.mjs';
import { missingPaid, validatePaid } from './config.mjs';
import { APPROVALS, createOperatorAdapters } from './operator.mjs';
import { createProofs } from './proofs.mjs';
import { attachRecovery, createCanonicalGuard } from './canonical.mjs';
import { createAssembledApi } from './public.mjs';
import { createRelayPolicy } from './relay.mjs';
import { createWriterGate, claimWriter, releaseWriter, readWriter, openFencedStore,
  DATABASE_FILES, OPTIONAL_DATABASE_FILES } from '../../backend/store/recovery/index.mjs';

/**
 * Player-retrievable timed transcript: a durable SQLite store on the private data directory plus a public pager.
 * The LiveInputs journal address is an owner-supplied deployment value (config.portableEvidence.journal); without it
 * nothing is composed and the API answers UNAVAILABLE. The relay drives begin/appendWindow/seal from journal logs,
 * and the admission seed custodian calls releaseOpening after the seal (OPERATOR_DEPENDENCIES in every export).
 */
export function createPortableEvidence({ path, journal, ledger, clock = Date.now }) {
  if (!journal) return null;
  const store = new PortableInputStore(path, { chainId: 1, journal, ledger, clock });
  const pager = createEvidencePager({ kind: 'portable', clock,
    load: id => store.exportRecord(entryIdOf(id)), version: id => store.version(entryIdOf(id)) });
  return Object.freeze({ store, pager, close: () => store.close() });
}

const componentCode = code => /^[A-Z_]{1,64}$/.test(code ?? '') ? code : 'UNAVAILABLE';
const boundedLoop = (interval, step, fault, gate = () => true) => {
  let stopped = false, timer, pending;
  function next() {
    pending = Promise.resolve().then(() => { if (!gate()) throw Object.assign(new Error('FENCED'), { code: 'FENCED' }); return step(); }).catch(error => fault(componentCode(error.code))).finally(() => {
      if (!stopped) timer = setTimeout(next, interval);
    });
  }
  next();
  return async () => { stopped = true; clearTimeout(timer); await pending; };
};

export async function createApplication(config = {}, {
  publicRoot, fetchImpl = globalThis.fetch, clock = Date.now,
  monotonicClock = () => performance.now(), onFault = () => {}, writerToken = null, recoveryHold = false,
} = {}) {
  let writer = createWriterGate(writerToken);
  const transport = fetchImpl;
  // Check at actual dispatch, including requests reached after async authorization/head/signing work.
  fetchImpl = async (...args) => {
    writer.assert();
    const result = await transport(...args);
    writer.assert();
    return result;
  };
  config ??= {};
  const allowedOrigins = (config.allowedOrigins ?? []).filter(origin => origin != null);
  const missing = missingPaid(config);
  let api;
  const finishApi = options => createAssembledApi(options, { allowedOrigins, clock, monotonicClock });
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
  const databases = new Set();
  const openStore = construct => own(openFencedStore(writer, construct, { onOpen(path) {
    const name = basename(path, '.sqlite');
    if (![...DATABASE_FILES, ...OPTIONAL_DATABASE_FILES].includes(name)) throw new Error('Uninventoried assembly database');
    databases.add(name);
  } }));
  const stops = [];
  let closing, started = false, accepting = false, ownsWriter = false;
  const close = () => closing ??= (async () => {
    accepting = false;
    await api?.close();
    await Promise.allSettled(stops.map(stop => stop()));
    const failures = [];
    for (const release of closeResources.reverse()) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Database shutdown failed');
    if (ownsWriter) releaseWriter(writer.token);
  })();
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const physicalData = await realpath(dataDir);
    const physicalPublic = await realpath(publicRoot);
    if (physicalData === physicalPublic || physicalData.startsWith(physicalPublic + '/')) {
      throw new Error('Private data directory must be outside the built tree');
    }
    if (writerToken && await realpath(writerToken.dir) !== physicalData) throw new Error('Writer token is for another directory');
    // The restore marker survives orderly restarts too; switching entry points cannot reopen purchases.
    recoveryHold ||= typeof readWriter(dataDir).restoredFrom === 'string';
    writer = createWriterGate(writerToken ?? claimWriter(dataDir, 'main:' + randomUUID(), { clock }));
    writer.assert();
    ownsWriter = true;
    const db = file => join(dataDir, file + '.sqlite');
    const indexConfig = validateConfig({ ...config.indexer, chainId: 1, arcade: deployment.arcade,
      verifier: deployment.verifier, databasePath: db('indexer') });
    const quorum = new ProviderQuorum(indexConfig.providers.map(p => new JsonRpcClient({ ...p, fetchImpl, allowInsecureHttp: false })));
    const chain = new SettlementChain({ ...domain, arcade: deployment.arcade, verifier: deployment.verifier,
      arcadeCodeHash: config.arcadeCodeHash, verifierCodeHash: config.verifierCodeHash, rpc: indexConfig.providers, fetchImpl });
    const proofs = createProofs();
    const timeSource = createRuntimeClock({ initialUnixMs: clock(), wallClock: clock, monotonicClock });
    let indexer;
    const canonicalGuard = createCanonicalGuard({ indexer: () => indexer, accepting: () => accepting });
    // Writer-generation fence: every canonical/write/sign/broadcast boundary re-reads writer.json.
    const canonicalReady = () => writer.check() && canonicalGuard();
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
      writer.assert();
      return send(attempt);
    };
    const store = openStore(() => timeSource.openStore(db('store'), {
      purchaseContract: deployment.arcade, authorize: proofs.authorize, canonicalGuard: canonicalReady,
    }));
    const fencedCall = fn => async (...args) => { writer.assert(); const out = await fn(...args); writer.assert(); return out; };
    const admissionKms = operator.client(config.admissionSigner.peer);
    const relayKms = operator.client(config.relaySigner.peer);
    const sign0 = createRemoteSigner(admissionKms, config.admissionSigner.keyId);
    const relaySign0 = createRemoteSigner(relayKms, config.relaySigner.keyId);
    const sign = fencedCall(sign0), relaySign = fencedCall(relaySign0);
    const admission = openStore(() => new AdmissionService({
      databasePath: db('admission'), ledger: deployment.arcade, rulesHash: RULES_HASH,
      authority: { role: 'admission-authority', address: deployment.roles.admissionAuthority,
        async sign(digest) { await assertReady(); await assertCurrentHead(); return sign(digest); } },
      policySource: operator.policySource, evidenceProvider: operator.evidenceProvider,
      finalitySource: { getFinalizedHead: () => indexer.getFinalizedHead() },
      seedCustody: createSeedCustody({ keyProvider: operator.keyProvider }), clock: () => Math.floor(clock() / 1000),
    }));
    indexer = openStore(() => new ChainIndexer({ config: indexConfig, quorum, clock }));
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
        const components = !recoveryHold && accepting && config.relayBroadcast === true && chainReady && canonicalReady() && now - checkedAt <= indexConfig.staleAfterMs &&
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
      if (recoveryHold) throw new ApiError('PAID_DISABLED');
      const report = await readyReport();
      const now = clock();
      if (!canonicalReady() || !Number.isSafeInteger(report.expiresAtMs) || report.expiresAtMs <= now || report.expiresAtMs > now + 30000 ||
          APPROVALS.some(key => report.checks[key] !== true)) throw new ApiError('PAID_DISABLED');
    }
    const readiness = { check: readyReport, async assertAllowed(session) {
      try { await assertReady(); return await operator.allowPlayer(session) === true && canonicalReady(); } catch { return false; }
    } };
    const runtime = openStore(() => new PaidRuntime({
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
      .map(name => [name, fencedCall((...args) => proofs.run(() => runtime[name](...args)))]));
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
    const portable = config.portableEvidence?.journal ? openStore(() => createPortableEvidence({
      path: db('portable-inputs'), journal: config.portableEvidence.journal, ledger: deployment.arcade, clock })) : null;
    const projections = openStore(() => new Projections({ indexer, databasePath: db('projections'), terminalSource, clock }));
    const publication = client => ({ get: id => client.get('/v1/evidence/' + id) });
    // Score relay stays on this composition. The independent keeper owns new weekly settlements.
    const relayPolicy = createRelayPolicy({ canonicalReady, assertCurrentHead, operator, domain,
      address: config.relaySigner.address, sign: relaySign });
    const settlement = openStore(() => new Settlement({
      path: db('settlement'), chain,
      sources: { runtime: runtimeReader, witness: witnessRecord, authority: publication(authority), replay: publication(replay),
        eligibility: relayPolicy.eligibility },
      signer: relayPolicy.signer,
      limits: config.relayLimits, broadcast: config.relayBroadcast === true, allowMainnet: config.relayBroadcast === true,
      now: () => Math.floor(clock() / 1000),
      approveBroadcast: relayPolicy.approveBroadcast, settleWeeks: false,
    }));
    attachRecovery(indexer, { store: proofs.indexerSink(store), admission, projections, settlement });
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
      projections, settlement, deployment, portable });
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
    const rawJobs = { sync, tickRuntime, probe, project: () => projections.refreshTerminals({ limit: 5 }),
      discover: () => settlement.discover({ limit: 10, pages: 1 }), relay: () => settlement.tick() };
    const jobs = Object.fromEntries(Object.entries(rawJobs).map(([name, step]) => [name, fencedCall(step)]));
    return { api, missing, close, jobs, portable, writer, databases: Object.freeze([...databases].sort()),
      start({ schedule = true } = {}) {
        writer.assert();
        if (started || closing) throw new Error('Composition already started or closed');
        started = true;
        accepting = true;
        if (schedule) {
          const intervals = { sync: 4000, tickRuntime: 16, probe: 2000, project: 2500, discover: 2500, relay: 5000 };
          for (const [name, step] of Object.entries(jobs)) {
            stops.push(boundedLoop(intervals[name], step, code => onFault(name, code), writer.check));
          }
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
