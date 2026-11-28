// Canonical hashing and ABI encoding for the PEPE RUN paid-session protocol (version 3).
// Only audited vendored primitives are used: keccak256 from @noble/hashes 1.8.0 (vendor/),
// sha256 from node:crypto. No custom cryptography lives here, only encoding.
import { createHash } from 'node:crypto';
import { keccak_256 } from './vendor/noble-hashes-1.8.0/sha3.js';
import { canonicalJSON } from './canonical.mjs';
import { RULES_VERSION } from '../../game/engine.mjs';
import { SEED_DERIVATION_VERSION, SEED_ENCODING } from '../../game/course-rng.mjs';

export { canonicalJSON };
export const PROTOCOL_VERSION = 3;
export const CHAIN_ID = 1;
export const EIP712_NAME = 'RunVerifier';
export const EIP712_VERSION = '3';
export const SEED_COMMIT_TAG = 'PEPE_RUN_SEED_COMMIT_V1';
export const SEED_DERIVE_TAG = 'PEPE_RUN_SEED_DERIVE_V2';
export const RULES_TAG = 'PEPE_RUN_RULES_V2';
export { SEED_DERIVATION_VERSION, SEED_ENCODING, RULES_VERSION };
export const SEED_BLOCK_OFFSET = 2;

export class ProtocolError extends Error {
  constructor(code, message = code) { super(message); this.name = 'ProtocolError'; this.code = code; }
}
export const fail = (code, msg) => { throw new ProtocolError(code, msg); };

const MAX256 = (1n << 256n) - 1n;
export const isHex = (v, bytes) => typeof v === 'string' && new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(v);
export function bytesToHex(b) { return '0x' + Buffer.from(b).toString('hex'); }
export function hexToBytes(h) {
  if (typeof h !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(h)) fail('INVALID_HEX');
  return Uint8Array.from(Buffer.from(h.slice(2), 'hex'));
}
export function keccak256(data) {
  const bytes = typeof data === 'string' ? (data.startsWith('0x') ? hexToBytes(data) : new TextEncoder().encode(data)) : data;
  return bytesToHex(keccak_256(bytes));
}
/** keccak256 of a UTF-8 string (never interpreted as hex). */
export const keccakText = (s) => bytesToHex(keccak_256(new TextEncoder().encode(String(s))));
export const sha256Hex = (bytes) => '0x' + createHash('sha256').update(bytes).digest('hex');

function uint(v, bits = 256) {
  let n;
  if (typeof v === 'bigint') n = v;
  else if (typeof v === 'number' && Number.isSafeInteger(v)) n = BigInt(v);
  else if (typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v)) n = BigInt(v);
  else fail('INVALID_UINT');
  if (n < 0n || n > ((1n << BigInt(bits)) - 1n)) fail('INVALID_UINT');
  return n;
}
/** ABI head word for one static type (address, bool, bytes32, uintN). */
export function encodeWord(type, value) {
  let n;
  if (type === 'address') { if (!isHex(value, 20)) fail('INVALID_ADDRESS'); n = BigInt(value); }
  else if (type === 'bool') { if (typeof value !== 'boolean') fail('INVALID_BOOL'); n = value ? 1n : 0n; }
  else if (type === 'bytes32') { if (!isHex(value, 32)) fail('INVALID_BYTES32'); n = BigInt(value); }
  else if (/^uint(8|16|32|64|128|256)$/.test(type)) n = uint(value, Number(type.slice(4)));
  else fail('UNSUPPORTED_TYPE', type);
  return n.toString(16).padStart(64, '0');
}
/** abi.encode of static fields, as hex string. */
export function abiEncode(types, values) {
  if (types.length !== values.length) fail('ARITY');
  return '0x' + types.map((t, i) => encodeWord(t, values[i])).join('');
}

export const ADMISSION_FIELDS = Object.freeze([
  ['address', 'wallet'], ['uint8', 'action'], ['uint256', 'sku'], ['uint256', 'epoch'], ['uint256', 'nonce'],
  ['uint256', 'expiry'], ['bytes32', 'rulesHash'], ['bytes32', 'termsHash'], ['bytes32', 'policyHash'],
  ['bytes32', 'seedCommitment'],
]);
export const SCORE_FIELDS = Object.freeze([
  ['address', 'wallet'], ['bytes32', 'sessionId'], ['uint256', 'epoch'], ['uint256', 'distanceMeters'], ['bool', 'royal'],
  ['bytes32', 'seedCommitment'], ['bytes32', 'rulesHash'], ['bytes32', 'replayHash'], ['uint256', 'expiry'],
]);
const typeString = (name, fields) => `${name}(${fields.map(([t, n]) => `${t} ${n}`).join(',')})`;
export const ADMISSION_TYPE = typeString('Admission', ADMISSION_FIELDS);
export const SCORE_TYPE = typeString('Score', SCORE_FIELDS);
export const DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
export const ADMISSION_TYPEHASH = keccakText(ADMISSION_TYPE);
export const SCORE_TYPEHASH = keccakText(SCORE_TYPE);

/** The domain is the calling ledger on chain 1: verifyingContract = ledger (msg.sender of RunVerifier). */
export function domainSeparator({ chainId = CHAIN_ID, ledger, version = EIP712_VERSION }) {
  return keccak256(abiEncode(['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
    [keccakText(DOMAIN_TYPE), keccakText(EIP712_NAME), keccakText(version), chainId, ledger]));
}
function structHash(typehash, fields, obj) {
  for (const [, n] of fields) if (!(n in obj)) fail('MISSING_FIELD', n);
  return keccak256(abiEncode(['bytes32', ...fields.map(f => f[0])], [typehash, ...fields.map(([, n]) => obj[n])]));
}
const digest = (domain, sh) => keccak256('0x1901' + domain.slice(2) + sh.slice(2));
export const admissionStructHash = (a) => structHash(ADMISSION_TYPEHASH, ADMISSION_FIELDS, a);
export const scoreStructHash = (s) => structHash(SCORE_TYPEHASH, SCORE_FIELDS, s);
export const admissionDigest = (domain, a) => digest(domainSeparator(domain), admissionStructHash(a));
export const scoreDigest = (domain, s) => digest(domainSeparator(domain), scoreStructHash(s));

/** sessionId = bytes32(entryId). */
export const sessionIdOf = (entryId) => '0x' + uint(entryId).toString(16).padStart(64, '0');
export function entryIdOf(sessionId) { if (!isHex(sessionId, 32)) fail('INVALID_SESSION_ID'); return BigInt(sessionId).toString(); }

/** V2 binds the engine AND its imported deterministic dependencies. See game/rules-manifest.json. */
export function rulesHash({ rulesVersion, engineSha256, dependencies }) {
  if (rulesVersion !== RULES_VERSION || !isHex(engineSha256, 32) || !dependencies || Object.getPrototypeOf(dependencies) !== Object.prototype || !Object.keys(dependencies).length) fail('INVALID_RULES');
  for (const [path, hash] of Object.entries(dependencies)) if (path.length > 256 || !isHex(hash, 32) || hash !== hash.toLowerCase()) fail('INVALID_RULES');
  return keccakText(canonicalJSON({ domain: RULES_TAG, rulesVersion, seedDerivationVersion: SEED_DERIVATION_VERSION, seedEncoding: SEED_ENCODING, engineSha256: engineSha256.toLowerCase(), dependencies }));
}
export function legacyRulesHashV1({ rulesVersion, engineSha256 }) {
  if (rulesVersion !== 'peperun-physics/1' || !isHex(engineSha256, 32)) fail('INVALID_RULES');
  return keccakText(canonicalJSON({ domain: 'PEPE_RUN_RULES_V1', rulesVersion, engineSha256: engineSha256.toLowerCase() }));
}
/** termsHash / policyHash = keccak256 of the exact published document bytes. */
export const documentHash = (bytes) => keccak256(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);

/** Commitment published in the Admission before payment. Secret: 32 random bytes held privately by the server. */
export function seedCommitment({ chainId = CHAIN_ID, ledger, wallet, nonce, seedSecret }) {
  if (!isHex(seedSecret, 32)) fail('INVALID_SEED_SECRET');
  return keccak256(abiEncode(['bytes32', 'uint256', 'address', 'address', 'uint256', 'bytes32'],
    [keccakText(SEED_COMMIT_TAG), chainId, ledger, wallet, nonce, seedSecret]));
}
/**
 * Engine seed: ALL 256 bits of keccak256(abi.encode(tag, chainId, ledger, entryId, seedSecret,
 * blockHash(entryBlock + 2))), read only after that block is finalized. Exactly one seed per entry: no reselection.
 */
export function deriveSeed(ev) {
  return deriveSeedWithTag(ev, SEED_DERIVE_TAG, false);
}
/** Archive only; never selected implicitly by the input seed's type. */
export function deriveSeedLegacyV1(ev) {
  return deriveSeedWithTag(ev, 'PEPE_RUN_SEED_DERIVE_V1', true);
}
function deriveSeedWithTag(ev, tag, legacy) {
  const { chainId = CHAIN_ID, ledger, wallet, nonce, entryId, entryBlock, seedSecret, seedBlockNumber, seedBlockHash, seedCommitment: commitment, finalized } = ev;
  if (finalized !== true) fail('SEED_BLOCK_NOT_FINAL');
  if (uint(seedBlockNumber) !== uint(entryBlock) + BigInt(SEED_BLOCK_OFFSET)) fail('WRONG_SEED_BLOCK');
  if (!isHex(seedBlockHash, 32) || /^0x0{64}$/.test(seedBlockHash)) fail('INVALID_BLOCK_HASH');
  if (seedCommitment({ chainId, ledger, wallet, nonce, seedSecret }) !== commitment?.toLowerCase()) fail('COMMITMENT_MISMATCH');
  const mix = keccak256(abiEncode(['bytes32', 'uint256', 'address', 'uint256', 'bytes32', 'bytes32'],
    [keccakText(tag), chainId, ledger, entryId, seedSecret, seedBlockHash]));
  const seed = legacy ? Number(BigInt(mix) & 0xffffffffn) : mix;
  return { seed, mix };
}
export const MAX_UINT256 = MAX256;
