// Per-role operator configuration. Nothing has a default address, endpoint, key or secret: a missing value
// makes the service report UNAVAILABLE. Each role reads ONLY its own prefix and refuses to start when the
// other role's signing configuration is present in the same process environment.
import { readFileSync } from 'node:fs';
import { fail, isHex } from './util.mjs';

export const PREFIX = Object.freeze({ 'replay-verifier': 'PEPERUN_REPLAY_VERIFIER_', 'score-authority': 'PEPERUN_SCORE_AUTHORITY_' });
const COMMON = ['CHAIN_ID', 'LEDGER', 'RPC_A_NAME', 'RPC_A_URL', 'RPC_B_NAME', 'RPC_B_URL', 'SELF_ID', 'BIND_HOST', 'BIND_PORT', 'DATA_DIR',
  'RUNTIME_URL', 'RUNTIME_PEER_ID', 'RUNTIME_SECRET_FILE', 'SIGNER_URL', 'SIGNER_PEER_ID', 'SIGNER_SECRET_FILE', 'SIGNER_KEY_ID', 'SIGNER_ADDRESS'];
const OPTIONAL = ['TLS_KEY_FILE', 'TLS_CERT_FILE', 'POLL_MS'];
export const REQUIRED = Object.freeze({
  'replay-verifier': [...COMMON, 'WITNESS_PEERS_FILE', 'WITNESS_RUNTIME_PEERS', 'WITNESS_RECORD_PEERS'],
  'score-authority': [...COMMON, 'REPLAY_VERIFIER_URL', 'REPLAY_VERIFIER_PEER_ID', 'REPLAY_VERIFIER_SECRET_FILE', 'REPLAY_VERIFIER_ADDRESS'],
});
const SIGNING = ['SIGNER_URL', 'SIGNER_KEY_ID', 'SIGNER_ADDRESS', 'SIGNER_SECRET_FILE'];

/** Returns {ok:false, missing} or {ok:true, config}. readFile is injectable for tests. */
export function loadRoleConfig(role, env = process.env, readFile = p => readFileSync(p, 'utf8')) {
  const prefix = PREFIX[role];
  if (!prefix) fail('INVALID_ROLES');
  const other = Object.entries(PREFIX).find(([r]) => r !== role)[1];
  if (SIGNING.some(k => env[other + k])) fail('COMBINED_SCORE_AUTHORITY', `${role} process must not see ${other}SIGNER_* configuration`);
  const g = k => env[prefix + k];
  const missing = REQUIRED[role].filter(k => !g(k));
  if (missing.length) return { ok: false, missing: missing.map(k => prefix + k) };
  const chainId = Number(g('CHAIN_ID'));
  if (![1, 11155111].includes(chainId)) fail('WRONG_CHAIN');
  const addr = (k) => { const v = g(k); if (!isHex(v, 20) || BigInt(v) === 0n) fail('CONFIG_INVALID', prefix + k); return v.toLowerCase(); };
  const secret = k => readFile(g(k)).trim();
  const port = Number(g('BIND_PORT'));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) fail('CONFIG_INVALID', prefix + 'BIND_PORT');
  const config = {
    role, chainId, ledger: addr('LEDGER'), selfId: g('SELF_ID'), dataDir: g('DATA_DIR'),
    bind: { host: g('BIND_HOST'), port, tls: g('TLS_KEY_FILE') && g('TLS_CERT_FILE') ? { key: readFile(g('TLS_KEY_FILE')), cert: readFile(g('TLS_CERT_FILE')) } : null },
    rpc: [{ name: g('RPC_A_NAME'), url: g('RPC_A_URL') }, { name: g('RPC_B_NAME'), url: g('RPC_B_URL') }],
    runtime: { baseUrl: g('RUNTIME_URL'), peerId: g('RUNTIME_PEER_ID'), secret: secret('RUNTIME_SECRET_FILE') },
    signer: { baseUrl: g('SIGNER_URL'), peerId: g('SIGNER_PEER_ID'), secret: secret('SIGNER_SECRET_FILE'), keyId: g('SIGNER_KEY_ID'), address: addr('SIGNER_ADDRESS') },
    pollMs: Number(g('POLL_MS') ?? 5000),
  };
  if (role === 'replay-verifier') {
    config.witness = { peers: JSON.parse(secret('WITNESS_PEERS_FILE')), runtimePeers: g('WITNESS_RUNTIME_PEERS').split(','), recordPeers: g('WITNESS_RECORD_PEERS').split(',') };
  } else {
    config.replayVerifier = { baseUrl: g('REPLAY_VERIFIER_URL'), peerId: g('REPLAY_VERIFIER_PEER_ID'), secret: secret('REPLAY_VERIFIER_SECRET_FILE'), address: addr('REPLAY_VERIFIER_ADDRESS') };
    if (config.replayVerifier.address === config.signer.address) fail('INVALID_ROLES');
  }
  if (config.signer.address === config.ledger) fail('CONFIG_INVALID', 'signer cannot be the ledger');
  void OPTIONAL;
  return { ok: true, config };
}
