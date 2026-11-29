// E5 service review: wiring, independence, censorship, provider and production-evidence regression tests.
// FIXTURE / static evidence only. No network: the two "providers" are an in-process fetch stub.
// SR-* tests pass while the finding reproduces; CTRL-* tests pass while the defence holds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { keccak256 } from '../../backend/protocol/index.mjs';
import { validatePaid } from '../../services/main/config.mjs';
import { SINK, DEV } from '../../services/indexer/abi.mjs';
import { MAINNET_IMD } from '../../web/js/chain/contract.mjs';
import { SettlementChain } from '../../services/settlement/chain.mjs';
import { ROOT, callers, read, productionFiles } from './lib.mjs';

const has = (path, excerpt) => assert.ok(read(path).includes(excerpt), `${path} contains ${JSON.stringify(excerpt)}`);
const addr = label => '0x' + keccak256(Buffer.from(label)).slice(-40);
const hex32 = label => '0x' + keccak256(Buffer.from(label)).slice(2).padStart(64, '0').slice(-64);

test('SR-10: the portable input journal has no production writer or reader of chain logs (ingestion unwired)', () => {
  const files = productionFiles();
  for (const name of ['appendWindow', 'recoverFromLogs', 'verifyExport']) assert.deepEqual(callers(name, files), [], name + ' has production callers');
  has('services/main/application.mjs', 'The relay drives begin/appendWindow/seal from journal logs');   // documented, not implemented
  has('script/build.mjs', "export const EXPERIMENTAL = Object.freeze(['src/replay/LiveInputs.sol'");
});

test('SR-11: no production path publishes the seed opening, so third parties cannot replay a production run', () => {
  assert.deepEqual(callers('releaseOpening'), []);
  has('services/verifier/check.mjs', "'seedSecret', 'rngState']) assert.ok(!pub.includes(s))");
});

test('SR-12: independence is only distinct addresses: one origin may host every private peer and both signing KMS', () => {
  const one = 'https://single-operator.example.test';
  const peer = (path, i) => ({ baseUrl: one + path, selfId: 'main', peerId: 'p' + i, secret: hex32('secret-' + i) });
  const config = {
    dataDir: join(ROOT, 'test', 'scratch', 'review-e5-services-data'),
    deployment: { schema: 'peperun.deployment-config/1', chainId: 1, token: { address: MAINNET_IMD },
      deployed: { RunArcade: addr('arcade'), RunVerifier: addr('verifier') },
      roles: { admissionAuthority: addr('admission'), scoreAuthority: addr('score'), replayVerifier: addr('replay') } },
    relaySigner: { address: addr('relay'), keyId: 'relay', peer: peer('/kms', 1) },
    admissionSigner: { keyId: 'admission', peer: peer('/kms', 2) },
    authorities: { replay: 'https://replay.example.test', score: 'https://score.example.test' },
    witness: { ...peer('', 3), baseUrl: 'https://replay.example.test/w' },
    witnessRecord: { ...peer('', 4), baseUrl: 'https://replay.example.test/r' },
    approvals: peer('/approvals', 5), eligibility: peer('/eligibility', 6), custody: peer('/custody', 7), supervisor: peer('/supervisor', 8),
    runtimePeers: { selfId: 'main', peers: { 'peer-a': { secret: hex32('rt-a') }, 'peer-b': { secret: hex32('rt-b') } } },
  };
  assert.ok(![SINK, DEV].includes(config.relaySigner.address));
  const out = validatePaid(config, join(ROOT, 'web'));
  assert.equal(new URL(config.admissionSigner.peer.baseUrl).origin, new URL(config.relaySigner.peer.baseUrl).origin);
  assert.ok(out.deployment.roles, 'accepted: admission and relay keys behind one KMS origin, approvals/eligibility/custody on the same host');
  // The score authority signs only after the replay verifier says "verified" and both obey the operator gate.
  has('services/verifier/service.mjs', "if (this.#role === 'score-authority') await this.#peerCheck(v);");
  has('services/main/role.mjs', "const report = await approval.request('POST', '/v1/approvals/report'");
});

test('SR-13: score censorship: operator gates sit before both signatures and the relay; delay past close is final', () => {
  has('services/main/role.mjs', "if (result?.allowed !== true) throw new Error('Score eligibility unavailable');");
  has('services/main/operator.mjs', "allowScore: input => allowed(eligibility, 'score', input),");
  has('services/main/operator.mjs', "allowBroadcast: input => allowed(approval, 'relay', input),");
  has('src/RunArcade.sol', 'if (block.timestamp >= epochEnd(e.epoch)) revert ScoreAfterClose();');
  // Positive: anyone may relay a doubly signed score and settle; obtaining the signatures is the gated part.
  has('services/verifier/service.mjs', 'publicEvidence(sessionId) {');
});

test('SR-14: bots: rate-limit identity is the socket address and the assembled server never overrides it', () => {
  has('services/api/server.mjs', 'clientIdentity = req => req.socket.remoteAddress');
  has('services/main/server.mjs', 'const transport = createApiServer({ api: application.api });');
  const all = productionFiles().map(read).join('\n');
  assert.ok(!/captcha|turnstile|proof[-_ ]?of[-_ ]?human/i.test(all), 'no human-verification integration in production code');
});

function twoProviders(answers) {
  const seen = { a: [], b: [] };
  const fetchImpl = async (url, init) => {
    const who = new URL(url).hostname.startsWith('rpc-a') ? 'a' : 'b';
    const body = JSON.parse(init.body);
    seen[who].push(body.method);
    const result = answers[who](body.method, body.params);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const chain = new SettlementChain({ chainId: 1, arcade: addr('arcade'), verifier: addr('verifier'), arcadeCodeHash: hex32('ac'),
    verifierCodeHash: hex32('vc'), rpc: [{ name: 'a', url: 'https://rpc-a.example.test' }, { name: 'b', url: 'https://rpc-b.example.test' }], fetchImpl });
  return { chain, seen };
}
const head = { number: 100, hash: hex32('head') };

test('CTRL-02: settlement nonce and simulation disagreement between the two providers fail closed', async () => {
  const { chain } = twoProviders({
    a: m => m === 'eth_getTransactionCount' ? '0x5' : '0x' + '00'.repeat(32),
    b: m => m === 'eth_getTransactionCount' ? '0x6' : '0x' + '00'.repeat(31) + '01',
  });
  await assert.rejects(chain.nonce(addr('keeper'), head), { code: 'NONCE_DISAGREEMENT' });
  await assert.rejects(chain.simulate('0x12345678', addr('keeper'), head), { code: 'SIMULATION_DISAGREEMENT' });
});

test('SR-15: settlement pricing and balance come from provider A alone; one provider can also halt the keeper', async () => {
  const a = m => ({ eth_estimateGas: '0x5208', eth_getBlockByHash: { baseFeePerGas: '0x1' }, eth_maxPriorityFeePerGas: '0x1',
    eth_getBalance: '0xde0b6b3a7640000', eth_getTransactionCount: '0x5' })[m];
  const b = m => ({ eth_estimateGas: '0xffffff', eth_getBlockByHash: { baseFeePerGas: '0xffffffff' }, eth_maxPriorityFeePerGas: '0xffff',
    eth_getBalance: '0x0', eth_getTransactionCount: '0x9' })[m];
  const { chain, seen } = twoProviders({ a, b });
  const priced = await chain.pricing(addr('keeper'), addr('arcade'), '0x', head, null, { gas: 10n ** 7n, fee: 10n ** 12n });
  assert.ok(priced.gas > 0n);
  assert.equal(seen.b.length, 0, 'provider B (balance 0, 4 GWei base fee) was never consulted');
  assert.equal(await chain.hasUnknownPending(addr('keeper'), 5n), true, 'B alone reports a pending nonce and blocks sending');
  // The shipped settlement tests never exercise the disagreement codes (both "providers" share one fetch).
  const shipped = ['services/settlement/check.mjs', 'services/settlement/test/keeper.test.mjs'].map(read).join('\n');
  assert.ok(!/NONCE_DISAGREEMENT|SIMULATION_DISAGREEMENT/.test(shipped));
});

test('CTRL-03: purchases pause and unset roles gate purchase() only; settle() and claim() stay permissionless', () => {
  const src = read('src/RunArcade.sol');
  const body = sig => { const i = src.indexOf(sig); assert.ok(i > 0, sig); const j = src.indexOf('\n    function ', i + 10); return src.slice(i, j); };
  for (const sig of ['function settle() external', 'function claim(address winner) external']) {
    const b = body(sig);
    assert.ok(!/purchasesPaused|rolesConfigured|onlyOwner/.test(b), sig + ' is not gated');
  }
  const p = body('function purchase(');
  assert.ok(p.includes('if (purchasesPaused) revert PurchasesPaused();') && p.includes('if (!rolesConfigured) revert RolesNotConfigured();'));
});

test('SR-16: the standalone keeper is not attached to the indexer recovery sinks; a finalized reorg halts it for an operator', () => {
  assert.deepEqual(callers('attachRecoverySinks').filter(c => !c.startsWith('services/indexer/index.mjs')), ['services/main/canonical.mjs:25']);
  has('services/main/application.mjs', 'settleWeeks: false');
  assert.ok(!read('services/settlement/keeper.mjs').includes('attachRecoverySinks'));
});

test('SR-17: seed custody hands the raw AES key to the main process (no HSM-bound decryption)', () => {
  has('services/main/operator.mjs', "const bytes = Buffer.from(response.key, 'hex');");
});

test('SR-18: no production deployment, role, RPC, or rehearsal evidence exists in the repository', () => {
  const d = JSON.parse(read('deployments/chain-1.json'));
  assert.equal(d.rpcEndpoint, null); assert.equal(d.owner, null); assert.equal(d.broadcastByDefault, false);
  assert.ok(Object.values(d.deployed).every(v => v === null) && Object.values(d.roles).every(v => v === null));
  assert.equal(JSON.parse(read('deployments/evidence/sepolia-rehearsal.json')).status, 'not-run');
});

test('SR-19: record conflict: the durable-assembly report still lists DA-06 as a failing assembly test', () => {
  const r = JSON.parse(read('docs/operations/service-restore/results.json'));
  const c = r.checks.find(x => x.command === 'node --test services/main/test/assembly.test.mjs');
  assert.equal(c.exitCode, 1); assert.equal(c.finding.id, 'DA-06');
});
