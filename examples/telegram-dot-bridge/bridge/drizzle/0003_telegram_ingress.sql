CREATE TABLE IF NOT EXISTS telegram_ingress_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_offset INTEGER NOT NULL,
  last_update_at INTEGER NOT NULL,
  last_cleanup_at INTEGER NOT NULL DEFAULT 0,
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS telegram_ingress_inbox (
  update_id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind = 'human'),
  text TEXT,
  parent_text TEXT,
  received_at INTEGER NOT NULL,
  reply_state TEXT NOT NULL DEFAULT 'pending',
  reply_source TEXT,
  reply_message_id INTEGER,
  event_state TEXT NOT NULL DEFAULT 'pending',
  event_attempts INTEGER NOT NULL DEFAULT 0,
  event_next_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS telegram_ingress_pending
ON telegram_ingress_inbox (kind, reply_state, event_state, event_next_at);

CREATE INDEX IF NOT EXISTS telegram_ingress_age ON telegram_ingress_inbox (received_at);
