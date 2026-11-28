import { DatabaseSync } from 'node:sqlite';
import { fail, integer } from './validation.mjs';

/** Read-only access to the existing indexer's committed event journal. No RPC credentials or raw
 * runtime/store data are read. Use the SAME live ChainIndexer instance to establish freshness.
 */
export function createIndexerSource({ indexer } = {}) {
  if (!indexer?.config?.databasePath || typeof indexer?.readModels?.entry !== 'function') fail('SOURCE_REQUIRED');
  if (indexer.config.databasePath === ':memory:') fail('PERSISTENT_INDEXER_REQUIRED');
  const db = new DatabaseSync(indexer.config.databasePath, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const meta = key => get('SELECT value FROM meta WHERE key=?', key)?.value;
  const source = {
    close: () => db.close(),
    snapshot(fn) {
      db.exec('BEGIN');
      try { const r = fn(source); db.exec('COMMIT'); return r; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    status() {
      const view = indexer.readModels.entry('0'), pin = meta('deployment');
      const cursor = { blockNumber: Number(meta('cursor_block')), blockHash: meta('cursor_hash') };
      const generation = get('SELECT COALESCE(MAX(id),0) AS n FROM reorgs').n;
      if (!pin || view.status === 'unavailable') return { status: 'unavailable', asOf: null, pin: null, generation, cursor };
      if (view.asOf.blockNumber !== cursor.blockNumber || view.asOf.blockHash !== cursor.blockHash) fail('SOURCE_RACE');
      return { status: view.status, asOf: view.asOf, pin: JSON.parse(pin), generation, cursor };
    },
    forkSince(generation) {
      const rows = db.prepare('SELECT fork_block FROM reorgs WHERE id>? ORDER BY id LIMIT 501').all(integer(generation));
      // If too many unconsumed reorgs accumulated, rebuild from deployment using bounded undo pages.
      return rows.length > 500 ? JSON.parse(meta('deployment')).deploymentBlock - 1
        : rows.length ? Math.min(...rows.map(r => r.fork_block)) : null;
    },
    logsAfter(after, limit) {
      integer(limit, 1000, 1);
      return db.prepare(`SELECT id,block_number,block_hash,tx_hash,log_index,name,args_json FROM logs
        WHERE (block_number,log_index)>(?,?) ORDER BY block_number,log_index LIMIT ?`).all(after.block, after.log, limit)
        .map(r => ({ id: r.id, blockNumber: r.block_number, blockHash: r.block_hash, txHash: r.tx_hash,
          logIndex: r.log_index, name: r.name, args: JSON.parse(r.args_json) }));
    },
    // Indexer paired this Distributed log with exactly one adjacent AdmissionConsumed, including
    // intervening token Transfer logs. Resolve by log position, not transaction sender (relayers exist).
    distributionOwner(event) {
      // logs_block bounds this lookup to one block; admissions has no transaction-hash index.
      const row = get(`SELECT args_json FROM logs WHERE block_number=? AND block_hash=? AND tx_hash=?
        AND log_index<? AND name='AdmissionConsumed' ORDER BY log_index DESC LIMIT 1`,
      event.blockNumber, event.blockHash, event.txHash, event.logIndex);
      const admission = row && JSON.parse(row.args_json);
      if (!admission || admission.epoch !== event.args.epoch) fail('SOURCE_INVARIANT');
      return admission.wallet;
    },
  };
  return Object.freeze(source);
}
