// Synchronous, browser-compatible keyed PRF. The only primitive is the existing
// vendored noble Keccak-256. ABI words are fixed-width, big-endian, unambiguous.
import { keccak_256 } from '../backend/protocol/vendor/noble-hashes-1.8.0/sha3.js';

export const COURSE_PRF_TAG = 'PEPE_RUN_COURSE_PRF_V2';
export const SEED_DERIVATION_VERSION = 2;
export const SEED_ENCODING = 'bytes32-hex-lowercase';
const hex = (b) => '0x' + Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const tag = keccak_256(new TextEncoder().encode(COURSE_PRF_TAG));
const practiceTag = keccak_256(new TextEncoder().encode('PEPE_RUN_PRACTICE_SEED_V2'));

export function assertCourseSeed(seed) {
  if (typeof seed !== 'string' || !/^0x[0-9a-f]{64}$/.test(seed)) {
    throw new RangeError('course seed must be 32 bytes of lowercase 0x hex');
  }
  return seed;
}
function seedBytes(seed) {
  assertCourseSeed(seed);
  return Uint8Array.from(seed.slice(2).match(/../g), x => Number.parseInt(x, 16));
}
function word(n) {
  if (!Number.isSafeInteger(n) || n < 0 || Object.is(n, -0)) throw new RangeError('invalid PRF counter');
  const b = new Uint8Array(32);
  for (let i = 31; n > 0; i--) { b[i] = n % 256; n = Math.floor(n / 256); }
  return b;
}
/** keccak256(abi.encode(keccak256(COURSE_PRF_TAG), bytes32(seed), uint256(counter))). */
export function courseBlock(seed, counter) {
  const message = new Uint8Array(96);
  message.set(tag); message.set(seedBytes(seed), 32); message.set(word(counter), 64);
  return keccak_256(message);
}
export const courseBlockHex = (seed, counter) => hex(courseBlock(seed, counter));
/** First four digest bytes as a big-endian uint32. Key entropy is never truncated. */
export function courseDraw(seed, counter) {
  const b = courseBlock(seed, counter);
  return b[0] * 0x1000000 + b[1] * 0x10000 + b[2] * 0x100 + b[3];
}
/** Compatibility for free practice's uint32 seed API; NEVER derive a paid seed this way. */
export function practiceSeed(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 || Object.is(seed, -0)) {
    throw new RangeError('practice seed must be uint32');
  }
  const message = new Uint8Array(64);
  message.set(practiceTag); message.set(word(seed), 32);
  return hex(keccak_256(message));
}

