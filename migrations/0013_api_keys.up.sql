-- A key is found by its hash alone. A write of one key goes by its id; a block deletes the keys of a user through
-- idx_api_keys_user, under the lock of the user. That index serves the list, the cap and the foreign key too;
-- last_used_at and updated_at are in no index, so a touch of a key changes no column of one.
CREATE TABLE api_keys (
  id UUID NOT NULL DEFAULT UUID_v7(),
  user_id UUID NOT NULL,
  name VARCHAR(100) COLLATE utf8mb4_uca1400_ai_ci NOT NULL,
  key_hash VARCHAR(64) NOT NULL COMMENT 'SHA-256, in hex, of the key: the key is shown once, in the answer of its creation, and never stored',
  last_used_at DATETIME(3) NULL COMMENT 'When a request last used the key, to within config.apiKey.touchInterval; NULL until its first use',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_api_keys_key_hash (key_hash),
  KEY idx_api_keys_user (user_id, created_at),
  CONSTRAINT fk_api_keys_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Keys of service-to-service integrations: each acts for its user within its scopes and what the user holds';
