// Private material of the game server: its four signing keys and the setup-page login.
// Everything here lives under secrets/ (git-ignored, never inside the site) and is never logged.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { keyFromHex } from './keys.mjs';

const ROLES = ['admission', 'score', 'replay', 'relay'];
const writePrivate = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode: 0o600 }); };

/**
 * The server's keys. Environment variables win; otherwise the keys file is used and created on first start.
 * A created file is the only copy: it must be backed up before the signer roles are set on-chain.
 */
export function loadKeys({ file, env = process.env, create = true }) {
  const fromEnv = { admission: env.PEPERUN_ADMISSION_KEY, score: env.PEPERUN_SCORE_KEY, replay: env.PEPERUN_REPLAY_KEY, relay: env.PEPERUN_RELAY_KEY };
  if (fromEnv.admission || fromEnv.score || fromEnv.replay) {
    for (const r of ['admission', 'score', 'replay']) if (!fromEnv[r]) throw new Error(`PEPERUN_${r.toUpperCase()}_KEY is missing`);
    return { keys: Object.fromEntries(ROLES.map((r) => [r, fromEnv[r] ? keyFromHex(fromEnv[r]) : null])), source: 'environment', created: false };
  }
  let created = false;
  if (!existsSync(file)) {
    if (!create) throw new Error('No server keys found');
    writePrivate(file, JSON.stringify(Object.fromEntries(ROLES.map((r) => [r, '0x' + randomBytes(32).toString('hex')])), null, 2) + '\n');
    created = true;
  }
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  return { keys: Object.fromEntries(ROLES.map((r) => [r, keyFromHex(raw[r])])), source: file, created };
}

// ------------------------------------------------------------------ setup-page login
const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const derive = (password, salt) => scryptSync(String(password).normalize('NFKC'), salt, 64, SCRYPT);

/** Store the login as a salted scrypt hash. The password itself is never written anywhere. */
export function saveAdmin(file, { name, password }) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]{3,32}$/.test(name)) throw new Error('Admin name: 3 to 32 letters, digits, dots, dashes or underscores');
  if (typeof password !== 'string' || password.length < 10) throw new Error('Admin password: at least 10 characters');
  const salt = randomBytes(16);
  writePrivate(file, JSON.stringify({ version: 1, name, salt: salt.toString('hex'), hash: derive(password, salt).toString('hex') }) + '\n');
}
export function loadAdmin(file) {
  if (!existsSync(file)) return null;
  const a = JSON.parse(readFileSync(file, 'utf8'));
  if (a.version !== 1 || typeof a.name !== 'string' || !/^[0-9a-f]{32}$/.test(a.salt) || !/^[0-9a-f]{128}$/.test(a.hash)) throw new Error('Unreadable admin login file');
  return a;
}
/** Constant-time check of both fields; the work is the same whether the name or the password is wrong. */
export function checkAdmin(admin, name, password) {
  if (!admin || typeof name !== 'string' || typeof password !== 'string' || password.length > 256 || name.length > 64) return false;
  const digest = (s) => createHash('sha256').update(s).digest();
  const nameOk = timingSafeEqual(digest(name), digest(admin.name));
  const passOk = timingSafeEqual(derive(password, Buffer.from(admin.salt, 'hex')), Buffer.from(admin.hash, 'hex'));
  return nameOk && passOk;
}
