-- Keep the finalized seed block used by each entry so a reorg can quarantine
-- runs even when their purchase block survives.
CREATE TABLE seed_releases (
  entry_key TEXT PRIMARY KEY,
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL
) STRICT;
CREATE INDEX seed_releases_block ON seed_releases(block_number);
CREATE INDEX outbox_reorg_subject ON outbox(subject) WHERE kind='reorg';
CREATE INDEX donations_epoch ON donations(epoch);
CREATE INDEX settlements_rollover ON settlements(to_epoch) WHERE to_epoch IS NOT NULL;
