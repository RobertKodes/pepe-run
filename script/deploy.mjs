#!/usr/bin/env node
// Deployment planner. It NEVER broadcasts and never touches a key: it validates the chain
// config, re-verifies artifacts against a fresh build, and prints wallet-signed commands that
// the deployer runs with their own wallet (hardware wallet or encrypted keystore).
//
//   node script/deploy.mjs plan --chain 11155111|1
//   node script/deploy.mjs initcode RunVerifier|RunArcade --chain <id> [--verifier <addr>]
//   node script/deploy.mjs verify-onchain --chain <id> --verifier <addr> --arcade <addr>   (needs $RPC_URL, read-only)
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { rel, findSolc, encodeConstructorArgs, isAddress, toChecksum, SOLC, MAINNET_IMD } from './lib.mjs';
import { loadConfig, validateConfig, validateEvidence, ROLE_KEYS } from './config.mjs';

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const artifact = (n) => JSON.parse(readFileSync(rel(`deployments/compiled/${n}.json`), 'utf8'));

export function arcadeArgs(cfg, verifierAddress) {
  return encodeConstructorArgs([verifierAddress, ...ROLE_KEYS.map((k) => cfg.roles[k]), cfg.token.address]);
}
export function initcode(name, cfg, verifierAddress) {
  const a = artifact(name);
  if (name === 'RunVerifier') return a.creationBytecode;
  if (!isAddress(verifierAddress)) throw new Error('RunArcade initcode requires --verifier <deployed RunVerifier address>');
  return a.creationBytecode + arcadeArgs(cfg, verifierAddress).slice(2);
}

/** Pre-flight gates. Returns blocking reasons; an empty array means commands may be printed. */
export function gates(chainId, { rebuild = true } = {}) {
  const cfg = loadConfig(chainId);
  const v = validateConfig(cfg);
  const blockers = [...v.errors.map((e) => `config error: ${e}`), ...v.missing.map((m) => `missing input: ${m}`)];
  if (chainId === 1) {
    const ev = JSON.parse(readFileSync(rel('deployments/evidence/sepolia-rehearsal.json'), 'utf8'));
    const e = validateEvidence(ev);
    if (!e.complete || ev.status !== 'verified') blockers.push('Sepolia rehearsal evidence is not complete and verified (run script/rehearse.mjs sepolia with receipts first)');
    else {
      const r = spawnSync(process.execPath, [rel('script/rehearse.mjs'), 'sepolia'], {
        encoding: 'utf8', env: { ...process.env, RPC_URL: process.env.SEPOLIA_RPC_URL || '' },
      });
      let result;
      try { result = JSON.parse(r.stdout); } catch { /* Invalid or absent evidence report. */ }
      if (r.status !== 0 || result?.status !== 'verified') blockers.push('Sepolia rehearsal could not be independently rechecked with SEPOLIA_RPC_URL');
    }
    if (cfg.token.address !== MAINNET_IMD) blockers.push('mainnet token is not the pinned IMD');
  }
  if (rebuild) {
    const solc = findSolc();
    if (!solc) blockers.push(`cannot rebuild with solc ${SOLC.longVersion}: artifacts unverified`);
    else {
      const r = spawnSync(process.execPath, [rel('script/build.mjs'), '--check'], { encoding: 'utf8' });
      if (r.status !== 0) blockers.push(`artifacts do not match a fresh build: ${r.stderr?.trim() ?? r.error?.message}`);
    }
  }
  return { cfg, blockers };
}

export function commands(cfg) {
  const chain = cfg.chainId;
  const wallet = '$DEPLOYER_WALLET_FLAGS';
  const common = `--rpc-url "$RPC_URL" --chain ${chain} --from ${cfg.deployer}`;
  const verify = `--chain ${chain} --compiler-version v${SOLC.longVersion} --optimizer-runs 200 --evm-version cancun --watch`;
  return [
    '# 0. read-only preflight (no key needed)',
    `node script/deploy.mjs plan --chain ${chain}`,
    '# 1. deploy RunVerifier (signed by the deployer wallet; review the calldata on the device)',
    `INITCODE=$(node script/deploy.mjs initcode RunVerifier --chain ${chain}) && cast send ${common} ${wallet} --create "$INITCODE"`,
    '# record its address from the receipt as VERIFIER, then:',
    `forge verify-contract "$VERIFIER" src/RunVerifier.sol:RunVerifier ${verify}`,
    '# 2. deploy RunArcade with the immutable constructor args (verifier, admission, score, replay, token)',
    `INITCODE=$(node script/deploy.mjs initcode RunArcade --chain ${chain} --verifier "$VERIFIER") && cast send ${common} ${wallet} --create "$INITCODE"`,
    `forge verify-contract "$ARCADE" src/RunArcade.sol:RunArcade ${verify} \\\n  --constructor-args "$(node script/deploy.mjs ctor-args --chain ${chain} --verifier "$VERIFIER")"`,
    '# 3. read-only on-chain verification of bytecode and immutables',
    `node script/deploy.mjs verify-onchain --chain ${chain} --verifier "$VERIFIER" --arcade "$ARCADE"`,
  ];
}

export function cast(args) {
  const r = spawnSync('cast', [...args, '--rpc-url', process.env.RPC_URL], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cast ${args[0]} failed: ${r.stderr?.trim() ?? r.error?.message}`);
  return r.stdout.trim();
}
function preflight(cfg) {
  if (!process.env.RPC_URL) throw new Error('RPC_URL is required (read-only)');
  if (Number(cast(['chain-id'])) !== cfg.chainId) throw new Error('RPC_URL points to the wrong chain');
  if (cast(['code', cfg.token.address]) === '0x') throw new Error('configured ERC20 has no code');
  const decimals = Number(cast(['call', cfg.token.address, 'decimals()(uint8)']).split(/\s/)[0]);
  if (!Number.isInteger(decimals) || decimals < 2 || decimals > 76) throw new Error('unsupported ERC20 decimals');
  for (const role of ROLE_KEYS) {
    if (cast(['code', cfg.roles[role]]) !== '0x') throw new Error(`roles.${role} must be an EOA`);
  }
}

/** Compares on-chain runtime with the artifact, masking only declared immutable offsets. */
export function maskImmutables(hex, refs) {
  const b = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  for (const list of Object.values(refs)) for (const { start, length } of list) b.fill(0, start, start + length);
  return '0x' + b.toString('hex');
}
export function verifyOnchain(cfg, verifier, arcade) {
  if (!process.env.RPC_URL) throw new Error('RPC_URL is required (read-only)');
  if (!isAddress(verifier) || !isAddress(arcade)) throw new Error('both deployed addresses are required');
  const out = [];
  const chainId = Number(cast(['chain-id']));
  if (chainId !== cfg.chainId) throw new Error(`RPC chain ${chainId} != ${cfg.chainId}`);
  const V = artifact('RunVerifier'); const A = artifact('RunArcade');
  if (cast(['code', verifier]).toLowerCase() !== V.runtimeBytecode.toLowerCase()) throw new Error('RunVerifier runtime mismatch');
  out.push('RunVerifier runtime: exact match');
  const code = cast(['code', arcade]).toLowerCase();
  if (maskImmutables(code, A.immutableReferences) !== maskImmutables(A.runtimeBytecode.toLowerCase(), A.immutableReferences)) throw new Error('RunArcade runtime mismatch outside immutables');
  out.push('RunArcade runtime: match outside immutable slots');
  const eq = (fn, want) => { const got = cast(['call', arcade, fn]).split(/\s/)[0]; if (got.toLowerCase() !== String(want).toLowerCase()) throw new Error(`${fn} = ${got}, expected ${want}`); out.push(`${fn} = ${got}`); };
  eq('VERIFIER()(address)', toChecksum(verifier));
  eq('IMD()(address)', toChecksum(cfg.token.address));
  eq('ADMISSION_AUTHORITY()(address)', toChecksum(cfg.roles.admissionAuthority));
  eq('SCORE_AUTHORITY()(address)', toChecksum(cfg.roles.scoreAuthority));
  eq('REPLAY_VERIFIER()(address)', toChecksum(cfg.roles.replayVerifier));
  eq('RULES_HASH()(bytes32)', JSON.parse(readFileSync(rel('deployments/manifest.json'), 'utf8')).rules.rulesHash);
  const decimals = BigInt(cast(['call', cfg.token.address, 'decimals()(uint8)']).split(/\s/)[0]);
  eq('UNIT()(uint256)', 10n ** decimals);
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  const chainId = Number(arg('--chain'));
  try {
    if (![1, 11155111].includes(chainId)) throw new Error('--chain 1|11155111 required');
    if (cmd === 'plan') {
      const { cfg, blockers } = gates(chainId);
      if (blockers.length) {
        console.log(JSON.stringify({ chainId, status: 'blocked', broadcast: false, blockers }, null, 2));
        process.exit(3);
      }
      preflight(cfg);
      console.log(JSON.stringify({ chainId, status: 'ready-to-sign', broadcast: false }, null, 2));
      console.log(commands(cfg).join('\n'));
    } else if (cmd === 'initcode' || cmd === 'ctor-args') {
      const { cfg, blockers } = gates(chainId);
      if (blockers.length) throw new Error(`blocked:\n- ${blockers.join('\n- ')}`);
      const name = cmd === 'ctor-args' ? 'RunArcade' : process.argv[3];
      if (!['RunVerifier', 'RunArcade'].includes(name)) throw new Error('contract must be RunVerifier or RunArcade');
      preflight(cfg);
      if (name === 'RunArcade' && (!isAddress(arg('--verifier')) ||
          cast(['code', arg('--verifier')]).toLowerCase() !== artifact('RunVerifier').runtimeBytecode.toLowerCase())) {
        throw new Error('deployed RunVerifier runtime mismatch');
      }
      console.log(cmd === 'ctor-args' ? arcadeArgs(cfg, arg('--verifier')) : initcode(name, cfg, arg('--verifier')));
    } else if (cmd === 'verify-onchain') {
      console.log(verifyOnchain(loadConfig(chainId), arg('--verifier'), arg('--arcade')).join('\n'));
    } else throw new Error('usage: plan | initcode <name> | ctor-args | verify-onchain');
  } catch (e) { console.error(`ERROR: ${e.message}`); process.exit(1); }
}
