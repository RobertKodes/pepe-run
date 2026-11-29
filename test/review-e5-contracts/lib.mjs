// Shared helpers for the E5 contract review generator and checker. Node built-ins plus the
// repository's vendored noble-hashes keccak; no network, no installs.
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '../../backend/protocol/vendor/noble-hashes-1.8.0/sha3.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const REPORT = 'docs/review/e5-contracts/report.json';
export const SUITE = 'test/review-e5-contracts/ContractReview.t.sol';

export const abs = (p) => resolve(ROOT, p);
export const exists = (p) => existsSync(abs(p));
export const sha256File = (p) => createHash('sha256').update(readFileSync(abs(p))).digest('hex');
export const readJson = (p) => JSON.parse(readFileSync(abs(p), 'utf8'));
export const keccakHex = (hex) => {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  return '0x' + Buffer.from(keccak_256(Buffer.from(h, 'hex'))).toString('hex');
};

/** Files whose bytes the review is bound to. */
export const BOUND_FILES = [
  'src/RunArcade.sol',
  'src/RunVerifier.sol',
  'src/arcade/IArcadeToken.sol',
  'foundry.toml',
  'deployments/manifest.json',
  'deployments/compiled/RunArcade.json',
  'deployments/compiled/RunVerifier.json',
  'deployments/compiled/standard-json-input.json',
  SUITE,
  'test/review-e5-contracts/lib.mjs',
  'test/review-e5-contracts/solcjs-shim.mjs',
  'test/review-e5-contracts/gen.mjs',
  'test/review-e5-contracts/render.mjs',
  'docs/review/e5-contracts/check.mjs',
  'backend/protocol/vendor/noble-hashes-1.8.0/sha3.js',
];

/** Upstream evidence the review read; bound by hash so a change forces a re-review. */
export const EVIDENCE_FILES = [
  'docs/review/e5-protocol/report.json',
  'docs/review/e5-mainnet/report.json',
  'docs/review/e5-checks/report.json',
  'docs/review/system/report.json',
  'test/protocol-envelope/Envelope.t.sol',
  'test/mainnet-compat/Compatibility.t.sol',
];

export const SEVERITIES = ['Critical', 'High', 'Medium', 'Low', 'Informational'];
export const MATERIAL = new Set(['Critical', 'High', 'Medium']);
export const CLOSED = new Set(['closed', 'not-reproduced']);

/** Parse the flat [profile.default] keys of foundry.toml. */
export function foundryDefault(text) {
  const out = {};
  let inDefault = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[')) { inDefault = line === '[profile.default]'; continue; }
    if (!inDefault) continue;
    const m = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^".*"$/.test(v)) v = v.slice(1, -1);
    else if (v === 'true' || v === 'false') v = v === 'true';
    else if (/^\d+$/.test(v)) v = Number(v);
    out[m[1]] = v;
  }
  return out;
}

/** Locate the 1-based line of the first line containing `needle` in a file. */
export function lineOf(path, needle) {
  const lines = readFileSync(abs(path), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.includes(needle));
  return i < 0 ? null : i + 1;
}

export function lineText(path, line) {
  return readFileSync(abs(path), 'utf8').split('\n')[line - 1] ?? null;
}

/** Recompute gates from findings and lanes; the checker compares these with the report. */
export function deriveGates(report) {
  const reasons = [];
  for (const f of report.findings) {
    if (MATERIAL.has(f.severity) && !CLOSED.has(f.status)) reasons.push(`${f.id} ${f.severity} ${f.status}`);
  }
  for (const lane of report.lanes) {
    if (lane.required && lane.status !== 'pass') reasons.push(`lane ${lane.id} ${lane.status}`);
  }
  const contracts = reasons.length ? 'hold' : 'pass';
  const launchReasons = [...(contracts === 'hold' ? ['gates.contracts hold'] : [])];
  for (const a of report.approvals) if (a.status !== 'granted') launchReasons.push(`approval ${a.id} ${a.status}`);
  if (report.paidAdmission !== 'closed') launchReasons.push('paid admission not closed');
  return { contracts, contractsReasons: reasons, launch: launchReasons.length ? 'hold' : 'pass', launchReasons };
}
