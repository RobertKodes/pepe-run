-- Owner-configured roles (set once), purchase-pause toggles and deferred/claimed payouts from
-- RunArcade's launch-safety extension. Reorg rollback deletes rows above the fork point exactly
-- like every other projection table.
CREATE TABLE roles (
  id INTEGER PRIMARY KEY CHECK (id=1), admission_authority TEXT NOT NULL, score_authority TEXT NOT NULL, replay_verifier TEXT NOT NULL,
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL
) STRICT;
CREATE TABLE pause_events (
  id TEXT PRIMARY KEY, paused INTEGER NOT NULL,
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL
) STRICT;
CREATE INDEX pause_events_order ON pause_events(block_number, log_index);
CREATE TABLE payout_deferrals (
  id TEXT PRIMARY KEY, epoch TEXT NOT NULL, winner TEXT NOT NULL, amount TEXT NOT NULL,
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL
) STRICT;
CREATE INDEX payout_deferrals_winner ON payout_deferrals(winner);
CREATE INDEX payout_deferrals_epoch ON payout_deferrals(epoch);
CREATE TABLE payout_claims (
  id TEXT PRIMARY KEY, winner TEXT NOT NULL, amount TEXT NOT NULL,
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL
) STRICT;
CREATE INDEX payout_claims_winner ON payout_claims(winner);
