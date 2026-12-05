-- idx_{{table}}_user serves the list of a user, newest first, and the foreign key.
CREATE TABLE {{table}} (
  id UUID NOT NULL DEFAULT UUID_v7(),
  user_id UUID NOT NULL,
  title VARCHAR(200) COLLATE utf8mb4_uca1400_ai_ci NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_{{table}}_user (user_id, created_at),
  CONSTRAINT fk_{{table}}_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='{{Nouns}} of users: each row belongs to one user';
