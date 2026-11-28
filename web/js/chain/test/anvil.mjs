// node web/js/chain/test/anvil.mjs — LOCAL-CHAIN evidence (not fork, not live) for the browser contract adapter.
// Starts anvil with chain id 1, deploys the exact compiled RunVerifier/RunArcade creation bytecode from
// deployments/compiled/, places test/integration/fixture-imd.json runtime at the pinned IMD address, and runs
// verifyDeployment / readPurchaseState / contractReads against real EVM code and storage:
// real immutable offsets, unconfigured -> configureRoles -> paused states, a block-pinned historical read,
// the superseded runtime and a wrong RunArcade/RunVerifier pair.
// Only shim: the fixture token has no symbol()/name(), so those two eth_calls to IMD are answered with "IMD".
// Requires `anvil` on PATH. Not part of check.mjs (which must run without external binaries).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as C from '../index.mjs';
import { encodeCall, encodeArgs, selector } from '../abi.mjs';

const root = new URL('../../../../', import.meta.url);
const json = p => JSON.parse(readFileSync(new URL(p, root), 'utf8'));
const A = json('deployments/compiled/RunArcade.json'), V = json('deployments/compiled/RunVerifier.json');
const IMD_CODE = json('test/integration/fixture-imd.json').runtimeBytecode;
const OLD = JSON.parse(readFileSync(new URL('./old-runarcade-runtime.json', import.meta.url), 'utf8')).runtimeBytecode;
const port = 20000 + Math.floor(Math.random() * 20000);
const anvil = spawn('anvil', ['--chain-id', '1', '--port', String(port), '--silent', '--accounts', '6'], { stdio: 'ignore' });
let id = 0;
const raw = async (method, params = []) => {
  const r = await fetch(`http://127.0.0.1:${port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  const b = await r.json(); if (b.error) throw Object.assign(new Error(b.error.message), { code: b.error.code, data: b.error.data }); return b.result;
};
const str = s => '0x' + encodeArgs(['uint256', 'uint256'], [32n, BigInt(s.length)]).slice(2) + Buffer.from(s).toString('hex').padEnd(64, '0');
const SHIM = new Set([selector('symbol()'), selector('name()')]);
const request = async (method, params) => {
  if (method === 'eth_call' && params[0].to.toLowerCase() === C.MAINNET_IMD.toLowerCase() && SHIM.has(params[0].data.slice(0, 10))) return str('IMD');
  return raw(method, params);
};
let passed = 0, failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, e?.stack ?? e); } };
const assert = (c, m) => { if (!c) throw new Error(m ?? 'assertion failed'); };
const codes = d => d.purchase.reasons.map(r => r.code).join();

try {
  for (let i = 0; ; i++) { try { await raw('eth_chainId'); break; } catch { if (i > 100) throw new Error('anvil did not start'); await new Promise(r => setTimeout(r, 100)); } }
  const [owner, adm, score, replay, , user] = await raw('eth_accounts');
  const send = async (from, to, data) => {
    const h = await raw('eth_sendTransaction', [{ from, ...(to ? { to } : {}), data, gas: '0x1c9c380' }]);
    let r = null; for (let i = 0; !r && i < 200; i++) { r = await raw('eth_getTransactionReceipt', [h]); if (!r) await new Promise(res => setTimeout(res, 25)); }
    if (r.status !== '0x1') throw new Error('tx reverted ' + data.slice(0, 10)); return r;
  };
  await raw('anvil_setCode', [C.MAINNET_IMD, IMD_CODE]);
  const verifier = (await send(owner, null, V.creationBytecode)).contractAddress;
  const verifier2 = (await send(owner, null, V.creationBytecode)).contractAddress;
  const args = encodeArgs(['address', 'address', 'address'], [verifier, owner, C.MAINNET_IMD]).slice(2);
  const arcade = (await send(owner, null, A.creationBytecode + args)).contractAddress;
  const reader = C.createReader(request);
  const cfg = (roles = { admissionAuthority: null, scoreAuthority: null, replayVerifier: null }, v = verifier) =>
    ({ schema: 'peperun.deployment-config/1', chainId: 1, token: { address: C.MAINNET_IMD }, roles, deployed: { RunArcade: arcade, RunVerifier: v } });
  const roles = { admissionAuthority: adm, scoreAuthority: score, replayVerifier: replay };
  console.log(JSON.stringify({ evidence: 'local-chain (anvil, chain id 1)', anvilPort: port, verifier, arcade, runtimeBytes: (await raw('eth_getCode', [arcade, 'latest']).then(c => (c.length - 2) / 2)) }));

  let before;
  await t('real deployed RunArcade matches pins: immutables at compiler offsets equal getters; unconfigured roles close purchases only', async () => {
    const d = await C.verifyDeployment(reader, cfg());
    assert(d.owner === owner.toLowerCase() && d.verifier === verifier.toLowerCase() && d.unit === 10n ** 18n && d.prices[3] === 10n * d.unit);
    assert(d.roles === null && codes(d) === 'ROLES_NOT_CONFIGURED', codes(d));
    before = d.block;
    const inv = await C.contractReads(reader, d).inventory(user, 'latest');
    assert(inv.skins.join() === '0' && inv.royalActive === false);
  });
  await t('configureRoles (owner, one-time) opens contract-side readiness; published roles must match storage', async () => {
    await send(owner, arcade, encodeCall('configureRoles(address,address,address)', ['address', 'address', 'address'], [adm, score, replay]));
    const d = await C.verifyDeployment(reader, cfg(roles));
    assert(d.purchase.ready === true && d.roles.admissionAuthority === adm.toLowerCase(), codes(d));
    assert(codes(await C.verifyDeployment(reader, cfg())) === 'ROLES_NOT_PUBLISHED');
    assert(codes(await C.verifyDeployment(reader, cfg({ ...roles, admissionAuthority: user }))) === 'ROLE_MISMATCH');
  });
  await t('reads are pinned to one block: verifying at the pre-configuration block still sees unconfigured storage', async () => {
    const d = await C.verifyDeployment(reader, cfg(roles), { block: before.number });
    assert(d.block.hash === before.hash && codes(d) === 'ROLES_NOT_CONFIGURED', codes(d));
  });
  await t('setPurchasesPaused(true): purchases closed, assertPurchaseReady throws, reads unaffected', async () => {
    await send(owner, arcade, encodeCall('setPurchasesPaused(bool)', ['bool'], [true]));
    const d = await C.verifyDeployment(reader, cfg(roles));
    assert(codes(d) === 'PURCHASES_PAUSED' && d.roles !== null);
    let code; try { await C.assertPurchaseReady(reader, d); } catch (e) { code = e.code; } assert(code === 'PURCHASES_PAUSED', code);
    assert((await C.contractReads(reader, d).currentEpoch('latest')) >= d.genesisEpoch);
    await send(owner, arcade, encodeCall('setPurchasesPaused(bool)', ['bool'], [false]));
    assert((await C.assertPurchaseReady(reader, d)).ready === true);
  });
  await t('wrong pair: a second genuine RunVerifier that is not RunArcade.VERIFIER is refused', async () => {
    let code; try { await C.verifyDeployment(reader, cfg(roles, verifier2)); } catch (e) { code = e.code; } assert(code === 'VERIFIER_MISMATCH', code);
  });
  await t('old runtime: the superseded RunArcade build at the arcade address is refused', async () => {
    await raw('anvil_setCode', [arcade, OLD]);
    let code; try { await C.verifyDeployment(reader, cfg(roles)); } catch (e) { code = e.code; } assert(code === 'CODE_MISMATCH', code);
  });
} finally { anvil.kill(); }
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
