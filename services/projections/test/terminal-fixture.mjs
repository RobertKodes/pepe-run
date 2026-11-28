// Real engine + protocol + independent verifier core, with ephemeral signing identities for tests.
import { randomBytes } from 'node:crypto';
import { getPublicKey, signAsync } from '../../../backend/admission/vendor/noble-secp256k1-2.3.0/index.js';
import { buildSeedEvidence, seedCommitment, RULES_HASH, sessionIdOf, initialInputCursor,
  terminalInputRoot, keccakText, keccak256, epochWindow } from '../../../backend/protocol/index.mjs';
import { createPaidRun, stepRun, serializeState } from '../../../game/engine.mjs';
import { verifyTerminal, replayDigest } from '../../verifier/replay.mjs';
import { createChainEvidence } from '../../verifier/chain.mjs';
import { ProviderQuorum } from '../../indexer/rpc.mjs';
import { createVerifiedTerminalSource } from '../terminal.mjs';
import { EPOCH, alice } from './fixture.mjs';

const identity = () => { const key = randomBytes(32); return { key, address: '0x' + keccak256(getPublicKey(key, false).subarray(1)).slice(-40) }; };
export async function terminalFixture(f, { royal = true } = {}) {
  const nonce = '101', secret = '0x' + randomBytes(32).toString('hex'), ledger = f.chain.arcade, epoch = String(EPOCH);
  const commitment = seedCommitment({ chainId: 1, ledger, wallet: alice, nonce, seedSecret: secret });
  if (royal) { f.chain.purchase({ wallet: alice, action: 3, sku: 21, epoch, nonce: 1 }); f.chain.mine(); }
  f.chain.purchase({ wallet: alice, action: 1, entryId: 1, epoch, nonce, royal, seedCommitment: commitment });
  const block = f.chain.mine(); f.chain.mineN(2); await f.sync();
  const seedBlock = f.chain.blocks[block.number + 2], sessionId = sessionIdOf('1');
  const seedEvidence = buildSeedEvidence({ chainId: 1, ledger, wallet: alice, entryId: '1', nonce, seedSecret: secret,
    entryBlock: String(block.number), seedBlockNumber: String(seedBlock.number), seedBlockHash: seedBlock.hash,
    seedCommitment: commitment, finalized: true });
  const initial = createPaidRun(seedEvidence.seed, royal);
  let state = initial;
  for (let i = 0; i < 10000 && state.alive; i++) state = stepRun(state, 0);
  if (state.alive) throw new Error('fixture did not terminate');
  const purchase = { blockNumber: block.number, blockHash: block.hash, wallet: alice, epoch, royal, purchaseContract: ledger,
    seedEvidence, initialCheckpoint: initial, checkpoint: state, ackTick: state.tick, ackSeq: 0,
    terminal: { distanceMm: state.distanceMm, reason: 'death', evidence: { royalUsed: state.savedAtTick >= 0 } }, sessionId, seedCommitment: commitment };
  const header = { chainId: 1, ledger, sessionId, rulesHash: RULES_HASH, seedCommitment: commitment };
  const cursor = initialInputCursor(header);
  const terminal = { inputRoot: cursor.root, lastSeq: 0, lastTick: 0, finalTick: state.tick, appliedSeq: 0, reason: 'death',
    stateHash: keccakText(serializeState(state)), replayHash: replayDigest(purchase, []) };
  const terminalRoot = terminalInputRoot(header, terminal);
  const runtime = { seedEvidence, evidence: { replayHeader: purchase, inputs: [], session: { checkpoint: state }, witness: {
    header, manifest: terminal, terminalRoot, terminalReceipt: { witnessAck: { sessionId, terminalRoot } },
  } } };
  const witness = { header, cursor, events: [], terminal, terminalRoot, sealMs: (epochWindow(EPOCH).start + 7200) * 1000,
    lastMs: null, anchor: { kind: 'independent-clock-fixture' } };
  const chain = createChainEvidence({ quorum: new ProviderQuorum([f.a, f.b], { chainId: 1 }), arcade: ledger });
  const verified = await verifyTerminal({ sessionId, runtime, witness, chain, config: { chainId: 1, ledger } });
  const authority = identity(), replay = identity();
  const publication = async (key, role) => {
    const sig = await signAsync(Buffer.from(verified.digest.slice(2), 'hex'), key.key);
    return { ...verified, status: 'verified', role, signer: key.address, signature: '0x' + sig.toCompactHex() + (27 + sig.recovery).toString(16) };
  };
  const a = await publication(authority, 'score-authority'), r = await publication(replay, 'replay-verifier');
  const source = createVerifiedTerminalSource({ config: { chainId: 1, ledger, authorityAddress: authority.address, replayVerifierAddress: replay.address },
    runtime: { reveal: async () => runtime }, witness: { record: async () => witness }, chain,
    authority: { get: async () => a }, replay: { get: async () => r } });
  return { source, sessionId, verified, runtime, witness, a, r, block, seedBlock };
}
