// Reproducible service restore drill (FIXTURE evidence only: local SQLite, simulated chain, test keys).
// One live data directory runs the real SessionStore, PaidRuntime, Settlement outbox, indexer database and a
// signer's sign-once journal. An online backup is taken while it runs, more work happens, the primary "fails",
// is fenced, and the backup is restored into a separate durable directory. Restore failures and a stale RPC
// provider are exercised; the shipped assembly restarts with paid admission still closed; evidence, score
// reservations and the index cursor survive; a lost relay is not duplicated; the backlog settles on the
// restored worker alone. Measured data-loss interval and recovery time are printed as DRILL_RESULT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256 } from '../../backend/protocol/index.mjs';
import { makeEnv, testClock, EPOCH, LEDGER, WALLETS } from '../../backend/runtime/test/fixtures.mjs';
import { ScoreReservationStore } from '../../backend/store/index.mjs';
import { createBackup, verifyBackup, restoreBackup, verifyRestored, fenceWriter, claimWriter, assertWriter, readWriter,
  pruneBackups, fingerprint } from '../../backend/store/recovery/index.mjs';
import { openIndexerDb } from '../../services/indexer/db.mjs';
import { LiveWitness } from '../../services/verifier/witness.mjs';
import { verifyTerminal } from '../../services/verifier/replay.mjs';
import { runtimeFromPaidRuntime } from '../../services/verifier/transport.mjs';
import { Settlement, SettlementChain } from '../../services/settlement/index.mjs';
import { arcadeCode, verifierCode, TestChain, testKey } from '../../services/settlement/check-chain.mjs';
import { createAssembledApi } from '../../services/main/public.mjs';
import { createRelayPolicy } from '../../services/main/relay.mjs';
import { checkProviders, startRecoveredService } from '../../services/main/recovery/index.mjs';

const scratch = join(process.cwd(), 'test', 'scratch');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'operational-restore-'));
const live = join(root, 'live'), signerDir = join(root, 'signer'), backups = join(root, 'backups');
const restored = join(root, 'restored'), restored2 = join(root, 'restored-guard');
for (const d of [live, signerDir]) mkdirSync(d);

const verifier = '0x' + keccak256(Buffer.from('restore verifier')).slice(-40);
const keys = { authority: testKey(), replay: testKey(), admission: testKey() };
const relayKey = testKey();
const clock = testClock();
const env = makeEnv(live, clock);
const witness = new LiveWitness(join(root, 'independent-witness.sqlite'), { clock: () => clock.now });
const rt = env.runtime({}, { witness });
const runtime = runtimeFromPaidRuntime(rt, 'verifier-fixture-credential');
const network = new TestChain({ ledger: LEDGER, verifier, roles: keys, sender: relayKey, epoch: EPOCH, entryFixtureHash: env.blockHash });
const chainConfig = () => ({ chainId: 1, arcade: LEDGER, verifier, arcadeCodeHash: keccak256(arcadeCode),
  verifierCodeHash: keccak256(verifierCode), rpc: [{ name: 'first', url: 'https://first.test' }, { name: 'second', url: 'https://second.test' }],
  fetchImpl: network.fetch });
const certs = new Map();
let publicationsOnline = true;
const publication = key => ({ async get(id) {
  if (!publicationsOnline) throw Object.assign(new Error('offline'), { code: 'AUTHORITY_UNAVAILABLE' });
  return certs.get(id)?.[key];
} });
const operator = { allowScore: async () => true, allowBroadcast: async () => true };
const policy = createRelayPolicy({ canonicalReady: () => true, assertCurrentHead: async () => {}, operator,
  domain: { chainId: 1, ledger: LEDGER }, address: relayKey.address, sign: digest => relayKey.signDigest(digest) });
const openSettlement = (dir, rtReader) => new Settlement({ chain: new SettlementChain(chainConfig()), path: join(dir, 'settlement.sqlite'),
  sources: { runtime: rtReader, witness, authority: publication('authority'), replay: publication('replay'), eligibility: policy.eligibility },
  signer: policy.signer, approveBroadcast: policy.approveBroadcast, limits: { gas: 500000n, fee: 10000n },
  broadcast: true, allowMainnet: true, now: () => network.blocks.get(network.latest).timestamp, replacementSeconds: 2 });
const parse = out => ({ ...out, data: JSON.parse(out.body || '{}') });
const relayRoute = (api, id) => api.handle({ method: 'POST', path: '/v1/settlement/runs/' + id + '/relay', headers: {}, body: '', clientId: 'drill' }).then(parse);
const DOMAIN = keccak256(Buffer.from('restore drill domain'));
const DBS = ['store', 'runtime', 'indexer', 'settlement'];
const provider = (name, override = {}) => ({ name,
  finalized: async () => override.head ?? { number: network.finalized, hash: network.hash(network.finalized), timestamp: network.blocks.get(network.finalized).timestamp },
  blockHash: async n => network.hash(n) });

const runs = [], checked = new Map(), measured = {}, results = { evidence: 'fixture', steps: [] };
let settlement, liveToken, journal, backup, cursor, liveEvidence, restoredEnv, restoredRuntime, restoredSettlement, restoredApi, service;
const step = (name, data = {}) => results.steps.push({ name, ...data });

async function finishRun(i) {
  const p = env.buy(i, { wallet: WALLETS[(i - 1) % WALLETS.length] });
  network.addEntry(p);
  const started = await rt.start({ credential: p.credential, entryId: p.entryId, requestId: 'restore-' + i });
  await rt.finish(started.sessionId, started.token);
  const c = await verifyTerminal({ sessionId: p.sessionId, runtime: await runtime.reveal(p.sessionId),
    witness: witness.record(p.sessionId), chain: new SettlementChain(chainConfig()).evidence, config: { chainId: 1, ledger: LEDGER } });
  const record = {};
  for (const [key, role] of [['authority', 'score-authority'], ['replay', 'replay-verifier']]) {
    record[key] = { ...c, status: 'verified', role, signer: keys[key].address, signature: await keys[key].signDigest(c.digest) };
  }
  certs.set(p.sessionId, record);
  checked.set(p.sessionId, c);
  clock.advance(1);
  return p.sessionId;
}

test.before(async () => {
  liveToken = claimWriter(live, 'main-primary');
  journal = new ScoreReservationStore(join(signerDir, 'authority.sqlite'), { role: 'score-authority', domainSeparator: DOMAIN });
  const idx = openIndexerDb(join(live, 'indexer.sqlite'));
  cursor = { number: network.finalized, hash: network.hash(network.finalized) };
  idx.prepare('INSERT INTO meta VALUES (?,?)').run('cursor_block', String(cursor.number));
  idx.prepare('INSERT INTO meta VALUES (?,?)').run('cursor_hash', cursor.hash);
  idx.close();
  for (let i = 1; i <= 5; i++) runs.push(await finishRun(i));
  for (const id of runs) {
    const c = checked.get(id);
    journal.claimScore({ domainSeparator: DOMAIN, sessionId: id, digest: c.digest, terminalRoot: c.terminalRoot ?? c.digest });
  }
  settlement = openSettlement(live, runtime);
  for (const id of [runs[0], runs[1], runs[3], runs[4]]) assert.equal((await settlement.relay(id)).status, 'queued');
  await settlement.tick();                                   // nonce 0: run 1
  network.mine(network.end - 9, { tx: network.pool.get(0), finalized: true });
  await settlement.tick();                                   // reconcile nonce 0, send nonce 1: run 2
  assert.ok(network.pool.get(1), 'run 2 broadcast before the backup');
  liveEvidence = env.store.exportEvidence(runs[0]);
});

test.after(async () => {
  const failures = [];
  for (const c of [() => service?.close(), () => restoredApi?.close(), () => restoredSettlement?.close(), () => settlement?.close(),
    () => rt.close(), () => restoredRuntime?.close(), () => journal?.close(), () => witness.close(),
    () => env.witness.close(), () => env.store.close(), () => restoredEnv?.witness.close(), () => restoredEnv?.store.close()]) {
    try { await c(); } catch (error) { failures.push(error); }
  }
  mkdirSync(join(scratch, 'operational-restore'), { recursive: true });
  writeFileSync(join(scratch, 'operational-restore', 'results.json'), JSON.stringify({ measured, ...results }, null, 2));
  console.log('DRILL_RESULT ' + JSON.stringify(measured));
  rmSync(root, { recursive: true, force: true });
  if (failures.length) throw new AggregateError(failures, 'Restore drill cleanup');
});

test('online backup of the running service directory and the signer journal is consistent and verifiable', async () => {
  const t0 = Date.now();
  backup = await createBackup({ dataDir: live, backupRoot: backups, databases: DBS, id: 'drill-main' });
  const signerBackup = await createBackup({ dataDir: signerDir, backupRoot: backups, databases: ['authority'], id: 'drill-signer' });
  measured.backupMs = Date.now() - t0;
  assert.equal(backup.manifest.mode, 'online');
  assert.deepEqual(Object.keys(verifyBackup(backup.path).files), DBS);
  assert.equal(verifyBackup(signerBackup.path).files.authority.rows.reservations, 5);
  assert.equal(backup.manifest.files.store.userVersion, 4);
  assert.ok(!readdirSync(backups).some(n => n.endsWith('.partial')));
  measured.backupBytes = Object.values(backup.manifest.files).reduce((a, f) => a + f.bytes, 0);
  step('backup', { files: Object.fromEntries(Object.entries(backup.manifest.files).map(([n, f]) => [n, f.rows])) });
});

test('work after the backup point, then primary failure: the data-loss interval is measured, not assumed', async () => {
  network.mine(network.end - 8, { tx: network.pool.get(1), finalized: true }); // run 2 lands on chain after the backup
  await settlement.tick();                                   // old writer sends run 4 at nonce 2 after the backup point
  assert.ok(network.pool.get(2), 'unmined at failure');
  // A relayer outside this service submits run 3's published calldata itself (permissionless path).
  const r3 = await settlement.relay(runs[2]);
  network.mine(network.end - 7, { external: [r3.calldata], finalized: true });
  runs.push(await finishRun(6));                              // a whole run finished after the backup point
  measured.failureAt = Date.now();
  measured.dataLossIntervalMs = measured.failureAt - backup.manifest.earliestCapture;
  settlement.close(); settlement = null;                      // primary process dies
  step('failure', { lostAfterBackup: ['run 2 confirmation', 'run 3 relay record', 'run 4 nonce-2 broadcast by the old writer', 'run 6 session'] });
});

test('restore refuses an unfenced source, a corrupt backup, an existing target and a mid-restore crash', async () => {
  assert.throws(() => restoreBackup({ backupPath: backup.path, targetDir: restored, sourceDir: live }), { code: 'SOURCE_NOT_FENCED' });
  measured.fenceAt = Date.now();
  const fence = fenceWriter(live, { reason: 'drill: primary lost', by: 'operator-drill' });
  assert.equal(fence.generation, liveToken.generation + 1);
  assert.throws(() => assertWriter(liveToken), { code: 'FENCED' }, 'stale writer token is rejected');
  assert.throws(() => claimWriter(live, 'main-primary'), { code: 'FENCED' }, 'fenced directory cannot be reclaimed');

  const corrupt = join(root, 'corrupt-copy');
  cpSync(backup.path, corrupt, { recursive: true });
  const bytes = readFileSync(join(corrupt, 'store.sqlite')); bytes[bytes.length - 100] ^= 0xff;
  writeFileSync(join(corrupt, 'store.sqlite'), bytes);
  assert.throws(() => restoreBackup({ backupPath: corrupt, targetDir: restored, sourceDir: live }), { code: 'BACKUP_HASH_MISMATCH' });

  let n = 0;
  assert.throws(() => restoreBackup({ backupPath: backup.path, targetDir: restored, sourceDir: live,
    hooks: { afterFile() { if (++n === 2) throw new Error('disk full'); } } }), { code: 'RESTORE_FAILED' });
  assert.equal(existsSync(restored), false, 'no partial target after a failed restore');
  assert.ok(!readdirSync(root).some(f => f.includes('.restoring-')), 'staging removed');
  step('restore-failures', { refused: ['SOURCE_NOT_FENCED', 'BACKUP_HASH_MISMATCH', 'RESTORE_FAILED (injected after 2nd file)'] });

  const t = Date.now();
  const out = restoreBackup({ backupPath: backup.path, targetDir: restored, sourceDir: live });
  measured.restoreMs = Date.now() - t;
  assert.equal(out.record.fencedGeneration, fence.generation);
  assert.throws(() => restoreBackup({ backupPath: backup.path, targetDir: restored, sourceDir: live }), { code: 'RESTORE_TARGET_EXISTS' });
  verifyRestored(restored, backup.path);
  for (const name of DBS) assert.equal(fingerprint(join(restored, name + '.sqlite')).logicalDigest, backup.manifest.files[name].logicalDigest);
});

test('a stale provider blocks restart before any writer claim; agreeing current providers allow it', async () => {
  const nowSeconds = network.blocks.get(network.finalized).timestamp + 5;
  const behind = { head: { number: cursor.number - 1, hash: network.hash(cursor.number - 1), timestamp: nowSeconds } };
  const old = { head: { number: network.finalized, hash: network.hash(network.finalized), timestamp: nowSeconds - 3600 } };
  await assert.rejects(checkProviders({ cursor, providers: [provider('a'), provider('b', behind)], nowSeconds }), { code: 'STALE_PROVIDER' });
  await assert.rejects(checkProviders({ cursor, providers: [provider('a'), provider('b', old)], nowSeconds }), { code: 'STALE_PROVIDER' });
  await assert.rejects(checkProviders({ cursor, providers: [provider('a'), provider('b', { head: { ...old.head, hash: '0x' + '00'.repeat(32), timestamp: nowSeconds } })], nowSeconds }),
    { code: 'PROVIDER_DISAGREEMENT' });
  await assert.rejects(startRecoveredService({ dataDir: restored, backupPath: backup.path, holder: 'main-r1', publicRoot: root,
    providers: [provider('a'), provider('b', behind)], cursor, nowSeconds }), { code: 'STALE_PROVIDER' });
  assert.equal(readWriter(restored).state, 'restored', 'no writer claimed while a provider is stale');
  step('stale-provider', { refused: ['behind cursor', 'old timestamp', 'hash disagreement'] });

  service = await startRecoveredService({ dataDir: restored, backupPath: backup.path, holder: 'main-r1', publicRoot: root,
    providers: [provider('a'), provider('b')], cursor, nowSeconds, config: { allowedOrigins: ['https://peperun.imd.site'] } });
  assert.equal(service.token.generation, readWriter(live).generation + 1, 'restored writer generation is above the fenced one');
  assert.equal(service.health.paidReady, false, 'paid admission stays closed after restart');
  assert.ok(service.app.missing.length > 0);
  step('assembly-restart', { paidReady: service.health.paidReady, writerGeneration: service.token.generation });
});

test('evidence, score reservations and the index cursor survive; the lost run is the only missing session', async () => {
  restoredEnv = makeEnv(restored, clock);
  assert.deepEqual(restoredEnv.store.exportEvidence(runs[0]), liveEvidence);
  for (const id of runs.slice(0, 5)) assert.equal(restoredEnv.store.getSession(id).state, 'finished');
  assert.throws(() => restoredEnv.store.getSession(runs[5]));
  restoredRuntime = restoredEnv.runtime({}, { witness });
  const reader = runtimeFromPaidRuntime(restoredRuntime, 'verifier-fixture-credential');
  const again = await verifyTerminal({ sessionId: runs[0], runtime: await reader.reveal(runs[0]), witness: witness.record(runs[0]),
    chain: new SettlementChain(chainConfig()).evidence, config: { chainId: 1, ledger: LEDGER } });
  assert.equal(again.digest, checked.get(runs[0]).digest, 'independent replay of restored evidence reproduces the digest');

  const signerRestore = restoreBackup({ backupPath: join(backups, 'drill-signer'), targetDir: join(root, 'signer-restored'), fencedGeneration: 1 });
  const j2 = new ScoreReservationStore(join(signerRestore.path, 'authority.sqlite'), { role: 'score-authority', domainSeparator: DOMAIN });
  try {
    const c = checked.get(runs[0]);
    j2.claimScore({ domainSeparator: DOMAIN, sessionId: runs[0], digest: c.digest, terminalRoot: c.terminalRoot ?? c.digest });
    assert.throws(() => j2.claimScore({ domainSeparator: DOMAIN, sessionId: runs[0], digest: '0x' + '22'.repeat(32), terminalRoot: c.terminalRoot ?? c.digest }),
      { code: 'SCORE_CONFLICT' }, 'sign-once reservation survives the restore');
  } finally { j2.close(); }

  const idx = openIndexerDb(join(restored, 'indexer.sqlite'));
  try {
    const meta = Object.fromEntries(idx.prepare("SELECT key,value FROM meta WHERE key LIKE 'cursor_%'").all().map(r => [r.key, r.value]));
    assert.deepEqual(meta, { cursor_block: String(cursor.number), cursor_hash: cursor.hash });
  } finally { idx.close(); }
  restoredSettlement = openSettlement(restored, reader);
  restoredApi = createAssembledApi({ settlement: restoredSettlement }, { allowedOrigins: ['https://peperun.imd.site'] });
  step('survival', { evidence: 'byte-equal export + replay digest', reservations: 'SCORE_CONFLICT on changed digest', cursor });
});

test('restored worker: no duplicate relay, the backlog settles alone, and the fenced writer stays out', async t => {
  publicationsOnline = false;
  const r1 = await relayRoute(restoredApi, runs[0]);
  assert.equal(r1.status, 200, r1.body);
  assert.equal(r1.data.status, 'recorded', 'already-settled run reported from the restored outbox without publishers');
  publicationsOnline = true;
  const sentBefore = network.sent.length;
  // The fenced writer's post-backup broadcast (nonce 2) is unknown to the restored outbox: refuse, never resend.
  await assert.rejects(restoredSettlement.tick(), { code: 'UNKNOWN_PENDING_NONCE' });
  assert.equal(network.sent.length, sentBefore);
  network.mine(network.end - 6, { tx: network.pool.get(2), finalized: true });
  for (const id of [runs[2], runs[3]]) {                  // relay records lost with the backup; scores are already on chain
    assert.equal((await restoredSettlement.relay(id)).status, 'recorded', 'lost relay is recognised from chain state, not resubmitted');
  }
  await restoredSettlement.tick();                       // reconciles nonce 1 (mined after the backup), sends run 5 at nonce 3
  const next = network.pool.get(3);
  assert.ok(next, 'queued backlog item broadcast by the restored worker');
  assert.equal(next.input, restoredSettlement.status(runs[4]).calldata, 'nonce 3 carries run 5, not a resend');
  network.mine(network.end - 5, { tx: next, finalized: true });
  await restoredSettlement.tick();
  for (const id of runs.slice(0, 5)) assert.equal(restoredSettlement.status(id).status, 'recorded', id);
  assert.equal(network.pool.size, 0);
  const sentByRestored = network.sent.slice(sentBefore);
  const raw = sentByRestored.map(t => JSON.stringify(t, (k, v) => typeof v === 'bigint' ? String(v) : v));
  const earlier = new Set(runs.slice(0, 4).map(id => restoredSettlement.status(id).calldata).filter(Boolean));
  measured.duplicateTransactions = raw.filter(t => [...earlier].some(c => t.includes(c.slice(2)))).length;
  assert.equal(measured.duplicateTransactions, 0, 'no transaction from the restored worker carries an already-submitted score');
  measured.restoredWorkerBroadcasts = sentByRestored.length;
  measured.recoveredAt = Date.now();
  measured.recoveryTimeMs = measured.recoveredAt - measured.fenceAt;
  step('settlement', { run1: 'recorded', run2: 'recorded (mined after backup)', run3: 'recorded from chain (external submit, no resend)', run4: 'old-writer nonce 2: UNKNOWN_PENDING_NONCE refusal, then recorded from chain', run5: 'settled by restored worker at nonce 3' });

  // Writer guard: fencing a running recovered composition closes it.
  restoreBackup({ backupPath: backup.path, targetDir: restored2, sourceDir: live });
  const faults = [];
  const nowSeconds = network.blocks.get(network.finalized).timestamp + 5;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const guarded = await startRecoveredService({ dataDir: restored2, backupPath: backup.path, holder: 'main-r2', publicRoot: root,
    providers: [provider('a'), provider('b')], cursor, nowSeconds, guardIntervalMs: 10, onFault: (c, code) => faults.push(code) });
  fenceWriter(restored2, { reason: 'drill: guard', by: 'operator-drill' });
  t.mock.timers.tick(10);
  assert.equal(guarded.closed, true);
  await guarded.close();
  assert.deepEqual(faults.slice(0, 1), ['FENCED']);
  assert.deepEqual(pruneBackups(backups, { keepLast: 1, keepDays: 1, now: Date.now() }).removed, []);
});
