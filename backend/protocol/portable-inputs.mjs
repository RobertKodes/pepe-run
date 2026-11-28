// Portable calldata and log codec for src/replay/LiveInputs.sol. This module has no signer or RPC.
import { abiEncode, isHex, keccak256, keccakText, fail } from './hashing.mjs';
import { MAX_RUN_TICKS } from '../../game/replay-codec.mjs';

export const MAX_WINDOW_TICKS = 3600;
export const MAX_WINDOWS = 1024;
export const LATE_SECONDS = 30;
export const EARLY_SECONDS = 2;
export const RULES_HASH = '0xc1ac72b3b48d0ae00785493643166df13ba8c0d160cbdcd6a9e32388e8e7a338';
const DOMAIN_TYPEHASH = keccakText('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
const WINDOW_TYPEHASH = keccakText('Window(uint256 entryId,uint32 number,uint32 fromTick,uint16 ticks,bytes32 masksHash,bytes32 previousPrefix,uint64 deadline)');
const SEAL_TYPEHASH = keccakText('Seal(uint256 entryId,uint32 finalTick,bytes32 previousPrefix,uint64 deadline)');
const INIT_TAG = keccakText('PEPE_RUN_LIVE_INIT_V1');
const LINK_TAG = keccakText('PEPE_RUN_LIVE_LINK_V1');
const SEAL_TAG = keccakText('PEPE_RUN_LIVE_SEAL_V1');
const DOMAIN_FIELDS = Object.freeze([
  { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
]);
const int = (x, max) => {
  if (!Number.isSafeInteger(x) || Object.is(x, -0) || x < 0 || x > max) fail('INVALID_JOURNAL');
  return x;
};
const hex = (x, bytes) => {
  if (!isHex(x, bytes) || x !== x.toLowerCase()) fail('INVALID_JOURNAL');
  return x;
};
const address = x => { hex(x, 20); if (BigInt(x) === 0n) fail('INVALID_JOURNAL'); return x; };
const entryId = x => {
  if (!/^[1-9][0-9]*$/.test(String(x))) fail('INVALID_JOURNAL');
  return String(x);
};
const digest = (domain, sh) => keccak256('0x1901' + domain.slice(2) + sh.slice(2));

export function journalDomain({ chainId, journal }) {
  int(chainId, Number.MAX_SAFE_INTEGER); address(journal);
  return keccak256(abiEncode(['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
    [DOMAIN_TYPEHASH, keccakText('PEPE RUN LiveInputs'), keccakText('1'), chainId, journal]));
}

/** Four 2-bit held masks per byte, earliest tick in the low bits. */
export function packMasks(masks) {
  if ((!Array.isArray(masks) && !(masks instanceof Uint8Array)) || masks.length < 1 || masks.length > MAX_WINDOW_TICKS) fail('WINDOW_BOUNDS');
  const out = new Uint8Array(Math.ceil(masks.length / 4));
  for (let i = 0; i < masks.length; i++) {
    int(masks[i], 3);
    out[i >> 2] |= masks[i] << ((i & 3) * 2);
  }
  return '0x' + Buffer.from(out).toString('hex');
}

export function unpackMasks(packedMasks, ticks) {
  int(ticks, MAX_WINDOW_TICKS);
  if (ticks === 0 || !isHex(packedMasks, Math.ceil(ticks / 4)) || packedMasks !== packedMasks.toLowerCase()) fail('INVALID_MASKS');
  const data = Buffer.from(packedMasks.slice(2), 'hex');
  const unused = (4 - ticks % 4) % 4;
  if (unused && (data.at(-1) >> (8 - 2 * unused)) !== 0) fail('INVALID_MASKS');
  const out = new Uint8Array(ticks);
  for (let i = 0; i < ticks; i++) out[i] = (data[i >> 2] >> ((i & 3) * 2)) & 3;
  return out;
}

export function initialPrefix({ chainId, journal, ledger, entryId: id, wallet, seedCommitment, rulesHash, startTime, startBlock }) {
  const domain = journalDomain({ chainId, journal });
  address(ledger); address(wallet); hex(seedCommitment, 32); hex(rulesHash, 32);
  int(startTime, Number.MAX_SAFE_INTEGER); int(startBlock, Number.MAX_SAFE_INTEGER);
  if (rulesHash !== RULES_HASH || BigInt(seedCommitment) === 0n) fail('INVALID_JOURNAL');
  return keccak256(abiEncode(['bytes32', 'bytes32', 'address', 'uint256', 'address', 'bytes32', 'bytes32', 'uint64', 'uint256'],
    [INIT_TAG, domain, ledger, entryId(id), wallet, seedCommitment, rulesHash, startTime, startBlock]));
}

export function windowDigest({ chainId, journal, entryId: id, number, fromTick, ticks, packedMasks, previousPrefix, deadline }) {
  int(number, MAX_WINDOWS - 1); int(fromTick, MAX_RUN_TICKS); int(ticks, MAX_WINDOW_TICKS);
  if (ticks === 0 || fromTick + ticks > MAX_RUN_TICKS) fail('WINDOW_BOUNDS');
  const decoded = unpackMasks(packedMasks, ticks);
  if (fromTick === 0 && decoded[0] !== 0) fail('INVALID_MASKS');
  hex(previousPrefix, 32); int(deadline, Number.MAX_SAFE_INTEGER);
  const sh = keccak256(abiEncode(['bytes32', 'uint256', 'uint32', 'uint32', 'uint16', 'bytes32', 'bytes32', 'uint64'],
    [WINDOW_TYPEHASH, entryId(id), number, fromTick, ticks, keccak256(packedMasks), previousPrefix, deadline]));
  return digest(journalDomain({ chainId, journal }), sh);
}

/** eth_signTypedData_v4 payload; retain the signed message and signature for any relayer. */
export function windowTypedData(args) {
  windowDigest(args);
  return {
    domain: { name: 'PEPE RUN LiveInputs', version: '1', chainId: args.chainId, verifyingContract: args.journal },
    primaryType: 'Window',
    types: { EIP712Domain: DOMAIN_FIELDS, Window: [
      { name: 'entryId', type: 'uint256' }, { name: 'number', type: 'uint32' },
      { name: 'fromTick', type: 'uint32' }, { name: 'ticks', type: 'uint16' },
      { name: 'masksHash', type: 'bytes32' }, { name: 'previousPrefix', type: 'bytes32' },
      { name: 'deadline', type: 'uint64' },
    ] },
    message: { entryId: entryId(args.entryId), number: args.number, fromTick: args.fromTick,
      ticks: args.ticks, masksHash: keccak256(args.packedMasks), previousPrefix: args.previousPrefix, deadline: args.deadline },
  };
}

export function sealDigest({ chainId, journal, entryId: id, finalTick, previousPrefix, deadline }) {
  int(finalTick, MAX_RUN_TICKS); hex(previousPrefix, 32); int(deadline, Number.MAX_SAFE_INTEGER);
  const sh = keccak256(abiEncode(['bytes32', 'uint256', 'uint32', 'bytes32', 'uint64'],
    [SEAL_TYPEHASH, entryId(id), finalTick, previousPrefix, deadline]));
  return digest(journalDomain({ chainId, journal }), sh);
}

export function sealTypedData(args) {
  sealDigest(args);
  return {
    domain: { name: 'PEPE RUN LiveInputs', version: '1', chainId: args.chainId, verifyingContract: args.journal },
    primaryType: 'Seal',
    types: { EIP712Domain: DOMAIN_FIELDS, Seal: [
      { name: 'entryId', type: 'uint256' }, { name: 'finalTick', type: 'uint32' },
      { name: 'previousPrefix', type: 'bytes32' }, { name: 'deadline', type: 'uint64' },
    ] },
    message: { entryId: entryId(args.entryId), finalTick: args.finalTick, previousPrefix: args.previousPrefix, deadline: args.deadline },
  };
}

export function windowPrefix({ chainId, journal, entryId: id, number, fromTick, ticks, packedMasks, previousPrefix, observedAt, observedBlock }) {
  windowDigest({ chainId, journal, entryId: id, number, fromTick, ticks, packedMasks, previousPrefix, deadline: 0 });
  int(observedAt, Number.MAX_SAFE_INTEGER); int(observedBlock, Number.MAX_SAFE_INTEGER);
  return keccak256(abiEncode(['bytes32', 'bytes32', 'uint256', 'uint16', 'uint32', 'uint16', 'bytes32', 'bytes32', 'uint64', 'uint256'],
    [LINK_TAG, journalDomain({ chainId, journal }), entryId(id), number, fromTick, ticks, keccak256(packedMasks), previousPrefix, observedAt, observedBlock]));
}

export function terminalPrefix({ chainId, journal, entryId: id, finalTick, previousPrefix, observedAt, observedBlock }) {
  int(finalTick, MAX_RUN_TICKS); hex(previousPrefix, 32);
  int(observedAt, Number.MAX_SAFE_INTEGER); int(observedBlock, Number.MAX_SAFE_INTEGER);
  return keccak256(abiEncode(['bytes32', 'bytes32', 'uint256', 'uint32', 'bytes32', 'uint64', 'uint256'],
    [SEAL_TAG, journalDomain({ chainId, journal }), entryId(id), finalTick, previousPrefix, observedAt, observedBlock]));
}

/** Check canonical contract logs in chain order and recover every committed mask. */
export function recoverJournal({ chainId, journal, ledger, entryId: id, events }) {
  if (!Array.isArray(events) || events.length < 3 || events.length > MAX_WINDOWS + 2) fail('JOURNAL_INCOMPLETE');
  const begin = events[0];
  if (begin.kind !== 'Begun' || String(begin.entryId) !== entryId(id) || begin.rulesHash !== RULES_HASH) fail('JOURNAL_CONFLICT');
  int(begin.startTime, Number.MAX_SAFE_INTEGER); int(begin.startBlock, Number.MAX_SAFE_INTEGER);
  const root = initialPrefix({ chainId, journal, ledger, entryId: id, wallet: begin.wallet, seedCommitment: begin.seedCommitment,
    rulesHash: begin.rulesHash, startTime: begin.startTime, startBlock: begin.startBlock });
  if (begin.prefix !== root) fail('JOURNAL_CONFLICT');
  const masks = []; let cursor = root, nextTick = 0, number = 0;
  for (const event of events.slice(1, -1)) {
    if (event.kind !== 'WindowCommitted' || String(event.entryId) !== entryId(id) || event.number !== number || event.fromTick !== nextTick || event.previousPrefix !== cursor) fail('JOURNAL_CONFLICT');
    int(event.observedAt, Number.MAX_SAFE_INTEGER); int(event.observedBlock, Number.MAX_SAFE_INTEGER);
    if (number >= MAX_WINDOWS || event.ticks < 1 || event.ticks > MAX_WINDOW_TICKS || nextTick + event.ticks > MAX_RUN_TICKS) fail('WINDOW_BOUNDS');
    const endTime = begin.startTime + Math.ceil((nextTick + event.ticks) / 60);
    if (event.observedAt + EARLY_SECONDS < endTime || event.observedAt > endTime + LATE_SECONDS) fail('WINDOW_TIMING');
    const decoded = unpackMasks(event.packedMasks, event.ticks);
    if (nextTick === 0 && decoded[0] !== 0) fail('INVALID_MASKS');
    const next = windowPrefix({ ...event, chainId, journal, entryId: id });
    if (event.prefix !== next) fail('JOURNAL_CONFLICT');
    masks.push(decoded); cursor = next; nextTick += event.ticks; number++;
  }
  const seal = events.at(-1);
  if (seal.kind !== 'Sealed' || String(seal.entryId) !== entryId(id) || number === 0 || seal.finalTick !== nextTick || seal.previousPrefix !== cursor) fail('JOURNAL_INCOMPLETE');
  int(seal.observedAt, Number.MAX_SAFE_INTEGER); int(seal.observedBlock, Number.MAX_SAFE_INTEGER);
  const endTime = begin.startTime + Math.ceil(nextTick / 60);
  if (seal.observedAt < endTime || seal.observedAt > endTime + LATE_SECONDS) fail('WINDOW_TIMING');
  const terminal = terminalPrefix({ ...seal, chainId, journal, entryId: id });
  if (seal.terminalPrefix !== terminal) fail('JOURNAL_CONFLICT');
  const result = new Uint8Array(nextTick); let offset = 0;
  for (const part of masks) { result.set(part, offset); offset += part.length; }
  return Object.freeze({ masks: result, terminalPrefix: terminal, finalTick: nextTick, windows: number, wallet: begin.wallet, seedCommitment: begin.seedCommitment });
}

const TOPICS = Object.freeze({
  Begun: keccakText('Begun(uint256,address,uint64,uint256,bytes32,bytes32,bytes32)'),
  WindowCommitted: keccakText('WindowCommitted(uint256,uint16,uint32,uint16,bytes,bytes32,bytes32,uint64,uint256)'),
  Sealed: keccakText('Sealed(uint256,uint32,bytes32,bytes32,uint64,uint256)'),
});
const boundedWord = (word, bits = 256) => {
  const value = BigInt(word);
  if (value < 0n || value >= 1n << BigInt(bits) || value > BigInt(Number.MAX_SAFE_INTEGER)) fail('INVALID_LOG');
  return Number(value);
};
const wordAt = (data, index) => '0x' + data.slice(2 + index * 64, 2 + (index + 1) * 64);

/** Decode the exact journal ABI, including the dynamic mask bytes. Feed canonical eth_getLogs results. */
export function decodeJournalLog(log, journal) {
  address(journal);
  if (!log || log.removed === true || log.address?.toLowerCase() !== journal || !Array.isArray(log.topics) ||
      log.topics.length < 2 || log.topics.length > 3 || typeof log.data !== 'string' ||
      log.data.length > 2 + (8 + Math.ceil(900 / 32)) * 64 ||
      !/^0x(?:[0-9a-fA-F]{64})*$/.test(log.data)) fail('INVALID_LOG');
  const topics = log.topics.map(t => t?.toLowerCase());
  if (topics.some(t => !isHex(t, 32))) fail('INVALID_LOG');
  const data = log.data.toLowerCase();
  const common = { entryId: BigInt(topics[1] ?? 0).toString() };
  let event;
  if (topics[0] === TOPICS.Begun && topics.length === 3 && data.length === 2 + 5 * 64) {
    const wallet = '0x' + topics[2].slice(-40);
    if (BigInt(topics[2]) >> 160n || BigInt(wallet) === 0n) fail('INVALID_LOG');
    event = { kind: 'Begun', ...common, wallet, startTime: boundedWord(wordAt(data, 0), 64),
      startBlock: boundedWord(wordAt(data, 1)), seedCommitment: wordAt(data, 2),
      rulesHash: wordAt(data, 3), prefix: wordAt(data, 4) };
  } else if (topics[0] === TOPICS.WindowCommitted && topics.length === 3 && data.length >= 2 + 8 * 64) {
    const ticks = boundedWord(wordAt(data, 1), 16);
    const byteLength = Math.ceil(ticks / 4);
    if (boundedWord(wordAt(data, 2)) !== 224 || boundedWord(wordAt(data, 7)) !== byteLength ||
        data.length !== 2 + (8 + Math.ceil(byteLength / 32)) * 64 ||
        /[^0]/.test(data.slice(2 + 8 * 64 + byteLength * 2))) fail('INVALID_LOG');
    event = { kind: 'WindowCommitted', ...common, number: boundedWord(topics[2], 16),
      fromTick: boundedWord(wordAt(data, 0), 32), ticks,
      packedMasks: '0x' + data.slice(2 + 8 * 64, 2 + 8 * 64 + byteLength * 2),
      previousPrefix: wordAt(data, 3), prefix: wordAt(data, 4),
      observedAt: boundedWord(wordAt(data, 5), 64), observedBlock: boundedWord(wordAt(data, 6)) };
  } else if (topics[0] === TOPICS.Sealed && topics.length === 2 && data.length === 2 + 5 * 64) {
    event = { kind: 'Sealed', ...common, finalTick: boundedWord(wordAt(data, 0), 32),
      previousPrefix: wordAt(data, 1), terminalPrefix: wordAt(data, 2),
      observedAt: boundedWord(wordAt(data, 3), 64), observedBlock: boundedWord(wordAt(data, 4)) };
  } else fail('INVALID_LOG');
  const height = log.blockNumber;
  const blockNumber = typeof height === 'string' && /^0x[0-9a-fA-F]+$/.test(height) ? Number(BigInt(height)) : height;
  if (!Number.isSafeInteger(blockNumber) || blockNumber !== (event.kind === 'Begun' ? event.startBlock : event.observedBlock)) fail('INVALID_LOG');
  return Object.freeze(event);
}

export function recoverFromLogs({ chainId, journal, ledger, entryId: id, logs }) {
  if (!Array.isArray(logs) || logs.length < 3 || logs.length > MAX_WINDOWS + 2) fail('JOURNAL_INCOMPLETE');
  const events = logs.map(log => decodeJournalLog(log, journal));
  let previousBlock = -1, previousIndex = -1;
  for (const log of logs) {
    const block = typeof log.blockNumber === 'string' ? Number(BigInt(log.blockNumber)) : log.blockNumber;
    const index = typeof log.logIndex === 'string' ? Number(BigInt(log.logIndex)) : log.logIndex;
    if (!Number.isSafeInteger(index) || index < 0 || block < previousBlock || (block === previousBlock && index <= previousIndex)) fail('INVALID_LOG');
    previousBlock = block; previousIndex = index;
  }
  return recoverJournal({ chainId, journal, ledger, entryId: id, events });
}
