-- uq_users_telegram_chat_id finds the user of a chat that blocks the bot and keeps a chat to one account;
-- uq_users_telegram_link_hash finds the user of a deep link.
ALTER TABLE users
  ADD COLUMN telegram_chat_id BIGINT NULL COMMENT 'The private chat of the user with the bot, whose id is the id of their Telegram account; NULL until a deep link links one' CHECK (telegram_chat_id > 0) AFTER phone_verified_at,
  ADD COLUMN telegram_linked_at DATETIME(3) NULL COMMENT 'When the chat was linked' AFTER telegram_chat_id,
  ADD COLUMN telegram_undeliverable_at DATETIME(3) NULL COMMENT 'When the user blocked the bot in the chat; NULL once they unblock it or link a chat again' AFTER telegram_linked_at,
  ADD COLUMN telegram_link_hash VARCHAR(64) NULL COMMENT 'SHA-256, in hex, of the token of the one deep link that is current; NULL once it links a chat or a new one replaces it' AFTER telegram_undeliverable_at,
  ADD COLUMN telegram_link_expires_at DATETIME(3) NULL COMMENT 'When the deep link stops linking a chat' AFTER telegram_link_hash,
  ADD UNIQUE KEY uq_users_telegram_chat_id (telegram_chat_id),
  ADD UNIQUE KEY uq_users_telegram_link_hash (telegram_link_hash);
