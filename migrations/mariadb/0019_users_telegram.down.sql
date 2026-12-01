ALTER TABLE users
  DROP KEY uq_users_telegram_link_hash,
  DROP KEY uq_users_telegram_chat_id,
  DROP COLUMN telegram_link_expires_at,
  DROP COLUMN telegram_link_hash,
  DROP COLUMN telegram_undeliverable_at,
  DROP COLUMN telegram_linked_at,
  DROP COLUMN telegram_chat_id;
