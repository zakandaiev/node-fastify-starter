ALTER TABLE users
  ADD COLUMN email_undeliverable_at DATETIME(3) NULL COMMENT 'When the mail server refused the confirmed email for good; NULL once a delivery or a confirmation succeeds' AFTER email_verified_at;
