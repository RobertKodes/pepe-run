import { keccak256, isHex } from '../protocol/hashing.mjs';
import { checkSignatureShape } from '../protocol/signer.mjs';
import { Signature } from './vendor/noble-secp256k1-2.3.0/index.js';

/** Recover an Ethereum address from a digest and canonical Ethereum r||s||v signature. */
export function recoverAddress(digest, signature) {
  if (!isHex(digest, 32)) throw new TypeError('invalid digest');
  const bytes = Buffer.from(checkSignatureShape(signature).slice(2), 'hex');
  const publicKey = Signature.fromBytes(bytes.subarray(0, 64))
    .addRecoveryBit(bytes[64] - 27)
    .recoverPublicKey(Buffer.from(digest.slice(2), 'hex'))
    .toBytes(false);
  return `0x${keccak256(publicKey.subarray(1)).slice(-40)}`;
}

/** EIP-191 hash used by personal_sign / EIP-4361. The byte length is UTF-8, never JS code units. */
export function personalMessageDigest(message) {
  if (typeof message !== 'string') throw new TypeError('message must be a string');
  const bytes = Buffer.from(message, 'utf8');
  return keccak256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${bytes.length}`, 'utf8'), bytes]));
}
