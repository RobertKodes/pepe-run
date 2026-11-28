// Compatibility for the imported SFX check.js, which uses CommonJS in a module package.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { compileFunction } from 'node:vm';
import { cli, ROOT } from './common.mjs';

cli(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node tools/run-commonjs.mjs <script>');
  const filename = resolve(ROOT, file);
  const source = (await readFile(filename, 'utf8')).replace(/^#![^\n]*/, '');
  const require = createRequire(filename);
  const module = { exports: {}, filename, require };
  compileFunction(source, ['exports', 'require', 'module', '__filename', '__dirname'], { filename })
    .call(module.exports, module.exports, require, module, filename, dirname(filename));
});
