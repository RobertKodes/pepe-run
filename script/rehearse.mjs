#!/usr/bin/env node
// Rehearsals. Every run reports one explicit status: passed | failed | skipped | error |
// verified | receipts-unverified. Nothing is broadcast. A fork result is never a live result.
//
//   node script/rehearse.mjs fork      mainnet-fork purchase/score/settle test (needs IMD_FORK_RPC)
//   node script/rehearse.mjs sepolia   checks operator-supplied Sepolia receipts (needs RPC_URL)
//   node script/rehearse.mjs steps     prints the ordered Sepolia rehearsal the operators run
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { rel, findSolc } from './lib.mjs';
import { validateEvidence, REHEARSAL_STEPS } from './config.mjs';
import { cast, gates, verifyOnchain } from './deploy.mjs';
import { verifyRehearsal, APPROVE, PURCHASE, SCORE, SETTLE } from './receipts.mjs';

const report = (o) => { console.log(JSON.stringify({ liveNetworkClaim: false, broadcast: false, ...o }, null, 2)); };

const send = (wallet, address, signature, args = '') =>
  `cast send --rpc-url "$RPC_URL" --chain 11155111 $${wallet}_WALLET_FLAGS "$${address}" '${signature}'${args ? ' ' + args : ''}`;
const approve = (action) =>
  `PRICE=$(cast call --rpc-url "$RPC_URL" "$ARCADE" 'priceOf(uint8)(uint256)' ${action}) && ${send('PLAYER', 'TOKEN', APPROVE, '"$ARCADE" "${PRICE%% *}"')}`;
const purchase = (action) => send('PLAYER', 'ARCADE', PURCHASE, `"$ADMISSION_${action}" "$ADMISSION_SIG_${action}"`);
const settle = send('RELAYER', 'ARCADE', SETTLE);
export const STEP_GUIDE = {
  deployRunVerifier: 'deployer wallet: node script/deploy.mjs plan --chain 11155111, step 1',
  deployRunArcade: 'deployer wallet: run step 2 from the plan, then verify runtime',
  approveSkin: approve(2),
  purchaseSkin: purchase('SKIN'),
  approveRoyal: approve(3),
  purchaseRoyal: purchase('ROYAL'),
  approveEntry: approve(1),
  purchaseEntry: purchase('ENTRY'),
  submitScore: send('RELAYER', 'ARCADE', SCORE, '"$SCORE" "$SCORE_SIG" "$REPLAY_SIG"'),
  settleWinnerWeek: settle,
  approveRolloverEntry: approve(1),
  purchaseRolloverEntry: purchase('ROLLOVER'),
  settleEmptyWeekRollover: settle,
};

function fork() {
  if (!process.env.IMD_FORK_RPC) return report({ mode: 'mainnet-fork', status: 'skipped', reason: 'IMD_FORK_RPC not set; this is not a pass' }), 0;
  const solc = findSolc();
  if (!solc) return report({ mode: 'mainnet-fork', status: 'error', reason: 'pinned solc unavailable' }), 1;
  const r = spawnSync('forge', ['test', '--use', solc.path, '--match-contract', '^RunArcadeForkTest$', '-vv'], { cwd: rel('.'), encoding: 'utf8', env: process.env });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const passed = /\[PASS\] testForkPurchasesScoreAndSettlement\(/.test(out);
  const status = r.error ? 'error' : r.status === 0 && passed ? 'passed' : 'failed';
  report({ mode: 'mainnet-fork', status, note: 'fork state only: not evidence of Sepolia or mainnet deployment', tail: out.replaceAll(process.env.IMD_FORK_RPC, '[RPC endpoint]').slice(-1500) });
  return status === 'passed' ? 0 : 1;
}

function sepolia() {
  const path = rel('deployments/evidence/sepolia-rehearsal.json');
  const ev = JSON.parse(readFileSync(path, 'utf8'));
  const e = validateEvidence(ev);
  const { cfg, blockers } = gates(11155111, { rebuild: false });
  if (e.errors.length) return report({ mode: 'sepolia', status: 'error', errors: e.errors }), 1;
  if (!e.complete) return report({ mode: 'sepolia', status: 'skipped', reason: 'no receipts supplied', missingEvidence: e.missing, configBlockers: blockers }), 0;
  if (!process.env.RPC_URL) return report({ mode: 'sepolia', status: 'receipts-unverified', reason: 'RPC_URL not set' }), 0;
  if (blockers.length) return report({ mode: 'sepolia', status: 'error', configBlockers: blockers }), 1;
  const build = spawnSync(process.execPath, [rel('script/build.mjs'), '--check'], { encoding: 'utf8' });
  if (build.status !== 0) throw new Error('deployment artifacts do not match a fresh build');
  const runtime = verifyOnchain(cfg, ev.contracts?.RunVerifier, ev.contracts?.RunArcade);
  const finalized = JSON.parse(cast(['rpc', 'eth_getBlockByNumber', 'finalized', 'false']));
  if (!finalized?.number) throw new Error('RPC does not report a finalized block');
  const records = {};
  let previous;
  for (const s of REHEARSAL_STEPS) {
    const hash = ev.transactions[s];
    const receipt = JSON.parse(cast(['rpc', 'eth_getTransactionReceipt', hash]));
    const tx = JSON.parse(cast(['rpc', 'eth_getTransactionByHash', hash]));
    if (!receipt || !tx || receipt.blockHash !== tx.blockHash || BigInt(receipt.blockNumber) > BigInt(finalized.number)) {
      throw new Error(`${s}: missing or unfinalized transaction`);
    }
    const block = BigInt(receipt.blockNumber);
    const index = BigInt(receipt.transactionIndex);
    if (previous && (block < previous.block || (block === previous.block && index <= previous.index))) {
      throw new Error(`${s}: transactions are out of order`);
    }
    previous = { block, index };
    records[s] = { receipt, tx };
  }
  const { RunArcade } = ev.contracts;
  const unit = BigInt(cast(['call', RunArcade, 'UNIT()(uint256)']).split(/\s/)[0]);
  verifyRehearsal(cfg, ev, records, unit);
  const deployBlock = JSON.parse(cast(['rpc', 'eth_getBlockByHash', records.deployRunArcade.receipt.blockHash, 'false']));
  const genesis = BigInt(cast(['call', RunArcade, 'epochOf(uint256)(uint256)', BigInt(deployBlock.timestamp).toString()]).split(/\s/)[0]);
  if (BigInt(cast(['call', RunArcade, 'GENESIS_EPOCH()(uint256)']).split(/\s/)[0]) !== genesis) throw new Error('GENESIS_EPOCH mismatch');
  const receipts = Object.fromEntries(Object.entries(records).map(([step, { receipt }]) => [step, receipt]));
  if (process.argv.includes('--write')) writeFileSync(path, JSON.stringify({ ...ev, status: 'verified', receipts }, null, 2) + '\n');
  report({ mode: 'sepolia', status: 'verified', runtime, receipts, liveNetworkClaim: 'sepolia only' });
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2];
  try {
    if (mode === 'fork') process.exit(fork());
    else if (mode === 'sepolia') process.exit(sepolia());
    else if (mode === 'steps') { for (const s of REHEARSAL_STEPS) console.log(`${s}: ${STEP_GUIDE[s]}`); }
    else { console.error('usage: rehearse.mjs fork|sepolia|steps'); process.exit(2); }
  } catch (err) { report({ mode, status: 'error', error: process.env.RPC_URL ? err.message.replaceAll(process.env.RPC_URL, '[RPC endpoint]') : err.message }); process.exit(1); }
}
