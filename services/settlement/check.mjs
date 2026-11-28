import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { keccak256, keccakText, epochWindow, SCORE_FIELDS } from '../../backend/protocol/index.mjs';
import { randomBytes } from 'node:crypto';
import { makeEnv, testClock, EPOCH, LEDGER, WALLETS } from '../../backend/runtime/test/fixtures.mjs';
import { LiveWitness } from '../verifier/witness.mjs';
import { verifyTerminal } from '../verifier/replay.mjs';
import { runtimeFromPaidRuntime, createPeerHandler, createRemoteSigner, createPeerClient } from '../verifier/transport.mjs';
import { Settlement, SettlementChain } from './index.mjs';
import { SETTLE } from './codec.mjs';
import { arcadeCode, verifierCode, TestChain, testKey } from './check-chain.mjs';
import { createSettlementHandler } from './application.mjs';

mkdirSync('test/scratch', { recursive: true });
const dir = mkdtempSync('test/scratch/settlement-');
const startedAt = performance.now();
const creds = 'verifier-fixture-credential';
const verifier = '0x' + keccakText('fixture verifier').slice(-40);
const keys = { authority: testKey(), replay: testKey(), admission: testKey() };
const signer = testKey();
const c = testClock();
const env = makeEnv(dir, c);
const witness = new LiveWitness(dir + '/live.sqlite', { clock: () => c.now });
const rt = env.runtime({}, { witness });
const runtime = runtimeFromPaidRuntime(rt, creds);
const fixture = () => new TestChain({ ledger: LEDGER, verifier, roles: keys, sender: signer, epoch: EPOCH, entryFixtureHash: env.blockHash });
const chainConfig = network => ({ chainId: 1, arcade: LEDGER, verifier, arcadeCodeHash: keccak256(arcadeCode),
  verifierCodeHash: keccak256(verifierCode), rpc: [{ name: 'first', url: 'https://first.test' }, { name: 'second', url: 'https://second.test' }],
  fetchImpl: network.fetch });
const certs = new Map();
let eligible = true;
let publish = true;
let approved = true;
const sources = { runtime, witness, eligibility: { check: async () => eligible },
  authority: { get: async id => publish ? certs.get(id)?.authority : undefined },
  replay: { get: async id => publish ? certs.get(id)?.replay : undefined } };
const err = (fn, code) => assert.rejects(fn, e => e.code === code);
const active = new Set();
function service(network, name, options = {}) {
  const chain = new SettlementChain(chainConfig(network));
  const opts = { chain, path: dir + '/' + name + '.sqlite', sources, signer,
    limits: { gas: 500000n, fee: 10000n }, approveBroadcast: async () => approved,
    broadcast: true, allowMainnet: true, now: () => network.blocks.get(network.latest).timestamp,
    replacementSeconds: 2, ...options };
  const s = new Settlement(opts);
  active.add(s);
  return s;
}
function close(s) { s.close(); active.delete(s); }

try {
  const abi = JSON.parse(readFileSync(new URL('../../deployments/compiled/RunArcade.json', import.meta.url), 'utf8')).abi;
  const submit = abi.find(e => e.name === 'submitScore');
  assert.deepEqual(submit.inputs[0].components.map(({ type, name }) => [type, name]), SCORE_FIELDS);
  assert.deepEqual(submit.inputs.map(({ type }) => type), ['tuple', 'bytes', 'bytes']);
  const settle = abi.find(e => e.name === 'settle');
  assert.deepEqual(settle.inputs, []);
  assert.equal(settle.outputs[0].type, 'uint256');
  const network = fixture();
  const chain = new SettlementChain(chainConfig(network));
  const buys = [];
  for (let i = 1; i <= 4; i++) {
    const p = env.buy(i, { wallet: WALLETS[(i - 1) % WALLETS.length] });
    buys.push(p);
    network.addEntry(p);
    const started = await rt.start({ credential: p.credential, entryId: p.entryId, requestId: 'settlement-' + i });
    await rt.finish(started.sessionId, started.token);
    const checked = await verifyTerminal({ sessionId: p.sessionId, runtime: await runtime.reveal(p.sessionId),
      witness: witness.record(p.sessionId), chain: chain.evidence, config: { chainId: 1, ledger: LEDGER } });
    assert.equal(checked.score.distanceMeters, '0');
    const record = {};
    for (const [key, role] of [['authority', 'score-authority'], ['replay', 'replay-verifier']]) {
      record[key] = { ...checked, status: 'verified', role, signer: keys[key].address,
        signature: await keys[key].signDigest(checked.digest) };
    }
    certs.set(p.sessionId, record);
    c.advance(1);
  }
  const [first, second, external, delayed] = buys.map(p => p.sessionId);
  assert.throws(() => service(network, 'mainnet-guard', { allowMainnet: false }), { code: 'SETTLEMENT_CONFIG' });
  let s = service(network, 'scores');
  eligible = false;
  await err(() => s.relay(first), 'ENTRY_INELIGIBLE');
  eligible = true;
  const forged = structuredClone(certs.get(first));
  forged.authority.signature = forged.replay.signature;
  await err(() => s.relay(first, forged), 'ATTESTATION_MISMATCH');
  const wrongWitness = { record: () => null };
  const w = service(network, 'witness', { sources: { ...sources, witness: wrongWitness } });
  await err(() => w.relay(first), 'WITNESS_MISSING');
  close(w);
  network.chainId = 11155111;
  await err(() => s.relay(first), 'WRONG_CHAIN');
  network.chainId = 1;
  const wrongCode = new SettlementChain({ ...chainConfig(network), verifierCodeHash: keccakText('wrong') });
  const pinned = service(network, 'wrong-code', { chain: wrongCode });
  await err(() => pinned.relay(first), 'CONTRACT_IDENTITY');
  close(pinned);
  const record = certs.get(delayed);
  certs.delete(delayed);
  publish = false;
  await s.discover({ limit: 2, pages: 4 });
  assert.equal(s.publicPage().length, 4);
  assert.ok(s.publicPage().every(row => row.status === 'unsubmitted' && row.reason === 'ATTESTATION_UNAVAILABLE'));
  publish = true;
  assert.equal((await s.relay(second, certs.get(second))).status, 'queued');
  await s.discover({ limit: 2, pages: 4 });
  assert.equal(s.status(first).status, 'queued');
  assert.equal(s.status(external).status, 'queued');
  assert.equal(s.status(delayed).status, 'unsubmitted');
  console.log('ok canonical replay, zero-score attestation, signer/contract/eligibility refusals, permissionless relay and terminal sweep');

  approved = false;
  await s.tick();
  assert.equal(network.sent.length, 0);
  approved = true;
  network.balance = 0n;
  await err(() => s.tick(), 'FUNDING_OR_FEE_CAP');
  assert.deepEqual(s.status(second).attempts, []);
  network.balance = 10n ** 18n;
  network.readOutage = true;
  await err(() => s.tick(), 'RPC_ERROR');
  network.readOutage = false;
  network.sendOutage = true;
  await err(() => s.tick(), 'BROADCAST_UNCONFIRMED');
  const durableHash = s.status(second).attempts[0].hash;
  assert.equal(network.sent.length, 0);
  close(s);
  s = service(network, 'scores');
  network.sendOutage = false;
  network.suppressAck = true;
  await err(() => s.tick(), 'BROADCAST_UNCONFIRMED');
  assert.equal(network.pool.get(0).hash, durableHash);
  network.suppressAck = false;
  network.mine(network.end - 7);
  await s.tick();
  const replacement = network.pool.get(0);
  assert.notEqual(replacement.hash, durableHash);
  assert.equal(s.status(second).attempts.length, 2);
  network.mine(network.end - 6, { tx: replacement });
  await s.tick();
  const higherNonce = network.pool.get(1);
  assert.equal(higherNonce.input, s.status(first).calldata);
  network.reorg();
  await s.tick();
  assert.equal(network.pool.get(0).hash, replacement.hash);
  assert.equal(s.status(second).status, 'broadcast');
  network.mine(network.end - 5, { tx: replacement, finalized: true });
  await s.tick();
  assert.equal(s.status(second).status, 'recorded');
  assert.equal(s.status(second).outcome.marginSeconds, 5);
  network.mine(network.end - 1, { tx: higherNonce, external: [s.status(external).calldata], finalized: true });
  network.rpcLogLimit = 20;
  await s.tick();
  assert.equal(s.status(first).status, 'recorded');
  assert.equal(s.status(first).outcome.marginSeconds, 1);
  assert.equal(s.status(external).status, 'recorded');
  assert.equal(s.status(external).outcome.marginSeconds, 1);
  assert.equal(network.state.weeks[EPOCH].bestEntryId, '1');
  assert.equal(s.settlementStatus(EPOCH), null);
  console.log('ok write-before-send, lost ACK, restart, fee replacement, unfinalized reorg, external relay, lower-ID ties and 1s observed inclusion margin');

  network.mine(network.end, { finalized: true });
  await s.tick();
  const closing = network.pool.get(2);
  assert.equal(closing.input, SETTLE);
  assert.equal(network.simulations.at(-1).timestamp, network.end);
  assert.equal(s.status(delayed).status, 'censored');
  certs.set(delayed, record);
  await s.discover({ pages: 4, limit: 2 });
  assert.equal(s.status(delayed).status, 'late');
  assert.deepEqual(s.status(delayed).attempts, []);
  const handle = createSettlementHandler(s);
  const prefix = '/v1/settlement/runs/' + delayed;
  const journal = await handle({ method: 'GET', path: prefix + '/history' });
  assert.deepEqual([...new Set(JSON.parse(journal.body).map(e => e.status))], ['unsubmitted', 'censored', 'late']);
  const relay = await handle({ method: 'POST', path: prefix + '/relay' });
  assert.equal(JSON.parse(relay.body).status, 'late');
  assert.equal(JSON.parse(relay.body).attempts.length, 0);
  network.mine(network.end + 1, { tx: closing, finalized: true });
  await s.tick();
  const result = s.settlementStatus(EPOCH);
  assert.equal(result.status, 'settled');
  assert.equal(result.outcome.winnerEntryId, '1');
  assert.equal(result.outcome.winner, buys[0].wallet);
  assert.equal(result.outcome.amount, '400');
  assert.equal(network.state.weeks[EPOCH].pot, '0');
  assert.equal(network.pool.size, 0);
  console.log('ok exact close boundary, public censorship/late evidence and finalized full-pot zero-score payout');

  const empty = fixture();
  const rollover = service(empty, 'rollover');
  empty.mine(empty.end, { finalized: true });
  await rollover.tick();
  empty.mine(empty.end + 1, { tx: empty.pool.get(0) });
  const nextEnd = epochWindow(EPOCH + 1).end;
  empty.mine(nextEnd);
  await rollover.tick();
  assert.equal(empty.pool.size, 0);
  assert.equal(rollover.settlementStatus(EPOCH + 1), null);
  empty.finalized = empty.latest;
  await rollover.tick();
  assert.equal(rollover.settlementStatus(EPOCH).outcome.event, 'JackpotRolledOver');
  assert.equal(rollover.settlementStatus(EPOCH).outcome.amount, '400');
  empty.mine(nextEnd + 1, { tx: empty.pool.get(1), finalized: true });
  await rollover.tick();
  assert.equal(rollover.settlementStatus(EPOCH + 1).outcome.amount, '400');
  assert.equal(empty.state.weeks[EPOCH + 2].pot, '400');
  console.log('ok sequential finalized catch-up and no-winner rollover including carried pot');

  const race = fixture();
  const raced = service(race, 'race');
  race.mine(nextEnd, { finalized: true });
  await raced.tick();
  race.mine(nextEnd + 1, { tx: race.pool.get(0), external: [SETTLE], finalized: true });
  await raced.tick();
  assert.equal(raced.settlementStatus(EPOCH).status, 'advanced');
  assert.equal(raced.settlementStatus(EPOCH + 1).outcome.amount, '400');
  assert.equal(raced.settlementStatus(EPOCH + 1).outcome.toEpoch, String(EPOCH + 2));
  console.log('ok permissionless same-block settlement race reconciled from parent state and ordered logs');

  const broken = fixture();
  const bad = service(broken, 'mismatch');
  broken.mine(broken.end, { finalized: true });
  await bad.tick();
  broken.mine(broken.end + 1, { tx: broken.pool.get(0), finalized: true, corrupt: args => ({ ...args, amount: '399' }) });
  await err(() => bad.tick(), 'SETTLEMENT_STATE_MISMATCH');
  assert.equal(bad.settlementStatus(EPOCH).status, 'broadcast');
  broken.blocks.get(broken.finalized).hash = keccakText('unexpected finalized history');
  await err(() => bad.tick(), 'FINALIZED_REORG');
  console.log('ok wrong pot rejection and finalized reorg quarantine');

  const wrongSigner = fixture();
  wrongSigner.mine(wrongSigner.end, { finalized: true });
  const stranger = testKey();
  const wrong = service(wrongSigner, 'wrong-signer', { signer: { address: signer.address, signDigest: stranger.signDigest } });
  await err(() => wrong.tick(), 'TRANSACTION_SIGNER_MISMATCH');
  assert.equal(wrongSigner.sent.length, 0);
  assert.deepEqual(wrong.settlementStatus(EPOCH).attempts, []);
  wrongSigner.pool.set(0, { hash: keccakText('unknown pending fixture') });
  await err(() => wrong.tick(), 'UNKNOWN_PENDING_NONCE');
  console.log('ok wrong external signing key and unknown pending nonce rejected before send');

  const late = fixture();
  for (const p of buys) late.addEntry(p);
  const secret = '0x' + randomBytes(32).toString('hex');
  let signerCalls = 0;
  const remote = createPeerHandler({ selfId: 'signer', peers: { settlement: secret }, routes: [{
    method: 'POST', path: /^\/v1\/sign$/, peers: ['settlement'], run: async ({ body }) => {
      assert.equal(body.keyId, 'fixture-tx-key');
      signerCalls++;
      return { signature: await signer.signDigest(body.digest) };
    },
  }] });
  const peer = createPeerClient({ baseUrl: 'https://external-signer.test', selfId: 'settlement', peerId: 'signer', secret,
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).hostname, 'external-signer.test');
      const out = await remote({ ...init, path: new URL(url).pathname });
      return new Response(out.body, { status: out.status, headers: out.headers });
    },
  });
  const cancel = service(late, 'expiry', { signer: { address: signer.address, signDigest: createRemoteSigner(peer, 'fixture-tx-key') } });
  await cancel.relay(first);
  await cancel.tick();
  const original = late.pool.get(0);
  late.mine(late.end, { finalized: true });
  await cancel.tick();
  assert.equal(late.pool.get(0).input, '0x');
  assert.equal(late.pool.get(0).to, signer.address);
  assert.notEqual(late.pool.get(0).hash, original.hash);
  late.mine(late.end + 1, { tx: late.pool.get(0), finalized: true });
  await cancel.tick();
  assert.equal(cancel.status(first).status, 'late');
  assert.equal(cancel.status(first).outcome.cancelled, true);
  assert.equal(late.pool.get(1).input, SETTLE);
  assert.equal(signerCalls, 3);
  console.log('ok authenticated external signer, expired nonce cancellation and subsequent settlement');
  console.log(`deadline margin: checkpoint to close 300s configured, inclusion 1s minimum in shortened offline cases; suite ${Math.round(performance.now() - startedAt)}ms`);
} finally {
  for (const s of active) s.close();
  rt.close(); witness.close(); env.witness.close(); env.store.close();
  rmSync(dir, { recursive: true, force: true });
}
