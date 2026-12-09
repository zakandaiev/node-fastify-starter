-- idx_users_avatar_key serves the storage cleanup: it asks which keys of a batch a user still names.
-- uq_users_telegram_chat_id finds the user of a chat that blocks the bot and keeps a chat to one account;
-- uq_users_telegram_link_hash finds the user of a deep link.
CREATE TABLE users (
  id UUID NOT NULL DEFAULT UUID_v7(),
  email VARCHAR(254) NULL COMMENT 'Trimmed, in lower case and NFC: the code normalizes it before a write and a search',
  email_verified_at DATETIME(3) NULL,
  email_undeliverable_at DATETIME(3) NULL COMMENT 'When the mail server refused the confirmed email for good; NULL once a delivery or a confirmation succeeds',
  phone VARCHAR(16) NULL COMMENT 'E.164 with its "+", written only once a code confirms it: no query finds a user by it, and two accounts may hold one number',
  phone_verified_at DATETIME(3) NULL,
  telegram_chat_id BIGINT NULL COMMENT 'The private chat of the user with the bot, whose id is the id of their Telegram account; NULL until a deep link links one' CHECK (telegram_chat_id > 0),
  telegram_linked_at DATETIME(3) NULL COMMENT 'When the chat was linked',
  telegram_undeliverable_at DATETIME(3) NULL COMMENT 'When the user blocked the bot in the chat; NULL once they unblock it or link a chat again',
  telegram_link_hash VARCHAR(64) NULL COMMENT 'SHA-256, in hex, of the token of the one deep link that is current; NULL once it links a chat or a new one replaces it',
  telegram_link_expires_at DATETIME(3) NULL COMMENT 'When the deep link stops linking a chat',
  first_name VARCHAR(100) COLLATE utf8mb4_uca1400_ai_ci NULL,
  last_name VARCHAR(100) COLLATE utf8mb4_uca1400_ai_ci NULL,
  locale VARCHAR(35) NULL COMMENT 'BCP 47 language tag; NULL until the user chooses one',
  timezone VARCHAR(64) NULL COMMENT 'IANA time zone, for notifications only; NULL until the user chooses one',
  is_email_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip email',
  is_sms_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip SMS',
  is_telegram_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip Telegram',
  is_push_muted BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'The notifications the user may silence skip push',
  avatar_key VARCHAR(64) NULL COMMENT 'The key of the avatar in the upload storage, not its URL: the URL follows the address of the app; NULL without an avatar',
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status COLLATE utf8mb4_nopad_bin IN ('active', 'blocked')),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email),
  UNIQUE KEY uq_users_telegram_chat_id (telegram_chat_id),
  UNIQUE KEY uq_users_telegram_link_hash (telegram_link_hash),
  KEY idx_users_avatar_key (avatar_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='People who sign in; a row is deleted for real, with its identities and memberships';
