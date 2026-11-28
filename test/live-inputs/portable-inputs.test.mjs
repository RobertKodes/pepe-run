import test from 'node:test';
import assert from 'node:assert/strict';
import { abiEncode, keccak256, keccakText } from '../../backend/protocol/hashing.mjs';
import { eventsToMasks } from '../../backend/protocol/inputs.mjs';
import { masksToEvents } from '../../backend/protocol/inputs.mjs';
import {
  RULES_HASH, MAX_WINDOW_TICKS, packMasks, unpackMasks, journalDomain, initialPrefix,
  windowDigest, windowTypedData, sealDigest, sealTypedData, windowPrefix, terminalPrefix, recoverJournal,
  decodeJournalLog, recoverFromLogs,
} from '../../backend/protocol/portable-inputs.mjs';

const context = { chainId: 1, journal: '0x1111111111111111111111111111111111111111',
  ledger: '0x2222222222222222222222222222222222222222', entryId: '7' };
const begin = { kind: 'Begun', entryId: '7', wallet: '0x3333333333333333333333333333333333333333',
  seedCommitment: keccak256('seed fixture'), rulesHash: RULES_HASH, startTime: 1_700_000_000, startBlock: 100 };

function fixture() {
  const start = { ...begin, prefix: initialPrefix({ ...context, ...begin }) };
  const one = { kind: 'WindowCommitted', entryId: '7', number: 0, fromTick: 0, ticks: 4,
    packedMasks: packMasks([0, 1, 2, 3]), previousPrefix: start.prefix, observedAt: begin.startTime + 1, observedBlock: 101 };
  one.prefix = windowPrefix({ ...context, ...one });
  const two = { kind: 'WindowCommitted', entryId: '7', number: 1, fromTick: 4, ticks: 4,
    packedMasks: packMasks([3, 2, 1, 0]), previousPrefix: one.prefix, observedAt: begin.startTime + 2, observedBlock: 102 };
  two.prefix = windowPrefix({ ...context, ...two });
  const seal = { kind: 'Sealed', entryId: '7', finalTick: 8, previousPrefix: two.prefix,
    observedAt: begin.startTime + 2, observedBlock: 103 };
  seal.terminalPrefix = terminalPrefix({ ...context, ...seal });
  return [start, one, two, seal];
}

test('packed masks round trip across window boundaries and preserve physics/2 edges', () => {
  for (const n of [1, 2, 3, 4, 5, 17, MAX_WINDOW_TICKS]) {
    const masks = Uint8Array.from({ length: n }, (_, i) => i % 4);
    assert.deepEqual(unpackMasks(packMasks(masks), n), masks);
  }
  const f = fixture();
  const recovered = recoverJournal({ ...context, events: f });
  assert.deepEqual(recovered.masks, Uint8Array.from([0, 1, 2, 3, 3, 2, 1, 0]));
  assert.deepEqual(eventsToMasks(masksToEvents(recovered.masks), recovered.finalTick), recovered.masks);
  assert.equal(recovered.terminalPrefix, f.at(-1).terminalPrefix);
  assert.equal(recovered.windows, 2);
  assert.throws(() => unpackMasks('0xfc', 1), { code: 'INVALID_MASKS' });
  assert.throws(() => packMasks([4]), { code: 'INVALID_JOURNAL' });
  assert.throws(() => packMasks(new Uint8Array(3601)), { code: 'WINDOW_BOUNDS' });
});

test('wallet typed data and digests bind chain, journal, entry, ordered prefix, masks and deadline', () => {
  const [start, one] = fixture();
  assert.equal(journalDomain(context), '0x93f823056501463ae8d604fc10944393b374359b0daec9024b5e1e9d81077ac7');
  assert.equal(start.prefix, '0x1b1a337c2288aea178ca76088972a43073feac84b27845fc44177e2a6ffd1b8d');
  assert.equal(one.prefix, '0x5a91f83ff7be59420a3e38da7b849fabf87a6f5dc5b24033e0746ebd70e35a2e');
  const request = { ...context, ...one, deadline: begin.startTime + 30 };
  const typed = windowTypedData(request);
  assert.equal(typed.primaryType, 'Window');
  assert.equal(typed.message.masksHash, keccak256(one.packedMasks));
  assert.equal(typed.message.previousPrefix, start.prefix);
  const d = windowDigest(request);
  assert.equal(d, '0x4c39f471aa897dfdd4daae5826d2471d0162431cd31cb8eccb85c778eb591dfe');
  for (const alternate of [
    { chainId: 11155111 }, { journal: '0x4444444444444444444444444444444444444444' },
    { entryId: '8' }, { number: 1 }, { fromTick: 1 }, { packedMasks: '0xe0' },
    { previousPrefix: keccak256('fork') }, { deadline: request.deadline + 1 },
  ]) assert.notEqual(windowDigest({ ...request, ...alternate }), d);
  const sealRequest = { ...context, finalTick: 8, previousPrefix: fixture()[2].prefix, deadline: begin.startTime + 30 };
  assert.equal(sealTypedData(sealRequest).primaryType, 'Seal');
  assert.notEqual(sealDigest(sealRequest), sealDigest({ ...sealRequest, finalTick: 9 }));
  assert.notEqual(journalDomain(context), journalDomain({ ...context, chainId: 11155111 }));
});

test('duplicates, conflicts, reorder, missing tail and premature seal cannot reconstruct', () => {
  const f = fixture();
  const corruptions = [
    [f[0], f[1], f[1], f[2], f[3]],
    [f[0], { ...f[1], packedMasks: '0x00' }, f[2], f[3]],
    [f[0], f[2], f[1], f[3]],
    [f[0], f[1], f[3]],
    [f[0], f[1], f[2], { ...f[3], finalTick: 7 }],
    [f[0], f[1], f[2], { ...f[3], previousPrefix: f[1].prefix }],
    [f[0], f[1], f[2], { ...f[3], observedAt: begin.startTime }],
  ];
  for (const events of corruptions) assert.throws(() => recoverJournal({ ...context, events }));
});

test('late windows and altered observation or block metadata break recovery', () => {
  const f = fixture();
  for (const change of [
    { observedAt: begin.startTime + 40 }, { observedAt: begin.startTime - 3 },
    { observedBlock: 500 }, { prefix: keccak256('other') }, { packedMasks: '0xe400' },
  ]) assert.throws(() => recoverJournal({ ...context, events: [f[0], { ...f[1], ...change }, f[2], f[3]] }));
  const spoofed = { ...f[1], chainId: 11155111 };
  spoofed.prefix = windowPrefix({ ...context, ...spoofed });
  assert.throws(() => recoverJournal({ ...context, events: [f[0], spoofed, f[2], f[3]] }));
});

test('sealed canonical evidence is reconstructable later without either score signer', () => {
  const persistedLogs = structuredClone(fixture());
  const readAtAnyLaterTime = () => recoverJournal({ ...context, events: persistedLogs });
  const one = readAtAnyLaterTime();
  const two = readAtAnyLaterTime();
  assert.deepEqual(one.masks, two.masks);
  assert.equal(one.terminalPrefix, two.terminalPrefix);
  assert.equal(one.seedCommitment, begin.seedCommitment);
});

const topic = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
function rawLogs(events) {
  return events.map((e, i) => {
    const base = { address: context.journal, blockNumber: '0x' + (100 + i).toString(16), logIndex: '0x0', removed: false };
    if (e.kind === 'Begun') return { ...base,
      topics: [keccakText('Begun(uint256,address,uint64,uint256,bytes32,bytes32,bytes32)'), topic(e.entryId), topic(e.wallet)],
      data: abiEncode(['uint64', 'uint256', 'bytes32', 'bytes32', 'bytes32'], [e.startTime, e.startBlock, e.seedCommitment, e.rulesHash, e.prefix]) };
    if (e.kind === 'WindowCommitted') {
      const header = abiEncode(['uint32', 'uint16', 'uint256', 'bytes32', 'bytes32', 'uint64', 'uint256'],
        [e.fromTick, e.ticks, 224, e.previousPrefix, e.prefix, e.observedAt, e.observedBlock]);
      const length = abiEncode(['uint256'], [(e.packedMasks.length - 2) / 2]).slice(2);
      const payload = e.packedMasks.slice(2).padEnd(Math.ceil((e.packedMasks.length - 2) / 64) * 64, '0');
      return { ...base, topics: [keccakText('WindowCommitted(uint256,uint16,uint32,uint16,bytes,bytes32,bytes32,uint64,uint256)'), topic(e.entryId), topic(e.number)],
        data: header + length + payload };
    }
    return { ...base, topics: [keccakText('Sealed(uint256,uint32,bytes32,bytes32,uint64,uint256)'), topic(e.entryId)],
      data: abiEncode(['uint32', 'bytes32', 'bytes32', 'uint64', 'uint256'],
        [e.finalTick, e.previousPrefix, e.terminalPrefix, e.observedAt, e.observedBlock]) };
  });
}

test('raw canonical logs decode and reconstruct without backend storage', () => {
  const events = fixture();
  const logs = rawLogs(events);
  assert.deepEqual(logs.map(log => decodeJournalLog(log, context.journal)), events);
  assert.deepEqual(recoverFromLogs({ ...context, logs }).masks, recoverJournal({ ...context, events }).masks);
  assert.throws(() => recoverFromLogs({ ...context, logs: [logs[0], logs[2], logs[1], logs[3]] }));
  assert.throws(() => decodeJournalLog({ ...logs[1], address: context.ledger }, context.journal), { code: 'INVALID_LOG' });
  assert.throws(() => decodeJournalLog({ ...logs[1], removed: true }, context.journal), { code: 'INVALID_LOG' });
  assert.throws(() => decodeJournalLog({ ...logs[1], blockNumber: '0x99' }, context.journal), { code: 'INVALID_LOG' });
  assert.throws(() => decodeJournalLog({ ...logs[1], data: logs[1].data.slice(0, -64) }, context.journal), { code: 'INVALID_LOG' });
});
