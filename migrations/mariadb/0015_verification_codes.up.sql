-- Every write of a row goes by its id, FORCE INDEX (PRIMARY): the cleanup locks old rows through
-- idx_verification_codes_created and their primary key, and a write that reached them through another index first would
-- take the locks in the reverse order. idx_verification_codes_user serves the codes of a user (the live one, the cooldown,
-- the daily cap) and the foreign key; idx_verification_codes_address the codes an address takes from other users.
CREATE TABLE verification_codes (
  id UUID NOT NULL DEFAULT UUID_v7(),
  user_id UUID NULL COMMENT 'NULL once the user is deleted: the code still counts for its mailbox until the cleanup',
  contact_type VARCHAR(16) NOT NULL COMMENT 'A contact type of the code: the code gives the set, so there is no CHECK',
  address_hash VARCHAR(64) NOT NULL COMMENT 'SHA-256, in hex, of the mailbox the code went to, without the tag after "+"',
  code_hash VARCHAR(64) NOT NULL COMMENT 'SHA-256, in hex, of "<user id>:<address>:<code>": the code is never stored, and it confirms that address for that user alone',
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'The wrong codes typed',
  expires_at DATETIME(3) NOT NULL,
  used_at DATETIME(3) NULL COMMENT 'When the code confirmed its address, was used up by wrong codes or was replaced by a newer one; NULL while it may be typed',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_verification_codes_user (user_id, created_at),
  KEY idx_verification_codes_address (address_hash, created_at),
  KEY idx_verification_codes_created (created_at),
  CONSTRAINT fk_verification_codes_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='One-time codes that confirm a contact of a user: one of a contact type may be typed at a time';
