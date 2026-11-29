// FIXTURE evidence only: fixture keys, addresses and block hashes. Nothing here is a production value.
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { etc, sign, getPublicKey } from '../../backend/admission/vendor/noble-secp256k1-2.3.0/index.js';
import { keccak256, seedCommitment } from '../../backend/protocol/hashing.mjs';
import { packMasks, windowDigest, sealDigest } from '../../backend/protocol/portable-inputs.mjs';
import { PortableInputStore } from '../../backend/store/portable-inputs.mjs';

etc.hmacSha256Sync = (k, ...m) => createHmac('sha256', k).update(etc.concatBytes(...m)).digest();
export const DOMAIN = Object.freeze({ chainId: 1, journal: '0x1111111111111111111111111111111111111111', ledger: '0x2222222222222222222222222222222222222222' });
export const keyOf = n => '0x' + n.toString(16).padStart(64, '0');
export function addressOf(key) {
  const pub = getPublicKey(Buffer.from(key.slice(2), 'hex'), false);
  return '0x' + keccak256(Buffer.from(pub).subarray(1)).slice(-40);
}
export function signDigest(key, digest) {
  const s = sign(Buffer.from(digest.slice(2), 'hex'), Buffer.from(key.slice(2), 'hex'));
  return '0x' + s.r.toString(16).padStart(64, '0') + s.s.toString(16).padStart(64, '0') + (27 + s.recovery).toString(16);
}
// Store lifecycle. Every store lives in a fresh directory under the repository's own test/scratch/portable-evidence/
// (git-ignored, writable wherever the checkout is), never under os.tmpdir(): sandboxed runners and other holders'
// machines do not share a platform temp directory, and nothing outside the checkout is touched. One run directory per
// test process (<pid>-XXXXXX), one sub-directory per store, so the SQLite file and its -wal/-shm siblings stay
// together. The parent removes its run directory when it exits, after every restart child it spawned has exited
// (execFileSync), so a child reopens the parent's file and never creates or removes stores itself.
export const SCRATCH_ROOT = fileURLToPath(new URL('../scratch/portable-evidence/', import.meta.url));
let runDir = null;
const made = [];
const runRoot = () => {
  if (!runDir) { mkdirSync(SCRATCH_ROOT, { recursive: true }); runDir = mkdtempSync(join(SCRATCH_ROOT, `${process.pid}-`)); }
  return runDir;
};
export function cleanupScratch() {
  for (const d of made.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch {}
  if (runDir) { try { rmSync(runDir, { recursive: true, force: true }); } catch {} runDir = null; }
}
process.once('exit', cleanupScratch);
export const tempPath = () => { const d = mkdtempSync(join(runRoot(), 'store-')); made.push(d); return join(d, 'portable.sqlite'); };
/** A restart child accepts only a store this fixture created: inside SCRATCH_ROOT, never an arbitrary path. */
export function scratchStorePath(path) {
  const abs = resolve(String(path ?? '')), rel = relative(SCRATCH_ROOT, abs);
  if (!path || rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`store path outside ${SCRATCH_ROOT}: ${path}`);
  return abs;
}
export const openStore = (path, clock) => new PortableInputStore(path, { ...DOMAIN, clock });

/** Deterministic held masks; tick 0 is released as the journal requires. */
export function masksFor(ticks, salt = 1) {
  const out = new Uint8Array(ticks); let x = salt >>> 0 || 1;
  for (let i = 1; i < ticks; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = (x >>> 7) % 7 === 0 ? (x & 1 ? 1 : 2) : 0; }
  return out;
}

/** One player's run: sizes[] ticks per window. Produces begin/windows/seal requests exactly as the journal observed them. */
export function makeRun({ entryId = '7', key = keyOf(0xa11ce), sizes = [600, 600, 300], startTime = 1_800_000_000, startBlock = 20_000_000, sku = 'game', salt = 3 } = {}) {
  const wallet = addressOf(key), nonce = String(BigInt(entryId) + 1000n), seedSecret = '0x' + randomBytes(32).toString('hex');
  const commitment = seedCommitment({ chainId: 1, ledger: DOMAIN.ledger, wallet, nonce, seedSecret });
  const total = sizes.reduce((a, b) => a + b, 0), masks = masksFor(total, salt);
  const begin = { entryId, wallet, seedCommitment: commitment, startTime, startBlock,
    purchase: { sku, txHash: keccak256('0x' + Buffer.from('purchase ' + entryId).toString('hex')), logIndex: 4, blockNumber: startBlock - 1 } };
  const windows = []; let from = 0;
  sizes.forEach((ticks, number) => {
    const fromTick = from, endTime = startTime + Math.ceil((from + ticks) / 60), deadline = endTime + 30;
    const packedMasks = packMasks(masks.subarray(from, from + ticks));
    windows.push({ entryId, number, fromTick, ticks, packedMasks, deadline, observedAt: endTime + 1, observedBlock: startBlock + 1 + number,
      sign: previousPrefix => signDigest(key, windowDigest({ ...DOMAIN, entryId, number, fromTick, ticks, packedMasks, previousPrefix, deadline })) });
    from += ticks;
  });
  const sealEnd = startTime + Math.ceil(total / 60);
  const seal = { entryId, finalTick: total, deadline: sealEnd + 30, observedAt: sealEnd + 2, observedBlock: startBlock + 2 + sizes.length };
  return { key, wallet, nonce, seedSecret, commitment, masks, begin, windows, seal,
    signSeal: previousPrefix => signDigest(key, sealDigest({ ...DOMAIN, entryId, finalTick: total, previousPrefix, deadline: seal.deadline })) };
}

/** Drive the store the way the relay does: sign against the store's current prefix, append, return receipts. */
export function playWindows(store, run, from = 0, to = run.windows.length) {
  const receipts = [];
  for (let i = from; i < to; i++) {
    const w = run.windows[i];
    const prev = i === 0 ? store.begin(run.begin).initialPrefix : store.receipts(run.begin.entryId, run.wallet, i - 2, 1).items[0].prefix;
    const { sign: s, ...req } = w;
    receipts.push(store.appendWindow({ ...req, signature: s(prev) }));
  }
  return receipts;
}
export function sealRun(store, run) {
  const last = store.receipts(run.begin.entryId, run.wallet, run.windows.length - 2, 1).items[0];
  return store.seal({ ...run.seal, signature: run.signSeal(last.prefix) });
}
