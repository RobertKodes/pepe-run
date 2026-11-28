// Independent canonical-chain evidence. The verifier re-reads the entry and the finalized seed block from
// its OWN two RPC providers (ProviderQuorum: both must agree) instead of trusting the runtime or indexer DB.
import { JsonRpcClient, ProviderQuorum } from '../indexer/rpc.mjs';
import { EVENTS, encodeCall, decodeEntry, decodeLog } from '../indexer/abi.mjs';
import { fail, isHex, lower } from './util.mjs';

/**
 * Chain evidence interface used by the replay core:
 *   entry(entryId) -> null | {entryId, wallet, epoch, royal, seedCommitment, rulesHash, nonce, entryBlock, entryBlockHash, headNumber}
 *   finalizedBlock(n) -> null (not final yet) | {number, hash, finalized: true}
 */
export function createChainEvidence({ quorum, arcade }) {
  if (!quorum || !isHex(arcade, 20)) fail('CHAIN_UNAVAILABLE');
  const address = arcade.toLowerCase();
  const topic = EVENTS.AdmissionConsumed.topic0;
  return Object.freeze({
    async entry(entryId) {
      const id = BigInt(entryId);
      const head = await quorum.finalizedHead();
      const e = decodeEntry(await quorum.call(address, encodeCall('entryOf', ['uint256'], [id]), head.hash));
      if (BigInt(e.wallet) === 0n) return null;
      const entryBlock = Number(e.entryBlock);
      if (!Number.isSafeInteger(entryBlock) || entryBlock > head.number) return null; // not finalized yet
      const logs = await quorum.logs({ address, topics: [topic], fromBlock: entryBlock, toBlock: entryBlock });
      if (!logs) fail('CHAIN_UNAVAILABLE', 'entry block log page too large');
      const matches = logs.map(l => ({ l, d: decodeLog(l) })).filter(x => x.d?.name === 'AdmissionConsumed' && BigInt(x.d.args.entryId) === id);
      if (matches.length !== 1) fail('ENTRY_EVIDENCE_MISSING', `AdmissionConsumed(${id}) not found exactly once in block ${entryBlock}`);
      const { l, d } = matches[0];
      const block = await quorum.blockByNumber(entryBlock);
      if (block.hash !== l.blockHash) fail('ENTRY_REORGED');
      if (lower(d.args.wallet) !== lower(e.wallet) || String(d.args.epoch) !== String(e.epoch) || d.args.seedCommitment !== e.seedCommitment || d.args.rulesHash !== e.rulesHash) fail('ENTRY_EVIDENCE_MISMATCH');
      return { entryId: id.toString(), wallet: lower(e.wallet), epoch: String(e.epoch), royal: e.royal, seedCommitment: e.seedCommitment, rulesHash: e.rulesHash,
        nonce: String(d.args.nonce), entryBlock: String(entryBlock), entryBlockHash: block.hash, headNumber: head.number };
    },
    async assertAnchors({ entryBlock, seedBlock }) {
      const head = await quorum.finalizedHead();
      if (Number(seedBlock.number) > head.number) fail('SEED_NOT_FINAL');
      const [entry, seed] = await Promise.all([
        quorum.blockByNumber(Number(entryBlock.number)),
        quorum.blockByNumber(Number(seedBlock.number)),
      ]);
      if (entry.hash !== entryBlock.hash) fail('ENTRY_REORGED');
      if (seed.hash !== seedBlock.hash) fail('SEED_REORGED');
      if ((await quorum.blockByNumber(head.number)).hash !== head.hash) fail('CHAIN_UNAVAILABLE');
    },
    async finalizedBlock(n) {
      const head = await quorum.finalizedHead();
      if (n > head.number) return null;
      const b = await quorum.blockByNumber(n);
      return { number: b.number, hash: b.hash, finalized: true };
    },
  });
}

/** Two configured JSON-RPC endpoints on distinct hosts. Absent configuration -> null (caller reports unavailable). */
export function chainFromConfig(cfg, { fetchImpl } = {}) {
  if (!cfg?.rpc || cfg.rpc.length !== 2 || !cfg.arcade) return null;
  const hosts = cfg.rpc.map(p => new URL(p.url).hostname.toLowerCase());
  if (hosts[0] === hosts[1]) fail('CONFIG_INVALID', 'RPC providers must be independent hosts');
  const providers = cfg.rpc.map(p => new JsonRpcClient({ name: p.name, url: p.url, ...(fetchImpl ? { fetchImpl } : {}) }));
  return createChainEvidence({ quorum: new ProviderQuorum(providers, { chainId: cfg.chainId }), arcade: cfg.arcade });
}
