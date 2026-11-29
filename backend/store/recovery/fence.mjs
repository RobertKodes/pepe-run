// Writer fencing for one service data directory (services/main/application.mjs `dataDir`).
// A directory has exactly one writer generation. Fencing bumps the generation, marks the directory
// read-only for the service account and makes every stale token fail `assertWriter`. A restored
// directory starts at a generation strictly above the fenced source, so a stale writer token can
// never be accepted by either copy. This is the local, file-level half of fencing: production must also
// stop the old process and detach its volume (see docs/operations/service-restore/README.md).
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const WRITER_FILE = 'writer.json';
const LOCK_FILE = 'writer.lock';
export class RecoveryError extends Error {
  constructor(code, message = code) { super(message); this.name = 'RecoveryError'; this.code = code; }
}
export const fail = code => { throw new RecoveryError(code); };
const holderOk = h => typeof h === 'string' && /^[a-z0-9][a-z0-9.:-]{0,95}$/.test(h);

export function fsyncPath(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function writeDurable(path, text) {
  const tmp = path + '.tmp-' + process.pid;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  fsyncPath(join(path, '..'));
}

export function readWriter(dir) {
  const path = join(dir, WRITER_FILE);
  if (!existsSync(path)) return { generation: 0, state: 'unclaimed', holder: null };
  let record;
  try { record = JSON.parse(readFileSync(path, 'utf8')); } catch { fail('CORRUPT_WRITER_RECORD'); }
  if (!Number.isSafeInteger(record?.generation) || record.generation < 0 ||
      !['active', 'fenced', 'restored', 'released'].includes(record.state)) fail('CORRUPT_WRITER_RECORD');
  return record;
}

function locked(dir, fn) {
  const lock = join(dir, LOCK_FILE);
  let fd;
  try { fd = openSync(lock, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') fail('WRITER_LOCKED'); throw e; }
  try { return fn(); } finally { closeSync(fd); rmSync(lock, { force: true }); }
}

/** Claims the writer role. A fenced directory can never be claimed again; an active one only by its holder. */
export function claimWriter(dir, holder, { clock = Date.now } = {}) {
  if (!holderOk(holder)) fail('INVALID_HOLDER');
  return locked(dir, () => {
    const current = readWriter(dir);
    if (current.state === 'fenced') fail('FENCED');
    if (current.state === 'active' && current.holder !== holder) fail('WRITER_ACTIVE');
    const generation = current.state === 'active' ? current.generation : current.generation + 1;
    const record = { ...current, generation, holder, state: 'active', claimedAt: clock() };
    writeDurable(join(dir, WRITER_FILE), JSON.stringify(record, null, 2) + '\n');
    return Object.freeze({ dir, generation, holder });
  });
}

/** Every write loop of a recovered composition calls this; a stale or fenced token throws FENCED. */
export function assertWriter(token) {
  const current = readWriter(token.dir);
  if (current.state !== 'active' || current.generation !== token.generation || current.holder !== token.holder) fail('FENCED');
  return true;
}

/** Release only after every connection has closed. Never revive or alter a fenced/replaced writer. */
export function releaseWriter(token) {
  return locked(token.dir, () => {
    const current = readWriter(token.dir);
    if (current.state !== 'active' || current.generation !== token.generation || current.holder !== token.holder) return false;
    writeDurable(join(token.dir, WRITER_FILE), JSON.stringify({ ...current, state: 'released', holder: null }, null, 2) + '\n');
    return true;
  });
}

/** Fences the directory: bumps the generation, records why, and removes write permission from its databases. */
export function fenceWriter(dir, { reason, by, clock = Date.now } = {}) {
  if (typeof reason !== 'string' || !reason || !holderOk(by)) fail('INVALID_FENCE');
  return locked(dir, () => {
    const current = readWriter(dir);
    if (current.state === 'fenced') return current;
    const record = { generation: current.generation + 1, holder: null, state: 'fenced', fencedAt: clock(), fencedBy: by,
      reason, previous: { generation: current.generation, holder: current.holder } };
    writeDurable(join(dir, WRITER_FILE), JSON.stringify(record, null, 2) + '\n');
    for (const name of presentDatabases(dir)) {
      for (const suffix of ['', '-wal', '-shm']) {
        const file = join(dir, name + '.sqlite' + suffix);
        if (existsSync(file)) chmodSync(file, 0o400);
      }
    }
    return record;
  });
}

/** Required persistent SQLite files opened by services/main/application.mjs. Signer journals are independent. */
export const DATABASE_FILES = Object.freeze(['store', 'admission', 'runtime', 'indexer', 'projections', 'settlement']);

/** SQLite files the assembly opens only when configured (createPortableEvidence: config.portableEvidence.journal). */
export const OPTIONAL_DATABASE_FILES = Object.freeze(['portable-inputs']);
/** Every database the assembly actually opened in `dir`: the six required ones plus each optional one present. */
export function presentDatabases(dir) {
  return Object.freeze([...DATABASE_FILES, ...OPTIONAL_DATABASE_FILES.filter(n => existsSync(join(dir, n + '.sqlite')))]);
}
/**
 * Synchronous writer gate for an open composition. With no token (non-recovered start) it always passes.
 * With a token it re-reads writer.json at every call, so a fence taken while handles stay open refuses the very
 * next write/sign/broadcast boundary, including callbacks already pending, without waiting for a polling timer.
 */
export function createWriterGate(token) {
  if (!token) return Object.freeze({ check: () => true, assert: () => true, token: null });
  token = Object.freeze({ ...token });
  const check = () => { try { return assertWriter(token); } catch { return false; } };
  return Object.freeze({ token, check, assert: () => assertWriter(token) });
}
