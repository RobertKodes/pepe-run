import { SCORE_FIELDS, encodeWord, fail, hexToBytes, keccak256, keccakText } from '../../backend/protocol/hashing.mjs';
import { checkSignatureShape } from '../../backend/protocol/signer.mjs';
import { recoverAddress } from '../../backend/admission/secp256k1.mjs';

export const selector = signature => keccakText(signature).slice(0, 10);
export const SETTLE = selector('settle()');
const submit = selector(`submitScore((${SCORE_FIELDS.map(([type]) => type).join(',')}),bytes,bytes)`);
const word = value => encodeWord('uint256', value);
const claim = selector('claim(address)');
export const encodeClaim = winner => claim + encodeWord('address', winner);

export function encodeScore(score, authority, replay) {
  const head = SCORE_FIELDS.map(([type, key]) => encodeWord(type, score[key])).join('');
  const tail = signature => word(65) + checkSignatureShape(signature).slice(2).padEnd(192, '0');
  return submit + head + word(352) + word(480) + tail(authority) + tail(replay);
}

export const quantity = value => '0x' + BigInt(value).toString(16);
export function uint(value) {
  if (typeof value !== 'string' || !/^0x(0|[1-9a-f][0-9a-f]{0,63})$/i.test(value)) fail('RPC_BAD_QUANTITY');
  return BigInt(value);
}
function integer(value) {
  const n = BigInt(value);
  if (n < 0n || n >= 1n << 256n) fail('TX_INTEGER');
  if (!n) return Buffer.alloc(0);
  const hex = n.toString(16);
  return Buffer.from(hex.padStart(hex.length + hex.length % 2, '0'), 'hex');
}
function prefix(bytes, base) {
  if (bytes.length < 56) return Buffer.concat([Buffer.from([base + bytes.length]), bytes]);
  const size = integer(bytes.length);
  return Buffer.concat([Buffer.from([base + 55 + size.length]), size, bytes]);
}
function rlp(value) {
  if (Array.isArray(value)) return prefix(Buffer.concat(value.map(rlp)), 0xc0);
  const bytes = typeof value === 'string' ? Buffer.from(hexToBytes(value)) : integer(value);
  if (bytes.length === 1 && bytes[0] < 128) return bytes;
  return prefix(bytes, 0x80);
}
const typed = fields => '0x' + Buffer.concat([Buffer.from([2]), rlp(fields)]).toString('hex');

export async function signTransaction(tx, signer) {
  const fields = [tx.chainId, tx.nonce, tx.tip, tx.fee, tx.gas, tx.to, 0n, tx.data, []];
  const digest = keccak256(typed(fields));
  const signature = checkSignatureShape(await signer.signDigest(digest));
  if (recoverAddress(digest, signature) !== signer.address) fail('TRANSACTION_SIGNER_MISMATCH');
  const raw = typed([...fields, BigInt('0x' + signature.slice(130)) - 27n,
    BigInt('0x' + signature.slice(2, 66)), BigInt('0x' + signature.slice(66, 130))]);
  return { raw, hash: keccak256(raw) };
}
