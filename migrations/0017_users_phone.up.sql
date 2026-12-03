ALTER TABLE users
  ADD COLUMN phone VARCHAR(16) NULL COMMENT 'E.164 with its "+", written only once a code confirms it: no query finds a user by it, and two accounts may hold one number' AFTER email_undeliverable_at,
  ADD COLUMN phone_verified_at DATETIME(3) NULL AFTER phone;
