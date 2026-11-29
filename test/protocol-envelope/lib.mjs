// Shared runner/derivation for report.mjs and check.mjs. All numbers come from forge fixture runs.
import { spawnSync } from 'node:child_process';

export const SUITE = 'test/protocol-envelope/*.t.sol';
export function forge(args) {
  const r = spawnSync('forge', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 1_500_000 });
  if (r.error) throw r.error;
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
export function forgeAvailable() { return spawnSync('forge', ['--version'], { encoding: 'utf8' }).status === 0; }

export function runSuite() {
  const r = forge(['test', '--offline', '--match-path', SUITE, '--gas-limit', '9223372036854775807', '-vv']);
  const cases = {};
  for (const m of r.out.matchAll(/ENVELOPE_JSON (\{.*\})/g)) { const j = JSON.parse(m[1]); cases[j.case] = j; }
  const sum = r.out.match(/(\d+) tests passed, (\d+) failed, (\d+) skipped/);
  return { status: r.status, cases, passed: +sum?.[1] || 0, failed: +sum?.[2] || 0, skipped: +sum?.[3] || 0, tail: r.out.slice(-1500) };
}

export function sizes() {
  const r = forge(['build', '--offline', '--sizes']);
  const out = {};
  for (const m of r.out.matchAll(/^\|\s*(\w+)\s*\|\s*([\d,]+)\s*\|\s*([\d,]+)\s*\|/gm)) out[m[1]] = +m[2].replace(/,/g, '');
  return out;
}

export const LIMITS = { eip170: 24_576, blockGas: 30_000_000, slotSeconds: 12, finalitySeconds: 768, runSeconds: 7200, currentCutoffSeconds: 1800 };
export const GWEI_SENSITIVITY = [0.1, 0.5, 1, 5, 20, 50];

/** Pure arithmetic from measured values; recomputed independently by check.mjs. */
export function derive(c, sz) {
  const r = c.fullReplay, j = c.journal;
  const txPerBlock = Math.floor(LIMITS.blockGas / r.txGasMax);
  const replayBlocks = Math.ceil(r.txs / txPerBlock);
  const replayBlockSeconds = replayBlocks * LIMITS.slotSeconds;
  const requiredCutoff = LIMITS.runSeconds + LIMITS.finalitySeconds + replayBlockSeconds;
  const eth = (gas, gwei) => +(gas * gwei / 1e9).toFixed(6);
  const plans = {
    replayOnlyStd: r.txGasStdTotal, replayOnlyFloorAware: r.txGasFloorAwareTotal,
    journalOnly: j.txGasStdTotal, replayPlusJournal: r.txGasFloorAwareTotal + j.txGasStdTotal,
  };
  const sensitivity = Object.fromEntries(Object.entries(plans).map(([k, g]) => [k, { gas: g,
    ethByGwei: Object.fromEntries(GWEI_SENSITIVITY.map(w => [String(w), eth(g, w)])) }]));
  return {
    replayAvgExecPerTx: Math.round(r.execTotal / r.txs),
    replayChunkTicks: 256, ticks: 432000, replayTxCount: r.txs, journalTxCount: j.windows + 2,
    blockGasAssumed: LIMITS.blockGas, maxReplayTxsPerBlock: txPerBlock,
    minBlocksIfBlockspaceMonopolised: replayBlocks, minReplaySecondsAt12sSlots: replayBlockSeconds,
    replayInFullBlockEquivalents: +(r.txGasStdTotal / LIMITS.blockGas).toFixed(2),
    requiredEntryCutoffSecondsBeforeClose: requiredCutoff, currentEntryCutoffSecondsBeforeClose: LIMITS.currentCutoffSeconds,
    cutoffShortfallSeconds: requiredCutoff - LIMITS.currentCutoffSeconds,
    sensitivity,
    sizeHeadroom: {
      arcadePlusReplayHeadroomBytes: LIMITS.eip170 - sz.ArcadePlusReplay,
      arcadePlusReplayPlusJournalExtrapolated: sz.ArcadePlusReplay + sz.LiveInputs,
      journalFitsExtrapolated: sz.ArcadePlusReplay + sz.LiveInputs <= LIMITS.eip170,
      verifierPlacementArcadeExtrapolated: sz.RunArcade - sz.RunVerifier + sz.VerifierPlusPhysics,
    },
  };
}
