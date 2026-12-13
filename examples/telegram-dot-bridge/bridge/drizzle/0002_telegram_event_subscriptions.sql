CREATE TABLE IF NOT EXISTS telegram_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  expires INTEGER NOT NULL,
  verified_until INTEGER NOT NULL,
  previous_secret TEXT,
  previous_until INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS telegram_event_subscriptions_expires
ON telegram_event_subscriptions (expires);
