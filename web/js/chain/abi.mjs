// Minimal, dependency-free ABI / EIP-712 / EIP-191 encoding for the PEPE RUN wallet client.
// Browser and Node compatible. Every encoder is strict: no implicit coercion, no silent truncation.
import { keccak_256 } from './vendor/noble-hashes-1.8.0/sha3.js';

export class ChainError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.name = 'ChainError'; this.code = code; if (detail !== undefined) this.detail = detail; }
}
export const fail = (code, detail) => { throw new ChainError(code, detail); };

const enc = new TextEncoder();
export const isHex = (v, bytes) => typeof v === 'string' && (bytes === undefined
  ? /^0x([0-9a-fA-F]{2})*$/.test(v) : new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(v));
export const isAddress = v => isHex(v, 20);
export function hexToBytes(h) {
  if (!isHex(h)) fail('INVALID_HEX');
  const out = new Uint8Array((h.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}
export function bytesToHex(b) { let s = '0x'; for (const x of b) s += x.toString(16).padStart(2, '0'); return s; }
export const utf8 = s => enc.encode(String(s));
/** keccak256 of bytes or 0x-hex. Plain text must be passed through utf8() first. */
export function keccak256(data) { return bytesToHex(keccak_256(typeof data === 'string' ? hexToBytes(data) : data)); }
export const keccakText = s => keccak256(utf8(s));
export const selector = signature => keccakText(signature).slice(0, 10);

/** EIP-55 checksum address. */
export function checksumAddress(a) {
  if (!isAddress(a)) fail('INVALID_ADDRESS');
  const d = a.slice(2).toLowerCase(); const h = keccakText(d).slice(2);
  return '0x' + Array.from(d, (c, i) => parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c).join('');
}
export const sameAddress = (a, b) => isAddress(a) && isAddress(b) && a.toLowerCase() === b.toLowerCase();

/** Canonical uint parse: bigint, safe integer number, or canonical decimal string. */
export function toUint(v, bits = 256) {
  let n;
  if (typeof v === 'bigint') n = v;
  else if (typeof v === 'number' && Number.isSafeInteger(v)) n = BigInt(v);
  else if (typeof v === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(v)) n = BigInt(v);
  else fail('INVALID_UINT', String(v));
  if (n < 0n || n >= (1n << BigInt(bits))) fail('INVALID_UINT', String(v));
  return n;
}
export function quantity(v) { // JSON-RPC QUANTITY -> bigint
  if (typeof v !== 'string' || !/^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(v)) fail('RPC_BAD_RESPONSE', 'quantity');
  return BigInt(v);
}
export const toQuantity = n => '0x' + toUint(n).toString(16);

const word = n => n.toString(16).padStart(64, '0');
export function encodeWord(type, value) {
  if (type === 'address') { if (!isAddress(value)) fail('INVALID_ADDRESS'); return word(BigInt(value)); }
  if (type === 'bool') { if (typeof value !== 'boolean') fail('INVALID_BOOL'); return word(value ? 1n : 0n); }
  if (type === 'bytes32') { if (!isHex(value, 32)) fail('INVALID_BYTES32'); return value.slice(2).toLowerCase(); }
  const m = /^uint(8|16|32|64|128|256)$/.exec(type);
  if (m) return word(toUint(value, Number(m[1])));
  return fail('UNSUPPORTED_TYPE', type);
}
/** abi.encode for static types plus a trailing dynamic `bytes` when type === 'bytes'. Tuples are flattened static structs. */
export function encodeArgs(types, values) {
  if (types.length !== values.length) fail('ARITY');
  const heads = [], tails = [];
  const headSize = types.reduce((s, t) => s + (Array.isArray(t) ? t.length : 1) * 32, 0);
  let tailOffset = headSize;
  types.forEach((t, i) => {
    if (Array.isArray(t)) { t.forEach(([ft, fn]) => { if (!(fn in values[i])) fail('MISSING_FIELD', fn); heads.push(encodeWord(ft, values[i][fn])); }); }
    else if (t === 'bytes') {
      const b = values[i]; if (!isHex(b)) fail('INVALID_BYTES');
      const len = (b.length - 2) / 2; heads.push(word(BigInt(tailOffset)));
      const body = b.slice(2).toLowerCase().padEnd(Math.ceil(len / 32) * 64, '0');
      tails.push(word(BigInt(len)) + body); tailOffset += 32 + Math.ceil(len / 32) * 32;
    } else heads.push(encodeWord(t, values[i]));
  });
  return '0x' + heads.join('') + tails.join('');
}
export const encodeCall = (signature, types = [], values = []) => selector(signature) + encodeArgs(types, values).slice(2);

/** Decode static return words. Rejects short data and non-canonical high bits. */
export function decodeWords(types, data) {
  if (!isHex(data) || (data.length - 2) < types.length * 64) fail('ABI_DECODE', 'short return data');
  return types.map((t, i) => decodeWord(t, data.slice(2 + i * 64, 2 + (i + 1) * 64)));
}
export function decodeWord(type, hex64) {
  const n = BigInt('0x' + hex64);
  if (type === 'address') { if (n >> 160n) fail('ABI_DECODE', 'address'); return '0x' + hex64.slice(24); }
  if (type === 'bool') { if (n > 1n) fail('ABI_DECODE', 'bool'); return n === 1n; }
  if (type === 'bytes32') return '0x' + hex64.toLowerCase();
  const m = /^uint(8|16|32|64|128|256)$/.exec(type);
  if (m) { if (n >> BigInt(m[1])) fail('ABI_DECODE', type); return n; }
  if (type === 'string') fail('ABI_DECODE', 'string is dynamic');
  return fail('UNSUPPORTED_TYPE', type);
}
/** Decode a single dynamic `string` return value (ERC-20 name/symbol). */
export function decodeString(data, maxLen = 64) {
  if (!isHex(data) || data.length < 2 + 128) fail('ABI_DECODE', 'string');
  const off = Number(BigInt('0x' + data.slice(2, 66)));
  if (off !== 32) fail('ABI_DECODE', 'string offset');
  const len = Number(BigInt('0x' + data.slice(66, 130)));
  if (len > maxLen || data.length < 130 + len * 2) fail('ABI_DECODE', 'string length');
  const bytes = hexToBytes('0x' + data.slice(130, 130 + len * 2));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// ------------------------------------------------------------------ EIP-712 (RunVerifier domain)
export const ADMISSION_FIELDS = Object.freeze([
  ['address', 'wallet'], ['uint8', 'action'], ['uint256', 'sku'], ['uint256', 'epoch'], ['uint256', 'nonce'],
  ['uint256', 'expiry'], ['bytes32', 'rulesHash'], ['bytes32', 'termsHash'], ['bytes32', 'policyHash'],
  ['bytes32', 'seedCommitment'],
]);
export const ADMISSION_TYPE = `Admission(${ADMISSION_FIELDS.map(([t, n]) => `${t} ${n}`).join(',')})`;
export const DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
export const EIP712_NAME = 'RunVerifier';
export const EIP712_VERSION = '3';
export function domainSeparator({ chainId, ledger }) {
  return keccak256(encodeArgs(['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
    [keccakText(DOMAIN_TYPE), keccakText(EIP712_NAME), keccakText(EIP712_VERSION), chainId, ledger]));
}
export function admissionDigest({ chainId, ledger }, admission) {
  const structHash = keccak256(encodeArgs(['bytes32', ADMISSION_FIELDS], [keccakText(ADMISSION_TYPE), admission]));
  return keccak256('0x1901' + domainSeparator({ chainId, ledger }).slice(2) + structHash.slice(2));
}

// ------------------------------------------------------------------ EIP-191 personal_sign
/** personal_sign param: UTF-8 bytes of the exact message as 0x-hex (never re-encoded or normalized). */
export const personalSignPayload = message => bytesToHex(utf8(message));
export function personalMessageDigest(message) {
  const b = utf8(message); const prefix = utf8(`\x19Ethereum Signed Message:\n${b.length}`);
  const all = new Uint8Array(prefix.length + b.length); all.set(prefix); all.set(b, prefix.length);
  return keccak256(all);
}

const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
/** Canonical 65-byte r||s||v (v 27/28, low-s, r,s nonzero) as accepted by RunVerifier._requireSignature. */
export function checkSignature(sig) {
  if (!isHex(sig, 65)) fail('INVALID_SIGNATURE', 'length');
  const r = BigInt('0x' + sig.slice(2, 66)), s = BigInt('0x' + sig.slice(66, 130)), v = parseInt(sig.slice(130), 16);
  if (r === 0n || s === 0n || s > HALF_N || (v !== 27 && v !== 28)) fail('INVALID_SIGNATURE', 'non-canonical');
  return sig.toLowerCase();
}
