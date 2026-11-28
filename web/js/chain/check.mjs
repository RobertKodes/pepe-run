// node web/js/chain/check.mjs — offline checks for the browser wallet/contract/API client.
// Uses a simulated chain-1 wallet/API/WS (test/fixture.mjs) with the real pinned RunArcade/RunVerifier runtime
// bytecode and the backend's independent digest/SIWE/signature implementations. It is not a fork, Sepolia or browser test.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as C from './index.mjs';
import { selector, admissionDigest, keccakText } from './abi.mjs';
import { admissionDigest as backendDigest } from '../../../backend/protocol/hashing.mjs';
import { challengeMessage } from '../../../backend/admission/index.mjs';
import * as gate from '../app/gate.mjs';
import * as siteConfig from '../app/config.mjs';
import { createWorld, createFakeApi, createFakeWsServer, uuid, ICON, newKey } from './test/fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const ORIGIN = 'https://peperun.imd.site';
let passed = 0, failed = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); passed++; results.push(`ok   ${name}`); }
  catch (e) { failed++; results.push(`FAIL ${name}: ${e?.stack ?? e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m ?? 'assertion failed'); };
async function rejects(p, code) {
  try { await (typeof p === 'function' ? p() : p); } catch (e) { if (e?.code === code) return e; throw new Error(`expected ${code}, got ${e?.code ?? e}`); }
  throw new Error(`expected ${code}, resolved`);
}

function announce(target, provider, { rdns = 'io.metamask', id = uuid(), name = 'MetaMask', icon = ICON } = {}) {
  const fire = () => target.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), { detail: Object.freeze({ info: Object.freeze({ uuid: id, name, icon, rdns }), provider }) }));
  target.addEventListener('eip6963:requestProvider', fire); fire(); return id;
}
async function setup({ gatesOpen = true, rejectSign = false } = {}) {
  const world = await createWorld();
  const provider = world.createWallet({ rejectSign });
  const target = new EventTarget();
  const registry = C.createProviderRegistry({ target });
  const id = announce(target, provider);
  const wallet = C.createWalletSession({ registry });
  const fake = createFakeApi(world, { origin: ORIGIN, gatesOpen });
  const api = C.createApiClient({ base: 'https://api.peperun.imd.site', origin: ORIGIN, fetch: fake.fetch });
  return { world, provider, target, registry, id, wallet, fake, api };
}
const confirmAll = (log = []) => async (r) => { log.push(r); return true; };
async function connected(o = {}) {
  const s = await setup(o); await s.wallet.connect(s.id);
  s.reader = C.createReader(s.wallet.request);
  s.deployment = await C.verifyDeployment(s.reader, s.world.config());
  s.flow = (extra = {}) => C.createPurchaseFlow({ wallet: s.wallet, reader: s.reader, deployment: s.deployment, api: s.api, confirm: extra.confirm ?? confirmAll(s.confirms = []),
    sleep: async () => s.world.mine(1n), pollMs: 0, ...extra });
  return s;
}
const sends = p => p.calls.filter(m => m === 'eth_sendTransaction').length;
const signIn = (s, action, sku) => s.api.signIn({ walletSession: s.wallet, action, sku, confirm: confirmAll() });

// -------------------------------------------------------------- pins and encoding
await test('pinned.mjs is in sync with deployments/compiled (build-pinned --check)', () => {
  const r = spawnSync(process.execPath, [join(here, 'build-pinned.mjs'), '--check'], { encoding: 'utf8' });
  assert(r.status === 0, r.stderr);
});
await test('selectors match compiled methodIdentifiers', () => {
  for (const [sig, id] of Object.entries(C.PINNED.RunArcade.methodIdentifiers)) assert(selector(sig) === '0x' + id, sig);
  for (const [sig, id] of Object.entries(C.PINNED.RunVerifier.methodIdentifiers)) assert(selector(sig) === '0x' + id, sig);
});
await test('EIP-712 admission digest equals backend/protocol implementation', async () => {
  const k = await newKey();
  const a = { wallet: k.address, action: 2, sku: 7, epoch: '2950', nonce: '1234567890123456789', expiry: '1900000000', rulesHash: C.PINNED.rulesHash,
    termsHash: '0x' + '1'.repeat(64), policyHash: '0x' + '2'.repeat(64), seedCommitment: '0x' + '3'.repeat(64) };
  assert(admissionDigest({ chainId: 1, ledger: k.address }, a) === backendDigest({ ledger: k.address }, a));
});
await test('SIWE expected message equals backend challengeMessage byte-for-byte', async () => {
  const k = await newKey();
  const c = { id: 'ab'.repeat(16), nonce: 'cd'.repeat(16), wallet: k.address, origin: ORIGIN, chainId: 1, action: 1, sku: 0, issuedAt: 1_900_000_000, expiry: 1_900_000_300 };
  assert(C.expectedSiweMessage(c) === challengeMessage(c));
});

// -------------------------------------------------------------- EIP-6963 provider selection / spoofing
await test('only valid MetaMask/Rabby announcements are listed; no prompt on discovery', async () => {
  const world = await createWorld(); const p = world.createWallet(); const target = new EventTarget();
  globalThis.ethereum = { request: async () => { throw new Error('window.ethereum must never be used'); } };
  const reg = C.createProviderRegistry({ target });
  announce(target, p, { rdns: 'io.metamask' });
  announce(target, world.createWallet(), { rdns: 'io.rabby', name: 'Rabby Wallet' });
  announce(target, world.createWallet(), { rdns: 'com.evil.wallet' });
  announce(target, world.createWallet(), { rdns: 'io.metamask', id: 'not-a-uuid' });
  announce(target, world.createWallet(), { rdns: 'io.rabby', icon: 'https://evil.example/x.png' });
  target.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), { detail: { info: { uuid: uuid(), name: 'x', icon: ICON, rdns: 'io.rabby' }, provider: {} } }));
  const l = reg.list();
  assert(l.length === 2 && l.map(x => x.rdns).sort().join() === 'io.metamask,io.rabby', JSON.stringify(l));
  assert(l.find(x => x.rdns === 'io.rabby').label === 'Rabby' && l.every(x => !x.ambiguous));
  assert(p.calls.length === 0, 'discovery must not call the wallet');
  delete globalThis.ethereum;
});
await test('rdns impersonation (second provider object for io.metamask) is refused', async () => {
  const world = await createWorld(); const target = new EventTarget(); const reg = C.createProviderRegistry({ target });
  const real = announce(target, world.createWallet());
  const spoof = announce(target, world.createWallet(), { name: 'MetaMask' });
  assert(reg.list().find(x => x.rdns === 'io.metamask').ambiguous === true);
  await rejects(() => reg.select(real), 'WALLET_AMBIGUOUS');
  await rejects(() => reg.select(spoof), 'WALLET_AMBIGUOUS');
});
await test('uuid re-announced with another provider object is refused', async () => {
  const world = await createWorld(); const target = new EventTarget(); const reg = C.createProviderRegistry({ target });
  const id = uuid(); const ev = p => target.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), { detail: { info: { uuid: id, name: 'Rabby', icon: ICON, rdns: 'io.rabby' }, provider: p } }));
  ev(world.createWallet()); assert(reg.select(id)); ev(world.createWallet());
  await rejects(() => reg.select(id), 'WALLET_AMBIGUOUS');
});
await test('connect is explicit; wrong chain detected, user switch to chain 1, account/chain/disconnect events', async () => {
  const s = await setup(); s.world.S.chainId = 11155111;
  const st = await s.wallet.connect(s.id);
  assert(st.status === 'wrong-chain' && st.account === s.world.users[0].address);
  await rejects(() => s.wallet.assertCurrent(), 'WRONG_CHAIN');
  assert((await s.wallet.switchToMainnet()).status === 'connected');
  const g = s.wallet.state().generation; s.provider.switchAccount(1);
  assert(s.wallet.state().account === s.world.users[1].address && s.wallet.state().generation > g);
  s.provider.setChain(5); assert(s.wallet.state().status === 'wrong-chain');
  s.provider.setChain(1); s.provider.emit('disconnect', {}); assert(s.wallet.state().status === 'disconnected');
  assert(s.wallet.disconnect().account === null);
});

// -------------------------------------------------------------- configuration and deployment identity
await test('absent configuration: repository chain-1 descriptor (all null) is refused', async () => {
  const cfg = JSON.parse(readFileSync(join(root, 'deployments/chain-1.json'), 'utf8'));
  const e = await rejects(() => C.parseDeploymentConfig(cfg), 'DEPLOYMENT_MISSING');
  assert(/deployed\.RunArcade/.test(e.detail));
  await rejects(() => C.parseDeploymentConfig(undefined), 'DEPLOYMENT_MISSING');
  await rejects(() => C.createApiClient({}), 'API_NOT_CONFIGURED');
  await rejects(() => C.createApiClient({ base: 'http://api.example', origin: ORIGIN, fetch: () => {} }), 'CONFIG_INVALID');
  const s = await setup(); await s.wallet.connect(s.id);
  const r = await C.paidReadiness({ walletSession: s.wallet, api: s.api, deploymentConfig: cfg });
  assert(r.paid === false && r.reasons.some(x => x.code === 'DEPLOYMENT_MISSING'));
  await rejects(() => C.createPurchaseFlow({}), 'PURCHASE_NOT_CONFIGURED');
});
await test('verified deployment reads immutables, token identity, decimals and 1/5/10 IMD prices', async () => {
  const s = await connected();
  const d = s.deployment;
  assert(d.token.symbol === 'IMD' && d.token.decimals === 18 && d.unit === 10n ** 18n);
  assert(d.prices[1] === d.unit && d.prices[2] === 5n * d.unit && d.prices[3] === 10n * d.unit);
  assert(d.rulesHash === C.PINNED.rulesHash);
  const r = await C.paidReadiness({ walletSession: s.wallet, api: s.api, deploymentConfig: s.world.config() });
  assert(r.paid === true, JSON.stringify(r.reasons));
  const inv = await C.contractReads(s.reader, d).inventory(s.world.users[0].address);
  assert(inv.block === 'finalized' && inv.skins.join() === '0' && inv.royalActive === false);
});
await test('pins are derived from compiler data: immutables by name, storage/constant getters typed from ABI, ABI event topics', async () => {
  const art = JSON.parse(readFileSync(join(root, 'deployments/compiled/RunArcade.json'), 'utf8'));
  const man = JSON.parse(readFileSync(join(root, 'deployments/manifest.json'), 'utf8'));
  const P = C.PINNED.RunArcade;
  assert(JSON.stringify(Object.keys(P.immutables).sort()) === JSON.stringify(Object.keys(art.immutableReferencesByName).sort()), 'immutable names');
  for (const [n, refs] of Object.entries(art.immutableReferencesByName)) assert(JSON.stringify(P.immutables[n]) === JSON.stringify(refs.map(r => r.start)), n);
  const byId = Object.values(man.contracts.RunArcade.immutableOffsets).map(x => JSON.stringify(x)).sort();
  assert(JSON.stringify(Object.values(P.immutables).map(x => JSON.stringify(x)).sort()) === JSON.stringify(byId), 'manifest offsets');
  for (const n of Object.keys(P.storage)) assert(!(n in P.immutables) && P.methodIdentifiers[`${n}()`], `storage ${n}`);
  for (const n of ['ADMISSION_AUTHORITY', 'SCORE_AUTHORITY', 'REPLAY_VERIFIER', 'rolesConfigured', 'purchasesPaused']) assert(P.storage[n], `storage pin ${n}`);
  assert(P.immutableTypes.owner === 'address' && P.immutableTypes.GENESIS_EPOCH === 'uint256' && !('RULES_HASH' in P.immutables) && P.constants.RULES_HASH === 'bytes32');
  assert(C.EVENT.AdmissionConsumed === keccakText('AdmissionConsumed(uint256,address,uint256,uint8,uint256,uint256,bytes32,bytes32,bytes32,bytes32)'));
  for (const e of Object.values(P.events)) assert(e.topic0 === keccakText(e.signature), e.signature);
  for (const e of Object.values(P.errors)) assert(e.selector === selector(e.signature), e.signature);
  assert(C.PINNED.RunVerifier.methodIdentifiers['verifyScore((address,bytes32,uint256,uint256,bool,bytes32,bytes32,bytes32,uint256),address,address,bytes,bytes)']);
});
await test('code / immutable / constant / rules / price / chain mismatches are refused; role mismatch closes purchases only', async () => {
  const s = await connected(); const cfg = s.world.config(); const S = s.world.S;
  S.tamperCode = true; await rejects(C.verifyDeployment(s.reader, cfg), 'CODE_MISMATCH'); S.tamperCode = false;
  for (const n of ['owner', 'GENESIS_EPOCH', 'IMD', 'VERIFIER']) {
    S.getterOverride[n] = '0'.repeat(24) + (await newKey()).address.slice(2); await rejects(C.verifyDeployment(s.reader, cfg), 'IMMUTABLE_MISMATCH'); delete S.getterOverride[n];
  }
  S.getterOverride.RULES_HASH = '11'.repeat(32); await rejects(C.verifyDeployment(s.reader, cfg), 'RULES_MISMATCH'); delete S.getterOverride.RULES_HASH;
  S.getterOverride.DEV = '0'.repeat(24) + (await newKey()).address.slice(2); await rejects(C.verifyDeployment(s.reader, cfg), 'CONSTANT_MISMATCH'); delete S.getterOverride.DEV;
  S.roleOverride = (await newKey()).address;
  let d = await C.verifyDeployment(s.reader, cfg);
  assert(d.purchase.ready === false && d.purchase.reasons.some(r => r.code === 'ROLE_MISMATCH'), JSON.stringify(d.purchase.reasons));
  S.roleOverride = null;
  d = await C.verifyDeployment(s.reader, { ...cfg, roles: { ...cfg.roles, admissionAuthority: (await newKey()).address } });
  assert(d.purchase.ready === false && d.purchase.reasons[0].code === 'ROLE_MISMATCH');
  await rejects(C.verifyDeployment(s.reader, { ...cfg, roles: { ...cfg.roles, scoreAuthority: null } }), 'DEPLOYMENT_MISSING'); // partial role set
  await rejects(C.verifyDeployment(s.reader, { ...cfg, deployed: { ...cfg.deployed, RunVerifier: (await newKey()).address } }), 'CODE_MISSING');
  await rejects(C.verifyDeployment(s.reader, { ...cfg, token: { address: (await newKey()).address } }), 'DEPLOYMENT_INVALID');
  S.priceMul[2] = 4n; await rejects(C.verifyDeployment(s.reader, cfg), 'PRICE_MISMATCH'); S.priceMul[2] = 5n;
  S.chainId = 5; await rejects(C.verifyDeployment(s.reader, cfg), 'WRONG_CHAIN'); S.chainId = 1;
  assert((await C.verifyDeployment(s.reader, cfg)).purchase.ready === true);
});
await test('old runtime (superseded 8-immutable RunArcade build) is refused and paid readiness stays closed', async () => {
  const s = await connected(); s.world.S.oldRuntime = true;
  const e = await rejects(C.verifyDeployment(s.reader, s.world.config()), 'CODE_MISMATCH'); assert(/size/.test(e.detail));
  const r = await C.paidReadiness({ walletSession: s.wallet, api: s.api, deploymentConfig: s.world.config() });
  assert(r.paid === false && r.deployment === null && r.reasons[0].code === 'CODE_MISMATCH');
});
await test('wrong RunArcade/RunVerifier pair (genuine RunVerifier code, not this arcade\'s VERIFIER) is refused', async () => {
  const s = await connected(); const cfg = s.world.config();
  await rejects(C.verifyDeployment(s.reader, { ...cfg, deployed: { ...cfg.deployed, RunVerifier: s.world.otherVerifier } }), 'VERIFIER_MISMATCH');
  await rejects(C.verifyDeployment(s.reader, { ...cfg, deployed: { RunVerifier: cfg.deployed.RunArcade, RunArcade: cfg.deployed.RunVerifier } }), 'CODE_MISMATCH');
});
await test('identity and storage state are read at one pinned block; a reorg during the reads is refused', async () => {
  const s = await connected(); const S = s.world.S; S.callBlocks.length = 0;
  const pinned = S.block; let advanced = false; S.hooks.onCall = () => { if (!advanced) { advanced = true; s.world.mine(5n); } }; // chain moves on mid-verification
  const d = await C.verifyDeployment(s.reader, s.world.config());
  const want = '0x' + pinned.toString(16); S.hooks.onCall = null;
  assert(S.block === pinned + 5n, 'chain advanced during the reads');
  assert(d.block.number === want && d.purchase.block.number === want, JSON.stringify(d.block));
  assert(S.callBlocks.length > 20 && S.callBlocks.every(b => b === want), JSON.stringify([...new Set(S.callBlocks)]));
  let reads = 0; S.hooks.onBlockRead = t => { if (/^0x/.test(t) && ++reads === 1) S.blocks.set(BigInt(t), '0x' + 'ee'.repeat(32)); };
  await rejects(C.verifyDeployment(s.reader, s.world.config()), 'STATE_REORGED');
  S.hooks.onBlockRead = null;
});
await test('paused purchases: reads, inventory and payouts-facing views stay available; every purchase path fails closed', async () => {
  const s = await connected(); await signIn(s, 2, 7); const S = s.world.S;
  S.skinMask.set(s.world.users[0].address, (1n << 3n) | (1n << 7n)); S.purchasesPaused = true;
  const d = await C.verifyDeployment(s.reader, s.world.config());
  assert(d.purchase.ready === false && d.purchase.purchasesPaused === true && d.purchase.reasons.map(r => r.code).join() === 'PURCHASES_PAUSED');
  assert(d.roles?.admissionAuthority === s.world.authority.address, 'on-chain roles still read');
  const r = await C.paidReadiness({ walletSession: s.wallet, api: s.api, deploymentConfig: s.world.config() });
  assert(r.paid === false && r.deployment && r.reasons.some(x => x.code === 'PURCHASES_PAUSED'));
  const g = gate.paidGate({ apiConfigured: true, walletStatus: 'connected', readiness: r });
  assert(!g.enabled && g.reasons.includes('PURCHASES_PAUSED') && !/^Not available/.test(gate.reasonText('PURCHASES_PAUSED')));
  const reads = C.contractReads(s.reader, r.deployment);
  assert((await reads.inventory(s.world.users[0].address)).skins.join() === '0,3,7');
  assert((await reads.currentEpoch()) === s.world.epochNow());
  await rejects(s.flow().buy({ action: 2, sku: 7 }), 'PURCHASES_PAUSED');
  assert(sends(s.provider) === 0 && !s.confirms.length);
  S.purchasesPaused = false; // pause lands between approval and purchase
  const flow = s.flow({ confirm: async (q) => { if (q.kind === 'approve') S.purchasesPaused = true; return true; } });
  await rejects(flow.buy({ action: 2, sku: 7 }), 'PURCHASES_PAUSED');
  assert(sends(s.provider) === 1, 'only the exact approval was sent');
});
await test('unconfigured roles: deployment verifies for reads, roles null, purchases refused; unpublished/inconsistent roles fail closed', async () => {
  const s = await connected(); await signIn(s, 1, 0); const S = s.world.S; S.rolesConfigured = false;
  const nullRoles = { ...s.world.config(), roles: { admissionAuthority: null, scoreAuthority: null, replayVerifier: null } };
  for (const cfg of [s.world.config(), nullRoles]) {
    const d = await C.verifyDeployment(s.reader, cfg);
    assert(d.roles === null && d.purchase.rolesConfigured === false && d.purchase.reasons[0].code === 'ROLES_NOT_CONFIGURED');
    assert((await C.contractReads(s.reader, d).inventory(s.world.users[0].address)).skins.join() === '0');
  }
  await rejects(s.flow().buy({ action: 1, sku: 0 }), 'ROLES_NOT_CONFIGURED'); assert(sends(s.provider) === 0);
  S.getterOverride.ADMISSION_AUTHORITY = '0'.repeat(24) + s.world.authority.address.slice(2);
  assert((await C.verifyDeployment(s.reader, nullRoles)).purchase.reasons.some(r => r.code === 'STATE_INCONSISTENT'));
  delete S.getterOverride.ADMISSION_AUTHORITY; S.rolesConfigured = true;
  const d = await C.verifyDeployment(s.reader, nullRoles); // configured on-chain but descriptor does not publish them
  assert(d.purchase.reasons.map(r => r.code).join() === 'ROLES_NOT_PUBLISHED' && d.roles.scoreAuthority === s.world.score.address);
  await rejects(() => C.parseDeploymentConfig(nullRoles), 'DEPLOYMENT_MISSING'); // services keep requiring roles
  S.getterOverride.SCORE_AUTHORITY = '0'.repeat(24) + s.world.authority.address.slice(2); // two roles collude on one key
  assert((await C.verifyDeployment(s.reader, s.world.config())).purchase.reasons[0].code === 'ROLES_INVALID');
  S.getterOverride.SCORE_AUTHORITY = '0'.repeat(24) + s.world.owner.address.slice(2); // owner as signer
  assert((await C.verifyDeployment(s.reader, s.world.config())).purchase.reasons[0].code === 'ROLES_INVALID');
  delete S.getterOverride.SCORE_AUTHORITY;
});
await test('EIP-6963 Rabby/MetaMask flow: wrong chain -> switch -> verify -> read-only skin restore -> wallet change, no signature/tx', async () => {
  for (const rdns of ['io.rabby', 'io.metamask']) {
    const world = await createWorld(); const provider = world.createWallet(); const target = new EventTarget();
    const registry = C.createProviderRegistry({ target });
    const id = announce(target, provider, { rdns, name: rdns === 'io.rabby' ? 'Rabby Wallet' : 'MetaMask' });
    const wallet = C.createWalletSession({ registry });
    world.S.purchasesPaused = true; world.S.rolesConfigured = false; world.S.chainId = 11155111; // most closed state
    world.S.skinMask.set(world.users[0].address, (1n << 1n) | (1n << 20n)); world.S.royal.set(world.users[0].address, world.epochNow() + 1n);
    world.S.skinMask.set(world.users[1].address, 1n << 12n);
    assert((await wallet.connect(id)).status === 'wrong-chain');
    let r = await C.paidReadiness({ walletSession: wallet, api: null, deploymentConfig: world.config() });
    assert(r.paid === false && r.deployment === null && r.reasons[0].code === 'WRONG_CHAIN');
    assert((await wallet.switchToMainnet()).status === 'connected');
    r = await C.paidReadiness({ walletSession: wallet, api: null, deploymentConfig: world.config() });
    const codes = r.reasons.map(x => x.code);
    assert(r.paid === false && r.deployment && ['ROLES_NOT_CONFIGURED', 'PURCHASES_PAUSED', 'API_NOT_CONFIGURED'].every(c => codes.includes(c)), codes.join());
    const reads = C.contractReads(C.createReader(wallet.request), r.deployment);
    let inv = await reads.inventory(wallet.state().account);
    assert(inv.skins.join() === '0,1,20' && inv.royalActive === true && inv.wallet === world.users[0].address);
    const gen = wallet.state().generation; provider.switchAccount(1);
    assert(wallet.state().generation > gen && wallet.state().account === world.users[1].address);
    inv = await reads.inventory(wallet.state().account);
    assert(inv.skins.join() === '0,12' && inv.royalActive === false);
    for (const m of ['personal_sign', 'eth_sendTransaction', 'eth_signTypedData_v4', 'wallet_addEthereumChain']) assert(!provider.calls.includes(m), `${rdns}: ${m}`);
  }
});
await test('production configuration stays closed: repository descriptor and site meta tags open nothing', async () => {
  const cfg = JSON.parse(readFileSync(join(root, 'deployments/chain-1.json'), 'utf8'));
  await rejects(() => C.parseDeploymentConfig(cfg, { requireRoles: false }), 'DEPLOYMENT_MISSING');
  const s = await setup(); await s.wallet.connect(s.id);
  const r = await C.paidReadiness({ walletSession: s.wallet, api: null, deploymentConfig: cfg });
  assert(r.paid === false && r.deployment === null && r.reasons.some(x => x.code === 'DEPLOYMENT_MISSING'));
  const html = readFileSync(join(root, 'web/index.html'), 'utf8');
  const doc = { querySelector: q => { const n = /meta\[name="([^"]+)"\]/.exec(q)[1]; const m = new RegExp(`<meta[^>]*name="${n}"[^>]*content="([^"]*)"`).exec(html); return m ? { getAttribute: () => m[1] } : null; } };
  const site = siteConfig.readSiteConfig(doc);
  // No API origin is published, and the only descriptor the site points at is the all-null repository one.
  assert(site.apiBase === null && site.swapPolicyUrl === null, JSON.stringify(site));
  if (site.deploymentUrl) assert(new URL(site.deploymentUrl, 'https://peperun.imd.site/web/').pathname === '/deployments/chain-1.json', site.deploymentUrl);
  assert(gate.paidGate({ apiConfigured: false, walletStatus: 'connected', readiness: null }).enabled === false);
});

// -------------------------------------------------------------- gates, SIWE
await test('closed server gates: no signature and no transaction path', async () => {
  const s = await connected({ gatesOpen: false });
  const e = await rejects(s.api.signIn({ walletSession: s.wallet, action: 1, sku: 0, confirm: confirmAll() }), 'PAID_DISABLED');
  assert(e.reasons[0].code === 'LEGAL_NOT_APPROVED');
  await rejects(s.flow().buy({ action: 1, sku: 0 }), 'PAID_DISABLED');
  assert(!s.provider.calls.includes('personal_sign') && sends(s.provider) === 0);
  const r = await C.paidReadiness({ walletSession: s.wallet, api: s.api, deploymentConfig: s.world.config() });
  assert(r.paid === false && r.reasons[0].code === 'LEGAL_NOT_APPROVED');
});
await test('SIWE: wrong domain, wrong chain, wrong/altered nonce, wrong wallet and expired challenges are refused', async () => {
  const s = await connected();
  const cases = [
    [c => { c.origin = 'https://evil.example'; c.message = challengeMessage(c); }, 'WRONG_DOMAIN'],
    [c => { c.chainId = 11155111; }, 'WRONG_CHAIN'],
    [c => { c.message = c.message.replace(`Nonce: ${c.nonce}`, 'Nonce: ' + '0'.repeat(32)); }, 'MESSAGE_MISMATCH'],
    [c => { c.nonce = 'not-hex'; }, 'BAD_NONCE'],
    [c => { c.wallet = s.world.users[1].address; c.message = challengeMessage(c); }, 'ACCOUNT_MISMATCH'],
    [c => { c.expiry = c.issuedAt - 1; }, 'CHALLENGE_EXPIRED'],
    [c => { c.message = c.message.replace('wants you', 'asks you'); }, 'MESSAGE_MISMATCH'],
    [c => { c.sku = 3; }, 'SCOPE_MISMATCH'],
  ];
  for (const [t, code] of cases) { s.fake.st.tamper = t; await rejects(s.api.signIn({ walletSession: s.wallet, action: 1, sku: 0, confirm: confirmAll() }), code); }
  assert(!s.provider.calls.includes('personal_sign'));
});
await test('SIWE: rejected signature and declined confirmation leave the client signed out', async () => {
  const s = await connected({ rejectSign: true });
  await rejects(s.api.signIn({ walletSession: s.wallet, action: 1, sku: 0, confirm: confirmAll() }), 'USER_REJECTED');
  assert(s.api.signedInWallet === null && s.api.csrfToken === null);
  s.provider.rejectSign = false;
  await rejects(s.api.signIn({ walletSession: s.wallet, action: 1, sku: 0, confirm: async () => false }), 'CANCELLED');
  const ok = await s.api.signIn({ walletSession: s.wallet, action: 1, sku: 0, confirm: confirmAll() });
  assert(ok.wallet === s.world.users[0].address && s.api.csrfToken);
  await s.api.logout(); assert(s.api.csrfToken === null);
});

// -------------------------------------------------------------- quotes and purchases
await test('quote validation: ledger, digest, epoch, rules, scope, signature authority, expiry', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  const cases = [
    [q => { q.ledger = s.world.verifier; }, 'WRONG_LEDGER'],
    [q => { q.digest = '0x' + 'ab'.repeat(32); }, 'DIGEST_MISMATCH'],
    [q => { q.admission.epoch = String(BigInt(q.admission.epoch) + 1n); }, 'WRONG_EPOCH'],
    [q => { q.admission.rulesHash = '0x' + '00'.repeat(32); }, 'RULES_MISMATCH'],
    [q => { q.admission.sku = 3; }, 'SCOPE_MISMATCH'],
    [q => { q.admission.wallet = s.world.users[1].address; }, 'ACCOUNT_MISMATCH'],
    [q => { q.admission.expiry = '1'; }, 'QUOTE_EXPIRED'],
    [q => { q.admission.extra = '1'; }, 'QUOTE_INVALID'],
    [q => { q.signature = q.signature.slice(0, -2) + '1d'; }, 'INVALID_SIGNATURE'],
    [q => { q.chainId = 11155111; }, 'WRONG_CHAIN'],
  ];
  for (const [t, code] of cases) { s.fake.st.quoteTamper = t; await rejects(s.flow().buy({ action: 1, sku: 0 }), code); }
  // Correct digest but signed by a key that is not ADMISSION_AUTHORITY: refused by on-chain verifyAdmission simulation.
  const rogue = await newKey(); const { signDigest } = await import('./test/fixture.mjs');
  s.fake.st.quoteTamper = null;
  const realQuote = s.api.quote; let swapped = false;
  const api2 = { ...s.api, signedInWallet: s.api.signedInWallet, assertPaidOpen: s.api.assertPaidOpen, read: s.api.read,
    quote: async (a, k) => { const q = await realQuote(a, k); q.signature = await signDigest(rogue, q.digest); swapped = true; return q; } };
  await rejects(C.createPurchaseFlow({ wallet: s.wallet, reader: s.reader, deployment: s.deployment, api: api2, confirm: confirmAll(), sleep: async () => s.world.mine(), pollMs: 0 }).buy({ action: 1, sku: 0 }), 'ADMISSION_SIGNATURE_INVALID');
  assert(swapped && sends(s.provider) === 0);
});
await test('quote request for a price/action outside the signed scope is refused by the API', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  await rejects(s.flow().buy({ action: 3, sku: 21 }), 'SESSION_SCOPE_MISMATCH');
  await rejects(s.flow().buy({ action: 9, sku: 0 }), 'BAD_ACTION');
});
await test('account change mid-purchase aborts before any further wallet request', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  const flow = s.flow({ confirm: async (r) => { if (r.kind === 'approve') s.provider.switchAccount(1); return true; } });
  await rejects(flow.buy({ action: 1, sku: 0 }), 'ACCOUNT_CHANGED');
  assert(sends(s.provider) === 0);
  s.provider.switchAccount(0); // back to the signed-in wallet: a fresh buy captures the new generation and completes
  assert((await s.flow().buy({ action: 1, sku: 0 })).status === 'finalized');
});
await test('account change between approval and purchase aborts the purchase', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  const flow = s.flow({ confirm: async (r) => { if (r.kind === 'purchase') s.provider.switchAccount(1); return true; } });
  await rejects(flow.buy({ action: 1, sku: 0 }), 'ACCOUNT_CHANGED');
  assert(sends(s.provider) === 1, 'only the exact approval was sent');
});
await test('declined confirmation sends nothing', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  await rejects(s.flow({ confirm: async () => false }).buy({ action: 1, sku: 0 }), 'CANCELLED');
  assert(sends(s.provider) === 0);
});
await test('successful game entry lifecycle: exact 1 IMD approval, simulation, receipt, finality, indexer entry', async () => {
  const s = await connected(); await signIn(s, 1, 0); s.fake.st.indexerLag = 2;
  const steps = []; const res = await s.flow({ onStep: x => steps.push(x.step) }).buy({ action: 1, sku: 0 });
  assert(res.status === 'finalized' && res.entryId === '1' && res.action === 1, JSON.stringify(res));
  const approve = s.confirms.find(c => c.kind === 'approve');
  assert(approve.amount === s.deployment.unit && approve.exact === true, 'approval must be exactly the price');
  assert(s.world.S.allow.get(`${s.world.users[0].address}|${s.world.arcade}`) === 0n, 'exact approval fully consumed');
  assert(s.confirms.find(c => c.kind === 'purchase').split.sink === s.deployment.unit / 4n);
  for (const k of ['gates-open', 'quote-valid', 'approve-sent', 'approved', 'simulated', 'purchase-sent', 'mined', 'finalized', 'awaiting-indexer']) assert(steps.includes(k), k);
  assert(s.world.S.bal.get(s.world.users[0].address) === 99n * s.deployment.unit);
});
await test('skin (5 IMD) and Royal (10 IMD) purchases finalize into on-chain inventory', async () => {
  const s = await connected();
  await signIn(s, 2, 7); const r1 = await s.flow().buy({ action: 2, sku: 7 });
  assert(r1.inventory.skins.join() === '0,7');
  assert(s.confirms.find(c => c.kind === 'approve').amount === 5n * s.deployment.unit);
  await signIn(s, 3, 21); const r2 = await s.flow().buy({ action: 3, sku: 21 });
  assert(r2.inventory.royalActive === true);
  assert(s.world.S.bal.get(s.world.users[0].address) === 85n * s.deployment.unit);
});
await test('reverted purchase receipt is reported as PURCHASE_REVERTED, never success', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  s.world.S.hooks.beforeSend = tx => { if (tx.to === s.world.arcade) s.world.S.hooks.revertNext = true; };
  await rejects(s.flow().buy({ action: 1, sku: 0 }), 'PURCHASE_REVERTED');
});
await test('replaced purchase transaction is resolved from on-chain nonce consumption', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  s.world.S.hooks.beforeSend = tx => { if (tx.to === s.world.arcade) s.world.S.hooks.replaceNext = true; };
  const e = await rejects(s.flow().buy({ action: 1, sku: 0 }), 'PURCHASE_REPLACED_CONSUMED');
  assert(e.nonce);
});
await test('insufficient balance is refused before any approval', async () => {
  const s = await connected(); await signIn(s, 3, 21);
  s.world.S.bal.set(s.world.users[0].address, 9n * s.deployment.unit);
  await rejects(s.flow().buy({ action: 3, sku: 21 }), 'INSUFFICIENT_BALANCE'); assert(sends(s.provider) === 0);
});

// -------------------------------------------------------------- paid runtime
await test('paid runtime: auth frame, start, witness-ACKed inputs, lost ACK -> reconnect -> same-seq retry', async () => {
  const s = await connected(); await signIn(s, 1, 0);
  const { srv, FakeWS } = createFakeWsServer({ api: s.fake });
  const rc = C.createPaidRunClient({ api: s.api, WebSocket: FakeWS });
  const st = await rc.start({ entryId: '1', requestId: 'start-1' });
  assert(st.sessionId === srv.sessionId && rc.state().mode === 'paid' && rc.state().status === 'running' && srv.authFrames === 1);
  assert(await rc.input('jump_start', 10) === 3 && rc.state().lastAckedSeq === 1);
  srv.closeBeforeAck = true;
  await rejects(rc.input('jump_end', 20), 'WS_CLOSED');
  assert(rc.state().status === 'disconnected' && rc.state().unacked === 1, JSON.stringify(rc.state()));
  await rejects(rc.input('duck_start', 30), 'RUN_NOT_ACTIVE');
  await rc.reconnect();
  assert(rc.state().unacked === 0 && rc.tickOf(2) === 6 && srv.acceptedSeqs.size === 2 && srv.sockets.length === 2);
  srv.dropAckOnce = true; // partial ACK: unacknowledged seq is resent, not assumed accepted
  const p1 = rc.input('duck_start', 40), p2 = rc.input('duck_end', 41);
  await Promise.allSettled([p1, p2]);
  assert(rc.tickOf(3) === 9 && rc.tickOf(4) === 12 && rc.state().unacked === 0);
  await rc.reauth(); assert(srv.authFrames === 3);
  await rejects(rc.reconnect(), 'RECONNECT_EXHAUSTED');
  rc.close();
});
await test('paid runtime refuses to start while gates are closed or signed out', async () => {
  const s = await connected({ gatesOpen: false });
  const { FakeWS } = createFakeWsServer({ api: s.fake });
  await rejects(C.createPaidRunClient({ api: s.api, WebSocket: FakeWS }).start({ entryId: '1', requestId: 'r' }), 'PAID_DISABLED');
  const s2 = await connected();
  await rejects(C.createPaidRunClient({ api: s2.api, WebSocket: createFakeWsServer({ api: s2.fake }).FakeWS }).start({ entryId: '1', requestId: 'r' }), 'NOT_SIGNED_IN');
  await rejects(() => C.createPaidRunClient({ api: s2.api, WebSocket: null }), 'RUNTIME_NOT_CONFIGURED');
});

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
