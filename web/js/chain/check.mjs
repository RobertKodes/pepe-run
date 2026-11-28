// node web/js/chain/check.mjs — offline checks for the browser wallet/contract/API client.
// Uses a simulated chain-1 wallet/API/WS (test/fixture.mjs) with the real pinned RunArcade/RunVerifier runtime
// bytecode and the backend's independent digest/SIWE/signature implementations. It is not a fork, Sepolia or browser test.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as C from './index.mjs';
import { selector, admissionDigest } from './abi.mjs';
import { admissionDigest as backendDigest } from '../../../backend/protocol/hashing.mjs';
import { challengeMessage } from '../../../backend/admission/index.mjs';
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
await test('code / immutable / role / rules / price / chain mismatches are refused', async () => {
  const s = await connected(); const cfg = s.world.config();
  s.world.S.tamperCode = true; await rejects(C.verifyDeployment(s.reader, cfg), 'CODE_MISMATCH'); s.world.S.tamperCode = false;
  s.world.S.roleOverride = (await newKey()).address; await rejects(C.verifyDeployment(s.reader, cfg), 'IMMUTABLE_MISMATCH'); s.world.S.roleOverride = null;
  await rejects(C.verifyDeployment(s.reader, { ...cfg, roles: { ...cfg.roles, admissionAuthority: (await newKey()).address } }), 'ROLE_MISMATCH');
  await rejects(C.verifyDeployment(s.reader, { ...cfg, deployed: { ...cfg.deployed, RunVerifier: (await newKey()).address } }), 'CODE_MISSING');
  await rejects(C.verifyDeployment(s.reader, { ...cfg, token: { address: (await newKey()).address } }), 'DEPLOYMENT_INVALID');
  s.world.S.priceMul[2] = 4n; await rejects(C.verifyDeployment(s.reader, cfg), 'PRICE_MISMATCH'); s.world.S.priceMul[2] = 5n;
  s.world.S.chainId = 5; await rejects(C.verifyDeployment(s.reader, cfg), 'WRONG_CHAIN'); s.world.S.chainId = 1;
  assert(await C.verifyDeployment(s.reader, cfg));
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
const signIn = (s, action, sku) => s.api.signIn({ walletSession: s.wallet, action, sku, confirm: confirmAll() });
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
