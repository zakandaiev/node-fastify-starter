ALTER TABLE users
  ADD COLUMN is_push_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip push' AFTER is_telegram_muted;
