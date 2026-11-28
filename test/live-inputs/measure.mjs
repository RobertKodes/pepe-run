// Reproducible local recovery measurement: node test/live-inputs/measure.mjs
import { performance } from 'node:perf_hooks';
import { keccak256 } from '../../backend/protocol/hashing.mjs';
import { RULES_HASH, packMasks, initialPrefix, windowPrefix, terminalPrefix, recoverJournal } from '../../backend/protocol/portable-inputs.mjs';

const context = { chainId: 1, journal: '0x1111111111111111111111111111111111111111',
  ledger: '0x2222222222222222222222222222222222222222', entryId: '7' };
const begin = { kind: 'Begun', entryId: '7', wallet: '0x3333333333333333333333333333333333333333',
  seedCommitment: keccak256('measurement fixture'), rulesHash: RULES_HASH, startTime: 1_700_000_000, startBlock: 100 };
begin.prefix = initialPrefix({ ...context, ...begin });
const events = [begin];
let prefix = begin.prefix;
const packedMasks = packMasks(new Uint8Array(3600));
for (let number = 0; number < 120; number++) {
  const event = { kind: 'WindowCommitted', entryId: '7', number, fromTick: number * 3600, ticks: 3600,
    packedMasks, previousPrefix: prefix, observedAt: begin.startTime + (number + 1) * 60,
    observedBlock: 101 + number };
  event.prefix = windowPrefix({ ...context, ...event });
  events.push(event); prefix = event.prefix;
}
const seal = { kind: 'Sealed', entryId: '7', finalTick: 432_000, previousPrefix: prefix,
  observedAt: begin.startTime + 7_200, observedBlock: 221 };
seal.terminalPrefix = terminalPrefix({ ...context, ...seal });
events.push(seal);
const start = performance.now();
const recovered = recoverJournal({ ...context, events });
const elapsedMs = performance.now() - start;
if (recovered.finalTick !== 432_000 || recovered.windows !== 120 || recovered.masks.length !== 432_000) throw new Error('bad recovery');
console.log(JSON.stringify({ kind: 'fixture', windows: recovered.windows, ticks: recovered.finalTick,
  packedBytes: 120 * 900, eventJSONBytes: Buffer.byteLength(JSON.stringify(events)),
  recoveryMs: Math.round(elapsedMs * 1000) / 1000 }));
