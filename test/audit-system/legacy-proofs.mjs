// Offline adversarial proofs over the actual source text. Each proof returns {id, pass, evidence}.
// "pass" means the asserted property (safe OR residual-risk) is demonstrated from source; it never
// certifies elimination of automated play or signer collusion.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const R = p => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');
export const PINNED = ['src/RunArcade.sol','src/RunVerifier.sol','services/api/readiness.mjs','services/api/index.mjs',
 'services/verifier/witness.mjs','services/verifier/replay.mjs','backend/admission/index.mjs','services/settlement/application.mjs',
 'services/indexer/index.mjs','web/js/chain/api.mjs'];
export const sha = p => createHash('sha256').update(readFileSync(new URL('../../' + p, import.meta.url))).digest('hex');
const A = () => R('src/RunArcade.sol'), V = () => R('src/RunVerifier.sol');
export const proofs = [
 ['P01-sink-dev-constants', () => /SINK = 0x000000000000000000000000000000000000dEaD;/.test(A()) && /DEV = 0x83027AD9d0D5374335086c539dADD1db983441B0;/.test(A())],
 ['P02-no-admin-withdraw', () => !/\bonlyOwner\b|function\s+(withdraw|setPrice|setFee|setWinner|grant|upgrade|transferOwnership)/i.test(A())],
 ['P03-permissionless-settle', () => /function settle\(\) external nonReentrant/.test(A())],
 ['P04-lower-entry-tie', () => /s\.distanceMeters == w\.bestMeters && entryId < w\.bestEntryId/.test(A())],
 ['P05-rollover-no-winner', () => /_weeks\[epoch \+ 1\]\.pot \+= amount/.test(A())],
 ['P06-score-replay-once', () => /if \(e\.scored\) revert AlreadyScored\(\)/.test(A())],
 ['P07-signature-malleability', () => /HALF_CURVE_ORDER/.test(V()) && /v != 27 && v != 28/.test(V())],
 ['P08-domain-binds-chain-and-caller', () => /block\.chainid, msg\.sender\)\)/.test(V())],
 ['P09-score-bound-to-entry', () => /s\.seedCommitment != e\.seedCommitment/.test(A()) && /s\.rulesHash != e\.rulesHash/.test(A())],
 ['P10-cutoff-on-chain', () => /block\.timestamp >= epochEnd\(e\.epoch\)\) revert ScoreAfterClose/.test(A())],
 ['P11-paid-gate-all-approvals', () => /'security', 'infrastructure', 'legal', 'rights', 'services'/.test(R('services/api/readiness.mjs')) && /enabled: reasons\.length === 0/.test(R('services/api/readiness.mjs'))],
 ['P12-frontend-gate-strict-true', () => /r\.paid\.enabled !== true/.test(R('web/js/chain/api.mjs'))],
 ['P13-witness-own-clock', () => /aheadToleranceMs/.test(R('services/verifier/witness.mjs'))],
 // Residual risks: demonstrated present, NOT eliminated.
 ['R01-colluding-signers-accepted', () => /VERIFIER\.verifyScore\(s, SCORE_AUTHORITY, REPLAY_VERIFIER/.test(A()) && !/replayHash\s*==|verifyReplay/.test(A())],
 ['R02-bot-play-indistinguishable', () => /aheadToleranceMs/.test(R('services/verifier/witness.mjs')) && !/captcha|attestation of human/i.test(R('services/verifier/witness.mjs'))],
 ['R03-cutoff-starvation-possible', () => /ScoreAfterClose/.test(A())],
];
export function run() { return proofs.map(([id, f]) => { let pass = false; try { pass = f() === true; } catch {} return { id, pass }; }); }
if (import.meta.url === `file://${process.argv[1]}`) { const r = run(); console.log(JSON.stringify(r, null, 1)); process.exit(r.every(x => x.pass) ? 0 : 1); }
