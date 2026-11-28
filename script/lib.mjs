// Shared deployment metadata and hashing helpers.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { keccak256, keccakText, sha256Hex, rulesHash as computeRulesHash } from '../backend/protocol/hashing.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const rel = (p) => path.join(ROOT, p);

export const CHAINS = Object.freeze({ 1: 'mainnet', 11155111: 'sepolia' });
export const MAINNET_IMD = '0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7';
export const SINK = '0x000000000000000000000000000000000000dEaD';
export const DEV = '0x83027AD9d0D5374335086c539dADD1db983441B0';
export const PRICES_IMD = Object.freeze({ entry: 1, skin: 5, royal: 10 });

// ------------------------------------------------------------------ hashing
export const fileSha256 = (p) => sha256Hex(readFileSync(rel(p)));
export const fileKeccak = (p) => keccak256(readFileSync(rel(p)));
export const hexKeccak = (hex) => keccak256(Buffer.from(hex.replace(/^0x/, ''), 'hex'));

/** Rules hash recomputed from the actual engine and dependency bytes on disk. */
export function currentRulesHash() {
  const m = JSON.parse(readFileSync(rel('game/rules-manifest.json'), 'utf8'));
  const dependencies = {};
  for (const p of Object.keys(m.dependencies)) dependencies[p] = fileSha256(p);
  const engineSha256 = fileSha256('game/engine.mjs');
  return { rulesVersion: m.rulesVersion, engineSha256, dependencies, rulesHash: computeRulesHash({ rulesVersion: m.rulesVersion, engineSha256, dependencies }), manifestRulesHash: m.rulesHash };
}
export function sourceRulesHash() {
  const m = readFileSync(rel('src/RunVerifier.sol'), 'utf8').match(/bytes32 public constant RULES_HASH = (0x[0-9a-fA-F]{64});/);
  if (!m) throw new Error('RULES_HASH constant not found in src/RunVerifier.sol');
  return m[1].toLowerCase();
}

// ------------------------------------------------------------------ ABI encoding
export const isAddress = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
export function encodeAddress(a) {
  if (!isAddress(a)) throw new Error(`not an address: ${a}`);
  return a.slice(2).toLowerCase().padStart(64, '0');
}
export function encodeConstructorArgs(addresses) { return '0x' + addresses.map(encodeAddress).join(''); }

/** EIP-55 checksum (keccak of lowercase hex). */
export function toChecksum(a) {
  if (!isAddress(a)) throw new Error(`not an address: ${a}`);
  const lower = a.slice(2).toLowerCase();
  const h = keccakText(lower).slice(2);
  return '0x' + [...lower].map((ch, i) => (parseInt(h[i], 16) >= 8 ? ch.toUpperCase() : ch)).join('');
}
export const isChecksummed = (a) => isAddress(a) && a === toChecksum(a);


// Retired compatibility hook for the imported aggregate runner. Forge selects solc.
export function vendoredSolc() { return null; }
