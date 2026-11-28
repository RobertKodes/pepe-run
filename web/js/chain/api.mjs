// HTTPS client for services/api (see services/api/README.md "Browser contract"), SIWE login and quote validation.
// Credentials (CSRF token) are kept only in this closure: never in URLs, storage or logs.
import {
  fail, ChainError, isAddress, isHex, sameAddress, checksumAddress, admissionDigest, checkSignature, personalSignPayload, ADMISSION_FIELDS,
} from './abi.mjs';
import { walletErrorCode } from './provider.mjs';

const ACTION_SKU = (a, s) => (a === 1 && s === 0) || (a === 2 && Number.isInteger(s) && s >= 1 && s <= 20) || (a === 3 && s === 21);
const DEC = /^(0|[1-9][0-9]{0,77})$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_BODY = 2048;

function httpsOrigin(v, what) {
  let u; try { u = new URL(v); } catch { fail('CONFIG_INVALID', what); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) fail('CONFIG_INVALID', what);
  return u;
}

/** Exact SIWE text produced by backend/admission challengeMessage(). Used to validate, never to replace, the server's message. */
export function expectedSiweMessage(c) {
  return `${new URL(c.origin).host} wants you to sign in with your Ethereum account:\n${checksumAddress(c.wallet)}\n\n` +
    `Sign in to PEPE RUN paid admission. This proof does not authorize a transaction.\n\nURI: ${c.origin}\nVersion: 1\nChain ID: ${c.chainId}\n` +
    `Nonce: ${c.nonce}\nIssued At: ${new Date(c.issuedAt * 1000).toISOString()}\nExpiration Time: ${new Date(c.expiry * 1000).toISOString()}\n` +
    `Resources:\n- urn:pepe-run:action:${c.action}\n- urn:pepe-run:sku:${c.sku}\n- urn:pepe-run:challenge:${c.id}`;
}

/** Validate a /v1/auth/challenge response against the page origin, wallet, chain, scope and clock. */
export function validateChallenge(c, { origin, wallet, action, sku, nowS }) {
  if (!c || typeof c !== 'object') fail('CHALLENGE_INVALID');
  if (c.origin !== origin) fail('WRONG_DOMAIN');
  if (c.chainId !== 1) fail('WRONG_CHAIN');
  if (!isAddress(c.wallet) || !sameAddress(c.wallet, wallet)) fail('ACCOUNT_MISMATCH');
  if (c.action !== action || c.sku !== sku) fail('SCOPE_MISMATCH');
  if (typeof c.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(c.nonce)) fail('BAD_NONCE');
  if (typeof c.id !== 'string' || !/^[0-9a-f]{32}$/.test(c.id)) fail('CHALLENGE_INVALID', 'id');
  if (!Number.isSafeInteger(c.issuedAt) || !Number.isSafeInteger(c.expiry) || c.issuedAt > nowS + 60 || c.expiry <= nowS || c.expiry - c.issuedAt > 900) fail('CHALLENGE_EXPIRED');
  if (typeof c.message !== 'string' || c.message !== expectedSiweMessage(c)) fail('MESSAGE_MISMATCH');
  if (typeof c.csrfToken !== 'string' || !c.csrfToken || c.csrfToken.length > 256) fail('CHALLENGE_INVALID', 'csrf');
  return c;
}

/**
 * Validate a /v1/admission/quote response for the verified deployment before anything is shown to the wallet.
 * Recomputes the EIP-712 digest locally; the server's digest must match. Signature shape must be canonical.
 * (Authority recovery is simulated on-chain with RunVerifier.verifyAdmission in purchase.mjs.)
 */
export function validateQuote(q, { deployment, wallet, action, sku, epoch, nowS }) {
  if (!q || typeof q !== 'object' || !q.admission || typeof q.admission !== 'object') fail('QUOTE_INVALID');
  if (q.chainId !== 1) fail('WRONG_CHAIN');
  if (!isAddress(q.ledger) || !sameAddress(q.ledger, deployment.arcade)) fail('WRONG_LEDGER');
  const a = q.admission;
  const keys = Object.keys(a).sort().join(), expect = ADMISSION_FIELDS.map(f => f[1]).sort().join();
  if (keys !== expect) fail('QUOTE_INVALID', 'fields');
  if (!isAddress(a.wallet) || !sameAddress(a.wallet, wallet)) fail('ACCOUNT_MISMATCH');
  if (a.action !== action || a.sku !== sku || !ACTION_SKU(action, sku)) fail('SCOPE_MISMATCH');
  for (const k of ['epoch', 'nonce', 'expiry']) if (typeof a[k] !== 'string' || !DEC.test(a[k])) fail('QUOTE_INVALID', k);
  for (const k of ['rulesHash', 'termsHash', 'policyHash', 'seedCommitment']) if (!isHex(a[k], 32)) fail('QUOTE_INVALID', k);
  if (BigInt(a.epoch) !== BigInt(epoch)) fail('WRONG_EPOCH');
  if (BigInt(a.expiry) <= BigInt(nowS)) fail('QUOTE_EXPIRED');
  if (a.rulesHash.toLowerCase() !== deployment.rulesHash) fail('RULES_MISMATCH');
  if (!isHex(q.digest, 32) || q.digest.toLowerCase() !== admissionDigest({ chainId: 1, ledger: deployment.arcade }, a)) fail('DIGEST_MISMATCH');
  checkSignature(q.signature);
  if (typeof q.quoteId !== 'string' || !q.quoteId || q.quoteId.length > 128) fail('QUOTE_INVALID', 'quoteId');
  return Object.freeze({ ...q, admission: Object.freeze({ ...a }) });
}

/**
 * API client. `base` is the API's HTTPS base URL; `origin` is the page origin the API's allow-list approved.
 * `fetch` is injectable for tests; browsers pass globalThis.fetch.
 */
export function createApiClient({ base, origin, fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  if (!base || !origin) fail('API_NOT_CONFIGURED');
  const baseUrl = httpsOrigin(base, 'api base'); const pageOrigin = httpsOrigin(origin, 'origin').origin;
  if (origin !== pageOrigin) fail('CONFIG_INVALID', 'origin must be scheme://host[:port]');
  if (typeof fetch !== 'function') fail('API_NOT_CONFIGURED', 'fetch');
  let csrf = null, wallet = null;
  async function send(method, path, body, auth) {
    const headers = { accept: 'application/json' };
    let payload;
    if (method === 'POST') { headers['content-type'] = 'application/json'; payload = JSON.stringify(body ?? {}); if (new TextEncoder().encode(payload).length > MAX_BODY) fail('REQUEST_TOO_LARGE'); }
    if (auth) { if (!csrf || !wallet) fail('NOT_SIGNED_IN'); headers['x-csrf-token'] = csrf; headers['x-wallet-address'] = wallet; }
    let res;
    try { res = await fetch(new URL(path, baseUrl).toString(), { method, headers, body: payload, credentials: 'include', cache: 'no-store', redirect: 'error' }); }
    catch { fail('API_UNREACHABLE'); }
    let data; try { data = await res.json(); } catch { fail('API_BAD_RESPONSE', path); }
    if (!res.ok) {
      const code = data?.error?.code; const e = new ChainError(typeof code === 'string' && CODE.test(code) ? code : 'API_ERROR');
      e.status = res.status; if (Array.isArray(data?.error?.reasons)) e.reasons = data.error.reasons.slice(0, 16); throw e;
    }
    return data;
  }
  const api = {
    get origin() { return pageOrigin; },
    get signedInWallet() { return wallet; },
    /** {freePlay, paid:{enabled, reasons}}; enabled must be exactly true for any paid action. */
    async ready() {
      const r = await send('GET', '/v1/ready');
      if (!r?.paid || typeof r.paid.enabled !== 'boolean' || !Array.isArray(r.paid.reasons ?? [])) fail('API_BAD_RESPONSE', 'ready');
      return r;
    },
    /** Throws PAID_DISABLED (with server reasons) unless the server's security/infrastructure/legal gates are open. */
    async assertPaidOpen() {
      let r; try { r = await api.ready(); } catch (e) { const x = new ChainError('PAID_DISABLED'); x.reasons = [{ code: e.code ?? 'UNAVAILABLE', component: 'api' }]; throw x; }
      if (r.paid.enabled !== true) { const x = new ChainError('PAID_DISABLED'); x.reasons = (r.paid.reasons ?? []).slice(0, 16); throw x; }
      return r;
    },
    freePlay: () => send('GET', '/v1/free-play'),
    /**
     * SIWE login. `walletSession` is the provider.mjs session; `confirm` is the app's explicit UI confirmation.
     * The exact server message is validated and then signed byte-for-byte with personal_sign.
     */
    async signIn({ walletSession, action, sku, confirm }) {
      await api.assertPaidOpen();
      const gen = walletSession.state().generation; const acct = walletSession.assertCurrent(gen);
      const c = validateChallenge(await send('POST', '/v1/auth/challenge', { wallet: acct, chainId: 1, action, sku }),
        { origin: pageOrigin, wallet: acct, action, sku, nowS: Math.floor(now() / 1000) });
      if (await confirm?.({ kind: 'sign-in', wallet: acct, action, sku, message: c.message }) !== true) fail('CANCELLED');
      walletSession.assertCurrent(gen, acct);
      let signature;
      try { signature = await walletSession.request('personal_sign', [personalSignPayload(c.message), acct]); }
      catch (e) { fail(walletErrorCode(e)); }
      walletSession.assertCurrent(gen, acct);
      if (!isHex(signature, 65)) fail('INVALID_SIGNATURE');
      csrf = c.csrfToken; // the challenge CSRF token authorises the login call only
      wallet = acct;
      let s;
      try { s = await send('POST', '/v1/auth/login', { wallet: acct, chainId: 1, challengeId: c.id, nonce: c.nonce, signature }, true); }
      catch (e) { csrf = null; wallet = null; throw e; }
      if (!sameAddress(s?.wallet, acct) || s.chainId !== 1 || s.origin !== pageOrigin || s.action !== action || s.sku !== sku || typeof s.csrfToken !== 'string') {
        csrf = null; wallet = null; fail('LOGIN_MISMATCH');
      }
      csrf = s.csrfToken;
      return Object.freeze({ wallet: acct, action, sku, expiresAtMs: s.expiresAtMs });
    },
    async session() { return send('POST', '/v1/auth/session', {}, true); },
    async logout() { try { if (csrf) await send('POST', '/v1/auth/logout', {}, true); } finally { csrf = null; wallet = null; } return { loggedOut: true }; },
    /** Forget in-memory credentials (account/chain change). The server cookie becomes useless without CSRF. */
    forget() { csrf = null; wallet = null; },
    get csrfToken() { return csrf; },
    quote: (action, sku) => send('POST', '/v1/admission/quote', { action, sku }, true),
    run: (op, body) => send('POST', `/v1/runs/${op}`, body, true),
    read: (kind, body) => send('POST', `/v1/read/${kind}`, body, false),
    wsUrl() { const u = new URL('/v1/ws', baseUrl); u.protocol = 'wss:'; return u.toString(); },
  };
  return Object.freeze(api);
}
