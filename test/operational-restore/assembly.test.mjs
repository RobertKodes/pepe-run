import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { assemblyFixture, readRows } from './assembly-fixture.mjs';
import { createBackup, restoreBackup, verifyRestored, fenceWriter, fingerprint,
  DATABASE_FILES, presentDatabases, readWriter } from '../../backend/store/recovery/index.mjs';
import { createApplication } from '../../services/main/application.mjs';
import { startRecoveredService } from '../../services/main/recovery/index.mjs';
import { ScoreReservationStore } from '../../backend/store/score-reservations.mjs';
import { verifyExport } from '../../backend/store/portable-inputs.mjs';
import { SETTLE, signTransaction } from '../../services/settlement/codec.mjs';
import { testKey } from '../../services/settlement/check-chain.mjs';

const call = async (app, path, method = 'GET') => {
  const out = await app.api.handle({ path, method, headers: {}, body: '', clientId: 'restore-check' });
  return { ...out, data: JSON.parse(out.body || '{}') };
};
const digests = dir => Object.fromEntries(presentDatabases(dir).map(n => [n, fingerprint(join(dir, n + '.sqlite')).logicalDigest]));

test('real assembly fences open callbacks, restores seven stores and separate signer journals, reconciles a pending send with purchases held closed', { timeout: 30000 }, async t => {
  const f = await assemblyFixture(t), primary = f.app;
  assert.deepEqual(primary.databases, [...DATABASE_FILES, 'portable-inputs'].sort());
  const first = await f.startRun(), evidence = await f.finish(first);
  const portable = await f.portableRecord(first.id);
  assert.equal(verifyExport(portable, f.app.portable.store.domain).entryId, first.id);
  await primary.jobs.project();
  const queued = await call(primary, '/v1/settlement/runs/' + first.run.sessionId + '/relay', 'POST');
  assert.equal(queued.data.status, 'queued', queued.body);
  await primary.jobs.relay();
  assert.equal(new Set(f.sends).size, 1, 'one signed transaction, submitted to both fixture providers');
  assert.equal(readRows(f.dataDir, 'settlement', 'SELECT * FROM attempts').length, 1);
  // Do not reconcile the outbox yet: its transaction is mined/finalized during startRun, but remains
  // locally pending at the backup point. Recovery must find its receipt instead of sending it again.
  const second = await f.startRun();
  const pendingTx = readRows(f.dataDir, 'settlement', 'SELECT * FROM jobs');
  assert.equal(pendingTx.length, 1);
  assert.equal(pendingTx[0].status, 'broadcast');
  const cursor = Object.fromEntries(readRows(f.dataDir, 'indexer', "SELECT key,value FROM meta WHERE key IN ('cursor_block','cursor_hash')").map(r => [r.key, r.value]));
  const ackHold = f.hold(({ url }) => url.pathname === '/v1/witness/append');
  const ack = second.b.call('/v1/runs/input', { ...second.run, events: [{ seq: 2, action: 'jump_end', clientTick: 0 }] });
  await ackHold.reached.promise;
  const policyHold = f.hold(({ url }) => url.pathname === '/v1/approvals/policy');
  const lateChallenge = f.guest().call('/v1/auth/challenge', { wallet: f.player.address, chainId: 1, action: 1, sku: 0 });
  await policyHold.reached.promise;
  const rpcHold = f.hold(({ body }) => body.method === 'eth_getBlockByNumber');
  const sync = primary.jobs.sync();
  const syncOutcome = sync.then(value => ({ value }), error => ({ error }));
  await rpcHold.reached.promise;
  const before = digests(f.dataDir), sentBefore = f.sends.length;
  const fence = fenceWriter(f.dataDir, { by: 'fixture-operator', reason: 'open handle recovery fixture', clock: f.clock });
  assert.equal(primary.writer.check(), false);
  assert.throws(() => primary.portable.store.acknowledge(first.id, f.player.address, 0), { code: 'FENCED' });
  await assert.rejects(primary.jobs.relay(), { code: 'FENCED' });
  for (const h of [ackHold, policyHold, rpcHold]) h.release.resolve();
  const [lateAck, challenge, syncResult] = await Promise.all([ack, lateChallenge, syncOutcome]);
  assert.notEqual(lateAck.status, 200, 'no client ACK for a witness callback delivered after fencing');
  assert.notEqual(challenge.status, 200, 'no challenge write after a late policy response');
  assert.ok(syncResult.error, 'in-flight indexer fails before its late metadata write');
  assert.equal(f.sends.length, sentBefore, 'stale writer did not dispatch any send');
  assert.deepEqual(digests(f.dataDir), before, 'all seven logical stores are unchanged by late continuations');
  const acknowledged = readRows(f.dataDir, 'store', 'SELECT last_seq FROM sessions WHERE id=?', second.run.sessionId)[0];
  assert.equal(acknowledged.last_seq, 1, 'first acknowledged input retained; second was never acknowledged');
  assert.deepEqual(readRows(f.dataDir, 'store', 'SELECT last_seq FROM witness_receipts WHERE session_id=?', second.run.sessionId), [{ last_seq: 1 }]);

  const backupStart = performance.now();
  const backups = join(f.root, 'backups');
  const backup = await createBackup({ dataDir: f.dataDir, backupRoot: backups, clock: f.clock });
  const backupMs = performance.now() - backupStart;
  assert.equal(backup.manifest.mode, 'fenced');
  assert.deepEqual(Object.keys(backup.manifest.files).sort(), primary.databases);
  assert.equal(backup.manifest.files.store.rows.witness_receipts, 2);
  assert.equal(backup.manifest.files.store.rows.sessions, 2);
  // Each independent signer has its own journal. The main fence cannot replace its operator's fence.
  f.closeSigners();
  fenceWriter(f.signerDir, { by: 'signer-operator', reason: 'fixture signer stopped', clock: f.clock });
  const signerBackup = await createBackup({ dataDir: f.signerDir, backupRoot: backups,
    databases: ['score-authority', 'replay-verifier'], clock: f.clock, id: 'independent-signers' });
  const restored = join(f.root, 'restored'), signerRestored = join(f.root, 'signer-restored');
  const restoreStart = performance.now();
  restoreBackup({ backupPath: backup.path, targetDir: restored, sourceDir: f.dataDir, clock: f.clock });
  verifyRestored(restored, backup.path);
  const restoreMs = performance.now() - restoreStart;
  assert.deepEqual(digests(restored), before, 'zero loss of committed pre-fence data in the final backup');
  assert.deepEqual(readRows(restored, 'settlement', 'SELECT * FROM jobs'), pendingTx);
  assert.deepEqual(Object.fromEntries(readRows(restored, 'indexer', "SELECT key,value FROM meta WHERE key IN ('cursor_block','cursor_hash')").map(r => [r.key, r.value])), cursor);
  restoreBackup({ backupPath: signerBackup.path, targetDir: signerRestored, sourceDir: f.signerDir, clock: f.clock });
  for (const role of ['score-authority', 'replay-verifier']) {
    const journal = new ScoreReservationStore(join(signerRestored, role + '.sqlite'), { role, domainSeparator: f.separator });
    try {
      const [row] = readRows(signerRestored, role, 'SELECT * FROM reservations');
      const claim = { domainSeparator: f.separator, sessionId: row.session_id, digest: row.digest, terminalRoot: row.terminal_root };
      assert.equal(journal.claimScore(claim).digest, row.digest);
      assert.throws(() => journal.claimScore({ ...claim, digest: '0x' + 'ab'.repeat(32) }), { code: 'SCORE_CONFLICT' });
    } finally { journal.close(); }
  }
  const providers = ['a', 'b'].map(name => ({ name,
    async finalized() { const h = await f.chain.rpc('eth_getBlockByNumber', ['finalized']); return { number: Number(h.number), hash: h.hash, timestamp: Number(h.timestamp) }; },
    async blockHash(number) { return (await f.chain.rpc('eth_getBlockByNumber', ['0x' + number.toString(16)])).hash; },
  }));
  const recovered = f.own(await startRecoveredService({ dataDir: restored, backupPath: backup.path, holder: 'fixture-recovered',
    config: f.config, publicRoot: f.publicRoot, providers, cursor: { number: Number(cursor.cursor_block), hash: cursor.cursor_hash },
    nowSeconds: Math.floor(f.clock() / 1000), options: { ...f.options, recoveryHold: false }, schedule: false,
    guardIntervalMs: 3_600_000 }));
  f.mount(recovered.app);
  assert.equal(recovered.token.generation, fence.generation + 1);
  await recovered.app.jobs.sync(); await recovered.app.jobs.probe();
  assert.equal((await call(recovered.app, '/v1/health')).data.paidReady, false, 'approvals and successful recovery cannot clear the hold');
  const denied = await f.guest().call('/v1/auth/challenge', { wallet: f.player.address, chainId: 1, action: 1, sku: 0 });
  assert.equal(denied.data.error.code, 'PAID_DISABLED');
  const retained = await f.reader.reveal(first.run.sessionId);
  assert.deepEqual(retained.evidence, evidence.evidence, 'acknowledged receipts and terminal seal survive byte-for-byte');
  assert.deepEqual(recovered.app.portable.store.exportRecord(first.id), portable);
  assert.equal(recovered.app.portable.store.delivery(first.id, f.player.address), 0);
  await recovered.app.jobs.relay();
  const recorded = await call(recovered.app, '/v1/settlement/runs/' + first.run.sessionId + '/relay', 'POST');
  assert.equal(recorded.data.status, 'recorded', recorded.body);
  assert.equal(f.sends.length, sentBefore, 'receipt reconciliation sends no duplicate transaction');
  await recovered.close();
  const reopened = f.own(await createApplication({ ...f.config, dataDir: restored }, { ...f.options, recoveryHold: false }));
  f.mount(reopened); reopened.start({ schedule: false }); await reopened.jobs.sync(); await reopened.jobs.probe();
  assert.equal((await call(reopened, '/v1/health')).data.paidReady, false, 'the durable restore marker also holds a plain restart closed');

  // Permissionless payout is independent of the recovering main process and its purchase hold.
  // Use a fresh fixture actor, the real compiled contract, and the normal public settle() calldata.
  const keeper = testKey(); await f.chain.fund(keeper); await f.chain.advance(f.week.end + 1); await f.align();
  const payoutBefore = await f.chain.tokenRead('balanceOf', ['address'], [f.player.address]);
  const tx = await signTransaction({ chainId: 1, nonce: 0n, tip: 1000000000n, fee: 10000000000n,
    gas: 1000000n, to: f.ledger, data: SETTLE }, keeper);
  const hash = await f.chain.rpc('eth_sendRawTransaction', [tx.raw]);
  assert.equal((await f.chain.rpc('eth_getTransactionReceipt', [hash])).status, '0x1');
  assert.equal(await f.chain.tokenRead('balanceOf', ['address'], [f.player.address]) - payoutBefore, 10n ** 18n);
  assert.equal((await call(reopened, '/v1/health')).data.paidReady, false);
  const result = { evidence: 'fixture', stores: primary.databases, backupMs: Math.round(backupMs), restoreMs: Math.round(restoreMs),
    backupBytes: Object.values(backup.manifest.files).reduce((a, f) => a + f.bytes, 0), lateCallbacksRefused: 3,
    backupRows: Object.fromEntries(Object.entries(backup.manifest.files).map(([name, file]) => [name, file.rows])),
    acknowledgedInputsLost: 0, staleDispatches: 0, duplicateTransactions: 0, signerReservations: 2,
    portableWindows: 1, portableSeals: 1, restoredPendingTransactions: 1, paidReadyAfterRecovery: false,
    permissionlessPayoutImd: '1', pollingUsedForRefusal: false, fork: null, live: null };
  writeFileSync(join(process.cwd(), 'test/scratch/durable-assembly-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log('ASSEMBLY_RESTORE_RESULT ' + JSON.stringify(result));
});

test('ordinary assembly close releases its generation only after handles close, and restart claims the next', { timeout: 30000 }, async t => {
  const f = await assemblyFixture(t), token = f.app.writer.token;
  await f.app.close();
  assert.equal(readWriter(f.dataDir).state, 'released');
  const restarted = f.own(await createApplication(f.config, f.options));
  f.mount(restarted); restarted.start({ schedule: false }); await restarted.jobs.sync(); await restarted.jobs.probe();
  assert.equal(restarted.writer.token.generation, token.generation + 1);
  assert.equal((await call(restarted, '/v1/health')).data.paidReady, true, 'fixture approvals still work on an ordinary non-restored start');
});

test('late KMS, terminal seal, and projection responses cannot commit or broadcast from the real stale assembly', { timeout: 30000 }, async t => {
  const f = await assemblyFixture(t), primary = f.app;
  const first = await f.startRun(); await f.finish(first);
  assert.equal((await call(primary, '/v1/settlement/runs/' + first.run.sessionId + '/relay', 'POST')).data.status, 'queued');
  const second = await f.startRun();
  const sealHold = f.hold(({ url }) => url.pathname === '/v1/witness/seal');
  const seal = second.b.call('/v1/runs/finish', second.run);
  await sealHold.reached.promise;
  const admissionHold = f.hold(({ url }) => url.hostname === 'admission-kms.test' && url.pathname === '/v1/sign');
  const quote = first.b.call('/v1/admission/quote', { action: 1, sku: 0 });
  await admissionHold.reached.promise;
  const relayHold = f.hold(({ url }) => url.hostname === 'relay-kms.test' && url.pathname === '/v1/sign');
  const relay = primary.jobs.relay().then(value => ({ value }), error => ({ error }));
  await relayHold.reached.promise;
  const projectionHold = f.hold(({ url }) => url.hostname === 'score.test' && url.pathname.startsWith('/v1/evidence/'));
  const project = primary.jobs.project().then(value => ({ value }), error => ({ error }));
  await projectionHold.reached.promise;
  const before = digests(f.dataDir);
  assert.equal(readRows(f.dataDir, 'store', 'SELECT terminal_receipt FROM run_protocol WHERE session_id=?', second.run.sessionId)[0].terminal_receipt, null);
  fenceWriter(f.dataDir, { by: 'fixture-operator', reason: 'pending callback fence', clock: f.clock });
  for (const h of [sealHold, admissionHold, relayHold, projectionHold]) h.release.resolve();
  const [sealed, quoted, relayed, projected] = await Promise.all([seal, quote, relay, project]);
  assert.notEqual(sealed.status, 200, 'pending seal cannot become a terminal ACK');
  assert.notEqual(quoted.status, 200, 'pending KMS response cannot publish an admission');
  assert.ok(relayed.error, 'late signing continuation refuses the relay');
  assert.ok(projected.error, 'late terminal verification cannot update projections');
  assert.equal(f.sends.length, 0, 'no broadcast after a late KMS response');
  assert.deepEqual(readRows(f.dataDir, 'settlement', 'SELECT * FROM attempts'), []);
  assert.deepEqual(digests(f.dataDir), before, 'catch/finally writes also respect the fence');
});
