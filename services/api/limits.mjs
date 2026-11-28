import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';

export const LIMITS = Object.freeze({ globalPerSecond: 600, clientPerSecond: 60, authGlobalPerMinute: 120, authClientPerMinute: 12,
  operationPerSecond: 40, maxClients: 4096, maxInFlight: 64, maxClientInFlight: 4,
  maxConnections: 128, maxClientConnections: 8, maxWebSockets: 50, maxClientWebSockets: 2,
  maxPendingMessages: 4, maxBufferedBytes: 32768, requestTimeoutMs: 5000, authTimeoutMs: 5000,
  heartbeatMs: 20000, maxSessions: 4096, sessionTtlMs: 900000 });
export function settings(overrides = {}) {
  const out = { ...LIMITS };
  for (const [k, v] of Object.entries(overrides)) {
    if (!(k in out) || !Number.isSafeInteger(v) || v < 1 || v > out[k]) fail('INVALID_ARGUMENT');
    out[k] = v;
  }
  return Object.freeze(out);
}
export function clientKey(id) {
  if (typeof id !== 'string' || !id || id.length > 256) fail('INVALID_ARGUMENT');
  return createHash('sha256').update(id).digest('hex');
}
// Bounded token buckets. Exhausted entries are never evicted to admit an attacker under a new key.
export class Limiter {
  #buckets = new Map(); #clock; #cfg; #inFlight = 0; #clients = new Map(); #high = 0;
  constructor(config, clock = () => performance.now()) { this.#cfg = config; this.#clock = clock; }
  #now() { const t = this.#clock(); if (!Number.isFinite(t)) fail('UNAVAILABLE'); return this.#high = Math.max(t, this.#high); }
  #take(key, capacity, window, now) {
    let b = this.#buckets.get(key);
    if (!b) {
      if (this.#buckets.size >= this.#cfg.maxClients * 16 + 8) fail('RATE_LIMITED');
      b = { tokens: capacity, at: now, window, capacity }; this.#buckets.set(key, b);
    }
    b.tokens = Math.min(capacity, b.tokens + (now - b.at) * capacity / window); b.at = now;
    if (b.tokens < 1) fail('RATE_LIMITED'); b.tokens--;
  }
  charge(client, operation) {
    const now = this.#now();
    this.#take('global', this.#cfg.globalPerSecond, 1000, now);
    this.#take('client:' + client, this.#cfg.clientPerSecond, 1000, now);
    this.#take(operation + ':' + client, this.#cfg.operationPerSecond, 1000, now);
    if (operation === 'auth') {
      this.#take('auth-global', this.#cfg.authGlobalPerMinute, 60000, now);
      this.#take('auth-client:' + client, this.#cfg.authClientPerMinute, 60000, now);
    }
  }
  acquire(client, operation) {
    this.charge(client, operation);
    const n = this.#clients.get(client) ?? 0;
    if (this.#inFlight >= this.#cfg.maxInFlight || n >= this.#cfg.maxClientInFlight) fail('CAPACITY');
    this.#inFlight++; this.#clients.set(client, n + 1); let released = false;
    return () => { if (released) return; released = true; this.#inFlight--; const left = this.#clients.get(client) - 1;
      if (left) this.#clients.set(client, left); else this.#clients.delete(client); };
  }
  cleanup() {
    const now = this.#now(); for (const [k, b] of this.#buckets) if (now - b.at >= b.window) this.#buckets.delete(k);
  }
  get stats() { return { inFlight: this.#inFlight, buckets: this.#buckets.size }; }
}
