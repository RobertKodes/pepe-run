import test from 'node:test';
import assert from 'node:assert/strict';
import { localChain } from '../../test/integration/local-chain.mjs';
import { parseDeploymentConfig } from '../../web/js/chain/contract.mjs';
import { deploy, descriptor } from '../deploy.mjs';
import { createChain } from '../chain.mjs';
import { createStore } from '../store.mjs';
import { createArcade } from '../arcade.mjs';
import { newKey } from './harness.mjs';

test('the deploy tool creates both contracts, sets the roles once and yields a descriptor the site accepts', async () => {
  const evm = await localChain(1_800_000_000);
  const deployer = newKey();
  const keys = { admission: newKey(), score: newKey(), replay: newKey() };
  await evm.fund(deployer);
  const roles = { admissionAuthority: keys.admission.address, scoreAuthority: keys.score.address, replayVerifier: keys.replay.address };
  const result = await deploy({ rpc: evm.rpc, deployer, roles, pollMs: 1 });
  const parsed = parseDeploymentConfig(descriptor(result));
  assert.equal(parsed.arcade, result.arcade);
  assert.deepEqual(parsed.roles, roles);

  // The game server accepts the deployment with the matching keys and refuses it with any other key.
  const chain = createChain({ rpc: evm.rpc, arcade: result.arcade });
  const info = await createArcade({ chain, store: createStore(null), keys }).init();
  assert.deepEqual(info.roles, roles);
  await assert.rejects(createArcade({ chain, store: createStore(null), keys: { ...keys, score: newKey() } }).init(), /scoreAuthority/);
  assert.equal(await chain.address('owner()'), deployer.address);
  assert.equal(await chain.bool('rolesConfigured()'), true);
});
