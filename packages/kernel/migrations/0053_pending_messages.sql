-- Durable pending-message queue (MP6): messages posted while a session
-- already has an active Run wait here in FIFO order (position) and are
-- promoted to normal Turns + queued Runs once the session is idle.
-- Additive: no existing table/index changes, active-run invariant intact.
CREATE TABLE pending_messages (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id),
  position         INTEGER NOT NULL CHECK (position >= 1),
  input_json       TEXT NOT NULL,
  frozen_context   TEXT NOT NULL,
  strategy         TEXT NOT NULL,
  select_on_success INTEGER NOT NULL CHECK (select_on_success IN (0, 1)),
  created_at       INTEGER NOT NULL,
  UNIQUE (session_id, position),
  CHECK (json_valid(input_json)),
  CHECK (json_valid(frozen_context))
) STRICT;

CREATE INDEX idx_pending_messages_session_position
  ON pending_messages(session_id, position);
