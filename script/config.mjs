// Deployment configuration schema and guards. A config with any null required value is
// NOT ready: guards report exactly what is missing and never substitute a value.
import { readFileSync, existsSync } from 'node:fs';
import { rel, isAddress, isChecksummed, CHAINS, MAINNET_IMD, SINK, DEV } from './lib.mjs';

export const ROLE_KEYS = Object.freeze(['admissionAuthority', 'scoreAuthority', 'replayVerifier']);
export const REHEARSAL_STEPS = Object.freeze([
  'deployRunVerifier', 'deployRunArcade', 'approveSkin', 'purchaseSkin', 'approveRoyal', 'purchaseRoyal',
  'approveEntry', 'purchaseEntry', 'submitScore', 'settleWinnerWeek', 'approveRolloverEntry',
  'purchaseRolloverEntry', 'settleEmptyWeekRollover',
]);

// Publicly known development keys (anvil/hardhat mnemonic, forge default sender, vm.addr(1..3)).
// Anyone holds these private keys, so they can never be a role, deployer or token.
export const KNOWN_TEST_ADDRESSES = Object.freeze([
  '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65', '0x9965a49e8a8f3a5D1F5C5bF6f0d6F9B6A1FF0bD8',
  // Public keys used by the RunArcade test fixtures.
  '0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7', '0x90ce5c3984fd8e359dcF65A45116D9435d98D492',
  '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c',
  '0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38', '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
  '0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF', '0x6813Eb9362372EEF6200f3b1dbC3f819671cBA69',
].map((a) => a.toLowerCase()));

/** Addresses that may never be used as a role, deployer or Sepolia test token. */
export function forbiddenReason(a) {
  const l = a.toLowerCase();
  if (/^0x0{40}$/.test(l)) return 'zero address';
  if (l === SINK.toLowerCase()) return 'the irrecoverable sink';
  if (l === DEV.toLowerCase()) return 'the developer fee wallet';
  if (KNOWN_TEST_ADDRESSES.includes(l)) return 'a publicly known test key';
  if (/^0x0{20,}/.test(l)) return 'a low/placeholder address';
  if (/^0x([0-9a-f])\1{39}$/.test(l)) return 'a repeated-digit placeholder';
  if (/^0x(1234567890|deadbeef|abcdef)/.test(l)) return 'a placeholder pattern';
  return null;
}

export function loadConfig(chainId) {
  const p = rel(`deployments/chain-${chainId}.json`);
  if (!existsSync(p)) throw new Error(`missing deployments/chain-${chainId}.json`);
  return JSON.parse(readFileSync(p, 'utf8'));
}

/**
 * Validates a chain configuration.
 * errors: structural/guard violations (the config is wrong).
 * missing: values that are still null and must come from the requester/operators.
 */
export function validateConfig(cfg) {
  const errors = []; const missing = [];
  const need = (v, name) => { if (v === null || v === undefined) { missing.push(name); return false; } return true; };
  const reference = (value, name) => {
    if (need(value, name) && (typeof value !== 'string' || !value.trim())) errors.push(`${name}: must be a non-empty reference`);
  };
  const addr = (v, name, { allowForbidden = false } = {}) => {
    if (!need(v, name)) return null;
    if (!isAddress(v)) { errors.push(`${name}: not a 20-byte hex address`); return null; }
    if (!isChecksummed(v)) errors.push(`${name}: not EIP-55 checksummed`);
    const why = forbiddenReason(v);
    if (why && !allowForbidden) errors.push(`${name}: ${why} is not allowed`);
    return v.toLowerCase();
  };
  if (!cfg || typeof cfg !== 'object') return { errors: ['config is not an object'], missing, ready: false };
  if (cfg.schema !== 'peperun.deployment-config/1') errors.push('schema must be peperun.deployment-config/1');
  if (!(cfg.chainId in CHAINS)) errors.push(`chainId ${cfg.chainId} not supported (1 or 11155111)`);
  if (cfg.network !== CHAINS[cfg.chainId]) errors.push(`network must be ${CHAINS[cfg.chainId]}`);
  if (cfg.broadcastByDefault !== false) errors.push('broadcastByDefault must be false');
  const allowedTop = ['schema', 'chainId', 'network', 'broadcastByDefault', 'rpcEndpoint', 'deployer', 'token', 'roles', 'operators', 'requires', 'deployed', 'notes'];
  for (const k of Object.keys(cfg)) if (!allowedTop.includes(k)) errors.push(`unknown key ${k}`);

  if (need(cfg.rpcEndpoint, 'rpcEndpoint') && !/^https:\/\/[^\s]+$/.test(cfg.rpcEndpoint)) errors.push('rpcEndpoint must be an https URL (no credentials committed; use $RPC_URL)');
  if (typeof cfg.rpcEndpoint === 'string') {
    try {
      const endpoint = new URL(cfg.rpcEndpoint);
      if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) errors.push('rpcEndpoint must omit credentials, query and fragment');
    } catch { errors.push('rpcEndpoint is not a valid URL'); }
  }
  if (typeof cfg.rpcEndpoint === 'string' && /[?&](key|apikey|token)=|\/v[23]\/[0-9a-f]{24,}/i.test(cfg.rpcEndpoint)) errors.push('rpcEndpoint appears to embed a credential');
  const deployer = addr(cfg.deployer, 'deployer');

  const token = cfg.token || {};
  if (cfg.chainId === 1) {
    if (token.address !== MAINNET_IMD) errors.push(`token.address on chain 1 must be the pinned IMD ${MAINNET_IMD}`);
  } else if (cfg.chainId === 11155111) {
    const t = addr(token.address, 'token.address (requester-designated existing Sepolia test ERC20)');
    if (t && t === MAINNET_IMD.toLowerCase()) errors.push('Sepolia token must not be the mainnet IMD address');
    reference(token.designatedBy, 'token.designatedBy (requester confirmation reference)');
  }

  const roles = cfg.roles || {};
  const seen = new Map();
  for (const k of ROLE_KEYS) {
    const a = addr(roles[k], `roles.${k}`);
    if (!a) continue;
    if (seen.has(a)) errors.push(`roles.${k} equals roles.${seen.get(a)}: roles must be distinct keys`);
    seen.set(a, k);
    if (deployer && a === deployer) errors.push(`roles.${k} equals deployer: signer keys must not deploy`);
    if (token.address && a === String(token.address).toLowerCase()) errors.push(`roles.${k} equals token`);
  }
  const ops = cfg.operators || {};
  const opSeen = new Map();
  for (const k of ROLE_KEYS) {
    const o = ops[k];
    if (!need(o, `operators.${k} (independent operator identity)`)) continue;
    if (typeof o !== 'string' || o.trim().length < 3) { errors.push(`operators.${k} must name the operating party`); continue; }
    const n = o.trim().toLowerCase();
    if (opSeen.has(n)) errors.push(`operators.${k} is the same party as operators.${opSeen.get(n)}: roles must be independently operated`);
    opSeen.set(n, k);
  }
  const req = cfg.requires || {};
  for (const k of ['securityAudit', 'infrastructure', 'legalEligibility', 'ipRights']) reference(req[k], `requires.${k} (approval evidence reference)`);
  if (cfg.chainId === 1) reference(req.sepoliaRehearsal, 'requires.sepoliaRehearsal (completed Sepolia rehearsal evidence)');
  return { errors, missing, ready: errors.length === 0 && missing.length === 0 };
}

/** Validates supplied rehearsal evidence (tx hashes per step). Never fabricates receipts. */
export function validateEvidence(ev) {
  const errors = []; const missing = [];
  if (!ev || ev.schema !== 'peperun.rehearsal-evidence/1') return { errors: ['schema must be peperun.rehearsal-evidence/1'], missing, complete: false };
  if (ev.chainId !== 11155111) errors.push('chainId must be 11155111');
  const seen = new Set();
  for (const s of REHEARSAL_STEPS) {
    const tx = ev.transactions?.[s];
    if (tx === null || tx === undefined) missing.push(`transactions.${s}`);
    else if (typeof tx !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(tx)) errors.push(`transactions.${s}: not a 32-byte tx hash`);
    else {
      if (seen.has(tx.toLowerCase())) errors.push(`transactions.${s}: duplicate hash`);
      seen.add(tx.toLowerCase());
    }
  }
  if (ev.fromFork !== false) errors.push('fork evidence cannot stand for a live network rehearsal');
  return { errors, missing, complete: errors.length === 0 && missing.length === 0 };
}
