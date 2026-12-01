// Durable JSON state for the arcade server. One file, rewritten atomically (temp file + rename) after
// every change. It holds seed secrets, so the file must stay private to the server (never inside the site tree).
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const EMPTY = () => ({
  version: 1,
  quotes: {},   // seedCommitment -> { wallet, nonce, seedSecret, playKeyHash, expiry, entryId|null }
  runs: {},     // entryId -> { wallet, epoch, royal, skin, seed, startedAt, submitted, ... }
  practice: [], // global practice ranking (replay-verified)
  index: { cursor: null, entries: {}, scores: {}, weeks: {}, skins: [], royals: [], payouts: [], totals: { jackpot: '0', sunk: '0', developer: '0' } },
});

export function createStore(file) {
  let data = EMPTY();
  if (file && existsSync(file)) {
    const loaded = JSON.parse(readFileSync(file, 'utf8'));
    if (loaded.version !== 1) throw new Error('unsupported state file version');
    data = { ...EMPTY(), ...loaded, index: { ...EMPTY().index, ...loaded.index } };
  } else if (file) mkdirSync(dirname(file), { recursive: true });
  return {
    get data() { return data; },
    save() {
      if (!file) return;
      const tmp = file + '.tmp';
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      renameSync(tmp, file);
    },
  };
}
