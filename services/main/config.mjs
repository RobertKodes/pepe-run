import { resolve } from 'node:path';
import { isHex } from '../../backend/protocol/hashing.mjs';
import { SINK, DEV } from '../indexer/abi.mjs';
import { parseDeploymentConfig } from '../../web/js/chain/contract.mjs';

const peerFields = ['baseUrl', 'selfId', 'peerId', 'secret'];
export function missingPaid(config) {
  const paths = [
    'dataDir', 'indexer.deploymentBlock', 'indexer.providers.0.url', 'indexer.providers.0.name',
    'indexer.providers.1.url', 'indexer.providers.1.name', 'deployment.deployed.RunArcade',
    'deployment.deployed.RunVerifier', 'deployment.token.address', 'deployment.roles.admissionAuthority',
    'deployment.roles.scoreAuthority', 'deployment.roles.replayVerifier', 'runtimePeers.selfId', 'runtimePeers.peers',
    'authorities.replay', 'authorities.score',
    'admissionSigner.keyId', 'relaySigner.keyId', 'relaySigner.address', 'relayLimits.gas', 'relayLimits.fee',
    'arcadeCodeHash', 'verifierCodeHash', 'allowedOrigins.0',
    ...['witness', 'witnessRecord', 'approvals', 'eligibility', 'custody', 'supervisor',
      'admissionSigner.peer', 'relaySigner.peer'].flatMap(peer => peerFields.map(field => peer + '.' + field)),
  ];
  const missing = paths.filter(path => {
    const value = path.split('.').reduce((obj, field) => obj?.[field], config);
    return value == null || value === '';
  });
  if (config?.runtimePeers?.peers) {
    const peers = Object.values(config.runtimePeers.peers);
    if (peers.length < 2) missing.push('two runtime evidence peers');
    for (const peer of peers) {
      if (!peer?.secret) missing.push('runtime evidence peer secret');
    }
  }
  return missing;
}

export function validatePaid(config, publicRoot) {
  const deployment = parseDeploymentConfig(config.deployment);
  const addresses = [...Object.values(deployment.roles), config.relaySigner.address.toLowerCase()];
  const reserved = [deployment.arcade, deployment.verifier, deployment.token, SINK, DEV];
  if (new Set(addresses).size !== 4 || addresses.some(a => !isHex(a, 20) || BigInt(a) === 0n || reserved.includes(a))) {
    throw new Error('Admission, replay, score and relay addresses must be distinct');
  }
  if (new URL(config.authorities.replay).hostname === new URL(config.authorities.score).hostname ||
      new URL(config.witness.baseUrl).origin !== new URL(config.authorities.replay).origin ||
      new URL(config.witnessRecord.baseUrl).origin !== new URL(config.witness.baseUrl).origin) {
    throw new Error('Supply distinct replay and score service origins and the replay witness origin');
  }
  const runtimePeers = config.runtimePeers.peers;
  if (!runtimePeers || Object.keys(runtimePeers).length !== 2) throw new Error('Configure two runtime evidence peers');
  const peers = {};
  for (const [id, cfg] of Object.entries(runtimePeers)) {
    if (id === config.runtimePeers.selfId || !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(id) ||
        typeof cfg.secret !== 'string' || !isHex(cfg.secret, 32)) {
      throw new Error('Invalid runtime evidence peer');
    }
    peers[id] = { secret: cfg.secret, roles: ['verifier'], runtimeCredential: Symbol(id) };
  }
  const outgoing = [config.witness, config.witnessRecord, config.approvals, config.eligibility, config.custody,
    config.supervisor, config.admissionSigner.peer, config.relaySigner.peer];
  for (const peer of outgoing) {
    const url = new URL(peer.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        (peer.timeoutMs !== undefined && (!Number.isSafeInteger(peer.timeoutMs) || peer.timeoutMs < 100 || peer.timeoutMs > 10000))) {
      throw new Error('Invalid private peer endpoint or deadline');
    }
  }
  for (const endpoint of Object.values(config.authorities)) {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid attestation publication endpoint');
    }
  }
  const credentials = [...outgoing, ...Object.values(peers)].map(p => p.secret.toLowerCase());
  if (new Set(credentials).size !== credentials.length) throw new Error('Peer secrets must be distinct per channel');
  const dataDir = resolve(config.dataDir);
  const root = resolve(publicRoot);
  if (dataDir === root || dataDir.startsWith(root + '/')) throw new Error('Private data directory must be outside the site tree');
  return { deployment, peerConfig: { selfId: config.runtimePeers.selfId, peers }, dataDir };
}
