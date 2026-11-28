CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE purchases (
 entry_key TEXT PRIMARY KEY,
 chain_id INTEGER NOT NULL CHECK(chain_id = 1),
 contract TEXT NOT NULL,
 tx_hash TEXT NOT NULL,
 log_index INTEGER NOT NULL CHECK(log_index >= 0),
 block_hash TEXT NOT NULL,
 block_number INTEGER NOT NULL CHECK(block_number >= 0),
 wallet TEXT NOT NULL,
 epoch TEXT NOT NULL,
 royal INTEGER NOT NULL CHECK(royal IN (0,1)),
 royal_evidence TEXT NOT NULL,
 finality_evidence TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('finalized','reorged')),
 registered_at INTEGER NOT NULL,
 UNIQUE(chain_id, tx_hash, log_index)
) STRICT;
CREATE TABLE sessions (
 id TEXT PRIMARY KEY,
 entry_key TEXT NOT NULL UNIQUE REFERENCES purchases(entry_key),
 wallet TEXT NOT NULL,
 epoch TEXT NOT NULL,
 royal INTEGER NOT NULL CHECK(royal IN (0,1)),
 seed_commitment TEXT NOT NULL,
 rules_version TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('active','disconnected','finished','expired','invalidated')),
 generation INTEGER NOT NULL CHECK(generation >= 1),
 ack_tick INTEGER NOT NULL DEFAULT 0 CHECK(ack_tick >= 0),
 ack_seq INTEGER NOT NULL DEFAULT 0 CHECK(ack_seq >= 0),
 last_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_seq >= ack_seq),
 last_input_tick INTEGER NOT NULL DEFAULT 0,
 checkpoint TEXT NOT NULL,
 lease_until INTEGER NOT NULL,
 grace_deadline INTEGER,
 reconnect_used INTEGER NOT NULL DEFAULT 0 CHECK(reconnect_used IN (0,1)),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 terminal_at INTEGER,
 terminal TEXT,
 replay_digest TEXT,
 attestation_status TEXT NOT NULL DEFAULT 'pending' CHECK(attestation_status IN ('pending','accepted','rejected','revoked')),
 CHECK((terminal IS NULL AND terminal_at IS NULL AND replay_digest IS NULL) OR
       (terminal IS NOT NULL AND terminal_at IS NOT NULL AND replay_digest IS NOT NULL))
) STRICT;
CREATE TABLE inputs (
 session_id TEXT NOT NULL REFERENCES sessions(id),
 seq INTEGER NOT NULL CHECK(seq > 0),
 tick INTEGER NOT NULL CHECK(tick > 0),
 action TEXT NOT NULL CHECK(action IN ('jump','duck_start','duck_end')),
 PRIMARY KEY(session_id, seq)
) STRICT;
CREATE TABLE operations (
 session_id TEXT NOT NULL REFERENCES sessions(id),
 request_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 payload TEXT NOT NULL,
 response TEXT NOT NULL,
 PRIMARY KEY(session_id, request_id)
) STRICT;
CREATE TABLE attestations (
 session_id TEXT PRIMARY KEY REFERENCES sessions(id),
 decision TEXT NOT NULL CHECK(decision IN ('accepted','rejected')),
 replay_digest TEXT NOT NULL,
 verifier_id TEXT NOT NULL,
 signature TEXT NOT NULL,
 evidence TEXT NOT NULL,
 recorded_at INTEGER NOT NULL
) STRICT;
CREATE TABLE events (
 id INTEGER PRIMARY KEY,
 session_id TEXT REFERENCES sessions(id),
 entry_key TEXT REFERENCES purchases(entry_key),
 kind TEXT NOT NULL,
 at INTEGER NOT NULL,
 evidence TEXT NOT NULL
) STRICT;
CREATE TABLE disputes (
 session_id TEXT NOT NULL REFERENCES sessions(id),
 dispute_id TEXT NOT NULL,
 evidence TEXT NOT NULL,
 opened_at INTEGER NOT NULL,
 PRIMARY KEY(session_id, dispute_id)
) STRICT;
CREATE INDEX sessions_expiry ON sessions(state, lease_until, grace_deadline);
CREATE INDEX sessions_epoch ON sessions(epoch, state, attestation_status);
CREATE INDEX events_session ON events(session_id, id);
