ALTER TABLE users
  ADD COLUMN is_email_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip email' AFTER timezone,
  ADD COLUMN is_sms_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip SMS' AFTER is_email_muted,
  ADD COLUMN is_telegram_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip Telegram' AFTER is_sms_muted;
