// Deployment configuration, on-chain identity verification and read-only contract access.
import { PINNED } from './pinned.mjs';
import {
  fail, isAddress, isHex, sameAddress, keccak256, encodeCall, decodeWords, decodeString, quantity, toQuantity, checksumAddress,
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
export const EVENT = Object.freeze({
  AdmissionConsumed: keccak256(new TextEncoder().encode('AdmissionConsumed(uint256,address,uint256,uint8,uint256,uint256,bytes32,bytes32,bytes32,bytes32)')),
  EntryPurchased: keccak256(new TextEncoder().encode('EntryPurchased(uint256,address,uint256,bool,uint256)')),
});

/**
 * Validate a deployment descriptor (deployments/chain-1.json schema peperun.deployment-config/1).
 * Every value must be supplied by the operators; nothing is defaulted. Missing values => DEPLOYMENT_MISSING.
 */
export function parseDeploymentConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') fail('DEPLOYMENT_MISSING', 'no configuration');
  if (cfg.schema !== 'peperun.deployment-config/1') fail('DEPLOYMENT_INVALID', 'schema');
  if (cfg.chainId !== 1) fail('DEPLOYMENT_INVALID', 'chainId must be 1');
  const need = {
    'deployed.RunArcade': cfg.deployed?.RunArcade, 'deployed.RunVerifier': cfg.deployed?.RunVerifier, 'token.address': cfg.token?.address,
    'roles.admissionAuthority': cfg.roles?.admissionAuthority, 'roles.scoreAuthority': cfg.roles?.scoreAuthority, 'roles.replayVerifier': cfg.roles?.replayVerifier,
  };
  const missing = Object.entries(need).filter(([, v]) => v == null).map(([k]) => k);
  if (missing.length) fail('DEPLOYMENT_MISSING', missing.join(','));
  for (const [k, v] of Object.entries(need)) if (!isAddress(v) || BigInt(v) === 0n) fail('DEPLOYMENT_INVALID', k);
  if (!sameAddress(need['token.address'], MAINNET_IMD)) fail('DEPLOYMENT_INVALID', 'token is not pinned mainnet IMD');
  const roles = [need['roles.admissionAuthority'], need['roles.scoreAuthority'], need['roles.replayVerifier']].map(x => x.toLowerCase());
  if (new Set(roles).size !== 3 || roles.some(r => sameAddress(r, SINK) || sameAddress(r, DEV))) fail('DEPLOYMENT_INVALID', 'roles');
  return Object.freeze({
    arcade: need['deployed.RunArcade'].toLowerCase(), verifier: need['deployed.RunVerifier'].toLowerCase(), token: need['token.address'].toLowerCase(),
    roles: Object.freeze({ admissionAuthority: roles[0], scoreAuthority: roles[1], replayVerifier: roles[2] }),
  });
}

/** JSON-RPC reader over an EIP-1193 request function. Validates every response shape. */
export function createReader(request) {
  const call = async (to, data, block = 'latest', from) => {
    const r = await request('eth_call', [from ? { from, to, data } : { to, data }, block]);
    if (!isHex(r)) fail('RPC_BAD_RESPONSE', 'eth_call'); return r;
  };
  return Object.freeze({
    call,
    chainId: async () => Number(quantity(await request('eth_chainId'))),
    code: async (a) => { const c = await request('eth_getCode', [a, 'latest']); if (!isHex(c)) fail('RPC_BAD_RESPONSE', 'code'); return c; },
    block: async (tag) => { const b = await request('eth_getBlockByNumber', [tag, false]); if (b && (!isHex(b.hash, 32) || typeof b.number !== 'string')) fail('RPC_BAD_RESPONSE', 'block'); return b; },
    word: async (to, sig, types, values, out, block) => decodeWords([out], await call(to, encodeCall(sig, types, values), block))[0],
    string: async (to, sig) => decodeString(await call(to, encodeCall(sig))),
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

const asWord = (v) => (typeof v === 'bigint' ? v : BigInt(v)).toString(16).padStart(64, '0');

/**
 * Verify the configured deployment against the pinned build, then read its immutable values and token identity.
 * Refuses (throws) on: wrong chain, missing code, bytecode hash mismatch, immutable/getter mismatch, role mismatch,
 * rules hash mismatch, token identity/decimals mismatch, or price/split constants that are not 1/5/10 IMD.
 */
export async function verifyDeployment(reader, config) {
  const cfg = parseDeploymentConfig(config);
  if (await reader.chainId() !== 1) fail('WRONG_CHAIN');
  const vcode = await reader.code(cfg.verifier), acode = await reader.code(cfg.arcade), tcode = await reader.code(cfg.token);
  if (vcode === '0x' || acode === '0x' || tcode === '0x') fail('CODE_MISSING');
  if ((vcode.length - 2) / 2 !== PINNED.RunVerifier.runtimeBytes || keccak256(vcode) !== PINNED.RunVerifier.runtimeBytecodeKeccak256) fail('CODE_MISMATCH', 'RunVerifier');
  if ((acode.length - 2) / 2 !== PINNED.RunArcade.runtimeBytes) fail('CODE_MISMATCH', 'RunArcade size');
  const { maskedHash, words } = maskImmutables(acode);
  if (maskedHash !== PINNED.RunArcade.runtimeBytecodeKeccak256) fail('CODE_MISMATCH', 'RunArcade');
  const A = cfg.arcade, g = (name, out = 'address') => reader.word(A, `${name}()`, [], [], out);
  const values = {
    IMD: await g('IMD'), VERIFIER: await g('VERIFIER'), RULES_HASH: await g('RULES_HASH', 'bytes32'),
    ADMISSION_AUTHORITY: await g('ADMISSION_AUTHORITY'), SCORE_AUTHORITY: await g('SCORE_AUTHORITY'), REPLAY_VERIFIER: await g('REPLAY_VERIFIER'),
    UNIT: await g('UNIT', 'uint256'), GENESIS_EPOCH: await g('GENESIS_EPOCH', 'uint256'),
  };
  for (const [k, v] of Object.entries(values)) if (words[k] !== (typeof v === 'bigint' ? asWord(v) : asWord(BigInt(v)))) fail('IMMUTABLE_MISMATCH', k);
  if (!sameAddress(values.IMD, cfg.token)) fail('TOKEN_MISMATCH');
  if (!sameAddress(values.VERIFIER, cfg.verifier)) fail('VERIFIER_MISMATCH');
  if (!sameAddress(values.ADMISSION_AUTHORITY, cfg.roles.admissionAuthority) || !sameAddress(values.SCORE_AUTHORITY, cfg.roles.scoreAuthority) ||
      !sameAddress(values.REPLAY_VERIFIER, cfg.roles.replayVerifier)) fail('ROLE_MISMATCH');
  if (values.RULES_HASH !== PINNED.rulesHash.toLowerCase()) fail('RULES_MISMATCH');
  if (await reader.word(cfg.verifier, 'RULES_HASH()', [], [], 'bytes32') !== PINNED.rulesHash.toLowerCase()) fail('RULES_MISMATCH', 'verifier');
  if (!sameAddress(await g('SINK'), SINK) || !sameAddress(await g('DEV'), DEV)) fail('CONSTANT_MISMATCH', 'sink/dev');
  const decimals = await reader.word(cfg.token, SIG.decimals, [], [], 'uint8');
  if (decimals > 36n || 10n ** decimals !== values.UNIT) fail('TOKEN_MISMATCH', 'decimals');
  const prices = {};
  for (const a of [1, 2, 3]) {
    prices[a] = await reader.word(A, 'priceOf(uint8)', ['uint8'], [a], 'uint256');
    if (prices[a] !== PRICE_UNITS[a] * values.UNIT) fail('PRICE_MISMATCH', String(a));
  }
  const symbol = await reader.string(cfg.token, SIG.symbol), name = await reader.string(cfg.token, SIG.name);
  return Object.freeze({
    chainId: 1, arcade: cfg.arcade, verifier: cfg.verifier, roles: cfg.roles, rulesHash: values.RULES_HASH,
    unit: values.UNIT, genesisEpoch: values.GENESIS_EPOCH, prices: Object.freeze(prices),
    token: Object.freeze({ address: cfg.token, checksum: checksumAddress(cfg.token), decimals: Number(decimals), symbol, name }),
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
