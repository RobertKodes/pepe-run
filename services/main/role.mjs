import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { epochWindow } from '../../backend/protocol/index.mjs';
import { buildRole } from '../verifier/main.mjs';
import { PREFIX } from '../verifier/config.mjs';
import { createPeerClient } from '../verifier/transport.mjs';
import { APPROVALS } from './operator.mjs';

const capacity = 128;

export function createRoleProcess(role, config, { fetchImpl = globalThis.fetch, clock = Date.now, readFile } = {}) {
  const prefix = PREFIX[role];
  if (!prefix) throw new Error('Unknown verifier role');
  const env = config.verifierEnv;
  if (!env || Object.keys(config).some(key => !['verifierEnv', 'approvals', 'eligibility'].includes(key)) ||
      Object.keys(env).some(key => !key.startsWith(prefix))) throw new Error('Role configuration must contain exactly one verifier role');
  const approval = createPeerClient({ ...config.approvals, fetchImpl, clock });
  const eligibility = createPeerClient({ ...config.eligibility, fetchImpl, clock });
  if (!approval || !eligibility) throw new Error('Role approval and eligibility peers required');
  const service = buildRole(role, { env, readFile, fetchImpl,
    async beforeSign(digest, { sessionId }, checkCanonical) {
      const domain = { chainId: Number(env[prefix + 'CHAIN_ID']), ledger: env[prefix + 'LEDGER'].toLowerCase() };
      const report = await approval.request('POST', '/v1/approvals/report', { domain, input: {} });
      const now = clock();
      if (!Number.isSafeInteger(report?.expiresAtMs) || report.expiresAtMs <= now ||
          report.expiresAtMs > now + 30000 || APPROVALS.some(key => report.checks?.[key] !== true)) {
        throw new Error('Score signing approvals unavailable');
      }
      const result = await eligibility.request('POST', '/v1/eligibility/attest', {
        domain, input: { role, sessionId, digest },
      });
      if (result?.allowed !== true) throw new Error('Score eligibility unavailable');
      await checkCanonical();
      if (clock() >= report.expiresAtMs) throw new Error('Score signing approvals expired');
    } });
  if (service.status !== 'ready') throw new Error('Role settings incomplete');
  const c = service.config;
  const credentials = [config.approvals.secret, config.eligibility.secret, c.runtime.secret, c.signer.secret,
    c.replayVerifier?.secret, ...Object.values(c.witness?.peers ?? {})].filter(Boolean).map(secret => secret.toLowerCase());
  if (new Set(credentials).size !== credentials.length) {
    service.close();
    throw new Error('Role KMS and evidence channels require distinct peer credentials');
  }
  let queue;
  try {
    queue = new DatabaseSync(join(service.config.dataDir, role + '-queue.sqlite'));
    queue.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL, run TEXT NOT NULL);
      INSERT OR IGNORE INTO cursor VALUES (1,0,'');
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, deadline INTEGER NOT NULL, retry INTEGER NOT NULL);`);
  } catch (error) { queue?.close(); service.close(); throw error; }
  const kms = createPeerClient({ ...service.config.signer, selfId: service.config.selfId, fetchImpl, clock });
  let pending, closed = false, healthPending, healthUntil = 0, healthy = false;
  async function health() {
    if (closed) return false;
    if (clock() < healthUntil) return healthy;
    healthPending ??= (async () => {
      try {
        const report = await kms.request('GET', '/v1/health');
        const { n } = queue.prepare('SELECT COUNT(*) AS n FROM runs').get();
        healthy = report?.ok === true && report.signer?.toLowerCase() === service.service.address && n < capacity;
      } catch { healthy = false; }
      finally { healthUntil = clock() + 1000; healthPending = null; }
      return healthy;
    })();
    return healthPending;
  }
  async function step() {
    const now = clock();
    queue.prepare('DELETE FROM runs WHERE deadline<=?').run(now);
    const { n } = queue.prepare('SELECT COUNT(*) AS n FROM runs').get();
    if (n < capacity) {
      const { at, run: id } = queue.prepare('SELECT at,run FROM cursor WHERE id=1').get();
      const limit = Math.min(10, capacity - n);
      const rows = await service.runtime.index({ after: { at, id }, limit });
      if (!Array.isArray(rows) || rows.length > limit) throw new Error('Invalid terminal page');
      queue.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows) {
          const deadline = epochWindow(Number(row.epoch)).end * 1000;
          if (deadline > now) queue.prepare('INSERT OR IGNORE INTO runs VALUES (?,?,?)').run(row.id, deadline, now);
          queue.prepare('UPDATE cursor SET at=?,run=? WHERE id=1').run(row.terminal_at, row.id);
        }
        queue.exec('COMMIT');
      } catch (error) { queue.exec('ROLLBACK'); throw error; }
    }
    const statuses = [];
    for (const { id, deadline } of queue.prepare('SELECT id,deadline FROM runs WHERE retry<=? ORDER BY retry,id LIMIT 5').all(now)) {
      if (clock() >= deadline) continue;
      try {
        const result = await service.service.attest(id);
        statuses.push(result.status);
        if (['verified', 'rejected'].includes(result.status)) {
          queue.prepare('DELETE FROM runs WHERE id=?').run(id);
          continue;
        }
      } catch {
        statuses.push('unavailable');
      }
      queue.prepare('UPDATE runs SET retry=? WHERE id=?').run(clock() + 5000, id);
    }
    return statuses;
  }
  return {
    address: service.service.address, bind: service.config.bind,
    async handle(request) {
      if (request.method === 'GET' && request.path === '/v1/health') {
        const ok = await health();
        return { status: ok ? 200 : 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          body: JSON.stringify({ ok, role, signer: service.service.address }) };
      }
      return service.handle(request);
    },
    pollMs: service.config.pollMs,
    step() {
      if (closed) throw new Error('Role closed');
      pending ??= step().finally(() => { pending = null; });
      return pending;
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([pending, healthPending]);
      queue.close();
      service.close();
    },
  };
}
