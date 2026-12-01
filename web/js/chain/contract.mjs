// Deployment configuration, on-chain identity verification and read-only contract access.
import { PINNED } from './pinned.mjs';
import {
  ChainError, fail, isAddress, isHex, sameAddress, keccak256, encodeCall, decodeWords, decodeString, quantity, toQuantity, checksumAddress,
} from './abi.mjs';

export const SINK = '0x000000000000000000000000000000000000dEaD';
export const DEV = '0x83027AD9d0D5374335086c539dADD1db983441B0';
export const MAINNET_IMD = '0xD34a99Bc0f67aE1bbd63C660e6d0b0dd03E263B7';
export const ACTION = Object.freeze({ ENTRY: 1, SKIN: 2, ROYAL: 3 });
export const PRICE_UNITS = Object.freeze({ 1: 1n, 2: 5n, 3: 10n }); // 1 / 5 / 10 IMD
export const SPLIT_BPS = Object.freeze({ jackpot: 5000, sink: 2500, developer: 2500 });
export const SINK_DISCLOSURE = 'IMD sent to 0x000000000000000000000000000000000000dEaD leaves circulation permanently; IMD totalSupply remains unchanged.';
export const ADMISSION_TUPLE = '(address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32,bytes32,bytes32)';
export const SIG = Object.freeze({
  purchase: `purchase(${ADMISSION_TUPLE},bytes)`,
  verifyAdmission: `verifyAdmission(${ADMISSION_TUPLE},address,bytes)`,
  approve: 'approve(address,uint256)', allowance: 'allowance(address,address)', balanceOf: 'balanceOf(address)',
  decimals: 'decimals()', symbol: 'symbol()', name: 'name()', totalSupply: 'totalSupply()',
});
// Event topics come from the compiled ABI (pinned.mjs); the literal signature is a cross-check against ABI drift.
const topic = (name, sig) => { const e = PINNED.RunArcade.events?.[name]; if (!e || e.signature !== sig) fail('PINS_INVALID', `event ${name}`); return e.topic0; };
export const EVENT = Object.freeze({
  AdmissionConsumed: topic('AdmissionConsumed', 'AdmissionConsumed(uint256,address,uint256,uint8,uint256,uint256,bytes32,bytes32,bytes32,bytes32)'),
  EntryPurchased: topic('EntryPurchased', 'EntryPurchased(uint256,address,uint256,bool,uint256)'),
});
const ROLE_KEYS = Object.freeze([['admissionAuthority', 'ADMISSION_AUTHORITY'], ['scoreAuthority', 'SCORE_AUTHORITY'], ['replayVerifier', 'REPLAY_VERIFIER']]);

/**
 * Validate a deployment descriptor (deployments/chain-1.json schema peperun.deployment-config/1).
 * Every value must be supplied by the operators; nothing is defaulted. Missing values => DEPLOYMENT_MISSING.
 * `requireRoles:false` (browser) accepts null role addresses: RunArcade's roles are storage set once by
 * configureRoles(), so the browser reads them on-chain and only purchase readiness depends on them.
 */
export function parseDeploymentConfig(cfg, { requireRoles = true } = {}) {
  if (!cfg || typeof cfg !== 'object') fail('DEPLOYMENT_MISSING', 'no configuration');
  if (cfg.schema !== 'peperun.deployment-config/1') fail('DEPLOYMENT_INVALID', 'schema');
  if (cfg.chainId !== 1) fail('DEPLOYMENT_INVALID', 'chainId must be 1');
  const need = { 'deployed.RunArcade': cfg.deployed?.RunArcade, 'deployed.RunVerifier': cfg.deployed?.RunVerifier, 'token.address': cfg.token?.address };
  const roleIn = Object.fromEntries(ROLE_KEYS.map(([k]) => [`roles.${k}`, cfg.roles?.[k]]));
  const rolesGiven = Object.values(roleIn).filter(v => v != null).length;
  if (requireRoles || rolesGiven) Object.assign(need, roleIn); // partial role sets are never accepted
  const missing = Object.entries(need).filter(([, v]) => v == null).map(([k]) => k);
  if (missing.length) fail('DEPLOYMENT_MISSING', missing.join(','));
  for (const [k, v] of Object.entries(need)) if (!isAddress(v) || BigInt(v) === 0n) fail('DEPLOYMENT_INVALID', k);
  if (!sameAddress(need['token.address'], MAINNET_IMD)) fail('DEPLOYMENT_INVALID', 'token is not pinned mainnet IMD');
  const contracts = [need['deployed.RunArcade'], need['deployed.RunVerifier'], need['token.address']].map(x => x.toLowerCase());
  if (new Set(contracts).size !== 3) fail('DEPLOYMENT_INVALID', 'contracts');
  let roles = null;
  if ('roles.admissionAuthority' in need) {
    const r = ROLE_KEYS.map(([k]) => need[`roles.${k}`].toLowerCase());
    if (new Set(r).size !== 3 || r.some(x => sameAddress(x, SINK) || sameAddress(x, DEV) || contracts.includes(x))) fail('DEPLOYMENT_INVALID', 'roles');
    roles = Object.freeze({ admissionAuthority: r[0], scoreAuthority: r[1], replayVerifier: r[2] });
  }
  return Object.freeze({ arcade: contracts[0], verifier: contracts[1], token: contracts[2], roles });
}

/** JSON-RPC reader over an EIP-1193 request function. Validates every response shape. `block` is a tag or QUANTITY. */
export function createReader(request) {
  const call = async (to, data, block = 'latest', from) => {
    const r = await request('eth_call', [from ? { from, to, data } : { to, data }, block]);
    if (!isHex(r)) fail('RPC_BAD_RESPONSE', 'eth_call'); return r;
  };
  return Object.freeze({
    call, request,
    chainId: async () => Number(quantity(await request('eth_chainId'))),
    code: async (a, block = 'latest') => { const c = await request('eth_getCode', [a, block]); if (!isHex(c)) fail('RPC_BAD_RESPONSE', 'code'); return c; },
    block: async (tag) => { const b = await request('eth_getBlockByNumber', [tag, false]); if (b && (!isHex(b.hash, 32) || typeof b.number !== 'string')) fail('RPC_BAD_RESPONSE', 'block'); return b; },
    word: async (to, sig, types, values, out, block) => decodeWords([out], await call(to, encodeCall(sig, types, values), block))[0],
    string: async (to, sig, block) => decodeString(await call(to, encodeCall(sig), block)),
  });
}

/** Zero the immutable regions of deployed RunArcade code and return {maskedHash, words}. */
export function maskImmutables(code) {
  const hex = code.slice(2); const words = {}; let masked = hex;
  for (const [name, starts] of Object.entries(PINNED.RunArcade.immutables)) {
    const seen = new Set();
    for (const s of starts) {
      seen.add(hex.slice(s * 2, s * 2 + 64));
      masked = masked.slice(0, s * 2) + '0'.repeat(64) + masked.slice(s * 2 + 64);
    }
    if (seen.size !== 1) fail('CODE_MISMATCH', `immutable ${name} inconsistent`);
    words[name] = [...seen][0];
  }
  return { maskedHash: keccak256('0x' + masked), words };
}

const asWord = (v) => (typeof v === 'boolean' ? BigInt(v) : typeof v === 'bigint' ? v : BigInt(v)).toString(16).padStart(64, '0');
const ZERO = '0x' + '0'.repeat(40);

/** Pin a block: every identity/state read of one verification uses this number; the hash is re-checked afterwards. */
async function pinBlock(reader, block) {
  const b = await reader.block(block ?? 'latest');
  if (!b) fail('RPC_BAD_RESPONSE', 'no block');
  return { number: toQuantity(quantity(b.number)), hash: b.hash.toLowerCase() };
}
async function assertSameBlock(reader, at) {
  const b = await reader.block(at.number);
  if (!b || b.hash.toLowerCase() !== at.hash) fail('STATE_REORGED', at.number);
}

/**
 * Storage-backed purchase state of a verified RunArcade, read at ONE block: the three role signers,
 * rolesConfigured and purchasesPaused. Returns {block, rolesConfigured, purchasesPaused, roles, ready, reasons}.
 * Fail-closed: any inconsistency yields ready:false. It never throws for paused/unconfigured state, so
 * reads (inventory / skin restore, leaderboard, payouts) stay independent of purchase approval.
 */
export async function readPurchaseState(reader, d, { at } = {}) {
  const A = d.arcade; const blk = at ?? await pinBlock(reader);
  const S = PINNED.RunArcade.storage;
  const v = {}; for (const [n, t] of Object.entries(S)) v[n] = await reader.word(A, `${n}()`, [], [], t, blk.number);
  if (!at) await assertSameBlock(reader, blk);
  const reasons = [];
  const onchain = Object.fromEntries(ROLE_KEYS.map(([k, n]) => [k, v[n].toLowerCase()]));
  const set = Object.values(onchain);
  let roles = null;
  if (v.rolesConfigured !== true) {
    reasons.push({ code: 'ROLES_NOT_CONFIGURED', component: 'contract' });
    if (set.some(x => x !== ZERO)) reasons.push({ code: 'STATE_INCONSISTENT', component: 'contract' });
  } else if (set.some(x => x === ZERO) || new Set(set).size !== 3 ||
      set.some(x => sameAddress(x, SINK) || sameAddress(x, DEV) || sameAddress(x, d.owner) || [d.arcade, d.verifier, d.token.address].includes(x))) {
    reasons.push({ code: 'ROLES_INVALID', component: 'contract' });
  } else {
    roles = Object.freeze(onchain);
    if (!d.publishedRoles) reasons.push({ code: 'ROLES_NOT_PUBLISHED', component: 'deployment' });
    else if (ROLE_KEYS.some(([k]) => !sameAddress(d.publishedRoles[k], onchain[k]))) reasons.push({ code: 'ROLE_MISMATCH', component: 'contract' });
  }
  if (v.purchasesPaused !== false) reasons.push({ code: 'PURCHASES_PAUSED', component: 'contract' });
  return Object.freeze({ block: blk, rolesConfigured: v.rolesConfigured, purchasesPaused: v.purchasesPaused, roles,
    ready: reasons.length === 0, reasons: Object.freeze(reasons) });
}

/** Throw the first purchase-readiness reason (fail-closed) or return the fresh state. */
export async function assertPurchaseReady(reader, d) {
  const s = await readPurchaseState(reader, d);
  if (!s.ready) { const e = new ChainError(s.reasons[0].code); e.reasons = s.reasons; throw e; }
  return s;
}

/**
 * Verify the configured deployment against the pinned build at one pinned block, then read its immutables,
 * constants, token identity, prices and storage-backed purchase state.
 * Throws (identity failure: nothing may be read from these addresses) on: wrong chain, missing code, bytecode
 * size/hash mismatch (e.g. the superseded runtime), immutable/getter mismatch, wrong RunArcade/RunVerifier pair,
 * rules hash, constant, token identity/decimals or price mismatch, or a reorg during the reads.
 * Does NOT throw for unconfigured roles, paused purchases or role mismatch: those only close `purchase`.
 */
export async function verifyDeployment(reader, config, { block } = {}) {
  const cfg = parseDeploymentConfig(config, { requireRoles: false });
  if (await reader.chainId() !== 1) fail('WRONG_CHAIN');
  const at = await pinBlock(reader, block), B = at.number;
  const vcode = await reader.code(cfg.verifier, B), acode = await reader.code(cfg.arcade, B), tcode = await reader.code(cfg.token, B);
  if (vcode === '0x' || acode === '0x' || tcode === '0x') fail('CODE_MISSING');
  if ((vcode.length - 2) / 2 !== PINNED.RunVerifier.runtimeBytes || keccak256(vcode) !== PINNED.RunVerifier.runtimeBytecodeKeccak256) fail('CODE_MISMATCH', 'RunVerifier');
  if ((acode.length - 2) / 2 !== PINNED.RunArcade.runtimeBytes) fail('CODE_MISMATCH', 'RunArcade size');
  const { maskedHash, words } = maskImmutables(acode);
  if (maskedHash !== PINNED.RunArcade.runtimeBytecodeKeccak256) fail('CODE_MISMATCH', 'RunArcade');
  const A = cfg.arcade, g = (name, out) => reader.word(A, `${name}()`, [], [], out, B);
  // Immutables: every embedded word must equal its public getter (mapping derived from compiler data).
  const imm = {};
  for (const [n, t] of Object.entries(PINNED.RunArcade.immutableTypes)) {
    imm[n] = await g(n, t);
    if (words[n] !== asWord(imm[n])) fail('IMMUTABLE_MISMATCH', n);
  }
  if (!sameAddress(imm.IMD, cfg.token)) fail('TOKEN_MISMATCH');
  if (!sameAddress(imm.VERIFIER, cfg.verifier)) fail('VERIFIER_MISMATCH', 'RunArcade.VERIFIER is not the configured RunVerifier');
  const owner = imm.owner.toLowerCase();
  if (owner === ZERO || sameAddress(owner, SINK) || [cfg.arcade, cfg.verifier, cfg.token].includes(owner)) fail('OWNER_INVALID');
  // Constants are inside the hashed code; their getters are re-read as a cross-check.
  const k = {}; for (const [n, t] of Object.entries(PINNED.RunArcade.constants)) k[n] = await g(n, t);
  if (k.RULES_HASH !== PINNED.rulesHash.toLowerCase()) fail('RULES_MISMATCH');
  if (await reader.word(cfg.verifier, 'RULES_HASH()', [], [], 'bytes32', B) !== PINNED.rulesHash.toLowerCase()) fail('RULES_MISMATCH', 'verifier');
  if (!sameAddress(k.SINK, SINK) || !sameAddress(k.DEV, DEV)) fail('CONSTANT_MISMATCH', 'sink/dev');
  const decimals = await reader.word(cfg.token, SIG.decimals, [], [], 'uint8', B);
  if (decimals > 36n || 10n ** decimals !== k.UNIT) fail('TOKEN_MISMATCH', 'decimals');
  const prices = {};
  for (const a of [1, 2, 3]) {
    prices[a] = await reader.word(A, 'priceOf(uint8)', ['uint8'], [a], 'uint256', B);
    if (prices[a] !== PRICE_UNITS[a] * k.UNIT) fail('PRICE_MISMATCH', String(a));
  }
  // Display metadata only: a token without name()/symbol() (the local test token) is shown as IMD.
  const text = async (sig, fallback) => { try { return await reader.string(cfg.token, sig, B); } catch { return fallback; } };
  const symbol = await text(SIG.symbol, 'IMD'), name = await text(SIG.name, 'IMD');
  const token = Object.freeze({ address: cfg.token, checksum: checksumAddress(cfg.token), decimals: Number(decimals), symbol, name });
  const base = { chainId: 1, arcade: cfg.arcade, verifier: cfg.verifier, owner, token, publishedRoles: cfg.roles };
  const purchase = await readPurchaseState(reader, base, { at });
  await assertSameBlock(reader, at);
  return Object.freeze({
    ...base, block: at, rulesHash: k.RULES_HASH, unit: k.UNIT, genesisEpoch: imm.GENESIS_EPOCH, prices: Object.freeze(prices),
    roles: purchase.roles, // on-chain roles (null until configureRoles); purchases use only these
    purchase,
  });
}

/** Read helpers bound to a verified deployment. `block` defaults to 'latest'; inventory uses 'finalized'. */
export function contractReads(reader, d) {
  const A = d.arcade, T = d.token.address;
  return Object.freeze({
    balance: (w, block) => reader.word(T, SIG.balanceOf, ['address'], [w], 'uint256', block),
    allowance: (w, block) => reader.word(T, SIG.allowance, ['address', 'address'], [w, A], 'uint256', block),
    currentEpoch: (block) => reader.word(A, 'currentEpoch()', [], [], 'uint256', block),
    nonceUsed: (w, nonce, block) => reader.word(A, 'nonceUsed(address,uint256)', ['address', 'uint256'], [w, nonce], 'bool', block),
    async entry(entryId, block) {
      const r = await reader.call(A, encodeCall('entryOf(uint256)', ['uint256'], [entryId]), block);
      const [wallet, epoch, royal, scored, entryBlock, skin, seedCommitment, rulesHash] =
        decodeWords(['address', 'uint64', 'bool', 'bool', 'uint64', 'uint256', 'bytes32', 'bytes32'], r);
      return { wallet, epoch, royal, scored, entryBlock, skin, seedCommitment, rulesHash };
    },
    /** Finalized on-chain inventory: owned permanent skins (0 = classic always), Royal this epoch. */
    async inventory(w, block = 'finalized') {
      const mask = await reader.word(A, 'skinMask(address)', ['address'], [w], 'uint256', block);
      const royalPlusOne = await reader.word(A, 'royalEpochPlusOne(address)', ['address'], [w], 'uint256', block);
      const epoch = await reader.word(A, 'currentEpoch()', [], [], 'uint256', block);
      const skins = [0]; for (let i = 1; i <= 20; i++) if ((mask >> BigInt(i)) & 1n) skins.push(i);
      return Object.freeze({ wallet: w.toLowerCase(), block, skins, skinMask: mask.toString(), royalActive: royalPlusOne === epoch + 1n, epoch: epoch.toString() });
    },
  });
}
export { toQuantity };
