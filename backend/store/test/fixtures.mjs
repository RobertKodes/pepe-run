import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SessionStore, purchaseKey } from '../index.mjs';
import { buildSeedEvidence } from '../../protocol/evidence.mjs';
import { domainSeparator, scoreDigest, seedCommitment, sessionIdOf } from '../../protocol/hashing.mjs';
import { RULES_HASH, RULES_DESCRIPTOR } from '../../protocol/rules.mjs';
import { advanceInputChain, initialInputCursor } from '../../protocol/witness.mjs';
import { createRun, stepRun } from '../../../game/engine.mjs';

// Synthetic, deterministic fixtures confined to tests.
export const hash = c => '0x' + c.repeat(64);
export const wallet = '0x' + 'a'.repeat(40);
export const ledger = '0x' + 'b'.repeat(40);
export const domain = { chainId: 1, ledger };
export const options = { purchaseContract: ledger, graceMs: 1000, leaseMs: 100 };
export const error = code => e => e.code === code;
export const input = { seq: 1, tick: 1, action: 'jump_start' };
export const signature = '0x' + '1'.padStart(64, '0').repeat(2) + '1b';
export const roles = ['score-authority', 'replay-verifier'];

export function facts(entryId = '1', logIndex = Number(entryId)) {
  const nonce = '9', seedSecret = hash('4');
  const commitment = seedCommitment({ ...domain, wallet, nonce, seedSecret });
  const purchase = {
    chainId: 1, contract: ledger, entryId, nonce, seedCommitment: commitment, rulesHash: RULES_HASH,
    txHash: hash('1'), logIndex, blockHash: hash('2'), blockNumber: 100, wallet, epoch: '7',
    royal: true, royalEvidence: { epoch: '7', blockHash: hash('2') },
    finality: { tag: 'finalized', blockNumber: 110, blockHash: hash('3') },
  };
  const finality = { tag: 'finalized', blockNumber: '102', blockHash: hash('5') };
  const seedEvidence = buildSeedEvidence({ ...domain, wallet, nonce, entryId, entryBlock: '100', seedSecret,
    seedBlockNumber: '102', seedBlockHash: finality.blockHash, finalized: true, finality, seedCommitment: commitment });
  const checkpoint = createRun(seedEvidence.seed, purchase.royal);
  const claim = { entryKey: purchaseKey(purchase), sessionId: sessionIdOf(entryId), wallet, epoch: purchase.epoch,
    seedCommitment: commitment, rulesVersion: RULES_DESCRIPTOR.rulesVersion, initialCheckpoint: checkpoint, seedEvidence };
  return { purchase, claim, id: claim.sessionId, checkpoint };
}

export function fixture(t) {
  mkdirSync('test/scratch', { recursive: true });
  const dir = mkdtempSync('test/scratch/session-store-');
  const path = join(dir, 'paid.sqlite');
  let now = 1000, blocked = null;
  const opts = { ...options, clock: () => now, authorize: kind => kind !== blocked, canonicalGuard: () => true };
  let store = new SessionStore(path, opts);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, get s() { return store; }, time(value) { now = value; }, block(kind) { blocked = kind; },
    restart() { store.close(); store = new SessionStore(path, opts); },
    run(entryId) {
      const run = facts(entryId);
      store.registerPurchase(run.purchase);
      store.claim(run.claim);
      return run;
    },
  };
}

export function inputReceipt(request) {
  const { seq, tick, root, header } = request;
  return { request, witnessAck: { sessionId: header.sessionId, seq, tick, root } };
}

export function commit(store, id, events, generation = 1) {
  const request = store.stageInputs(id, generation, events);
  const record = inputReceipt(request);
  store.commitInputs(id, generation, record);
  return record;
}

export function terminalReceipt(request) {
  return { request, witnessAck: { sessionId: request.header.sessionId, terminalRoot: request.terminalRoot } };
}

export function finish(store, run, generation = 1) {
  const request = store.finish(run.id, 'finish', { generation, reason: 'forfeit', evidence: {} });
  store.commitTerminal(run.id, generation, terminalReceipt(request));
  return request;
}

export function scored(run, manifest, expiry = '2000', distanceMeters = '0') {
  const score = { wallet, sessionId: run.id, epoch: run.purchase.epoch, distanceMeters, royal: true,
    seedCommitment: run.purchase.seedCommitment, rulesHash: RULES_HASH, replayHash: manifest.terminal.replayHash, expiry };
  return { score, request: { domainSeparator: domainSeparator(domain), sessionId: run.id,
    digest: scoreDigest(domain, score), terminalRoot: manifest.terminalRoot } };
}

export function attest(store, run, manifest) {
  const distance = String(Math.floor(store.getSession(run.id).terminal.distanceMm / 1000));
  const { score, request } = scored(run, manifest, '2000', distance);
  for (const [index, role] of roles.entries()) {
    store.claimScore(role, request, score);
    store.recordAttestation(run.id, { role, digest: request.digest, signature, signer: index ? ledger : wallet });
  }
}

export { advanceInputChain, initialInputCursor, stepRun };
