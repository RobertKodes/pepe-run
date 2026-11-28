// Test fixtures for web/js/chain/check.mjs: a simulated chain-1 EIP-1193 wallet, API and WebSocket.
// Signing keys are freshly generated per run (node:crypto); they never leave this process.
// The simulated chain verifies signatures and digests with the *backend* implementations
// (backend/protocol/hashing.mjs, backend/admission/secp256k1.mjs), independent of the client encoders.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { admissionDigest as backendDigest, keccak256 as bk, isHex } from '../../../../backend/protocol/hashing.mjs';
import { recoverAddress, personalMessageDigest } from '../../../../backend/admission/secp256k1.mjs';
import { challengeMessage } from '../../../../backend/admission/index.mjs';
import { signAsync, getPublicKey } from '../../../../backend/admission/vendor/noble-secp256k1-2.3.0/index.js';
import { PINNED } from '../pinned.mjs';
import { selector } from '../abi.mjs';

const root = new URL('../../../../', import.meta.url);
const artifact = n => JSON.parse(readFileSync(new URL(`deployments/compiled/${n}.json`, root), 'utf8'));
export const IMD = '0xd34a99bc0f67ae1bbd63c660e6d0b0dd03e263b7';
const SINK = '0x000000000000000000000000000000000000dead', DEV = '0x83027ad9d0d5374335086c539dadd1db983441b0';
const hex = b => '0x' + Buffer.from(b).toString('hex');
const w = n => BigInt(n).toString(16).padStart(64, '0');
const addrW = a => a.slice(2).toLowerCase().padStart(64, '0');

export async function newKey() {
  const priv = randomBytes(32);
  const pub = getPublicKey(priv, false);
  return { priv, address: '0x' + bk(pub.subarray(1)).slice(-40) };
}
export async function signDigest(key, digest) {
  const s = await signAsync(Buffer.from(digest.slice(2), 'hex'), key.priv);
  return '0x' + s.r.toString(16).padStart(64, '0') + s.s.toString(16).padStart(64, '0') + (27 + s.recovery).toString(16);
}
const randAddr = () => hex(randomBytes(20));
const UUIDS = () => { const b = randomBytes(16); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80; const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
export const uuid = UUIDS;
export const ICON = 'data:image/svg+xml;base64,PHN2Zy8+';
const err = (code, message = 'x') => Object.assign(new Error(message), { code });
const revert = (name) => Object.assign(new Error('execution reverted: ' + name), { code: 3, data: name });

export async function createWorld({ now = () => Date.now() } = {}) {
  const users = [await newKey(), await newKey()];
  const authority = await newKey(), score = await newKey(), replay = await newKey();
  const arcade = randAddr(), verifier = randAddr(), otherVerifier = randAddr(); // otherVerifier: same RunVerifier code, not this arcade's pair
  const owner = await newKey();
  const UNIT = 10n ** 18n;
  const genesis = BigInt(Math.floor((Math.floor(now() / 1000) - 331200) / 604800));
  const S = {
    chainId: 1, block: 100n, finalized: 98n, blocks: new Map(), txs: new Map(), receipts: new Map(), nonces: new Map(),
    bal: new Map(users.map(u => [u.address, 100n * UNIT])), allow: new Map(), skinMask: new Map(), royal: new Map(), nonceUsed: new Set(),
    entries: new Map(), lastEntryId: 0n, priceMul: { 1: 1n, 2: 5n, 3: 10n }, tamperCode: false, roleOverride: null,
    // Storage-backed RunArcade state (set once by configureRoles / owner pause): not part of the code hash.
    rolesConfigured: true, purchasesPaused: false,
    oldRuntime: false, // serve the superseded build's runtime (test/old-runarcade-runtime.json) at the arcade address
    getterOverride: {}, // name -> 32-byte hex word returned by that arcade getter instead of the real value
    callBlocks: [], // block parameter of every eth_call / eth_getCode, to check single-block reads
    hooks: {}, // test hooks: beforeSend(tx), replaceNext, revertNext, onBlockRead(tag)
  };
  const blockHash = n => { if (!S.blocks.has(n)) S.blocks.set(n, hex(randomBytes(32))); return S.blocks.get(n); };
  const epochNow = () => BigInt(Math.floor((Math.floor(now() / 1000) - 331200) / 604800));
  // Deployed RunArcade code = pinned artifact runtime with immutables spliced in, exactly as solc deploys it.
  const arcadeRuntime = () => {
    if (S.oldRuntime) return JSON.parse(readFileSync(new URL('./old-runarcade-runtime.json', import.meta.url), 'utf8')).runtimeBytecode;
    let c = artifact('RunArcade').runtimeBytecode.slice(2);
    // Values by immutable NAME (artifact immutableReferencesByName), as the constructor stores them.
    const values = { IMD: addrW(IMD), VERIFIER: addrW(verifier), GENESIS_EPOCH: w(genesis), owner: addrW(owner.address) };
    for (const [n, starts] of Object.entries(artifact('RunArcade').immutableReferencesByName)) for (const { start: s } of starts) c = c.slice(0, s * 2) + values[n] + c.slice(s * 2 + 64);
    if (S.tamperCode) c = c.slice(0, 100) + (c[100] === 'f' ? '0' : 'f') + c.slice(101);
    return '0x' + c;
  };
  const key = (...a) => a.join('|').toLowerCase();
  const words = d => { const x = d.slice(10); const out = []; for (let i = 0; i < x.length; i += 64) out.push(x.slice(i, i + 64)); return out; };
  const tupleOf = ws => ({ wallet: '0x' + ws[0].slice(24), action: Number(BigInt('0x' + ws[1])), sku: BigInt('0x' + ws[2]).toString(), epoch: BigInt('0x' + ws[3]).toString(),
    nonce: BigInt('0x' + ws[4]).toString(), expiry: BigInt('0x' + ws[5]).toString(), rulesHash: '0x' + ws[6], termsHash: '0x' + ws[7], policyHash: '0x' + ws[8], seedCommitment: '0x' + ws[9] });
  const bytesAt = (data, wordIndex) => { const x = data.slice(10); const off = Number(BigInt('0x' + x.slice(wordIndex * 64, wordIndex * 64 + 64))) * 2; const len = Number(BigInt('0x' + x.slice(off, off + 64))); return '0x' + x.slice(off + 64, off + 64 + len * 2); };
  const verifyAdm = (a, sig, auth) => {
    const d = backendDigest({ ledger: arcade }, { ...a, sku: Number(a.sku) === Number(a.sku) ? a.sku : a.sku });
    let r; try { r = recoverAddress(d, sig); } catch { return false; }
    return r === auth.toLowerCase() && BigInt(a.expiry) >= BigInt(Math.floor(now() / 1000));
  };
  const SEL = Object.fromEntries(['IMD()', 'VERIFIER()', 'RULES_HASH()', 'ADMISSION_AUTHORITY()', 'SCORE_AUTHORITY()', 'REPLAY_VERIFIER()', 'UNIT()', 'GENESIS_EPOCH()',
    'owner()', 'rolesConfigured()', 'purchasesPaused()',
    'SINK()', 'DEV()', 'priceOf(uint8)', 'currentEpoch()', 'nonceUsed(address,uint256)', 'skinMask(address)', 'royalEpochPlusOne(address)', 'entryOf(uint256)',
    'purchase((address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32,bytes32,bytes32),bytes)',
    'verifyAdmission((address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32,bytes32,bytes32),address,bytes)',
    'decimals()', 'symbol()', 'name()', 'balanceOf(address)', 'allowance(address,address)', 'approve(address,uint256)'].map(s => [selector(s), s]));
  const str = s => '0x' + w(32) + w(s.length) + Buffer.from(s).toString('hex').padEnd(64, '0');
  const lastPurchase = { logs: null };

  function exec({ from, to, data }, write) {
    const sig = SEL[data.slice(0, 10)]; const ws = words(data); to = to.toLowerCase(); from = from?.toLowerCase();
    if (to === arcade) {
      const role = S.roleOverride ?? authority.address;
      const getter = sig?.endsWith('()') && sig.slice(0, -2);
      if (getter && S.getterOverride[getter]) return '0x' + S.getterOverride[getter];
      const roleW = a => '0x' + (S.rolesConfigured ? addrW(a) : w(0));
      switch (sig) {
        case 'IMD()': return '0x' + addrW(IMD); case 'VERIFIER()': return '0x' + addrW(verifier); case 'RULES_HASH()': return PINNED.rulesHash;
        case 'ADMISSION_AUTHORITY()': return roleW(role); case 'SCORE_AUTHORITY()': return roleW(score.address);
        case 'REPLAY_VERIFIER()': return roleW(replay.address); case 'UNIT()': return '0x' + w(UNIT); case 'GENESIS_EPOCH()': return '0x' + w(genesis);
        case 'owner()': return '0x' + addrW(owner.address);
        case 'rolesConfigured()': return '0x' + w(S.rolesConfigured ? 1 : 0); case 'purchasesPaused()': return '0x' + w(S.purchasesPaused ? 1 : 0);
        case 'SINK()': return '0x' + addrW(SINK); case 'DEV()': return '0x' + addrW(DEV);
        case 'priceOf(uint8)': return '0x' + w(S.priceMul[Number(BigInt('0x' + ws[0]))] * UNIT);
        case 'currentEpoch()': return '0x' + w(epochNow());
        case 'nonceUsed(address,uint256)': return '0x' + w(S.nonceUsed.has(key('0x' + ws[0].slice(24), BigInt('0x' + ws[1]))) ? 1 : 0);
        case 'skinMask(address)': return '0x' + w(S.skinMask.get('0x' + ws[0].slice(24)) ?? 0n);
        case 'royalEpochPlusOne(address)': return '0x' + w(S.royal.get('0x' + ws[0].slice(24)) ?? 0n);
        case 'entryOf(uint256)': { const e = S.entries.get(BigInt('0x' + ws[0])); if (!e) return '0x' + '0'.repeat(64 * 8);
          return '0x' + addrW(e.wallet) + w(e.epoch) + w(e.royal ? 1 : 0) + w(0) + w(e.entryBlock) + w(e.skin) + e.seedCommitment.slice(2) + e.rulesHash.slice(2); }
        case 'purchase((address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32,bytes32,bytes32),bytes)': {
          const a = tupleOf(ws), s = bytesAt(data, 10), price = S.priceMul[a.action] * UNIT;
          if (!S.rolesConfigured) throw revert('RolesNotConfigured');
          if (S.purchasesPaused) throw revert('PurchasesPaused');
          if (from !== a.wallet) throw revert('NotWallet');
          if (BigInt(a.epoch) !== epochNow()) throw revert('WrongEpoch');
          if (S.nonceUsed.has(key(a.wallet, a.nonce))) throw revert('NonceUsed');
          if (a.rulesHash !== PINNED.rulesHash) throw revert('RulesHashMismatch');
          if (!verifyAdm(a, s, authority.address)) throw revert('InvalidSignature');
          if ((S.allow.get(key(from, arcade)) ?? 0n) < price || (S.bal.get(from) ?? 0n) < price) throw revert('TokenTransferFailed');
          if (!write) return '0x' + w(a.action === 1 ? S.lastEntryId + 1n : 0n);
          S.nonceUsed.add(key(a.wallet, a.nonce)); S.allow.set(key(from, arcade), S.allow.get(key(from, arcade)) - price); S.bal.set(from, S.bal.get(from) - price);
          let entryId = 0n; const logs = [];
          if (a.action === 1) { entryId = ++S.lastEntryId; S.entries.set(entryId, { wallet: from, epoch: BigInt(a.epoch), royal: (S.royal.get(from) ?? 0n) === epochNow() + 1n, entryBlock: S.block + 1n, skin: BigInt(a.sku), seedCommitment: a.seedCommitment, rulesHash: a.rulesHash }); }
          if (a.action === 2) S.skinMask.set(from, (S.skinMask.get(from) ?? 0n) | (1n << BigInt(a.sku)));
          if (a.action === 3) S.royal.set(from, epochNow() + 1n);
          logs.push({ address: arcade, topics: [bk(Buffer.from('AdmissionConsumed(uint256,address,uint256,uint8,uint256,uint256,bytes32,bytes32,bytes32,bytes32)')), '0x' + w(entryId), '0x' + addrW(from), '0x' + w(a.epoch)],
            data: '0x' + w(a.action) + w(a.sku) + w(a.nonce) + a.seedCommitment.slice(2) + a.rulesHash.slice(2) + a.termsHash.slice(2) + a.policyHash.slice(2) });
          lastPurchase.logs = logs; return '0x' + w(entryId);
        }
      }
    }
    if (to === verifier || to === otherVerifier) {
      if (sig === 'RULES_HASH()') return PINNED.rulesHash;
      if (sig?.startsWith('verifyAdmission')) {
        if (from !== arcade) throw revert('InvalidSignature'); // domain is msg.sender
        const a = tupleOf(ws); if (!verifyAdm(a, bytesAt(data, 11), '0x' + ws[10].slice(24))) throw revert('InvalidSignature');
        return '0x' + w(1);
      }
    }
    if (to === IMD) {
      switch (sig) {
        case 'decimals()': return '0x' + w(18); case 'symbol()': return str('IMD'); case 'name()': return str('IMD');
        case 'balanceOf(address)': return '0x' + w(S.bal.get('0x' + ws[0].slice(24)) ?? 0n);
        case 'allowance(address,address)': return '0x' + w(S.allow.get(key('0x' + ws[0].slice(24), '0x' + ws[1].slice(24))) ?? 0n);
        case 'approve(address,uint256)': if (write) S.allow.set(key(from, '0x' + ws[0].slice(24)), BigInt('0x' + ws[1])); return '0x' + w(1);
      }
    }
    throw revert('unknown call ' + sig + ' to ' + to);
  }

  function mine(n = 1n) { S.block += n; S.finalized = S.block - 2n; }
  function sendTx(tx) {
    const from = tx.from.toLowerCase(); const nonce = S.nonces.get(from) ?? 0n;
    S.hooks.beforeSend?.(tx);
    const hash = hex(randomBytes(32)); lastPurchase.logs = null;
    if (S.hooks.replaceNext) { // user speeds-up/replaces in wallet: original vanishes, replacement executes under another hash
      // Pending first (visible by hash with its nonce); the replacement lands when the client next reads the nonce.
      S.hooks.replaceNext = false; S.txs.set(hash, { hash, from, nonce: '0x' + nonce.toString(16), to: tx.to });
      S.hooks.replaceOnPoll = () => { S.hooks.replaceOnPoll = null; S.txs.delete(hash); try { exec(tx, true); } catch {} mine(); S.nonces.set(from, nonce + 1n); };
      return hash;
    }
    let status = '0x1';
    if (S.hooks.revertNext) { S.hooks.revertNext = false; status = '0x0'; }
    else { try { exec(tx, true); } catch { status = '0x0'; } }
    mine();
    S.nonces.set(from, nonce + 1n);
    S.txs.set(hash, { hash, from, nonce: '0x' + nonce.toString(16), to: tx.to });
    S.receipts.set(hash, { transactionHash: hash, status, blockNumber: '0x' + S.block.toString(16), blockHash: blockHash(S.block), logs: status === '0x1' ? (lastPurchase.logs ?? []) : [] });
    return hash;
  }

  // ---------------- EIP-1193 wallet
  function createWallet({ rejectSign = false } = {}) {
    const listeners = {}; let accounts = [users[0].address];
    const self = {
      signer: users[0], rejectSign,
      on(ev, fn) { (listeners[ev] ??= []).push(fn); }, removeListener(ev, fn) { listeners[ev] = (listeners[ev] ?? []).filter(f => f !== fn); },
      emit(ev, v) { for (const f of listeners[ev] ?? []) f(v); },
      switchAccount(i) { self.signer = users[i]; accounts = [users[i].address]; self.emit('accountsChanged', accounts); },
      setChain(id) { S.chainId = id; self.emit('chainChanged', '0x' + id.toString(16)); },
      calls: [],
      async request({ method, params }) {
        self.calls.push(method);
        switch (method) {
          case 'eth_requestAccounts': return accounts; case 'eth_accounts': return accounts;
          case 'eth_chainId': return '0x' + S.chainId.toString(16);
          case 'wallet_switchEthereumChain': if (params[0].chainId !== '0x1') throw err(4902); self.setChain(1); return null;
          case 'personal_sign': {
            if (self.rejectSign) throw err(4001, 'User rejected');
            if (params[1].toLowerCase() !== self.signer.address) throw err(4100);
            const msg = Buffer.from(params[0].slice(2), 'hex').toString('utf8');
            return signDigest(self.signer, personalMessageDigest(msg));
          }
          case 'eth_getCode': { S.callBlocks.push(params[1]); const a = params[0].toLowerCase(); return a === arcade ? arcadeRuntime() : (a === verifier || a === otherVerifier) ? artifact('RunVerifier').runtimeBytecode : a === IMD ? '0x6080' : '0x'; }
          case 'eth_call': S.callBlocks.push(params[1]); S.hooks.onCall?.(params); return exec(params[0], false);
          case 'eth_sendTransaction': if (params[0].from.toLowerCase() !== self.signer.address) throw err(4100); return sendTx(params[0]);
          case 'eth_getTransactionReceipt': return S.receipts.get(params[0]) ?? null;
          case 'eth_getTransactionByHash': return S.txs.get(params[0]) ?? null;
          case 'eth_getTransactionCount': S.hooks.replaceOnPoll?.(); return '0x' + (S.nonces.get(params[0].toLowerCase()) ?? 0n).toString(16);
          case 'eth_getBlockByNumber': {
            S.hooks.onBlockRead?.(params[0]);
            const n = params[0] === 'finalized' ? S.finalized : params[0] === 'latest' ? S.block : BigInt(params[0]);
            return n > S.block ? null : { number: '0x' + n.toString(16), hash: blockHash(n) };
          }
        }
        throw err(4200);
      },
    };
    return self;
  }

  const config = () => ({ schema: 'peperun.deployment-config/1', chainId: 1, token: { address: IMD },
    roles: { admissionAuthority: authority.address, scoreAuthority: score.address, replayVerifier: replay.address },
    deployed: { RunVerifier: verifier, RunArcade: arcade } });
  return { S, users, authority, score, replay, owner, arcade, verifier, otherVerifier, UNIT, mine, createWallet, config, epochNow, blockHash };
}

// ---------------- simulated services/api (browser routes used by the client)
export function createFakeApi(world, { origin, gatesOpen = true } = {}) {
  const st = { gatesOpen, challenges: new Map(), session: null, csrf: null, tamper: null, quoteTamper: null, indexerLag: 1, lagLeft: 0, issued: 0 };
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const e = (status, code, reasons) => json(status, { error: { code, message: code, ...(reasons ? { reasons } : {}) } });
  async function fetch(url, init) {
    const u = new URL(url); const body = init.body ? JSON.parse(init.body) : undefined; const h = init.headers;
    if (init.credentials !== 'include') return e(400, 'BAD_CREDENTIALS_MODE');
    const authd = () => st.session && h['x-csrf-token'] === st.csrf && h['x-wallet-address']?.toLowerCase() === st.session.wallet;
    switch (u.pathname) {
      case '/v1/ready': return json(200, { freePlay: { enabled: true, mode: 'local' }, paid: st.gatesOpen ? { enabled: true, reasons: [] } : { enabled: false, reasons: [{ code: 'LEGAL_NOT_APPROVED', component: 'readiness' }] } });
      case '/v1/auth/challenge': {
        if (!st.gatesOpen) return e(503, 'PAID_DISABLED');
        const nowS = Math.floor(Date.now() / 1000);
        const c = { id: randomBytes(16).toString('hex'), nonce: randomBytes(16).toString('hex'), wallet: body.wallet, origin, chainId: 1, action: body.action, sku: body.sku, issuedAt: nowS, expiry: nowS + 300 };
        c.message = challengeMessage(c); // the real backend message builder
        st.challenges.set(c.id, c); const csrf = randomBytes(16).toString('hex'); c.csrfToken = csrf; st.csrf = csrf;
        const out = { ...c };
        if (st.tamper) st.tamper(out);
        return json(200, out);
      }
      case '/v1/auth/login': {
        const c = st.challenges.get(body.challengeId); if (!c || c.nonce !== body.nonce || h['x-csrf-token'] !== st.csrf) return e(401, 'UNAUTHENTICATED');
        st.challenges.delete(body.challengeId);
        let who; try { who = recoverAddress(personalMessageDigest(c.message), body.signature); } catch { return e(401, 'UNAUTHENTICATED'); }
        if (who !== c.wallet.toLowerCase()) return e(401, 'UNAUTHENTICATED');
        st.session = { wallet: who, action: c.action, sku: c.sku }; st.csrf = randomBytes(16).toString('hex');
        return json(200, { wallet: who, origin, chainId: 1, action: c.action, sku: c.sku, expiresAtMs: Date.now() + 900_000, csrfToken: st.csrf });
      }
      case '/v1/auth/session': return authd() ? json(200, { ...st.session, origin, chainId: 1 }) : e(401, 'UNAUTHENTICATED');
      case '/v1/auth/logout': st.session = null; st.csrf = null; return json(200, { loggedOut: true });
      case '/v1/admission/quote': {
        if (!st.gatesOpen) return e(503, 'PAID_DISABLED');
        if (!authd()) return e(401, 'UNAUTHENTICATED');
        if (body.action !== st.session.action || body.sku !== st.session.sku) return e(403, 'SESSION_SCOPE_MISMATCH');
        const a = { wallet: st.session.wallet, action: body.action, sku: body.sku, epoch: String(world.epochNow()), nonce: BigInt('0x' + randomBytes(32).toString('hex')).toString(),
          expiry: String(Math.floor(Date.now() / 1000) + 120), rulesHash: PINNED.rulesHash, termsHash: hex(randomBytes(32)), policyHash: hex(randomBytes(32)), seedCommitment: hex(randomBytes(32)) };
        const digest = backendDigest({ ledger: world.arcade }, a);
        const q = { quoteId: randomBytes(16).toString('hex'), ledger: world.arcade, chainId: 1, admission: a, digest, signature: await signDigest(world.authority, digest) };
        st.quoteTamper?.(q); st.issued++; st.lagLeft = st.indexerLag;
        return json(200, q);
      }
      case '/v1/read/entry': {
        const id = BigInt(body.entryId); const en = world.S.entries.get(id);
        if (!en || BigInt(en.entryBlock) > world.S.finalized || st.lagLeft-- > 0) return json(200, { status: 'ok', asOf: {}, data: null });
        const txHash = [...world.S.receipts.values()].find(r => r.logs.some(l => BigInt(l.topics[1]) === id))?.transactionHash;
        return json(200, { status: 'ok', asOf: {}, data: { entryId: String(id), wallet: en.wallet, txHash } });
      }
      case '/v1/runs/result': return authd() ? json(200, { state: 'finished', distanceMm: 0 }) : e(401, 'UNAUTHENTICATED');
    }
    return e(404, 'NOT_FOUND');
  }
  return { st, fetch };
}

// ---------------- simulated API WebSocket transport (runtime semantics per services/api README)
export function createFakeWsServer({ api }) {
  const srv = { sockets: [], acceptedSeqs: new Map(), dropAckOnce: false, closeBeforeAck: false, reconnects: 0, token: null, sessionId: '0x' + randomBytes(32).toString('hex'), authFrames: 0 };
  class FakeWS {
    constructor(url, protocol) {
      this.url = url; this.protocol = protocol; this.authed = false; srv.sockets.push(this);
      if (protocol !== 'peperun.v1' || !url.startsWith('wss://')) throw new Error('bad ws');
      queueMicrotask(() => this.onopen?.());
    }
    close() { if (this.closed) return; this.closed = true; queueMicrotask(() => this.onclose?.({ code: 1000 })); }
    reply(id, ok, data) { if (!this.closed) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(ok ? { id, ok, data } : { id, ok, error: { code: data } }) })); }
    send(text) {
      const { id, op, body } = JSON.parse(text);
      if (!this.authed) { if (op !== 'auth' || body.csrfToken !== api.st.csrf || body.wallet !== api.st.session?.wallet) { this.reply(id, false, 'UNAUTHENTICATED'); return this.close(); } this.authed = true; srv.authFrames++; return this.reply(id, true, { wallet: body.wallet }); }
      if (op === 'auth') { srv.authFrames++; return this.reply(id, body.csrfToken === api.st.csrf, body.csrfToken === api.st.csrf ? {} : 'UNAUTHENTICATED'); }
      const startShape = () => { srv.token = randomBytes(16).toString('hex'); return { sessionId: srv.sessionId, token: srv.token, generation: 1, royal: false, epoch: '1', tickRate: 60, cutoffAtMs: 0, limits: {}, snapshot: {} }; };
      if (op === 'start') return this.reply(id, true, startShape());
      if (op === 'reconnect') { srv.reconnects++; if (srv.reconnects > 1) return this.reply(id, false, 'RECONNECT_EXHAUSTED'); return this.reply(id, true, startShape()); }
      if (op === 'input') {
        if (body.token !== srv.token) return this.reply(id, false, 'UNAUTHENTICATED');
        if (srv.closeBeforeAck) { srv.closeBeforeAck = false; for (const ev of body.events) srv.acceptedSeqs.set(ev.seq, ev); return this.close(); } // committed, ACK lost
        let evs = body.events; if (srv.dropAckOnce && evs.length > 1) { srv.dropAckOnce = false; evs = evs.slice(0, 1); }
        return this.reply(id, true, evs.map(ev => { const dup = srv.acceptedSeqs.has(ev.seq); srv.acceptedSeqs.set(ev.seq, ev); return { seq: ev.seq, tick: ev.seq * 3, ...(dup ? { duplicate: true } : {}) }; }));
      }
      if (op === 'snapshot') return this.reply(id, true, { tick: 1, lives: 1 });
      if (op === 'finish') return this.reply(id, true, { state: 'finished' });
      if (op === 'result') return this.reply(id, true, { state: 'finished', distanceMm: 1 });
      return this.reply(id, false, 'NOT_FOUND');
    }
  }
  return { srv, FakeWS };
}
export { isHex };
