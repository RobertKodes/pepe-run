// Regenerates docs/review/e5-protocol/report.json from forge fixture runs: node test/protocol-envelope/report.mjs
import { writeFileSync } from 'node:fs';
import { runSuite, sizes, derive, LIMITS } from './lib.mjs';

const run = runSuite();
if (run.status !== 0) { console.error(run.tail); process.exit(1); }
const sz = sizes();
const c = run.cases;
const d = derive(c, sz);
const report = {
  schema: 'e5-protocol-envelope/1',
  startingCommit: '403daec',
  question: 'Can F-01, F-02, F-03 and CR-03 be closed inside exactly RunVerifier and RunArcade, keeping physics/2 and the Sunday 20:00 UTC close?',
  gates: { protocol: 'blocked' },
  verdictSummary: 'Blocked. A genesis-anchored, permissionless physics/2 replay fits the existing pair in code size (RunArcade+replay = ' + sz.ArcadePlusReplay + ' B) and rejects a forged late checkpoint, but a full 432,000-tick replay costs ~' + (c.fullReplay.txGasStdTotal / 1e9).toFixed(2) + ' billion gas over ' + c.fullReplay.txs + ' transactions, the journal does not fit alongside it, the seed secret still needs a custodian that can withhold or leak it, and CR-03 needs an entry cutoff of ' + d.requiredEntryCutoffSecondsBeforeClose + ' s before close instead of 1800 s. Closing it needs product, cost and legal decisions that are not the builder\'s to make.',
  evidenceClasses: { fixture: 'forge tests on local fixtures with a mock IMD (test/protocol-envelope), offline', fork: 'none', live: 'none' },
  environment: { solc: '0.8.26', evmVersion: 'cancun', foundryGasScheduleNote: 'Cancun gas; the EIP-7623 calldata floor is added arithmetically', network: 'none (forge --offline)' },
  assumptions: [
    'Block gas limit ' + LIMITS.blockGas + ' and 12 s slots are ASSUMPTIONS for Ethereum mainnet, not measured on chain.',
    'Finality is assumed to be ' + LIMITS.finalitySeconds + ' s (two epochs); not measured.',
    'Per-transaction costs are forge call gas around the call plus intrinsic gas computed from the real ABI calldata (4/16 gas per zero/nonzero byte, EIP-7623 floor 10 per token); transaction-level refunds, access lists and priority fees are excluded.',
    'Gas prices in the sensitivity table are inputs, not forecasts. No ETH or IMD price is used: there is no price oracle, so costs are not compared to the pot in currency.',
    'Genesis seed is derived on chain by the real RunVerifier.deriveSeed from a pinned secret and block hash; blockhash(entryBlock+2) is served by forge cheatcode.',
    'Surviving transcript = a reactive pilot driven by the existing JS engine (never reads the seed); the Solidity replay reproduces every one of the ' + c.fullReplay.txs + ' chunk commitments.',
    'Extrapolations (labelled below): block capacity, finality wait, score-recording glue, code size when the journal is added, verifier-placement overhead.',
  ],
  measured: {
    class: 'fixture',
    replay: { ...c.fullReplay, chunkTicks: 256, genesisAnchored: true, everyChunkCommitmentMatchesJsEngine: true },
    replayLinearFit: { ...c.gasLinearFit, note: 'library-only cost of PhysicsV2.advance on a late state; per-tick marginal and per-call fixed part' },
    journal: { ...c.journal, windowTicks: 3600, note: 'EntryFixture ledger; real LiveInputs; 120 EIP-712 window signatures made serially in simulated time (vm.warp), never waited' },
    codeSizeBytes: { RunArcade: sz.RunArcade, RunVerifier: sz.RunVerifier, LiveInputs: sz.LiveInputs, ReplayHost: sz.ReplayHost, ArcadePlusReplay: sz.ArcadePlusReplay, VerifierPlusPhysics: sz.VerifierPlusPhysics, eip170Limit: LIMITS.eip170 },
    seedAndFinality: { blockhashWindowBlocks: c.custodianWithheldSeed.blockhashWindowBlocks, note: 'capture(entryId) after entryBlock+2 reverts BlockhashUnavailable once 256 blocks have passed (cancun; EIP-2935 not exercised)' },
    transcriptPilot: { ticks: 432000, metres: c.fullReplay.metres, obstacles: c.fullReplay.obstacles },
  },
  extrapolated: {
    class: 'extrapolation',
    derived: d,
    notes: [
      'Block capacity, minimum replay wall-clock and required cutoff derive from the assumed 30M gas limit and 12 s slots and assume the replay can monopolise blockspace; real competition for blockspace only lengthens it.',
      'ArcadePlusReplay is the real RunArcade plus the capture/open/advance/finish logic but without the week-storage glue for recording a proven score (RunArcade storage is private); that glue is not measured.',
      'Adding journal logic to the arcade is extrapolated as the sum of separately measured sizes (upper-bound-ish: shared ABI code not deduplicated).',
      'Placing physics in RunVerifier keeps its size extrapolation; RunArcade pins type(RunVerifier).runtimeCode so the verifier bytes count in the arcade too, and each call would pass the 79-word State as calldata twice (not measured).',
    ],
  },
  failureReproductions: [
    { id: 'F-02', test: 'testBothScoreSignersOfflineJackpotRollsOver', class: 'fixture', result: c.scoreSignersOffline,
      finding: 'With both score signers (or either one) not signing, a legal surviving run cannot be recorded; late signatures are worthless; the 0.5 IMD pot rolls over. The player has no signer-independent path in the current pair.' },
    { id: 'F-01', test: 'testCollusionStillCrownsUnplayedEntryOnCurrentContracts', class: 'fixture', result: c.collusion,
      finding: 'Both score keys crown an entry with no replay at 129,600 m, above anything physics/2 can reach (' + c.fullReplay.metres + ' m); an on-chain replay would reject it, but the current pair does not run one.' },
    { id: 'F-03', test: 'testCustodianWithheldSeed', class: 'fixture', result: c.custodianWithheldSeed,
      finding: 'If the custodian never reveals the secret, no one can open the cursor (advanceChunk reverts NotOpened, wrong secret/nonce BadOpening); the current ledger never checks an opening at all and accepts a score with a zero replay hash.' },
    { id: 'missed-window', test: 'testMissedWindowMakesRunUnsealable', class: 'fixture', result: c.missedWindow,
      finding: 'One journal window missed by one second past the 30 s allowance cannot be skipped; later windows and the seal revert, so the run is permanently unsealable.' },
    { id: 'cross-entry', test: 'testCrossEntryTranscript', class: 'fixture', result: c.crossEntry,
      finding: 'A signed window for one entry is rejected on another entry of the same wallet, a genesis commitment of one seed does not authenticate another, and the same masks die at tick ' + c.crossEntry.otherSeedDeathTick + ' on a different seed.' },
    { id: 'operator-checkpoint', test: 'testOperatorChosenCheckpoint', class: 'fixture', result: c.operatorCheckpoint,
      finding: 'PhysicsV2.advance only checks hash(state) == expected, so an operator-chosen "authenticated" late checkpoint is accepted and yields ' + c.operatorCheckpoint.forgedMetres + ' m, above the best genuine ' + c.operatorCheckpoint.genuineMetres + ' m. Only a genesis-anchored cursor rejects it; late JS checkpoints alone are insufficient.' },
    { id: 'CR-03', test: 'testLateEntryCannotFitLegalRun', class: 'fixture', result: c.cr03,
      finding: 'An entry bought one second before the 19:30 cutoff has 1801 s to the close, i.e. at most 108,060 of 432,000 ticks; a valid score at +7,200 s reverts ScoreAfterClose.' },
  ],
  findings: [
    { id: 'F-01', status: 'open', note: 'Closable in principle by genesis-anchored replay of the claimed leader; blocked by cost, ties, placement and the unresolved decisions below.' },
    { id: 'F-02', status: 'open', note: 'A permissionless replay removes the signer veto but still depends on the seed custodian and inclusion within the close; the two-signature path is not censorship resistant.' },
    { id: 'F-03', status: 'open', note: 'On-chain opening needs the secret revealed; whoever holds it during play can withhold it or leak the whole course.' },
    { id: 'CR-03', status: 'open', note: 'Needs a changed entry cutoff or an admission rule; changing the cutoff changes existing product behaviour.' },
    { id: 'PE-01', status: 'new', note: 'Distance in physics/2 depends only on survival ticks (PhysicsV2._step never reads the mask for distance); every survivor of 432,000 ticks has ' + c.fullReplay.metres + ' m, so ranking among survivors falls to the earliest entry ID.' },
    { id: 'PE-02', status: 'new', note: 'RunArcade pins the verifier by embedding type(RunVerifier).runtimeCode, so logic added to RunVerifier also grows RunArcade.' },
  ],
  botsAndSeedSecrecy: {
    reactivePilotSurvivesToCap: true, pilotMetres: c.fullReplay.metres, pilotUsesSeed: false,
    explanation: 'The pilot only reads obstacles already on screen and survives all 432,000 ticks. Seed secrecy therefore does not limit a reactive bot, and any client that must render the course gives a bot the same information. Secrecy only prevents whole-course precomputation: the course PRF has ' + c.fullReplay.obstacles + ' obstacles per max run, trivially computable by anyone holding secret and block hash. With a custodian-held secret the custodian can precompute, leak or withhold; with a blockhash-only seed the course is public from block entryBlock+2, before play.',
    legalAutomatedReplayIsNotHuman: 'A legal automated replay is valid under the rules and is not evidence of a human player; this study makes no claim that any input is human.',
    twoSignaturePathCensorshipResistant: false,
  },
  embeddingInExistingPair: {
    thirdJournalContractNeeded: false,
    replayInArcade: { fitsEip170: sz.ArcadePlusReplay <= LIMITS.eip170, bytes: sz.ArcadePlusReplay },
    journalAlsoInArcade: { fitsEip170Extrapolated: d.sizeHeadroom.journalFitsExtrapolated, bytes: d.sizeHeadroom.arcadePlusReplayPlusJournalExtrapolated },
    summary: 'The permissionless replay needs no journal (the calldata masks are the evidence, committed by the cursor) and fits the arcade; timing evidence from a journal does not fit with it. Production ranking is unchanged.',
  },
  unresolvedDecisions: [
    'Who pays roughly 1.7 billion gas per verified run, and may a bond or fee exist given the immutable 50/25/25 split and fixed 1/5/10 IMD prices?',
    'Optimistic claim-and-challenge (replay only a challenged or leading claim) versus replay of every entry; each needs claim/bond economics not in the current pair.',
    'Entry cutoff: move from 19:30 to at least ' + d.requiredEntryCutoffSecondsBeforeClose + ' s before close (decision on the Sunday 20:00 UTC close tradeoff), or restrict late admissions.',
    'Seed custody: accept a custodian (can withhold or leak) or a public blockhash-only course; and the remedy for a withheld secret (refund or void would be a new money flow).',
    'Ties: every survivor scores the same distance; keep earliest-entry tie rule or change scoring (a physics/2 change is out of scope).',
    'Policy and legal stance on automated play and on a weekly pot decided by tie order; no automated input is labelled human here.',
  ],
  paidAdmission: 'closed',
  scope: 'No deployment, no new assets, no paid provisioning; src/ unchanged.',
};
writeFileSync(new URL('../../docs/review/e5-protocol/report.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log('wrote report.json; passed', run.passed, 'failed', run.failed);
