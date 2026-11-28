-- Migration 002 (protocol v2): explicit jump_start/jump_end persistence.
-- Legacy 'jump' rows (v1 one-tick tap) are kept byte-for-byte so v1 replay digests stay reproducible.
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt inside the migration transaction.
CREATE TABLE inputs_v2 (
 session_id TEXT NOT NULL REFERENCES sessions(id),
 seq INTEGER NOT NULL CHECK(seq > 0),
 tick INTEGER NOT NULL CHECK(tick > 0),
 action TEXT NOT NULL CHECK(action IN ('jump','jump_start','jump_end','duck_start','duck_end')),
 PRIMARY KEY(session_id, seq)
) STRICT;
INSERT INTO inputs_v2(session_id, seq, tick, action) SELECT session_id, seq, tick, action FROM inputs ORDER BY session_id, seq;
DROP TABLE inputs;
ALTER TABLE inputs_v2 RENAME TO inputs;
INSERT INTO store_meta(key, value) VALUES ('input_encoding', 'held-events/2');
