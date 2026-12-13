CREATE TABLE IF NOT EXISTS doorbell_probe_subscriptions (
  id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  expires INTEGER NOT NULL,
  fired INTEGER NOT NULL DEFAULT 0
);
