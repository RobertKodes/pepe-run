// Shared imports for the verifier. Hashing, encoding and witness chain rules come only from backend/protocol.
export { canonicalJSON, fail, ProtocolError, isHex, keccakText, sha256Hex, sessionIdOf, entryIdOf, scoreDigest, domainSeparator,
  initialInputCursor, advanceInputChain, terminalInputRoot, validateWitnessHeader, verifySeedEvidence, eventsToMasks,
  epochWindow, RULES_HASH, SEED_BLOCK_OFFSET, assertRedacted, PRIVATE_SEED_FIELDS } from '../../backend/protocol/index.mjs';
import { TICK_RATE } from '../../game/engine.mjs';

export const TICK_MS = 1000 / TICK_RATE;
export const unavailable = (what) => { const e = new Error(`${what} is not configured`); e.code = 'UNAVAILABLE'; throw e; };
export const lower = (v) => typeof v === 'string' ? v.toLowerCase() : v;
