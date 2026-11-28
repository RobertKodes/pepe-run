import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { epochWindow, keccak256, keccakText } from '../../../backend/protocol/index.mjs';
import { createPeerHandler } from '../../verifier/transport.mjs';
import { encodeWord } from '../../indexer/abi.mjs';
import { buildKeeper } from '../application.mjs';
import { SETTLE } from '../codec.mjs';
import { arcadeCode, verifierCode, TestChain, testKey } from '../check-chain.mjs';

const EPOCH = 2900;
const CLOSE = epochWindow(EPOCH).end;
const address = n => '0x' + n.toString(16).padStart(40, '0');
const WINNER = address(99);
const CLAIM = '0x1e83409a' + encodeWord('address', WINNER);

function setup(t, options = {}) {
  const signer = testKey();
  const chain = new TestChain({ ledger: address(1), verifier: address(2), sender: signer,
    roles: { admission: { address: address(3) }, authority: { address: address(4) }, replay: { address: address(5) } },
    epoch: EPOCH, entryFixtureHash: n => keccakText('ancestor:' + n) });
  const dir = mkdtempSync(join(tmpdir(), 'peperun-keeper-'));
  const secret = keccakText('fixture channel');
  let keeper, signed = 0, now = CLOSE;
  const signerService = createPeerHandler({ selfId: 'tx-signer', peers: { keeper: secret }, routes: [{
    method: 'POST', path: /^\/v1\/sign$/, peers: ['keeper'], run: async ({ body }) => {
      assert.equal(body.keyId, 'fixture-transaction');
      signed++;
      return { signature: await signer.signDigest(body.digest) };
    },
  }] });
  const config = {
    path: join(dir, 'keeper.sqlite'), deploymentBlock: chain.latest,
    chain: { chainId: 1, arcade: chain.ledger, verifier: chain.verifier,
      arcadeCodeHash: keccak256(arcadeCode), verifierCodeHash: keccak256(verifierCode),
      rpc: [{ url: 'https://one.test', name: 'one' }, { url: 'https://two.test', name: 'two' }], fetchImpl: chain.fetch },
    signer: { address: signer.address, keyId: 'fixture-transaction', peer: {
      baseUrl: 'https://signer.test', selfId: 'keeper', peerId: 'tx-signer', secret,
      fetchImpl: async (url, init) => {
        const out = await signerService({ ...init, path: new URL(url).pathname });
        return new Response(out.body, { status: out.status, headers: out.headers });
      },
    } },
    limits: { gas: '200000', fee: '100' }, broadcast: true, allowMainnet: true,
    approveBroadcast: async () => true, now: () => now, ...options,
  };
  const restart = (overrides = {}) => {
    keeper?.close();
    keeper = buildKeeper({ ...config, ...overrides });
  };
  restart();
  t.after(() => { keeper?.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    chain, restart, tick: () => keeper.tick(), status: epoch => keeper.settlementStatus(epoch),
    setTime: time => { now = time; }, signed: () => signed,
    disablePurchases({ configured }) {
      chain.state.rolesConfigured = configured;
      chain.state.purchasesPaused = true;
    },
    seedWinner() {
      chain.state.weeks[EPOCH].bestEntryId = '1';
      chain.state.weeks[EPOCH].bestMeters = '12';
      chain.state.entries['1'] = { wallet: WINNER, scored: true, epoch: String(EPOCH), royal: false, skin: '0',
        entryBlock: '1000', seedCommitment: keccakText('seed'), rulesHash: keccakText('unused fixture rules') };
    },
  };
}

for (const configured of [false, true]) {
  test(`settles three weeks at the Sunday boundary while paused, roles configured = ${configured}`, async t => {
    const f = setup(t);
    const { chain } = f;
    f.disablePurchases({ configured });
    const pot = configured ? '400' : '0';
    chain.state.weeks[EPOCH].pot = pot;
    chain.mine(CLOSE - 1, { finalized: true });
    await f.tick();
    assert.equal(f.signed(), 0);
    const timestamp = epochWindow(EPOCH + 2).end;
    chain.mine(timestamp, { finalized: true });
    for (let i = 0; i < 3; i++) {
      await f.tick();
      const tx = chain.pool.get(i);
      assert.equal(tx.input, SETTLE);
      chain.mine(timestamp, { tx, finalized: true });
    }
    await f.tick();
    await f.tick();
    assert.equal(chain.state.next, EPOCH + 3);
    assert.equal(chain.state.weeks[EPOCH + 3].pot, pot);
    assert.equal(f.signed(), 3);
    assert.equal(f.status(EPOCH + 2).status, 'settled');
  });
}

test('CR-05: discovers an external deferral, persists backoff, and claims once through restart and reorg', async t => {
  const f = setup(t);
  const { chain } = f;
  f.seedWinner();
  chain.mine(CLOSE - 1, { finalized: true });
  chain.payoutBlocked = true;
  chain.mine(CLOSE, { external: [SETTLE], finalized: true });
  assert.equal(chain.state.unpaid[WINNER], '400');
  await f.tick();
  assert.equal(chain.claimSimulations, 2);
  assert.equal(f.signed(), 0);
  f.restart();
  f.setTime(CLOSE + 29);
  await f.tick();
  assert.equal(chain.claimSimulations, 2);
  f.setTime(CLOSE + 30);
  await f.tick();
  assert.equal(chain.claimSimulations, 4);
  chain.payoutBlocked = false;
  f.setTime(CLOSE + 89);
  await f.tick();
  assert.equal(f.signed(), 0);
  f.setTime(CLOSE + 90);
  await f.tick();
  const tx = chain.pool.get(0);
  assert.equal(tx.input, CLAIM);
  f.restart();
  await f.tick();
  assert.equal(chain.pool.get(0).hash, tx.hash);
  chain.mine(CLOSE + 90, { tx });
  await f.tick();
  chain.reorg();
  assert.equal(chain.state.unpaid[WINNER], '400');
  await f.tick();
  assert.equal(chain.pool.get(0).hash, tx.hash);
  chain.mine(CLOSE + 91, { tx, finalized: true });
  await f.tick();
  f.restart();
  await f.tick();
  assert.equal(chain.state.unpaid[WINNER], undefined);
  assert.equal(f.signed(), 1);
  assert.equal(chain.pool.size, 0);
});

test('settlement succeeds when another caller closes the week before the keeper transaction', async t => {
  const f = setup(t);
  const { chain } = f;
  chain.mine(CLOSE, { finalized: true });
  await f.tick();
  const tx = chain.pool.get(0);
  chain.mine(CLOSE + 1, { tx, external: [SETTLE], finalized: true });
  assert.equal(chain.receipts.get(tx.hash).status, '0x0');
  await f.tick();
  await f.tick();
  assert.equal(f.status(EPOCH).status, 'advanced');
  assert.equal(chain.state.next, EPOCH + 1);
  assert.equal(f.signed(), 1);
});

test('another claimant pays first and the keeper does not retry the cleared liability', async t => {
  const f = setup(t);
  const { chain } = f;
  f.seedWinner();
  chain.mine(CLOSE - 1, { finalized: true });
  chain.payoutBlocked = true;
  chain.mine(CLOSE, { external: [SETTLE], finalized: true });
  chain.payoutBlocked = false;
  await f.tick();
  const tx = chain.pool.get(0);
  chain.mine(CLOSE + 1, { tx, external: [CLAIM], finalized: true });
  assert.equal(chain.receipts.get(tx.hash).status, '0x0');
  await f.tick();
  f.restart();
  await f.tick();
  assert.equal(chain.state.unpaid[WINNER], undefined);
  assert.equal(f.signed(), 1);
});

test('absolute fee cap blocks initial bids, replacement and rebroadcast above a lowered cap', async t => {
  const f = setup(t, { limits: { gas: '200000', fee: '22' } });
  const { chain } = f;
  chain.mine(CLOSE, { finalized: true });
  chain.base = 11n;
  await assert.rejects(f.tick(), { code: 'FUNDING_OR_FEE_CAP' });
  assert.equal(f.signed(), 0);
  chain.base = 10n;
  await f.tick();
  const tx = chain.pool.get(0);
  assert.equal(tx.fee, 22n);
  const sent = chain.sent.length;
  f.restart({ limits: { gas: '200000', fee: '21' } });
  await assert.rejects(f.tick(), { code: 'FUNDING_OR_FEE_CAP' });
  f.restart();
  f.setTime(CLOSE + 30);
  await assert.rejects(f.tick(), { code: 'FUNDING_OR_FEE_CAP' });
  assert.equal(f.signed(), 1);
  assert.equal(chain.sent.length, sent);
  chain.mine(CLOSE + 31, { tx, finalized: true });
  await f.tick();
  assert.equal(f.status(EPOCH).status, 'settled');
});

test('CR-05: a keeper-created deferral retries after a mined claim reverts', async t => {
  const f = setup(t);
  const { chain } = f;
  f.seedWinner();
  chain.mine(CLOSE, { finalized: true });
  chain.payoutBlocked = true;
  await f.tick();
  chain.mine(CLOSE + 1, { tx: chain.pool.get(0), finalized: true });
  assert.equal(chain.state.unpaid[WINNER], '400');
  chain.payoutBlocked = false;
  await f.tick();
  const failed = chain.pool.get(1);
  assert.equal(failed.input, CLAIM);
  chain.payoutBlocked = true;
  chain.mine(CLOSE + 2, { tx: failed, finalized: true });
  assert.equal(chain.receipts.get(failed.hash).status, '0x0');
  f.setTime(CLOSE + 2);
  await f.tick();
  chain.payoutBlocked = false;
  f.setTime(CLOSE + 31);
  await f.tick();
  assert.equal(f.signed(), 2);
  f.setTime(CLOSE + 32);
  await f.tick();
  const retry = chain.pool.get(2);
  assert.equal(retry.input, CLAIM);
  chain.mine(CLOSE + 33, { tx: retry, finalized: true });
  await f.tick();
  assert.equal(chain.state.unpaid[WINNER], undefined);
  assert.equal(f.signed(), 3);
});
