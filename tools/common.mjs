import { spawn } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const posix = (path) => path.split(sep).join('/');
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// Return sorted repository-relative paths. Never follow directory or file symlinks.
export async function filesIn(directory = '.', { exclude = () => false, rejectLinks = false } = {}) {
  const files = [];
  async function visit(path) {
    const rel = posix(relative(ROOT, path));
    if (exclude(rel)) return;
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      if (rejectLinks) throw new Error(`Symbolic links are not supported in site inputs: ${rel}`);
      return;
    }
    if (info.isDirectory()) {
      for (const entry of await readdir(path)) {
        if (entry === '.git' || entry === 'node_modules') continue;
        const child = join(path, entry);
        if (posix(relative(ROOT, child)) === 'test/scratch') continue;
        await visit(child);
      }
    } else if (info.isFile()) files.push(rel);
  }
  await visit(join(ROOT, directory));
  return files.sort(compare);
}

// No shell interpolation; failures and signals always become nonzero results.
export function run(command, args = []) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: 'inherit' });
    child.once('error', (error) => resolve({ code: 1, detail: error.message }));
    child.once('close', (code, signal) => resolve({
      code: code === 0 ? 0 : code || 1,
      detail: signal ? `terminated by ${signal}` : `exit ${code ?? 1}`,
    }));
  });
}

export async function runTests(directory = '.') {
  const files = (await filesIn(directory)).filter((path) => path.endsWith('.test.mjs'));
  if (!files.length) throw new Error(`No *.test.mjs files found in ${directory}`);
  console.log(`Running ${files.length} test files with node --test`);
  return run(process.execPath, ['--test', ...files.map((file) => `./${file}`)]);
}

export function cli(main) {
  main().catch((error) => { console.error(error.stack ?? error); process.exitCode = 1; });
}
