// EVM lane: the compiled RunArcade/RunVerifier bytecode (deployments/compiled) executed by EthereumJS (test/integration/local-chain.mjs)
// against the fixture IMD token placed at the mainnet IMD address. Not a mainnet fork: no live token, no live RPC.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { localChain } from '../../integration/local-chain.mjs';
import { testKey } from '../../../services/settlement/check-chain.mjs';
import { signTransaction, encodeScore, SETTLE } from '../../../services/settlement/codec.mjs';
import { purchaseCalldata } from '../../../web/js/chain/purchase.mjs';
import { encodeCall } from '../../../web/js/chain/abi.mjs';
import { newKey } from '../../../web/js/chain/test/fixture.mjs';
import { sign } from '../../../services/api/test/fixture.mjs';
import { MAINNET_IMD, DEV, SINK } from '../../../services/indexer/abi.mjs';
import { admissionDigest, scoreDigest, sessionIdOf, keccakText, epochOf, epochWindow } from '../../../backend/protocol/index.mjs';
import { RULES_HASH } from '../../../backend/protocol/rules.mjs';

const UNIT = 10n ** 18n, epoch = epochOf(1_795_900_000), week = epochWindow(epoch);
const abi = JSON.parse(readFileSync(new URL('../../../deployments/compiled/RunArcade.json', import.meta.url), 'utf8')).abi;

test('EVM: ABI surface, split, closed admission gate, collusion residual, cutoff, admin/winner manipulation', async () => {
  // Static ABI surface of the compiled artifact: only four state-changing entry points, none privileged.
  const mutating = abi.filter(e => e.type === 'function' && !['view', 'pure'].includes(e.stateMutability)).map(e => e.name).sort();
  assert.deepEqual(mutating, ['absorbDonations', 'purchase', 'settle', 'submitScore']);
  assert.ok(!abi.some(e => e.type === 'function' && e.stateMutability === 'payable'));

  const chain = await localChain(week.start + 3600);
  const mk = async () => { const k = await newKey(); return { ...k, signDigest: d => sign(d, k.priv) }; };
  const deployer = await mk(), alice = await mk(), bob = await mk(), mallory = await mk();
  const auth = testKey(), score = testKey(), replay = testKey(), rogue = testKey();
  for (const s of [deployer, alice, bob, mallory]) await chain.fund(s);
  const verifier = (await chain.deploy(deployer, 'RunVerifier')).contractAddress;
  const ledger = (await chain.deploy(deployer, 'RunArcade', [verifier, auth.address, score.address, replay.address, MAINNET_IMD])).contractAddress;
  for (const p of [alice, bob, mallory]) await chain.mint(deployer, p.address, 30n * UNIT);
  const send = async (signer, data, to = ledger) => {
    const nonce = BigInt(await chain.rpc('eth_getTransactionCount', [signer.address, 'latest']));
    const { raw } = await signTransaction({ chainId: 1, nonce, tip: 10n ** 9n, fee: 10n ** 10n, gas: 8_000_000n, to, data }, signer);
    return (await chain.rpc('eth_getTransactionReceipt', [await chain.rpc('eth_sendRawTransaction', [raw])])).status;
  };
  const bal = a => chain.tokenRead('balanceOf', ['address'], [a]);
  const supply0 = await chain.tokenRead('totalSupply');
  let nonce = 1;
  const quote = async (who, signer = auth, extra = {}) => {
    const admission = { wallet: who.address, action: 1, sku: 0, epoch, nonce: nonce++, expiry: week.start + 7200, rulesHash: RULES_HASH,
      termsHash: keccakText('terms'), policyHash: keccakText('policy'), seedCommitment: keccakText('seed' + nonce), ...extra };
    return { admission, signature: await signer.signDigest(admissionDigest({ chainId: 1, ledger }, admission)) };
  };
  // Closed gate at contract level: an admission not signed by ADMISSION_AUTHORITY is refused, even with tokens approved.
  await chain.approve(mallory, ledger, 30n * UNIT);
  assert.equal(await send(mallory, purchaseCalldata(await quote(mallory, rogue))), '0x0', 'self-signed admission rejected');
  // Honest purchases: 1 IMD each, 50/25/25.
  const qa = await quote(alice), qb = await quote(bob);
  await chain.approve(alice, ledger, 1n * UNIT); await chain.approve(bob, ledger, 1n * UNIT);
  const [sink0, dev0] = [await bal(SINK), await bal(DEV)];
  await chain.buy(alice, ledger, qa); await chain.buy(bob, ledger, qb);
  assert.equal(await bal(ledger), UNIT, 'jackpot holds 2 x 0.5 IMD');
  assert.equal(await bal(SINK) - sink0, UNIT / 2n); assert.equal(await bal(DEV) - dev0, UNIT / 2n);
  assert.equal(await chain.tokenRead('totalSupply'), supply0, 'sink transfer removes circulation, totalSupply unchanged');
  assert.equal(await send(alice, purchaseCalldata(qa)), '0x0', 'admission replay rejected');

  const scoreOf = (who, entry, q, meters) => ({ wallet: who.address, sessionId: sessionIdOf(entry), epoch, distanceMeters: meters, royal: false,
    seedCommitment: q.admission.seedCommitment, rulesHash: RULES_HASH, replayHash: keccakText('no replay exists'), expiry: week.end - 1 });
  const signed = async (s, a = score, r = replay) => { const d = scoreDigest({ chainId: 1, ledger }, s); return encodeScore(s, await a.signDigest(d), await r.signDigest(d)); };
  // One key alone (or a rogue key) cannot score.
  assert.equal(await send(mallory, await signed(scoreOf(bob, 2, qb, 1000), score, score)), '0x0', 'score authority alone cannot co-sign');
  assert.equal(await send(mallory, await signed(scoreOf(bob, 2, qb, 1000), rogue, replay)), '0x0', 'rogue first signer rejected');
  // Score bound to its entry: wrong wallet / seed commitment rejected.
  assert.equal(await send(mallory, await signed({ ...scoreOf(bob, 2, qb, 1000), wallet: mallory.address })), '0x0');
  assert.equal(await send(mallory, await signed({ ...scoreOf(bob, 2, qb, 1000), seedCommitment: qa.admission.seedCommitment })), '0x0');
  assert.equal(await send(mallory, await signed(scoreOf(bob, 2, qb, 129_601))), '0x0', 'above MAX_SCORE_METERS rejected');
  // RESIDUAL (SR-01): the two configured signers colluding crown an entry that never played, with a made-up replay hash.
  assert.equal(await send(mallory, await signed(scoreOf(alice, 1, qa, 10))), '0x1', 'honest-looking alice score');
  assert.equal(await send(mallory, await signed(scoreOf(bob, 2, qb, 129_600))), '0x1', 'COLLUSION ACCEPTED: max score for an unplayed entry');
  assert.equal(await send(mallory, await signed(scoreOf(bob, 2, qb, 5))), '0x0', 'once per entry');
  // Admin / withdrawal / winner manipulation attempts: selectors do not exist.
  for (const [sig, types, vals] of [['withdraw()', [], []], ['withdraw(address,uint256)', ['address', 'uint256'], [mallory.address, UNIT]],
    ['transferOwnership(address)', ['address'], [mallory.address]], ['setWinner(uint256,address)', ['uint256', 'address'], [epoch, mallory.address]],
    ['setPrice(uint256,uint256)', ['uint256', 'uint256'], [0, 0]], ['sweep(address)', ['address'], [MAINNET_IMD]], ['upgradeTo(address)', ['address'], [mallory.address]]]) {
    assert.equal(await send(mallory, encodeCall(sig, types, vals)), '0x0', sig + ' must not exist');
  }
  assert.equal(await send(mallory, SETTLE), '0x0', 'settle before Sunday 20:00 UTC close');
  await chain.advance(week.end + 1);
  assert.equal(await send(mallory, await signed({ ...scoreOf(alice, 1, qa, 20), sessionId: sessionIdOf(1) })), '0x0', 'score after close rejected');
  const m0 = await bal(mallory.address), b0 = await bal(bob.address);
  assert.equal(await send(mallory, SETTLE), '0x1', 'anyone can settle');
  assert.equal(await bal(bob.address) - b0, UNIT, 'full pot to highest verified score');
  assert.equal(await bal(mallory.address), m0, 'settle caller receives nothing');
  assert.equal(await bal(ledger), 0n);
  assert.equal(await chain.tokenRead('totalSupply'), supply0);
});
