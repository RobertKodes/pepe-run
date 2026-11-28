// Drives the landed backend/store SessionStore with the indexer as its trusted purchase/reorg source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChainIndexer, ProviderQuorum } from '../index.mjs';
import { SessionStore } from '../../../backend/store/index.mjs';
import { FakeChain, testAddress } from './fake-chain.mjs';

const SCRATCH = join(fileURLToPath(new URL('../../../', import.meta.url)), 'test', 'scratch', 'indexer');
mkdirSync(SCRATCH, { recursive: true });

test('finalized purchase registers in the real SessionStore and a reorg quarantines it', async () => {
  const dir = mkdtempSync(join(SCRATCH, 'store-'));
  const chain = new FakeChain();
  const alice = testAddress('alice');
  chain.mine();
  const p = chain.purchase({ wallet: alice, action: 1, sku: 0, epoch: 2970, nonce: 3, entryId: 1 });
  const entryBlock = chain.mine().number; chain.mineN(3); chain.finalize();
  const seen = [];
  const store = new SessionStore(join(dir, 'store.sqlite'), { purchaseContract: chain.arcade, authorize: (kind, facts) => { seen.push(kind); return true; } });
  const quorum = new ProviderQuorum([chain.provider('alpha'), chain.provider('beta')]);
  const indexer = new ChainIndexer({ config: { providers: [{ name: 'alpha', url: 'https://a.example.invalid' }, { name: 'beta', url: 'https://b.example.invalid' }],
    arcade: chain.arcade, verifier: chain.verifier, deploymentBlock: chain.deployBlock, databasePath: join(dir, 'indexer.sqlite') }, quorum, sinks: { store }, clock: () => chain.nowMs() });
  await indexer.start();
  const r = await indexer.syncOnce();
  assert.deepEqual(r.delivery, { delivered: 1, failed: 0, waiting: 1 }, 'admission sink absent: its use stays pending, not dropped');
  assert.deepEqual(seen, ['purchase']);
  const key = `1:${p.hash}:0`;
  const e = await indexer.resolveEntry({ wallet: alice, entryId: 1 });
  assert.equal(e.entryKey, key);
  await indexer.syncOnce();
  chain.fork(entryBlock); chain.mineN(2); chain.finalize();
  const r2 = await indexer.syncOnce();
  assert.equal(r2.reorgs.length, 1);
  assert.ok(seen.includes('canonical-recovery'));
  // the store now refuses to register the orphaned log identity again
  assert.throws(() => store.registerPurchase({ chainId: 1, contract: chain.arcade, txHash: p.hash, logIndex: 0, blockNumber: entryBlock, blockHash: chain.blocks[entryBlock].hash,
    wallet: alice, epoch: '2970', entryId: '1', royal: false, royalEvidence: {}, finality: { tag: 'finalized', blockNumber: chain.finalized, blockHash: chain.blocks[chain.finalized].hash },
    seedCommitment: p.admission.seedCommitment, nonce: '3', rulesHash: p.admission.rulesHash }), { code: 'REORGED' });
  indexer.close();
  store.close();
});
