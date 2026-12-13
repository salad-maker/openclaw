ALTER TABLE telegram_event_subscriptions
ADD COLUMN event_name TEXT NOT NULL DEFAULT 'dot.telegram_message';

CREATE INDEX telegram_event_subscriptions_event_expires
ON telegram_event_subscriptions (event_name, expires);
