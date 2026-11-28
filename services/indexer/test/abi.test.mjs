// Re-derive the indexer's ABI from the landed Solidity sources so a contract change cannot drift silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RUN_ARCADE_EVENTS, RUN_ARCADE_FUNCTIONS, EVENTS, signatureOf, decodeLog, encodeLog, decodePurchaseCalldata, SELECTORS, ADMISSION_TUPLE, encodeWord, MAINNET_IMD, SINK, DEV, ENTRY_TUPLE, WEEK_TUPLE } from '../abi.mjs';
import { keccakText } from '../../../backend/protocol/hashing.mjs';

const src = (f) => readFileSync(new URL(`../../../src/${f}`, import.meta.url), 'utf8');
const arcade = src('RunArcade.sol'), verifier = src('RunVerifier.sol');
const params = (s) => s.split(',').map(p => p.trim()).filter(Boolean).map(p => { const t = p.split(/\s+/); return { type: t[0], indexed: t[1] === 'indexed', name: t[t.length - 1] }; });
const struct = (text, name) => { const m = text.match(new RegExp(`struct ${name} \\{([^}]*)\\}`)); return m[1].replace(/\/\/[^\n]*/g, '').split(';').map(l => l.trim()).filter(Boolean).map(l => l.split(/\s+/)); };

test('every RunArcade event matches src/RunArcade.sol exactly (names, types, indexed flags, order)', () => {
  const declared = [...arcade.matchAll(/^\s*event (\w+)\(([^)]*)\);/gm)].map(m => ({ name: m[1], inputs: params(m[2]) }));
  assert.equal(declared.length, RUN_ARCADE_EVENTS.length);
  for (const d of declared) {
    const mine = EVENTS[d.name];
    assert.ok(mine, d.name);
    assert.deepEqual(mine.inputs.map(i => [i.type, i.name, i.indexed]), d.inputs.map(i => [i.type, i.name, i.indexed]), d.name);
    assert.equal(mine.topic0, keccakText(`${d.name}(${d.inputs.map(i => i.type).join(',')})`));
  }
});

test('Entry/Week structs, Admission tuple, views and pinned constants match the contracts', () => {
  assert.deepEqual(struct(arcade, 'Entry'), ENTRY_TUPLE);
  assert.deepEqual(struct(arcade, 'Week'), WEEK_TUPLE);
  assert.deepEqual(struct(verifier, 'Admission'), ADMISSION_TUPLE);
  for (const f of RUN_ARCADE_FUNCTIONS) {
    if (f.name === 'purchase') {
      assert.match(arcade, /function purchase\(RunVerifier\.Admission calldata a, bytes calldata signature\)/);
      assert.equal(signatureOf(f), 'purchase((address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32,bytes32,bytes32),bytes)');
      continue;
    }
    const re = new RegExp(`(function ${f.name}\\(|public (immutable|constant)? ?[\\w.]+ ${f.name}\\b|mapping\\([^;]*\\) public ${f.name}\\b|\\b\\w+ public (immutable|constant) ${f.name}\\b|IArcadeToken public immutable ${f.name}\\b|RunVerifier public immutable ${f.name}\\b|\\b(?:uint256|bool|address) public ${f.name}\\b)`);
    assert.match(arcade, re, f.name);
  }
  assert.match(arcade, new RegExp(`MAINNET_IMD = ${MAINNET_IMD}`, 'i'));
  assert.match(arcade, new RegExp(`SINK = ${SINK}`, 'i'));
  assert.match(arcade, new RegExp(`DEV = ${DEV}`, 'i'));
  assert.match(verifier, /bytes32 public immutable RULES_HASH|bytes32 public constant RULES_HASH|RULES_HASH/);
  assert.equal(SELECTORS.entryOf, keccakText('entryOf(uint256)').slice(0, 10));
});

test('strict decoding rejects dirty words, wrong topic counts and wrong data lengths', () => {
  const wallet = '0x' + '11'.repeat(20);
  const log = encodeLog('EntryPurchased', { entryId: 7, wallet, epoch: 2970, royal: true, price: 10n ** 18n });
  assert.deepEqual(decodeLog(log).args, { entryId: '7', wallet, epoch: '2970', royal: true, price: (10n ** 18n).toString() });
  assert.throws(() => decodeLog({ ...log, topics: log.topics.slice(0, 3) }), { code: 'DECODE_FAILED' });
  assert.throws(() => decodeLog({ ...log, data: log.data + '00'.repeat(32) }), { code: 'DECODE_FAILED' });
  assert.throws(() => decodeLog({ ...log, data: '0x' + '00'.repeat(31) + '02' + log.data.slice(66) }), { code: 'DECODE_FAILED' }, 'bool must be 0/1');
  assert.throws(() => decodeLog({ ...log, topics: [log.topics[0], log.topics[1], '0x' + 'ff'.repeat(32), log.topics[3]] }), { code: 'DECODE_FAILED' }, 'dirty address');
  const ac = encodeLog('AdmissionConsumed', { entryId: 0, wallet, epoch: 1, action: 2, sku: 3, nonce: 4, seedCommitment: '0x' + '22'.repeat(32), rulesHash: '0x' + '33'.repeat(32), termsHash: '0x' + '44'.repeat(32), policyHash: '0x' + '55'.repeat(32) });
  const bad = '0x' + ac.data.slice(2, 2 + 64 - 4) + '0100' + ac.data.slice(66);
  assert.throws(() => decodeLog({ ...ac, data: bad }), { code: 'DECODE_FAILED' }, 'uint8 overflow');
  assert.equal(decodeLog({ topics: [keccakText('Transfer(address,address,uint256)')], data: '0x' }), null);
});

test('purchase calldata decodes the static Admission tuple; other calldata yields null', () => {
  const a = { wallet: '0x' + '11'.repeat(20), action: 1, sku: 0, epoch: 2970, nonce: 5, expiry: 1_900_000_000, rulesHash: '0x' + '33'.repeat(32), termsHash: '0x' + '44'.repeat(32), policyHash: '0x' + '55'.repeat(32), seedCommitment: '0x' + '22'.repeat(32) };
  const input = SELECTORS.purchase + ADMISSION_TUPLE.map(([t, n]) => encodeWord(t, a[n])).join('') + encodeWord('uint256', 352) + encodeWord('uint256', 65) + '00'.repeat(96);
  const d = decodePurchaseCalldata(input);
  assert.equal(d.nonce, '5'); assert.equal(d.expiry, '1900000000'); assert.equal(d.wallet, a.wallet);
  assert.equal(decodePurchaseCalldata('0x12345678'), null);
  assert.equal(decodePurchaseCalldata(input.slice(0, -2)), null);
});
