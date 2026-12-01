#!/usr/bin/env node
// Generate the server's signing keys into a private env file. Prints addresses only, never a private key.
//   node server/keygen.mjs [file]      default: ./secrets/peperun.env (git-ignored)
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { keyFromHex } from './keys.mjs';

const file = resolve(process.argv[2] ?? 'secrets/peperun.env');
if (existsSync(file)) {
  console.error(`Refusing to overwrite ${file}. The on-chain signer roles can be set only once, so losing these keys is permanent.`);
  process.exit(1);
}
const roles = ['ADMISSION', 'SCORE', 'REPLAY', 'RELAY'];
const keys = Object.fromEntries(roles.map((r) => [r, '0x' + randomBytes(32).toString('hex')]));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, [
  '# PEPE RUN server keys. Keep this file private and backed up offline. Never commit it.',
  ...roles.map((r) => `PEPERUN_${r}_KEY=${keys[r]}`),
  '# Fill these in for production:',
  'PEPERUN_RPC_URL=', 'PEPERUN_ARCADE=', 'PEPERUN_DEPLOYMENT_BLOCK=', '',
].join('\n'), { mode: 0o600 });
console.log('Wrote ' + file);
for (const r of roles) console.log(`${r.padEnd(10)} ${keyFromHex(keys[r]).address}`);
console.log('\nADMISSION, SCORE and REPLAY become the contract\'s signer roles (set once, forever).');
console.log('RELAY pays gas to record scores and settle weeks: send it a little ETH. It never holds IMD.');
