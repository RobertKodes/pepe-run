#!/usr/bin/env node
// Minimal solc CLI shim over the official soljson (WebAssembly) build, for hosts with no native
// solc 0.8.26 (for example linux-aarch64). It supports only what forge needs: --version and
// --standard-json (all sources inline). Set SOLJSON to soljson-v0.8.26+commit.8a97fa7a.js,
// sha256 db85e5396f523cc1a53c4c4d742e204f6dcba1a05842623d73be946809e11cd6, from
// https://binaries.soliditylang.org/wasm/. The shim refuses any other file.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const PINNED = 'db85e5396f523cc1a53c4c4d742e204f6dcba1a05842623d73be946809e11cd6';
const path = process.env.SOLJSON;
if (!path) { process.stderr.write('SOLJSON is not set\n'); process.exit(2); }
const source = readFileSync(path);
const digest = createHash('sha256').update(source).digest('hex');
if (digest !== PINNED) { process.stderr.write(`SOLJSON sha256 ${digest} is not the pinned 0.8.26 build\n`); process.exit(2); }
// Evaluate as CommonJS regardless of any enclosing package.json "type".
const mod = { exports: {} };
new Function('module', 'exports', 'require', '__dirname', '__filename', source.toString('utf8'))(
  mod, mod.exports, createRequire(path), dirname(path), path);
const soljson = mod.exports;
const version = soljson.cwrap('solidity_version', 'string', [])();
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write(`solc, the solidity compiler commandline interface\nVersion: ${version}.Linux.g++\n`);
  process.exit(0);
}
if (!args.includes('--standard-json')) { process.stderr.write('only --standard-json and --version are supported\n'); process.exit(2); }
const input = readFileSync(0, 'utf8');
const compile = soljson.cwrap('solidity_compile', 'string', ['string', 'number', 'number']);
process.stdout.write(compile(input, 0, 0));
