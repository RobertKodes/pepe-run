ALTER TABLE purchases ADD COLUMN entry_id TEXT;
CREATE UNIQUE INDEX purchases_entry_id ON purchases(entry_id) WHERE entry_id IS NOT NULL;
CREATE INDEX events_purchase ON events(entry_key, session_id, id);

CREATE TABLE run_protocol (
 session_id TEXT PRIMARY KEY REFERENCES sessions(id),
 input_root TEXT NOT NULL,
 staged TEXT,
 terminal_manifest TEXT,
 terminal_root TEXT,
 terminal_receipt TEXT,
 distance_m INTEGER,
 epoch TEXT NOT NULL,
 entry_order TEXT NOT NULL,
 archive_digest TEXT
) STRICT;
ALTER TABLE inputs ADD COLUMN link_root TEXT;
CREATE TABLE witness_receipts (
 session_id TEXT NOT NULL REFERENCES run_protocol(session_id),
 last_seq INTEGER NOT NULL,
 receipt TEXT NOT NULL,
 PRIMARY KEY(session_id,last_seq)
) STRICT;
CREATE TABLE score_reservations (
 session_id TEXT NOT NULL REFERENCES run_protocol(session_id),
 role TEXT NOT NULL CHECK(role IN ('score-authority','replay-verifier')),
 domain_separator TEXT NOT NULL,
 digest TEXT NOT NULL,
 terminal_root TEXT NOT NULL,
 score_json TEXT NOT NULL,
 PRIMARY KEY(session_id,role)
) STRICT;
CREATE TABLE score_attestations (
 session_id TEXT NOT NULL,
 role TEXT NOT NULL,
 signer TEXT NOT NULL,
 signature TEXT NOT NULL,
 recorded_at INTEGER NOT NULL,
 PRIMARY KEY(session_id,role),
 UNIQUE(session_id,signer),
 FOREIGN KEY(session_id,role) REFERENCES score_reservations(session_id,role)
) STRICT;
CREATE TABLE settled_epochs (
 epoch TEXT PRIMARY KEY,
 evidence TEXT NOT NULL
) STRICT;
CREATE INDEX terminal_page ON sessions(state, terminal_at, id);
CREATE INDEX ranking_order ON run_protocol(epoch,distance_m DESC,entry_order);

CREATE INDEX archive_page ON run_protocol(epoch,session_id);

CREATE VIEW eligible_runs AS
 SELECT s.id,r.epoch,s.wallet,s.royal,p.entry_id,s.replay_digest,r.distance_m,r.entry_order,r.terminal_root
 FROM run_protocol r JOIN sessions s ON s.id=r.session_id JOIN purchases p ON p.entry_key=s.entry_key
 JOIN score_reservations a ON a.session_id=s.id AND a.role='score-authority'
 JOIN score_reservations v ON v.session_id=s.id AND v.role='replay-verifier'
 JOIN score_attestations sa ON sa.session_id=s.id AND sa.role=a.role
 JOIN score_attestations sv ON sv.session_id=s.id AND sv.role=v.role
 WHERE s.state='finished' AND p.status='finalized' AND r.terminal_receipt IS NOT NULL
 AND a.digest=v.digest AND a.domain_separator=v.domain_separator
 AND a.terminal_root=r.terminal_root AND v.terminal_root=r.terminal_root
 AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.session_id=s.id);
ALTER TABLE purchases ADD COLUMN seed_commitment TEXT;
ALTER TABLE purchases ADD COLUMN admission_nonce TEXT;
CREATE TABLE orphaned_purchases (
 entry_key TEXT PRIMARY KEY,
 evidence TEXT NOT NULL,
 recorded_at INTEGER NOT NULL
) STRICT;
