// Shared helpers for the E5 service-review regression tests. FIXTURE evidence only: local SQLite files in a
// repository-local scratch directory, no network, no keys, no machine configuration is read or reported.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const rel = p => relative(ROOT, p).split('\\').join('/');
export const read = p => readFileSync(join(ROOT, p), 'utf8');

/** Fresh scratch directory under test/scratch (never submitted); removed by the caller's after hook. */
export function scratch(label) {
  const base = join(ROOT, 'test', 'scratch');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'review-e5-services-' + label + '-'));
}
export const cleanup = dir => rmSync(dir, { recursive: true, force: true });

/** Creates a SQLite file with one table and `rows` rows, closed afterwards. */
export function makeDb(file, rows = 1) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, v TEXT)');
  const ins = db.prepare('INSERT INTO t(v) VALUES (?)');
  db.exec('BEGIN');
  for (let i = 0; i < rows; i++) ins.run('row-' + i);
  db.exec('COMMIT');
  db.close();
}
export function countRows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT count(*) AS n FROM t').get().n; } finally { db.close(); }
}

/** Every production .mjs file (not tests, not vendored code) under the given top-level directories. */
export function productionFiles(dirs = ['services', 'backend', 'web', 'tools', 'script', 'shared']) {
  const out = [];
  const walk = d => {
    let entries;
    try { entries = readdirSync(join(ROOT, d)); } catch { return; }
    for (const name of entries) {
      const p = d + '/' + name;
      if (/(^|\/)(test|tests|vendor|node_modules)$/.test(p)) continue;
      const s = statSync(join(ROOT, p));
      if (s.isDirectory()) walk(p);
      else if (/\.(mjs|js)$/.test(name)) out.push(p);
    }
  };
  for (const d of dirs) walk(d);
  return out.sort();
}

/** Call sites of `name(` in production code, excluding the defining line (`name(` after a method/function head). */
export function callers(name, files = productionFiles()) {
  const hits = [];
  const def = new RegExp(`^\\s*(export\\s+)?(async\\s+)?(function\\s+)?${name}\\s*\\(`);
  const call = new RegExp(`\\b${name}\\s*\\(`);
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      if (call.test(line) && !def.test(line) && !/^\s*(\/\/|\*)/.test(line)) hits.push(f + ':' + (i + 1));
    });
  }
  return hits;
}

/** Asserts that `excerpt` occurs on line `line` of `path` and returns that line. */
export function lineOf(path, line, excerpt) {
  const text = read(path).split('\n')[line - 1] ?? '';
  if (!text.includes(excerpt)) throw new Error(`${path}:${line} no longer contains ${JSON.stringify(excerpt)}`);
  return text;
}
