import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { fail } from './errors.mjs';

export const SESSION_COOKIE = '__Host-peperun';
export const CHALLENGE_COOKIE = '__Host-peperun-challenge';
const hash = x => createHash('sha256').update(x).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const cookie = (name, value, seconds) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
function readCookie(headers, name) {
  const input = headers.cookie;
  if (input === undefined) return null;
  if (typeof input !== 'string' || input.length > 4096) fail('UNAUTHENTICATED');
  const values = input.split(';').map(v => v.trim()).filter(v => v.startsWith(name + '='));
  if (values.length !== 1) { if (values.length) fail('UNAUTHENTICATED'); return null; }
  const token = values[0].slice(name.length + 1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) fail('UNAUTHENTICATED');
  return hash(token);
}
// Per-worker browser credentials. Restart invalidates all of them; use sticky routing, never replicate
// bearer maps or write them to plaintext SQLite. The durable upstream challenge still prevents replay.
export class BrowserSessions {
  #sessions = new Map(); #challenges = new Map(); #clock; #mono; #cfg; #revokers = new Set(); #rotators = new Set();
  constructor(config, clock = Date.now, monotonicClock = () => performance.now()) { this.#cfg = config; this.#clock = clock; this.#mono = monotonicClock; }
  #expired(s) { return this.#clock() >= s.expiresAtMs || this.#mono() >= s.deadlineMono; }
  onRevoke(fn) { this.#revokers.add(fn); return () => this.#revokers.delete(fn); }
  onRotate(fn) { this.#rotators.add(fn); return () => this.#rotators.delete(fn); }
  #remove(key) { this.#sessions.delete(key); for (const fn of this.#revokers) { try { fn(key); } catch {} } }
  cleanup() {
    for (const [k, s] of this.#sessions) if (this.#expired(s)) this.#remove(k);
    for (const [k, s] of this.#challenges) if (this.#expired(s)) this.#challenges.delete(k);
  }
  capacity() { this.cleanup(); if (this.#sessions.size >= this.#cfg.maxSessions || this.#challenges.size >= this.#cfg.maxSessions) fail('CAPACITY'); }
  challenge(c, { origin, client, headers }) {
    this.capacity();
    const old = readCookie(headers, CHALLENGE_COOKIE); if (old) this.#challenges.delete(old);
    const token = random(), csrfToken = random(), expiresAtMs = Math.min(c.expiry * 1000, this.#clock() + 300000);
    this.#challenges.set(hash(token), { challengeId: c.id, nonceHash: hash(c.nonce), wallet: c.wallet.toLowerCase(), origin, client,
      csrfHash: hash(csrfToken), expiresAtMs, deadlineMono: this.#mono() + Math.max(0, expiresAtMs - this.#clock()), attempts: 0, busy: false });
    return { csrfToken, cookie: cookie(CHALLENGE_COOKIE, token, Math.max(0, Math.floor((expiresAtMs - this.#clock()) / 1000))) };
  }
  claimProof(body, { headers, origin, client }) {
    const key = readCookie(headers, CHALLENGE_COOKIE), s = this.#challenges.get(key);
    if (!s || this.#expired(s) || s.origin !== origin || s.client !== client || s.wallet !== body.wallet.toLowerCase() ||
      s.challengeId !== body.challengeId || !equal(s.nonceHash, hash(body.nonce))) fail('UNAUTHENTICATED');
    this.#csrf(headers['x-csrf-token'], s);
    if (s.busy || s.attempts >= 3) fail('RATE_LIMITED');
    s.busy = true; s.attempts++;
    return { wallet: s.wallet, done: success => { s.busy = false; if (success || s.attempts >= 3) this.#challenges.delete(key); } };
  }
  issue(upstream, { origin, headers }) {
    this.capacity();
    if (upstream.origin !== origin || upstream.chainId !== 1 || !/^[0-9a-f]{64}$/.test(upstream.token) || !Number.isSafeInteger(upstream.expiresAt)) fail('UNAVAILABLE');
    const expiresAtMs = Math.min(upstream.expiresAt * 1000, this.#clock() + this.#cfg.sessionTtlMs);
    if (expiresAtMs <= this.#clock()) fail('EXPIRED');
    const oldKey = readCookie(headers, SESSION_COOKIE), old = this.#sessions.get(oldKey);
    const token = random(), csrfToken = random();
    const s = Object.freeze({ key: hash(token), wallet: upstream.wallet.toLowerCase(), origin, chainId: 1,
      action: upstream.action, sku: upstream.sku, expiresAtMs, deadlineMono: this.#mono() + expiresAtMs - this.#clock(), csrfHash: hash(csrfToken),
      credential: Object.freeze({ token: upstream.token, wallet: upstream.wallet.toLowerCase(), origin, chainId: 1 }) });
    this.#sessions.set(s.key, s);
    if (old && old.wallet === s.wallet && old.origin === s.origin && old.action === s.action && old.sku === s.sku) {
      this.#sessions.delete(oldKey);
      for (const fn of this.#rotators) fn(old, s);
    } else if (oldKey) this.#remove(oldKey);
    return { session: s, csrfToken, cookies: [cookie(SESSION_COOKIE, token, Math.floor((expiresAtMs - this.#clock()) / 1000)), cookie(CHALLENGE_COOKIE, '', 0)] };
  }
  #csrf(token, s) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || !equal(hash(token), s.csrfHash)) fail('CSRF_INVALID');
  }
  current(headers, origin) {
    const s = this.#sessions.get(readCookie(headers, SESSION_COOKIE));
    this.assertLive(s);
    if (s.origin !== origin) fail('ORIGIN_DENIED');
    return s;
  }
  authorize(headers, origin) {
    const s = this.current(headers, origin);
    this.verifyProof(s, headers['x-wallet-address'], headers['x-csrf-token']); return s;
  }
  verifyProof(s, wallet, csrfToken) {
    this.assertLive(s); this.#csrf(csrfToken, s);
    if (typeof wallet !== 'string' || wallet.toLowerCase() !== s.wallet) fail('WALLET_MISMATCH');
  }
  assertLive(s) {
    if (!s || this.#sessions.get(s.key) !== s) fail('UNAUTHENTICATED');
    if (this.#expired(s)) { this.#remove(s.key); fail('EXPIRED'); }
  }
  revoke(s) { this.#remove(s.key); }
  close() { for (const key of this.#sessions.keys()) this.#remove(key); this.#challenges.clear(); }
}
export const sessionView = s => ({ wallet: s.wallet, origin: s.origin, chainId: s.chainId, action: s.action, sku: s.sku, expiresAtMs: s.expiresAtMs });

/**
 * Player receipt hand-off during play (timed-transcript store: backend/store/portable-inputs.mjs). The wallet is the
 * one bound to the authenticated browser session, with CSRF and wallet proof; a caller can never name another
 * wallet, and another wallet's entry answers NOT_FOUND exactly like a missing one. `after` resumes idempotently.
 */
export function portableReceipts(sessions, store, { headers, origin, ...request }) {
  return receiptsFor(sessions.authorize(headers, origin), store, request);
}
/** Same hand-off for a session the caller has already authorized (services/api/index.mjs re-checks it upstream). */
export function receiptsFor(s, store, { entryId, after = -1, ack } = {}) {
  if (!s || typeof s.wallet !== 'string') fail('UNAUTHENTICATED');
  if (!store) fail('UNAVAILABLE');
  if (typeof entryId !== 'string' || !/^[1-9][0-9]{0,77}$/.test(entryId)) fail('INVALID_ARGUMENT');
  if (!Number.isSafeInteger(after) || after < -1) fail('INVALID_ARGUMENT');
  if (ack !== undefined && (!Number.isSafeInteger(ack) || ack < 0)) fail('INVALID_ARGUMENT');
  try {
    if (ack !== undefined) store.acknowledge(entryId, s.wallet, ack);
    return { ...store.receipts(entryId, s.wallet, after), acked: store.delivery(entryId, s.wallet) };
  } catch (e) { fail(['NOT_FOUND', 'INVALID_ARGUMENT'].includes(e?.code) ? e.code : 'UNAVAILABLE'); }
}
