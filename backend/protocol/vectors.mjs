// Fixed inputs for cross-language vectors. Keys 1 and 2 are the Foundry test signers, NOT production keys.
export const VECTOR_LEDGER = '0x1111111111111111111111111111111111111111';
export const VECTOR_WALLET = '0x2222222222222222222222222222222222222222';
export const vectorAdmission = () => ({ wallet: VECTOR_WALLET, action: 1, sku: 5, epoch: 42, nonce: 9, expiry: 2000000000,
  rulesHash: '0x' + '0'.repeat(63) + '5', termsHash: '0x' + '0'.repeat(63) + '7', policyHash: '0x' + '0'.repeat(63) + '8', seedCommitment: '0x' + '0'.repeat(63) + '4' });
export const vectorScore = () => ({ wallet: VECTOR_WALLET, sessionId: '0x' + '0'.repeat(63) + '3', epoch: 42, distanceMeters: 1234, royal: true,
  seedCommitment: '0x' + '0'.repeat(63) + '4', rulesHash: '0x' + '0'.repeat(63) + '5', replayHash: '0x' + '0'.repeat(63) + '6', expiry: 2000000000 });
export const vectorSeed = () => ({ ledger: VECTOR_LEDGER, wallet: VECTOR_WALLET, nonce: 9, entryId: 3, entryBlock: 100, seedBlockNumber: 102,
  seedBlockHash: '0x' + 'ab'.repeat(32), seedSecret: '0x' + '5e'.repeat(32), finalized: true });
