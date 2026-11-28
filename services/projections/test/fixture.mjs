// Test-only chain simulator and generated identities; never operational configuration.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { ChainIndexer, ProviderQuorum } from '../../indexer/index.mjs';
import { FakeChain, testAddress, label, UNIT } from '../../indexer/test/fake-chain.mjs';
import { epochWindow } from '../../../backend/protocol/schedule.mjs';
import { Projections } from '../index.mjs';

export { label, UNIT, testAddress };
export const EPOCH = 2970, alice = testAddress('projections-alice'), bob = testAddress('projections-bob');
export function scratch() { mkdirSync('test/scratch/projections', { recursive: true }); return mkdtempSync('test/scratch/projections/case-'); }
export async function fixture(t, { terminalSource, limit = 500 } = {}) {
  const dir = scratch(), chain = new FakeChain({ baseTimestamp: epochWindow(EPOCH).start + 3600 });
  const a = chain.provider('fixture-alpha'), b = chain.provider('fixture-beta');
  let now = null;
  const indexer = new ChainIndexer({ config: {
    providers: [{ name: a.name, url: 'https://alpha.projections.invalid' }, { name: b.name, url: 'https://beta.projections.invalid' }],
    arcade: chain.arcade, verifier: chain.verifier, deploymentBlock: chain.deployBlock, databasePath: dir + '/indexer.sqlite',
  }, quorum: new ProviderQuorum([a, b], { chainId: 1 }), clock: () => chain.nowMs() });
  chain.finalize(); await indexer.start();
  const projectionPath = dir + '/projections.sqlite';
  let projections = new Projections({ indexer, databasePath: projectionPath, clock: () => now ?? chain.nowMs(), terminalSource });
  t.after(() => { projections.close(); indexer.close(); });
  return {
    dir, chain, indexer, a, b, projectionPath,
    get projections() { return projections; },
    time(ms) { now = ms; },
    restart() { projections.close(); projections = new Projections({ indexer, databasePath: projectionPath, clock: () => now ?? chain.nowMs(), terminalSource }); return projections; },
    async syncIndexer() { chain.finalize(); return indexer.syncOnce(); },
    drain(batch = limit) {
      for (let i = 0; i < 2000; i++) { const r = projections.sync({ limit: batch }); if (r.caughtUp) return r; }
      throw new Error('projection did not converge');
    },
    async sync() { chain.finalize(); await indexer.syncOnce(); this.drain(); },
  };
}

export function game(chain, { entryId = 1, wallet = alice, epoch = EPOCH, nonce = entryId + 100, royal = false } = {}) {
  return chain.purchase({ wallet, action: 1, epoch, nonce, entryId, royal });
}
