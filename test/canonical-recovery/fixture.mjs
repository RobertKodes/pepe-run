// Adversarial chain simulator only. All keys, addresses, approvals and data stay in tests/scratch.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createSecretKey, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ChainIndexer, ProviderQuorum, createRuntimeEntryResolver } from '../../services/indexer/index.mjs';
import { FakeChain, label, UNIT } from '../../services/indexer/test/fake-chain.mjs';
import { encodeWord } from '../../services/indexer/abi.mjs';
import { SessionStore } from '../../backend/store/index.mjs';
import { AdmissionService, createSeedCustody, personalMessageDigest } from '../../backend/admission/index.mjs';
import { Projections, createVerifiedTerminalSource } from '../../services/projections/index.mjs';
import { Settlement, SettlementChain } from '../../services/settlement/index.mjs';
import { testKey } from '../../services/settlement/check-chain.mjs';
import { LiveWitness } from '../../services/verifier/witness.mjs';
import { verifyTerminal } from '../../services/verifier/replay.mjs';
import { RULES_HASH, RULES_DESCRIPTOR } from '../../backend/protocol/rules.mjs';
import { epochWindow } from '../../backend/protocol/schedule.mjs';
import { keccakText, keccak256, sessionIdOf } from '../../backend/protocol/hashing.mjs';
import { buildSeedEvidence } from '../../backend/protocol/evidence.mjs';
import { createPaidRun } from '../../game/engine.mjs';

export { UNIT, label, sessionIdOf };
export const EPOCH = 2970;
export const readDB = (path, fn) => { const db = new DatabaseSync(path); try { return fn(db); } finally { db.close(); } };
export const one = (path, sql, ...args) => readDB(path, db => db.prepare(sql).get(...args));
export const all = (path, sql, ...args) => readDB(path, db => db.prepare(sql).all(...args));

export async function fixture(t, { tamper = {}, pageBlocks = 20 } = {}) {
  mkdirSync('test/scratch/canonical-recovery', { recursive: true });
  const dir = mkdtempSync('test/scratch/canonical-recovery/case-');
  const chain = new FakeChain({ baseTimestamp: epochWindow(EPOCH).start + 3600 });
  chain.finalize();
  const f = { dir, chain, tamper, publications: new Map(), seeds: new Map(), gates: {}, lostAck: {}, closed: false };
  f.paths = Object.fromEntries(['indexer','store','admission','projection','settlement','witness'].map(k => [k, `${dir}/${k}.sqlite`]));
  f.keys = Object.fromEntries(['wallet','admission','authority','replay','relay'].map(k => [k, testKey()]));
  f.wallet = f.keys.wallet.address;
  const key = createSecretKey(randomBytes(32));
  const custody = createSeedCustody({ keyProvider: { activeKeyRef: () => 'test-ephemeral', getKey: () => key } });
  const now = () => Math.floor(chain.nowMs() / 1000);
  const origin = 'https://canonical-recovery.invalid';
  const approval = () => ({ reference: 'simulated-approval', hash: label('test-policy'), status: 'approved', approvedAt: now() - 1, expiresAt: now() + 86400 });
  const policy = () => ({ policyId: 'simulation', operator: 'test', version: '1', status: 'approved',
    provisionedAt: now() - 1, approvedAt: now() - 1, expiresAt: now() + 86400,
    allowedOrigins: [origin], jurisdictions: ['DE'], eligibility: { minAge: 18, requiredAssessments: ['age', 'location', 'sanctions'] },
    termsHash: label('test-terms'), privacyHash: label('test-privacy'), pepeRightsEvidence: approval(),
    legalApproval: approval(), securityApproval: approval(),
    royal: { samePaidRanking: true, expiresWeekly: true, advantageDisclosureHash: label('test-advantage') } });
  const providers = ['alpha', 'beta'].map(name => chain.provider(name, { tamper: (m, p, r) => f.tamper[name] ? f.tamper[name](m, p, r) : r }));
  f.quorum = new ProviderQuorum(providers);
  const rpc = [{ name: 'alpha', url: 'https://alpha.canonical.invalid' }, { name: 'beta', url: 'https://beta.canonical.invalid' }];
  // Settlement uses its real JsonRpcClient / ProviderQuorum adapter through an in-process HTTP fixture.
  const fetchImpl = async (url, options) => {
    const { id, method, params } = JSON.parse(options.body);
    try {
      const data = params[0]?.data;
      const roles = { 'SCORE_AUTHORITY()': f.keys.authority.address, 'REPLAY_VERIFIER()': f.keys.replay.address, 'ADMISSION_AUTHORITY()': f.keys.admission.address };
      const role = Object.keys(roles).find(k => keccakText(k).slice(0, 10) === data);
      let result;
      if (method === 'eth_call' && role) result = '0x' + encodeWord('address', roles[role]);
      else if (method === 'eth_call' && data?.startsWith(keccakText('epochEnd(uint256)').slice(0, 10))) {
        result = '0x' + encodeWord('uint256', epochWindow(Number(BigInt('0x' + data.slice(10)))).end);
      } else result = chain.handle(method, params);
      return Response.json({ jsonrpc: '2.0', id, result });
    } catch { return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture refusal' } }); }
  };
  const chainAdapter = new SettlementChain({ chainId: 1, arcade: chain.arcade, verifier: chain.verifier,
    arcadeCodeHash: keccak256('0x6002'), verifierCodeHash: keccak256('0x6001'), rpc, fetchImpl });
  f.chainAdapter = chainAdapter;
  const runtime = { reveal: async id => ({ seedEvidence: f.seeds.get(id), evidence: f.store.exportEvidence(id) }),
    index: opts => f.store.listTerminalRuns(opts) };
  const publication = role => ({ get: async path => f.publications.get(path.split('/').at(-1))?.[role] });
  const terminalSource = createVerifiedTerminalSource({ config: { chainId: 1, ledger: chain.arcade,
    authorityAddress: f.keys.authority.address, replayVerifierAddress: f.keys.replay.address },
    runtime, witness: { record: id => f.witness.record(id) }, chain: chainAdapter.evidence,
    authority: publication('authority'), replay: publication('replay') });
  const wrap = (name, object) => new Proxy(object, { get(target, property) {
    const value = target[property];
    if (typeof value !== 'function') return value;
    return async (...args) => {
      if (f.gates[`${name}.${property}`]) throw Object.assign(new Error('injected sink outage'), { code: 'TEST_SINK_DOWN' });
      const result = await value.apply(target, args);
      if (f.lostAck[`${name}.${property}`]) {
        delete f.lostAck[`${name}.${property}`];
        throw Object.assign(new Error('committed but ACK lost'), { code: 'TEST_ACK_LOST' });
      }
      return result;
    };
  } });
  f.open = async () => {
    f.store = new SessionStore(f.paths.store, { purchaseContract: chain.arcade, clock: () => chain.nowMs(),
      authorize: () => true, canonicalGuard: () => f.indexer?.canonicalStatus().ready === true });
    f.admission = new AdmissionService({ databasePath: f.paths.admission, ledger: chain.arcade, rulesHash: RULES_HASH,
      clock: now, seedCustody: { seal: custody.seal, async open(...args) {
        const secret = await custody.open(...args);
        if (f.onOpen) await f.onOpen();
        return secret;
      } }, authority: { role: 'admission-authority', address: f.keys.admission.address, sign: d => f.keys.admission.signDigest(d) },
      policySource: { getCurrentPolicy: policy }, finalitySource: { getFinalizedHead: () => f.indexer.getFinalizedHead() },
      evidenceProvider: { assess: () => ({ decision: 'approved', providerId: 'simulation', assessmentId: 'simulation', evidenceHash: label('assessment'),
        expiresAt: now() + 1800, assessments: { age: 'approved', location: 'approved', sanctions: 'approved' }, ageAtLeast: 18, jurisdiction: 'DE' }), verify: () => true },
      rateLimit: { wallet: 100 } });
    f.indexer = new ChainIndexer({ config: { providers: rpc, arcade: chain.arcade, verifier: chain.verifier,
      deploymentBlock: chain.deployBlock, databasePath: f.paths.indexer, pageBlocks }, quorum: f.quorum,
      sinks: { store: wrap('store', f.store), admission: wrap('admission', f.admission) }, clock: () => chain.nowMs() });
    f.witness = new LiveWitness(f.paths.witness, { clock: () => chain.nowMs() });
    f.projections = new Projections({ indexer: f.indexer, databasePath: f.paths.projection, clock: () => chain.nowMs(), terminalSource });
    f.settlement = new Settlement({ path: f.paths.settlement, chain: chainAdapter, sources: { runtime,
      witness: { record: id => f.witness.record(id) }, authority: publication('authority'), replay: publication('replay'),
      eligibility: { check: ({ sessionId }) => f.store.isEligible(sessionId) } }, signer: f.keys.relay,
      limits: { gas: 500000, fee: 10000 }, approveBroadcast: async () => false, now });
    f.indexer.attachRecoverySinks({ projections: wrap('projections', f.projections), settlement: wrap('settlement', f.settlement) });
    await f.indexer.start();
  };
  f.close = () => { for (const k of ['settlement','projections','indexer','admission','store','witness']) f[k].close(); };
  f.restart = async () => { f.close(); await f.open(); };
  f.sync = async () => {
    chain.finalize(); const result = await f.indexer.syncOnce();
    for (let i = 0; i < 20; i++) if (f.projections.sync().caughtUp) break;
    return result;
  };
  f.quote = async ({ action = 1, sku = 0 } = {}) => {
    const clientId = 'simulated-client';
    const challenge = await f.admission.requestChallenge({ wallet: f.wallet, origin, action, sku, clientId });
    const session = await f.admission.createSession({ challengeId: challenge.id, nonce: challenge.nonce, origin, chainId: 1, clientId,
      signature: await f.keys.wallet.signDigest(personalMessageDigest(challenge.message)) });
    return f.admission.requestAdmission({ ...session, clientId, action, sku });
  };
  f.buy = async ({ entryId = 1, action = 1, sku = 0, royal = false } = {}) => {
    const quote = await f.quote({ action, sku });
    const purchase = chain.purchase({ ...quote.admission, entryId: action === 1 ? entryId : 0, royal });
    const block = chain.mine(); chain.mineN(2); await f.sync();
    return { ...purchase, quote, block, entryId: String(entryId), id: sessionIdOf(entryId) };
  };
  f.claim = async purchase => {
    const entry = await createRuntimeEntryResolver({ indexer: f.indexer, admission: f.admission }).resolveEntry({ wallet: f.wallet, entryId: purchase.entryId });
    const seedBlock = chain.blocks[entry.entryBlock + 2];
    const seed = buildSeedEvidence({ ...entry, entryBlock: String(entry.entryBlock), seedBlockNumber: String(seedBlock.number),
      seedBlockHash: seedBlock.hash, finalized: true, finality: { tag: 'finalized', blockNumber: String(seedBlock.number), blockHash: seedBlock.hash } });
    f.seeds.set(purchase.id, seed);
    f.store.claim({ entryKey: entry.entryKey, sessionId: purchase.id, wallet: entry.wallet, epoch: entry.epoch,
      seedCommitment: entry.seedCommitment, rulesVersion: RULES_DESCRIPTOR.rulesVersion,
      initialCheckpoint: createPaidRun(seed.seed, entry.royal), seedEvidence: seed });
    return seed;
  };
  f.signRun = async purchase => {
    await f.claim(purchase);
    const request = f.store.finish(purchase.id, 'finish', { generation: 1, reason: 'forfeit', evidence: {} });
    const ack = await f.witness.seal(request);
    f.store.commitTerminal(purchase.id, 1, { request, witnessAck: ack });
    const verified = await verifyTerminal({ sessionId: purchase.id, runtime: await runtime.reveal(purchase.id),
      witness: f.witness.record(purchase.id), chain: chainAdapter.evidence, config: { chainId: 1, ledger: chain.arcade } });
    const publications = {};
    for (const [name, role] of [['authority','score-authority'],['replay','replay-verifier']]) {
      const signature = await f.keys[name].signDigest(verified.digest);
      f.store.claimScore(role, { sessionId: purchase.id, domainSeparator: verified.domainSeparator,
        digest: verified.digest, terminalRoot: verified.terminalRoot }, verified.score);
      f.store.recordAttestation(purchase.id, { role, signer: f.keys[name].address, digest: verified.digest, signature });
      publications[name] = { ...verified, role, status: 'verified', signer: f.keys[name].address, signature };
    }
    f.publications.set(purchase.id, publications);
    await f.projections.refreshTerminal(purchase.entryId);
    await f.settlement.relay(purchase.id);
    return verified;
  };
  await f.open(); await f.sync();
  t.after(() => { if (!f.closed) f.close(); });
  return f;
}
