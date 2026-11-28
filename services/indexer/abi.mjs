// ABI fragments for the landed src/RunArcade.sol and src/RunVerifier.sol, with strict decoders.
// test/abi.test.mjs re-derives every event and function signature from the Solidity sources so a
// contract change that is not mirrored here fails the check instead of silently mis-decoding logs.
import { keccakText, isHex } from '../../backend/protocol/hashing.mjs';

export class AbiError extends Error {
  constructor(code, message = code) { super(message); this.code = code; this.name = 'AbiError'; }
}
const fail = (code, msg) => { throw new AbiError(code, msg); };

/** Chain 1 IMD, pinned identically to RunArcade.MAINNET_IMD. */
export const MAINNET_IMD = '0xd34a99bc0f67ae1bbd63c660e6d0b0dd03e263b7';
export const SINK = '0x000000000000000000000000000000000000dead';
export const DEV = '0x83027ad9d0d5374335086c539dadd1db983441b0';
export const ACTION = Object.freeze({ ENTRY: 1, SKIN: 2, ROYAL: 3 });
export const SKU_ROYAL = 21n;
export const SKU_PERMANENT_LAST = 20n;

const ev = (name, inputs) => ({ type: 'event', name, anonymous: false,
  inputs: inputs.map(([type, name, indexed]) => ({ name, type, indexed: !!indexed })) });

export const RUN_ARCADE_EVENTS = Object.freeze([
  ev('AdmissionConsumed', [['uint256', 'entryId', 1], ['address', 'wallet', 1], ['uint256', 'epoch', 1], ['uint8', 'action'],
    ['uint256', 'sku'], ['uint256', 'nonce'], ['bytes32', 'seedCommitment'], ['bytes32', 'rulesHash'], ['bytes32', 'termsHash'], ['bytes32', 'policyHash']]),
  ev('EntryPurchased', [['uint256', 'entryId', 1], ['address', 'wallet', 1], ['uint256', 'epoch', 1], ['bool', 'royal'], ['uint256', 'price']]),
  ev('SkinPurchased', [['address', 'wallet', 1], ['uint256', 'sku', 1], ['uint256', 'price']]),
  ev('RoyalPurchased', [['address', 'wallet', 1], ['uint256', 'epoch', 1], ['uint256', 'price']]),
  ev('Distributed', [['uint256', 'epoch', 1], ['uint256', 'jackpot'], ['uint256', 'burned'], ['uint256', 'developer']]),
  ev('ScoreRecorded', [['uint256', 'entryId', 1], ['address', 'wallet', 1], ['uint256', 'epoch', 1], ['uint256', 'distanceMeters'], ['bytes32', 'replayHash']]),
  ev('WeekSettled', [['uint256', 'epoch', 1], ['uint256', 'winnerEntryId', 1], ['address', 'winner', 1], ['uint256', 'amount']]),
  ev('JackpotRolledOver', [['uint256', 'fromEpoch', 1], ['uint256', 'toEpoch', 1], ['uint256', 'amount']]),
  ev('DonationAbsorbed', [['uint256', 'epoch', 1], ['uint256', 'amount']]),
  ev('RolesConfigured', [['address', 'admissionAuthority', 1], ['address', 'scoreAuthority', 1], ['address', 'replayVerifier', 1]]),
  ev('PurchasesPausedSet', [['bool', 'paused']]),
  ev('PayoutDeferred', [['uint256', 'epoch', 1], ['address', 'winner', 1], ['uint256', 'amount']]),
  ev('PayoutClaimed', [['address', 'winner', 1], ['uint256', 'amount']]),
]);

const fn = (name, inputs, outputs) => ({ type: 'function', name, stateMutability: 'view',
  inputs: inputs.map(([type, name]) => ({ name, type })), outputs: outputs.map(([type, name]) => ({ name, type })) });
const ENTRY_TUPLE = [['address', 'wallet'], ['uint64', 'epoch'], ['bool', 'royal'], ['bool', 'scored'], ['uint64', 'entryBlock'],
  ['uint256', 'skin'], ['bytes32', 'seedCommitment'], ['bytes32', 'rulesHash']];
const WEEK_TUPLE = [['uint256', 'pot'], ['uint256', 'bestEntryId'], ['uint256', 'bestMeters'], ['bool', 'settled']];
export const ADMISSION_TUPLE = [['address', 'wallet'], ['uint8', 'action'], ['uint256', 'sku'], ['uint256', 'epoch'], ['uint256', 'nonce'],
  ['uint256', 'expiry'], ['bytes32', 'rulesHash'], ['bytes32', 'termsHash'], ['bytes32', 'policyHash'], ['bytes32', 'seedCommitment']];

export const RUN_ARCADE_FUNCTIONS = Object.freeze([
  fn('IMD', [], [['address', '']]), fn('VERIFIER', [], [['address', '']]), fn('RULES_HASH', [], [['bytes32', '']]),
  fn('UNIT', [], [['uint256', '']]), fn('SINK', [], [['address', '']]), fn('DEV', [], [['address', '']]),
  fn('lastEntryId', [], [['uint256', '']]), fn('nextUnsettledEpoch', [], [['uint256', '']]),
  fn('liabilities', [], [['uint256', '']]),
  fn('skinMask', [['address', '']], [['uint256', '']]), fn('royalEpochPlusOne', [['address', '']], [['uint256', '']]),
  fn('nonceUsed', [['address', ''], ['uint256', '']], [['bool', '']]),
  fn('owner', [], [['address', '']]), fn('rolesConfigured', [], [['bool', '']]), fn('purchasesPaused', [], [['bool', '']]),
  fn('unpaid', [['address', '']], [['uint256', '']]),
  { ...fn('entryOf', [['uint256', 'entryId']], []), outputs: [{ name: '', type: 'tuple', components: ENTRY_TUPLE.map(([type, name]) => ({ name, type })) }] },
  { ...fn('weekOf', [['uint256', 'epoch']], []), outputs: [{ name: '', type: 'tuple', components: WEEK_TUPLE.map(([type, name]) => ({ name, type })) }] },
  { type: 'function', name: 'purchase', stateMutability: 'nonpayable',
    inputs: [{ name: 'a', type: 'tuple', components: ADMISSION_TUPLE.map(([type, name]) => ({ name, type })) }, { name: 'signature', type: 'bytes' }],
    outputs: [{ name: 'entryId', type: 'uint256' }] },
]);
export const RUN_VERIFIER_FUNCTIONS = Object.freeze([fn('RULES_HASH', [], [['bytes32', '']])]);

const typeOf = (p) => p.type === 'tuple' ? `(${p.components.map(typeOf).join(',')})` : p.type;
export const signatureOf = (f) => `${f.name}(${f.inputs.map(typeOf).join(',')})`;
export const selectorOf = (f) => keccakText(signatureOf(f)).slice(0, 10);

export const EVENTS = Object.freeze(Object.fromEntries(RUN_ARCADE_EVENTS.map(e => [e.name, Object.freeze({ ...e, signature: signatureOf(e), topic0: keccakText(signatureOf(e)) })])));
export const EVENT_BY_TOPIC = Object.freeze(Object.fromEntries(Object.values(EVENTS).map(e => [e.topic0, e])));
export const TOPICS = Object.freeze(Object.values(EVENTS).map(e => e.topic0));
export const SELECTORS = Object.freeze(Object.fromEntries(RUN_ARCADE_FUNCTIONS.map(f => [f.name, selectorOf(f)])));

// ------------------------------------------------------------------ word codecs
const MAX = { uint8: (1n << 8n) - 1n, uint64: (1n << 64n) - 1n, uint256: (1n << 256n) - 1n };
export function decodeWord(type, word) {
  if (!/^[0-9a-f]{64}$/.test(word)) fail('DECODE_FAILED', 'bad word');
  const n = BigInt('0x' + word);
  if (type === 'address') { if (n >> 160n) fail('DECODE_FAILED', 'dirty address'); return '0x' + word.slice(24); }
  if (type === 'bool') { if (n > 1n) fail('DECODE_FAILED', 'dirty bool'); return n === 1n; }
  if (type === 'bytes32') return '0x' + word;
  if (type in MAX) { if (n > MAX[type]) fail('DECODE_FAILED', `dirty ${type}`); return n.toString(); }
  fail('DECODE_FAILED', `unsupported ${type}`);
}
export function encodeWord(type, v) {
  let n;
  if (type === 'address') { if (!isHex(v, 20)) fail('ENCODE_FAILED'); n = BigInt(v); }
  else if (type === 'bool') n = v ? 1n : 0n;
  else if (type === 'bytes32') { if (!isHex(v, 32)) fail('ENCODE_FAILED'); n = BigInt(v); }
  else { n = BigInt(v); if (n < 0n || n > MAX[type]) fail('ENCODE_FAILED'); }
  return n.toString(16).padStart(64, '0');
}
const words = (hex, count) => {
  if (typeof hex !== 'string' || !/^0x([0-9a-f]{64})*$/.test(hex.toLowerCase())) fail('DECODE_FAILED', 'bad data');
  const body = hex.toLowerCase().slice(2);
  if (count !== undefined && body.length !== count * 64) fail('DECODE_FAILED', 'data length');
  return body.match(/.{64}/g) ?? [];
};

/** Strict decode of one RunArcade log. Unknown topic0 returns null; malformed known events throw. */
export function decodeLog(log) {
  const topics = (log.topics ?? []).map(t => String(t).toLowerCase());
  const e = EVENT_BY_TOPIC[topics[0]];
  if (!e) return null;
  const indexed = e.inputs.filter(i => i.indexed), plain = e.inputs.filter(i => !i.indexed);
  if (topics.length !== 1 + indexed.length) fail('DECODE_FAILED', `${e.name} topic count`);
  const args = {};
  indexed.forEach((p, i) => { if (!isHex(topics[i + 1], 32)) fail('DECODE_FAILED', 'topic'); args[p.name] = decodeWord(p.type, topics[i + 1].slice(2)); });
  words(log.data, plain.length).forEach((w, i) => { args[plain[i].name] = decodeWord(plain[i].type, w); });
  return { name: e.name, args };
}

/** Encode a RunArcade log (used by tests and fixtures). */
export function encodeLog(name, args) {
  const e = EVENTS[name];
  return {
    topics: [e.topic0, ...e.inputs.filter(i => i.indexed).map(p => '0x' + encodeWord(p.type, args[p.name]))],
    data: '0x' + e.inputs.filter(i => !i.indexed).map(p => encodeWord(p.type, args[p.name])).join(''),
  };
}

export function encodeCall(name, types = [], values = []) {
  return SELECTORS[name] + types.map((t, i) => encodeWord(t, values[i])).join('');
}
export function decodeReturn(tuple, hex) {
  const w = words(hex, tuple.length);
  return Object.fromEntries(tuple.map(([type, name], i) => [name, decodeWord(type, w[i])]));
}
export const decodeEntry = (hex) => decodeReturn(ENTRY_TUPLE, hex);
export const decodeWeek = (hex) => decodeReturn(WEEK_TUPLE, hex);
export const decodeSingle = (type, hex) => decodeReturn([[type, 'v']], hex).v;
export { ENTRY_TUPLE, WEEK_TUPLE };

/**
 * Decode the static Admission tuple from purchase(Admission,bytes) calldata. Returns null when the
 * transaction is not a direct purchase call (for example a contract wallet relaying), so the caller can
 * leave the admission digest unlinked instead of guessing.
 */
export function decodePurchaseCalldata(input) {
  if (typeof input !== 'string') return null;
  const s = input.toLowerCase();
  if (!s.startsWith(SELECTORS.purchase) || (s.length - 10) % 64 !== 0 || s.length < 10 + 64 * 13) return null;
  const w = s.slice(10).match(/.{64}/g);
  try { return Object.fromEntries(ADMISSION_TUPLE.map(([type, name], i) => [name, decodeWord(type, w[i])])); }
  catch { return null; }
}
