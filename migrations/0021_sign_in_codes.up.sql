-- Every write of a row goes by its id: the exchange deletes a code by its primary key after the lock of its user, and
-- the cleanup locks old rows through idx_sign_in_codes_expires and their primary key. idx_sign_in_codes_user serves the
-- foreign key alone; a code is found by its hash.
CREATE TABLE sign_in_codes (
  id UUID NOT NULL DEFAULT UUID_v7(),
  user_id UUID NOT NULL,
  code_hash VARCHAR(64) NOT NULL COMMENT 'SHA-256, in hex, of the code the deep link carried: the code is never stored',
  code_challenge VARCHAR(43) NOT NULL COMMENT 'The PKCE S256 challenge of the app, in base64url: only its verifier exchanges the code',
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_sign_in_codes_code_hash (code_hash),
  KEY idx_sign_in_codes_user (user_id),
  KEY idx_sign_in_codes_expires (expires_at),
  CONSTRAINT fk_sign_in_codes_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='One-time codes that hand the sign-in of a native app from the system browser to the app: each is exchanged once for a session';
