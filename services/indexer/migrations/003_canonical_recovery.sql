CREATE TABLE recoveries (
 id TEXT PRIMARY KEY, generation INTEGER NOT NULL UNIQUE, payload TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','done')), created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE recovery_acks (
 recovery_id TEXT NOT NULL REFERENCES recoveries(id), sink TEXT NOT NULL,
 phase TEXT NOT NULL CHECK(phase IN ('revoke','complete')), at INTEGER NOT NULL,
 PRIMARY KEY(recovery_id,sink,phase)
) STRICT;
-- Proof survives removal from the canonical log projection.
CREATE TABLE orphaned_logs (
 recovery_id TEXT NOT NULL REFERENCES recoveries(id), id TEXT NOT NULL,
 body TEXT NOT NULL, PRIMARY KEY(recovery_id,id)
) STRICT;
CREATE TABLE replay_quarantines (
 entry_id INTEGER NOT NULL, seed_commitment TEXT NOT NULL, digest TEXT,
 recovery_id TEXT NOT NULL REFERENCES recoveries(id), PRIMARY KEY(entry_id,recovery_id)
) STRICT;
ALTER TABLE seed_releases ADD COLUMN entry_id INTEGER;
ALTER TABLE seed_releases ADD COLUMN seed_commitment TEXT;
ALTER TABLE seed_releases ADD COLUMN digest TEXT;
UPDATE seed_releases SET entry_id=(SELECT entry_id FROM entries e WHERE e.entry_key=seed_releases.entry_key),
 seed_commitment=(SELECT seed_commitment FROM entries e WHERE e.entry_key=seed_releases.entry_key),
 digest=(SELECT admission_digest FROM entries e WHERE e.entry_key=seed_releases.entry_key);
CREATE INDEX quarantines_seed ON replay_quarantines(seed_commitment);
CREATE INDEX quarantines_digest ON replay_quarantines(digest);
-- Old rollbacks discarded logs without sink acknowledgements. Never infer that they recovered.
INSERT INTO meta(key,value) SELECT 'recovery_blocked','LEGACY_RECOVERY_REQUIRED'
 WHERE EXISTS (SELECT 1 FROM reorgs);
