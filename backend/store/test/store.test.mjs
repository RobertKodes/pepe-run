import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalJSON, SessionStore } from '../index.mjs';
import { witnessBeforeClientAck, witnessTerminal } from '../../protocol/witness.mjs';
import { advanceInputChain, attest, commit, domain, error, facts, finish, fixture, hash, input,
  inputReceipt, options, roles, scored, signature, stepRun, terminalReceipt, wallet } from './fixtures.mjs';

async function simultaneous(path, action, calls) {
  const barrier = new SharedArrayBuffer(4), flag = new Int32Array(barrier);
  const workers = calls.map(args => {
    const worker = new Worker(new URL('./score-worker.mjs', import.meta.url),
      { workerData: { path, options, action, args, barrier } });
    let onReady;
    const ready = new Promise(resolve => { onReady = resolve; });
    const outcome = new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('exit', code => { if (code) reject(new Error(`Worker exit ${code}`)); });
      worker.on('message', msg => { if (msg.ready) onReady(); else resolve(msg); });
    });
    return { worker, ready, outcome };
  });
  try {
    await Promise.race([
      Promise.all(workers.map(w => w.ready)),
      ...workers.map(w => w.outcome.then(() => { throw new Error('Worker returned before release'); })),
    ]);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0, workers.length);
    return await Promise.all(workers.map(w => w.outcome));
  } finally {
    await Promise.all(workers.map(w => w.worker.terminate()));
  }
}

test('finalized purchase and seed binding reject untrusted promotions and rerolls', t => {
  const f = fixture(t), run = facts();
  const readOnly = new SessionStore(f.path, options);
  assert.throws(() => readOnly.registerPurchase(run.purchase), error('PROOF_REQUIRED'));
  readOnly.close();
  assert.throws(() => f.s.claim(run.claim), error('PURCHASE_NOT_FOUND'));
  assert.throws(() => f.s.registerPurchase({ ...run.purchase, finality: { tag: 'latest' } }), error('FINALITY_REQUIRED'));
  f.run();
  assert.throws(() => f.s.registerPurchase({ ...run.purchase, logIndex: 22 }), error('ENTRY_USED'));
  assert.throws(() => f.s.registerPurchase({ ...run.purchase, royal: false }), error('PURCHASE_CONFLICT'));
  assert.throws(() => f.s.claim({ ...run.claim, sessionId: hash('8') }), error('PROTOCOL_MISMATCH'));
  assert.throws(() => f.s.claim({ ...run.claim, seedCommitment: hash('7') }), error('PURCHASE_MISMATCH'));
  assert.throws(() => f.s.claim({ ...run.claim, seedEvidence: { ...run.claim.seedEvidence, seed: hash('f') } }), error('SEED_EVIDENCE_MISMATCH'));
  f.restart();
  assert.equal(f.s.claim(run.claim).royal, true);
});

test('claim has one row across independent concurrent writers and identical retries', async t => {
  const f = fixture(t), run = facts();
  f.s.registerPurchase(run.purchase);
  const results = await simultaneous(f.path, 'claim', [[run.claim], [run.claim]]);
  for (const result of results) assert.equal(result.value?.id, run.id, result.message);
  const db = new DatabaseSync(f.path);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE kind='claimed'").get().n, 1);
  db.close();
});

test('durable stage, witness ACK and seal implement the protocol callbacks across restarts', async t => {
  const f = fixture(t), run = f.run();
  const initial = f.s.inputProgress(run.id);
  const staged = f.s.stageInputs(run.id, 1, [input]);
  assert.throws(() => f.s.stageInputs(run.id, 1, [{ ...input, action: 'duck_start' }]), error('INPUT_CONFLICT'));
  assert.throws(() => f.s.appendInputs(run.id, 1, [input]), error('WITNESS_REQUIRED'));
  assert.throws(() => f.s.finish(run.id, 'finish', { generation: 1, reason: 'forfeit', evidence: {} }), error('WITNESS_PENDING'));
  assert.equal(f.s.getSession(run.id).last_seq, 0);
  f.restart();
  assert.deepEqual(f.s.inputProgress(run.id).staged, staged);
  f.block('witness-inputs');
  assert.throws(() => f.s.commitInputs(run.id, 1, inputReceipt(staged)), error('PROOF_REQUIRED'));
  f.block(null);
  await assert.rejects(witnessBeforeClientAck({ ...initial, events: [input],
    witness: { append: async request => ({ ...inputReceipt(request).witnessAck, root: hash('e') }) },
    commit: record => f.s.commitInputs(run.id, 1, record) }), error('WITNESS_CONFLICT'));
  const ack = await witnessBeforeClientAck({ ...initial, events: [input],
    witness: { append: async request => { assert.deepEqual(request, staged); return inputReceipt(request).witnessAck; } },
    commit: record => f.s.commitInputs(run.id, 1, record) });
  assert.deepEqual(ack.cursor, advanceInputChain(initial.cursor, [input]));
  assert.deepEqual(f.s.commitInputs(run.id, 1, inputReceipt(staged)), inputReceipt(staged));
  f.restart();
  assert.deepEqual(f.s.inputProgress(run.id).cursor, ack.cursor);

  const state = stepRun(run.checkpoint, 0);
  f.s.checkpoint(run.id, 'c1', { generation: 1, tick: 1, seq: 0, checkpoint: state });
  const payload = { generation: 1, reason: 'forfeit', evidence: {} };
  const sealed = f.s.finish(run.id, 'finish', payload);
  const { score, request } = scored(run, sealed);
  assert.throws(() => f.s.claimScore(roles[0], request, score), error('NOT_ATTESTABLE'));
  assert.equal(sealed.terminal.appliedSeq, 0);
  assert.equal(sealed.terminal.lastSeq, 1);
  f.restart();
  assert.deepEqual(f.s.finish(run.id, 'finish', payload), sealed);
  f.block('witness-terminal');
  assert.throws(() => f.s.commitTerminal(run.id, 1, terminalReceipt(sealed)), error('PROOF_REQUIRED'));
  f.block(null);
  await witnessTerminal({ ...sealed, witness: { seal: async request => terminalReceipt(request).witnessAck },
    commit: record => f.s.commitTerminal(run.id, 1, record) });
  const evidence = f.s.exportEvidence(run.id);
  assert.deepEqual(evidence.witness.terminalReceipt, terminalReceipt(sealed));
  assert.deepEqual(evidence.witness.receipts, [inputReceipt(staged)]);
  const digest = createHash('sha256').update(canonicalJSON(evidence.replayHeader, 524288) + '\n');
  for (const event of evidence.inputs) digest.update(canonicalJSON(event) + '\n');
  assert.equal(sealed.terminal.replayHash, '0x' + digest.digest('hex'));
});

test('checkpoint sequence is the applied prefix and tick refers to next engine tick', t => {
  const f = fixture(t), run = f.run();
  commit(f.s, run.id, [input]);
  const first = stepRun(run.checkpoint, 0), second = stepRun(first, 1);
  assert.throws(() => f.s.checkpoint(run.id, 'future', { generation: 1, tick: 1, seq: 1, checkpoint: first }), error('ACK_ORDER'));
  assert.throws(() => f.s.checkpoint(run.id, 'skip', { generation: 1, tick: 2, seq: 0, checkpoint: second }), error('ACK_ORDER'));
  const c = { generation: 1, tick: 2, seq: 1, checkpoint: second };
  const ack = f.s.checkpoint(run.id, 'valid', c);
  assert.equal(ack.ackSeq, 1);
  assert.deepEqual(f.s.checkpoint(run.id, 'valid', c), ack);
  assert.throws(() => f.s.checkpoint(run.id, 'valid', { ...c, seq: 0 }), error('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => f.s.stageInputs(run.id, 1, [{ seq: 2, tick: 1, action: 'jump_end' }]), error('INPUT_ORDER'));
});

test('different score digests race once per role and stay reserved after restart', async t => {
  const f = fixture(t), run = f.run(), manifest = finish(f.s, run);
  const claims = ['2000', '2001'].map(expiry => scored(run, manifest, expiry));
  const results = await simultaneous(f.path, 'claimScore',
    claims.map(({ request, score }) => [roles[0], request, score]));
  assert.equal(results.filter(result => result.value).length, 1);
  assert.equal(results.filter(result => result.code === 'SCORE_CONFLICT').length, 1);
  f.restart();
  const winning = claims[results.findIndex(result => result.value)];
  const losing = claims.find(item => item !== winning);
  const retries = await simultaneous(f.path, 'claimScore', Array.from({ length: 2 }, () => [roles[0], winning.request, winning.score]));
  assert.ok(retries.every(result => result.value?.digest === winning.request.digest));
  assert.throws(() => f.s.claimScore(roles[0], losing.request, losing.score), error('SCORE_CONFLICT'));
  assert.throws(() => f.s.claimScore(roles[1], winning.request, { ...winning.score, distanceMeters: '5' }), error('SCORE_CONFLICT'));
  assert.throws(() => f.s.claimScore(roles[1], { ...winning.request, domainSeparator: hash('0') }, winning.score), error('SCORE_CONFLICT'));
  f.block('score');
  assert.throws(() => f.s.claimScore(roles[1], winning.request, winning.score), error('PROOF_REQUIRED'));
  f.block(null);
  assert.deepEqual(f.s.claimScore(roles[1], winning.request, winning.score), winning.request);
  const record = { role: roles[0], signer: wallet, digest: winning.request.digest, signature };
  f.block('attestation');
  assert.throws(() => f.s.recordAttestation(run.id, record), error('PROOF_REQUIRED'));
  f.block(null);
  assert.deepEqual(f.s.recordAttestation(run.id, record), f.s.recordAttestation(run.id, record));
  assert.throws(() => f.s.recordAttestation(run.id, { ...record, role: roles[1] }), error('ATTESTATION_CONFLICT'));
  assert.equal(f.s.isEligible(run.id), false);
  f.s.recordAttestation(run.id, { ...record, role: roles[1], signer: domain.ledger });
  const attested = f.s.readAttestations(run.id);
  assert.equal(attested.eligible, true);
  assert.deepEqual(attested.scores.map(row => row.score), [winning.score, winning.score]);
});

test('corruption of an input, receipt or manifest blocks export and signing', t => {
  const f = fixture(t), run = f.run();
  commit(f.s, run.id, [input]);
  const terminal = finish(f.s, run), { request, score } = scored(run, terminal);
  const db = new DatabaseSync(f.path);
  t.after(() => db.close());
  const tryCorruption = (table, field, replacement) => {
    const previous = db.prepare(`SELECT ${field} AS value FROM ${table} WHERE session_id=?`).get(run.id).value;
    const update = db.prepare(`UPDATE ${table} SET ${field}=? WHERE session_id=?`);
    update.run(replacement, run.id);
    assert.throws(() => f.s.exportEvidence(run.id), error('CORRUPT_EVIDENCE'));
    assert.throws(() => f.s.claimScore(roles[0], request, score), error('CORRUPT_EVIDENCE'));
    update.run(previous, run.id);
  };
  tryCorruption('inputs', 'action', 'duck_start');
  tryCorruption('inputs', 'link_root', hash('0'));
  tryCorruption('witness_receipts', 'receipt', 'broken');
  tryCorruption('run_protocol', 'terminal_root', hash('0'));
  tryCorruption('run_protocol', 'terminal_receipt', '{}');
  const result = f.s.claimScore(roles[0], request, score);
  assert.deepEqual(result, request);
});

test('weekly ranking uses verified meters and numeric entry-ID ties; reorg revokes without deleting proof', t => {
  const f = fixture(t), highId = f.run('10'), lowId = f.run('2'), disputed = f.run('3');
  for (const run of [highId, lowId, disputed]) attest(f.s, run, finish(f.s, run));
  f.s.openDispute(disputed.id, 'hold', {});
  assert.deepEqual(f.s.weeklyRankings('7', { limit: 1 }).map(x => x.entry_id), ['2']);
  assert.deepEqual(f.s.weeklyRankings('7', { after: { entryId: '2', distanceM: 0 } }).map(x => x.entry_id), ['10']);
  f.s.markReorg(lowId.claim.entryKey, { reason: 'finalized ancestor replaced' });
  f.restart();
  assert.equal(f.s.readAttestations(lowId.id).eligible, false);
  assert.equal(f.s.readAttestations(lowId.id).scores.length, 2);
  assert.deepEqual(f.s.weeklyRankings('7').map(x => x.entry_id), ['10']);
  assert.throws(() => f.s.registerPurchase(lowId.purchase), error('REORGED'));
  const faster = f.run('23');
  let engine = faster.checkpoint;
  for (let tick = 0; tick < 20; tick++) engine = stepRun(engine, 0);
  f.s.checkpoint(faster.id, 'distance', { generation: 1, tick: 20, seq: 0, checkpoint: engine });
  attest(f.s, faster, finish(f.s, faster));
  assert.deepEqual(f.s.weeklyRankings('7').map(x => x.entry_id), ['23', '10']);
  const active = f.run('4');
  f.s.markReorg(active.claim.entryKey, {});
  assert.equal(f.s.getSession(active.id).state, 'invalidated');
  const orphan = facts('5');
  f.s.markReorg(orphan.claim.entryKey, {});
  assert.throws(() => f.s.registerPurchase(orphan.purchase), error('REORGED'));
  assert.throws(() => f.s.claim(orphan.claim), error('PURCHASE_NOT_FOUND'));
  const page = f.s.listTerminalRuns({ limit: 1 });
  assert.equal(page.length, 1);
  assert.equal(f.s.listTerminalRuns({ after: { at: page[0].terminal_at, id: page[0].id } }).length, 3);
});

test('supervisor recovery fences old writers without consuming a player reconnect', t => {
  const f = fixture(t), run = f.run();
  const staged = f.s.stageInputs(run.id, 1, [input]);
  assert.throws(() => f.s.recover(run.id, 'live', { generation: 1 }), error('LEASE_ACTIVE'));
  f.time(1100); f.restart();
  assert.throws(() => f.s.reconnect(run.id, 'player', { wallet, generation: 1 }), error('NOT_DISCONNECTED'));
  assert.throws(() => f.s.disconnect(run.id, 'late', { generation: 1 }), error('LEASE_EXPIRED'));
  assert.deepEqual(f.s.expireDue(), []);
  const recovery = f.s.recover(run.id, 'recover', { generation: 1 });
  assert.deepEqual(recovery, { generation: 2 });
  assert.deepEqual(f.s.recover(run.id, 'recover', { generation: 1 }), recovery);
  assert.equal(f.s.getSession(run.id).reconnect_used, false);
  assert.throws(() => f.s.commitInputs(run.id, 1, inputReceipt(staged)), error('STALE_GENERATION'));
  f.s.commitInputs(run.id, 2, inputReceipt(staged));
  f.s.disconnect(run.id, 'disconnect', { generation: 2 });
  assert.throws(() => f.s.recover(run.id, 'offline', { generation: 2 }), error('NOT_ACTIVE'));
  assert.throws(() => f.s.reconnect(run.id, 'bad-owner', { wallet: domain.ledger, generation: 2 }), error('WALLET_MISMATCH'));
  assert.equal(f.s.reconnect(run.id, 'one-reconnect', { wallet, generation: 2 }).generation, 3);
  f.time(1200);
  assert.equal(f.s.recover(run.id, 'again', { generation: 3 }).generation, 4);
  assert.equal(f.s.getSession(run.id).reconnect_used, true);
  assert.equal(f.s.disconnect(run.id, 'second-disconnect', { generation: 4 }).state, 'expired');
  const late = f.run('8');
  f.time(2300); f.restart();
  assert.throws(() => f.s.recover(late.id, 'too-late', { generation: 1 }), error('RECOVERY_EXPIRED'));
  assert.equal(f.s.expireDue()[0].id, late.id);
  assert.deepEqual(f.s.expireDue(), []);
});

test('committed state survives process exit; uncommitted changes are discarded', t => {
  const f = fixture(t), run = f.run();
  const path = fileURLToPath(new URL('./crash-worker.mjs', import.meta.url));
  for (const mode of ['committed', 'uncommitted']) {
    const child = spawnSync(process.execPath, [path, f.path, mode], { timeout: 10000 });
    assert.equal(child.status, 0, child.stderr?.toString());
    f.restart();
    assert.equal(f.s.getSession(run.id).ack_tick, 1);
  }
});

test('checkpoint receipts have constant-size hashes and bounded archival protects unsettled evidence', t => {
  const f = fixture(t), run = f.run();
  const state = run.checkpoint;
  let first;
  for (let tick = 1, next = state; tick <= 75; tick++) {
    next = stepRun(next, 0);
    const payload = { generation: 1, tick, seq: 0, checkpoint: { engine: next, auxiliary: 'x'.repeat(16000) } };
    const receipt = f.s.checkpoint(run.id, `ck-${tick}`, payload);
    if (tick === 1) first = { receipt, payload };
  }
  assert.deepEqual(f.s.checkpoint(run.id, 'ck-1', first.payload), first.receipt);
  finish(f.s, run);
  const live = f.s.exportEvidence(run.id);
  assert.equal(live.session.checkpoint.auxiliary.length, 16000);
  const operations = live.operations.filter(op => op.kind === 'checkpoint');
  assert.equal(operations.length, 75);
  for (const op of operations) {
    assert.equal(op.payload.length, 66);
    assert.ok(op.response.length < 150);
  }
  assert.throws(() => f.s.prepareArchive(run.id), error('RETENTION_HOLD'));
  assert.deepEqual(f.s.listArchiveCandidates('7'), []);
  f.s.recordSettledEpoch('7', { finalized: true });
  assert.deepEqual(f.s.listArchiveCandidates('7').map(row => row.id), [run.id]);
  const archived = f.s.prepareArchive(run.id);
  assert.throws(() => f.s.pruneArchivedOperations(run.id, hash('0')), error('ARCHIVE_CONFLICT'));
  assert.equal(f.s.pruneArchivedOperations(run.id, archived.digest, 5), 5);
  f.restart();
  assert.equal(f.s.exportEvidence(run.id).archiveDigest, archived.digest);
  assert.throws(() => f.s.checkpoint(run.id, 'ck-1', first.payload), error('ARCHIVED'));
  assert.throws(() => f.s.claim(run.claim), error('EPOCH_SETTLED'));
  assert.equal(f.s.pruneArchivedOperations(run.id, archived.digest), 71);
  assert.equal(f.s.exportEvidence(run.id).operations.length, 0);
  assert.deepEqual(f.s.listArchiveCandidates('7'), []);
  assert.deepEqual(f.s.exportEvidence(run.id).witness, archived.evidence.witness);
  f.s.openDispute(run.id, 'hold', {});
  assert.throws(() => f.s.pruneArchivedOperations(run.id, archived.digest), error('RETENTION_HOLD'));
});

test('private signer journal persists before KMS and survives a KMS failure', async t => {
  const { ScoreReservationStore } = await import('../index.mjs');
  const { createScoreAuthorityAdapter } = await import('../../protocol/signer.mjs');
  const f = fixture(t), run = f.run(), manifest = finish(f.s, run);
  const { score, request } = scored(run, manifest);
  const path = f.path + '.signer';
  const config = { role: roles[0], domainSeparator: request.domainSeparator };
  let journal = new ScoreReservationStore(path, config);
  let calls = 0;
  function signer() {
    return createScoreAuthorityAdapter({ address: wallet, claimScore: journal.claimScore, signDigest: digest => {
      assert.equal(digest, request.digest);
      if (++calls === 1) throw new Error('KMS unavailable');
      return signature;
    } });
  }
  const signOptions = { terminalRoot: manifest.terminalRoot };
  await assert.rejects(signer().signScore(domain, score, signOptions), /KMS unavailable/);
  journal.close();
  assert.throws(() => new ScoreReservationStore(path, { ...config, role: roles[1] }), error('POLICY_MISMATCH'));
  journal = new ScoreReservationStore(path, config);
  t.after(() => journal.close());
  await assert.rejects(signer().signScore(domain, { ...score, expiry: '2001' }, signOptions), error('SCORE_CONFLICT'));
  await assert.rejects(signer().signScore(domain, score, { terminalRoot: hash('a') }), error('SCORE_CONFLICT'));
  assert.deepEqual(await signer().signScore(domain, score, signOptions), {
    role: roles[0], address: wallet, digest: request.digest, signature,
  });
  assert.equal(calls, 2);
});
