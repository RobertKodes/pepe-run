DROP INDEX purchases_entry_id;
CREATE UNIQUE INDEX purchases_entry_id ON purchases(entry_id) WHERE entry_id IS NOT NULL AND status='finalized';
CREATE TABLE canonical_recoveries (
 id TEXT PRIMARY KEY, payload TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE purchase_history (
 occurrence TEXT PRIMARY KEY, entry_key TEXT NOT NULL, body TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE canonical_purchases (
 entry_id TEXT PRIMARY KEY, entry_key TEXT NOT NULL, occurrence TEXT NOT NULL,
 body TEXT NOT NULL, replay_eligible INTEGER NOT NULL
) STRICT;
CREATE TABLE replay_quarantines (
 entry_id TEXT PRIMARY KEY, evidence TEXT NOT NULL
) STRICT;
CREATE TABLE settlement_history (
 evidence_hash TEXT PRIMARY KEY, epoch TEXT NOT NULL, evidence TEXT NOT NULL, revoked INTEGER NOT NULL
) STRICT;
