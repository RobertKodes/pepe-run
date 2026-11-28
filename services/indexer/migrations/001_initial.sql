-- PEPE RUN chain indexer schema 1. Every projection row carries block_number/block_hash so a canonical
-- mismatch can delete exactly the rows above the fork point and rebuild them from the chain.
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE blocks (number INTEGER PRIMARY KEY, hash TEXT NOT NULL, parent_hash TEXT NOT NULL, timestamp INTEGER NOT NULL) STRICT;
CREATE TABLE logs (
  id TEXT PRIMARY KEY,               -- blockHash:logIndex
  block_number INTEGER NOT NULL, block_hash TEXT NOT NULL, tx_hash TEXT NOT NULL, tx_index INTEGER NOT NULL,
  log_index INTEGER NOT NULL, name TEXT NOT NULL, raw_json TEXT NOT NULL, args_json TEXT NOT NULL
) STRICT;
CREATE INDEX logs_block ON logs(block_number);
CREATE TABLE entries (
  entry_id INTEGER PRIMARY KEY, entry_key TEXT NOT NULL UNIQUE, wallet TEXT NOT NULL, epoch TEXT NOT NULL, royal INTEGER NOT NULL,
  skin TEXT NOT NULL, nonce TEXT NOT NULL, seed_commitment TEXT NOT NULL, rules_hash TEXT NOT NULL, terms_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL, price TEXT NOT NULL, admission_digest TEXT, admission_log_index INTEGER NOT NULL,
  royal_log_id TEXT, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL
) STRICT;
CREATE INDEX entries_wallet ON entries(wallet, entry_id);
CREATE INDEX entries_epoch ON entries(epoch, entry_id);
CREATE TABLE admissions (
  id TEXT PRIMARY KEY, wallet TEXT NOT NULL, nonce TEXT NOT NULL, action INTEGER NOT NULL, sku TEXT NOT NULL, epoch TEXT NOT NULL,
  entry_id INTEGER NOT NULL, digest TEXT, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL,
  UNIQUE (wallet, nonce)
) STRICT;
CREATE TABLE skins (id TEXT PRIMARY KEY, wallet TEXT NOT NULL, sku INTEGER NOT NULL, price TEXT NOT NULL, tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL, UNIQUE (wallet, sku)) STRICT;
CREATE TABLE royals (id TEXT PRIMARY KEY, wallet TEXT NOT NULL, epoch TEXT NOT NULL, price TEXT NOT NULL, tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL, UNIQUE (wallet, epoch)) STRICT;
CREATE TABLE distributions (id TEXT PRIMARY KEY, epoch TEXT NOT NULL, jackpot TEXT NOT NULL, sunk TEXT NOT NULL, developer TEXT NOT NULL,
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL) STRICT;
CREATE INDEX distributions_epoch ON distributions(epoch);
CREATE TABLE scores (id TEXT PRIMARY KEY, entry_id INTEGER NOT NULL UNIQUE, wallet TEXT NOT NULL, epoch TEXT NOT NULL,
  distance INTEGER NOT NULL, replay_hash TEXT NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL, block_hash TEXT NOT NULL) STRICT;
CREATE INDEX scores_rank ON scores(epoch, distance DESC, entry_id ASC);
CREATE TABLE settlements (id TEXT PRIMARY KEY, epoch TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('won','rolled')),
  winner_entry_id INTEGER, winner TEXT, to_epoch TEXT, amount TEXT NOT NULL, projection_agrees INTEGER NOT NULL,
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL) STRICT;
CREATE TABLE donations (id TEXT PRIMARY KEY, epoch TEXT NOT NULL, amount TEXT NOT NULL, tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL) STRICT;
-- Idempotent deliveries to the store/admission services. key is the idempotency key.
CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, subject TEXT NOT NULL,
  payload_json TEXT NOT NULL, block_number INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','done','cancelled')), attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX outbox_pending ON outbox(status, seq);
CREATE TABLE reorgs (id INTEGER PRIMARY KEY AUTOINCREMENT, detected_at INTEGER NOT NULL, fork_block INTEGER NOT NULL,
  mismatch_block INTEGER NOT NULL, stored_hash TEXT, canonical_hash TEXT, affected_json TEXT NOT NULL) STRICT;
