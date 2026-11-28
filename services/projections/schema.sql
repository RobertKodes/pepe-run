-- Rebuildable read cache; the landed indexer remains the canonical chain source.
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE records (
  kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)),
  wallet TEXT GENERATED ALWAYS AS (json_extract(body,'$.wallet')) VIRTUAL,
  epoch INTEGER GENERATED ALWAYS AS (CAST(json_extract(body,'$.epoch') AS INTEGER)) VIRTUAL,
  entry_id INTEGER GENERATED ALWAYS AS (CAST(json_extract(body,'$.entryId') AS INTEGER)) VIRTUAL,
  distance INTEGER GENERATED ALWAYS AS (json_extract(body,'$.distanceMeters')) VIRTUAL,
  PRIMARY KEY(kind,id)
) STRICT;
CREATE INDEX records_rank ON records(kind,epoch,distance DESC,entry_id ASC);
CREATE INDEX records_wallet ON records(kind,wallet,entry_id);
CREATE INDEX records_epoch ON records(kind,epoch);
CREATE TABLE events (
  id TEXT PRIMARY KEY, block_number INTEGER NOT NULL, log_index INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, undo TEXT NOT NULL CHECK(json_valid(undo)),
  UNIQUE(block_number,log_index)
) STRICT;
CREATE INDEX events_reverse ON events(block_number DESC,log_index DESC);
CREATE TABLE terminals (
  entry_id INTEGER PRIMARY KEY, wallet TEXT NOT NULL, epoch INTEGER NOT NULL,
  generation INTEGER NOT NULL, recorded INTEGER NOT NULL, distance INTEGER NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE INDEX terminals_wallet ON terminals(wallet,generation,entry_id);
CREATE INDEX terminals_rank ON terminals(generation,recorded,epoch,distance DESC,entry_id);
CREATE TABLE awards (
  wallet TEXT NOT NULL, achievement TEXT NOT NULL, entry_id INTEGER NOT NULL,
  generation INTEGER NOT NULL, recorded INTEGER NOT NULL, PRIMARY KEY(wallet,achievement,entry_id)
) STRICT;
CREATE INDEX awards_first ON awards(wallet,achievement,generation,recorded,entry_id);
CREATE INDEX awards_entry ON awards(entry_id);
-- Private bounded replay work queue. No client can enqueue jobs.
CREATE TABLE terminal_jobs (
  session_id TEXT PRIMARY KEY, entry_id INTEGER NOT NULL UNIQUE, next_try INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, last_code TEXT
) STRICT;
CREATE INDEX terminal_jobs_due ON terminal_jobs(next_try,session_id);
PRAGMA user_version=1;
