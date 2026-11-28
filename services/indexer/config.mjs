// Operator configuration. There are no default addresses or endpoints: everything chain-specific
// must be supplied from the real deployment, and the indexer re-verifies it on chain at startup.
import { MAINNET_IMD, SINK, DEV } from './abi.mjs';
import { RULES_HASH } from '../../backend/protocol/rules.mjs';

export class ConfigError extends Error {
  constructor(code, message = code) { super(message); this.code = code; this.name = 'ConfigError'; }
}
const fail = (code, msg) => { throw new ConfigError(code, msg); };

export const SEPOLIA_CHAIN_ID = 11155111;
export const ENV = Object.freeze({
  chainId: 'PEPERUN_INDEXER_CHAIN_ID',
  rpcAName: 'PEPERUN_INDEXER_RPC_A_NAME', rpcAUrl: 'PEPERUN_INDEXER_RPC_A_URL',
  rpcBName: 'PEPERUN_INDEXER_RPC_B_NAME', rpcBUrl: 'PEPERUN_INDEXER_RPC_B_URL',
  arcade: 'PEPERUN_INDEXER_ARCADE_ADDRESS', verifier: 'PEPERUN_INDEXER_VERIFIER_ADDRESS',
  imd: 'PEPERUN_INDEXER_IMD_ADDRESS', deploymentBlock: 'PEPERUN_INDEXER_DEPLOYMENT_BLOCK',
  databasePath: 'PEPERUN_INDEXER_DB',
  pageBlocks: 'PEPERUN_INDEXER_PAGE_BLOCKS', maxPagesPerSync: 'PEPERUN_INDEXER_MAX_PAGES',
  staleAfterMs: 'PEPERUN_INDEXER_STALE_MS', maxHeadAgeSeconds: 'PEPERUN_INDEXER_MAX_HEAD_AGE_S',
});

const address = (v, label) => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) fail('CONFIG_INVALID', `${label} must be a 20-byte hex address`);
  const a = v.toLowerCase();
  if (BigInt(a) === 0n || a === SINK || a === DEV) fail('CONFIG_INVALID', `${label} cannot be the zero, sink or developer address`);
  return a;
};
const intIn = (v, label, min, max, dflt) => {
  if (v === undefined || v === '') { if (dflt === undefined) fail('CONFIG_MISSING', label); return dflt; }
  const n = typeof v === 'number' ? v : (/^(0|[1-9][0-9]*)$/.test(String(v)) ? Number(v) : NaN);
  if (!Number.isSafeInteger(n) || n < min || n > max) fail('CONFIG_INVALID', `${label} must be an integer in [${min}, ${max}]`);
  return n;
};

/**
 * Validate a configuration object. Shape:
 * { chainId, providers:[{name,url},{name,url}], arcade, verifier, imd?, deploymentBlock, databasePath,
 *   pageBlocks?, maxPagesPerSync?, staleAfterMs?, maxHeadAgeSeconds? }
 */
export function validateConfig(c) {
  if (!c || typeof c !== 'object') fail('CONFIG_MISSING', 'configuration');
  const missing = ['arcade', 'verifier', 'deploymentBlock', 'databasePath'].filter(k => c[k] === undefined || c[k] === '');
  if (!Array.isArray(c.providers) || c.providers.length !== 2 || c.providers.some(p => !p?.url || !p?.name)) missing.push('providers (two)');
  if (missing.length) fail('CONFIG_MISSING', `missing: ${missing.join(', ')}`);
  const chainId = intIn(c.chainId, 'chainId', 1, SEPOLIA_CHAIN_ID, 1);
  if (chainId !== 1 && chainId !== SEPOLIA_CHAIN_ID) fail('WRONG_CHAIN', `chain ${chainId} is not Ethereum mainnet (1) or Sepolia (${SEPOLIA_CHAIN_ID})`);
  let imd;
  if (chainId === 1) {
    imd = MAINNET_IMD;
    if (c.imd !== undefined && c.imd !== '' && address(c.imd, 'imd') !== MAINNET_IMD) fail('CONFIG_INVALID', 'mainnet IMD is pinned to 0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7');
  } else {
    if (!c.imd) fail('CONFIG_MISSING', 'imd: Sepolia rehearsal requires the deployed test token address');
    imd = address(c.imd, 'imd');
  }
  const arcade = address(c.arcade, 'arcade'), verifier = address(c.verifier, 'verifier');
  if (new Set([arcade, verifier, imd]).size !== 3) fail('CONFIG_INVALID', 'arcade, verifier and IMD must be distinct');
  const providers = c.providers.map((p, i) => {
    let u; try { u = new URL(p.url); } catch { fail('CONFIG_INVALID', `provider ${i} url`); }
    return { name: String(p.name), url: u.toString(), host: u.hostname.toLowerCase(), allowInsecureHttp: !!p.allowInsecureHttp, headers: p.headers ?? {} };
  });
  if (providers[0].host === providers[1].host) fail('CONFIG_INVALID', 'the two providers must be independent hosts');
  if (providers[0].name === providers[1].name) fail('CONFIG_INVALID', 'provider names must differ');
  return Object.freeze({
    chainId, imd, arcade, verifier, rulesHash: RULES_HASH, providers,
    deploymentBlock: intIn(c.deploymentBlock, 'deploymentBlock', 1, Number.MAX_SAFE_INTEGER),
    databasePath: String(c.databasePath),
    pageBlocks: intIn(c.pageBlocks, 'pageBlocks', 1, 10_000, 2_000),
    maxPagesPerSync: intIn(c.maxPagesPerSync, 'maxPagesPerSync', 1, 1_000, 50),
    staleAfterMs: intIn(c.staleAfterMs, 'staleAfterMs', 1_000, 3_600_000, 60_000),
    maxHeadAgeSeconds: intIn(c.maxHeadAgeSeconds, 'maxHeadAgeSeconds', 60, 86_400, 1_200),
  });
}

/** Build a configuration from process environment variables (see README). */
export function configFromEnv(env = process.env) {
  const g = (k) => env[ENV[k]];
  return validateConfig({
    chainId: g('chainId'), arcade: g('arcade'), verifier: g('verifier'), imd: g('imd'), deploymentBlock: g('deploymentBlock'),
    databasePath: g('databasePath'), pageBlocks: g('pageBlocks'), maxPagesPerSync: g('maxPagesPerSync'),
    staleAfterMs: g('staleAfterMs'), maxHeadAgeSeconds: g('maxHeadAgeSeconds'),
    providers: [{ name: g('rpcAName'), url: g('rpcAUrl') }, { name: g('rpcBName'), url: g('rpcBUrl') }],
  });
}
