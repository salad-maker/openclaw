CREATE TABLE IF NOT EXISTS telegram_peer_anchors (
  message_id INTEGER PRIMARY KEY,
  root_id INTEGER NOT NULL,
  remaining INTEGER NOT NULL CHECK (remaining BETWEEN 0 AND 3),
  posted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  claimed_update_id INTEGER UNIQUE
);

CREATE INDEX IF NOT EXISTS telegram_peer_anchor_expiry
ON telegram_peer_anchors (expires_at);

CREATE TABLE IF NOT EXISTS telegram_peer_inbox (
  update_id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL UNIQUE,
  parent_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  event_state TEXT NOT NULL DEFAULT 'pending' CHECK (event_state IN ('pending','accepted','failed')),
  event_attempts INTEGER NOT NULL DEFAULT 0,
  event_next_at INTEGER NOT NULL DEFAULT 0,
  reply_state TEXT NOT NULL DEFAULT 'pending' CHECK (reply_state IN ('pending','sending','posted','uncertain')),
  reply_message_id INTEGER
);

CREATE INDEX IF NOT EXISTS telegram_peer_inbox_age
ON telegram_peer_inbox (received_at);

CREATE INDEX IF NOT EXISTS telegram_peer_pending
ON telegram_peer_inbox (event_state, reply_state, event_next_at);
