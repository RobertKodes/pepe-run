import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalJSON, purchaseKey } from '../../backend/store/index.mjs';
import { buildSeedEvidence } from '../../backend/protocol/evidence.mjs';

// Proofs are held only for the operation that acquired them. A rejected or timed-out
// request cannot leave reusable authorization behind for a later store write.
export function createProofs() {
  const local = new AsyncLocalStorage();
  const key = (kind, facts) => kind + ':' + canonicalJSON(facts,
    kind === 'canonical-recovery' || kind === 'canonical-recovery-complete' ? 16 << 20 : 262144);
  function record(kind, facts) {
    const scope = local.getStore();
    if (!scope?.open) throw new Error('Proof used outside composition operation');
    scope.proofs.add(key(kind, facts));
  }
  async function run(operation) {
    const scope = { open: true, proofs: new Set() };
    try { return await local.run(scope, operation); }
    finally { scope.open = false; scope.proofs.clear(); }
  }
  return {
    run, record,
    authorize(kind, facts) {
      const scope = local.getStore();
      return scope?.open === true && scope.proofs.delete(key(kind, facts));
    },
    indexerSink(store) {
      return {
        registerPurchase: p => run(() => {
          record('purchase', { ...p, key: purchaseKey(p) });
          return store.registerPurchase(p);
        }),
        reconcilePurchase: p => run(() => {
          record('purchase', { ...p, key: purchaseKey(p) });
          return store.reconcilePurchase(p);
        }),
        reconcileCanonicalRecovery: recovery => run(() => {
          record('canonical-recovery', { recovery });
          return store.reconcileCanonicalRecovery(recovery);
        }),
        completeCanonicalRecovery: recovery => run(() => {
          record('canonical-recovery-complete', { recovery });
          return store.completeCanonicalRecovery(recovery);
        }),
        markReorg: (entryKey, evidence) => run(() => {
          record('reorg', { entryKey, evidence });
          return store.markReorg(entryKey, evidence);
        }),
        recordSettledEpoch: (epoch, evidence) => run(() => {
          record('settlement', { epoch, evidence });
          return store.recordSettledEpoch(epoch, evidence);
        }),
      };
    },
    witness(client) {
      return {
        health: client.health, open: client.open,
        async append(request) {
          const witnessAck = await client.append(request);
          record('witness-inputs', { request, witnessAck });
          return witnessAck;
        },
        async seal(request) {
          const witnessAck = await client.seal(request);
          record('witness-terminal', { request, witnessAck });
          return witnessAck;
        },
      };
    },
    seed(entry, block) {
      const number = String(block.number);
      const evidence = buildSeedEvidence({
        chainId: entry.chainId, ledger: entry.ledger, entryId: entry.entryId, wallet: entry.wallet,
        nonce: entry.nonce, entryBlock: String(entry.entryBlock), seedBlockNumber: number,
        seedBlockHash: block.hash, seedCommitment: entry.seedCommitment, seedSecret: entry.seedSecret,
        finalized: true, finality: { tag: 'finalized', blockNumber: number, blockHash: block.hash },
      });
      record('seed', { ...evidence, purchaseBlockHash: entry.blockHash });
    },
  };
}
