#!/usr/bin/env node
// Read-only mainnet plan. The IdentityMD network deployer creates the contracts.
import { readFileSync } from 'node:fs';
import { rel } from './lib.mjs';

if (process.argv.length !== 3 || process.argv[2] !== 'plan') {
  console.error('Usage: node script/deploy.mjs plan');
  process.exitCode = 1;
} else {
  const manifest = JSON.parse(readFileSync(rel('deployments/manifest.json'), 'utf8'));
  const { chainId, deploymentAuthority, deployOrder, contracts } = manifest;
  console.log(JSON.stringify({
    chainId,
    deploymentAuthority,
    deployments: deployOrder.map((contract) => ({
      contract,
      constructorArguments: contracts[contract].constructorArguments,
    })),
  }, null, 2));
}
