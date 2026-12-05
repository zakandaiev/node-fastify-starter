ALTER TABLE push_subscriptions
  DROP COLUMN vapid_key_hash,
  DROP COLUMN auth,
  DROP COLUMN p256dh,
  MODIFY COLUMN token VARCHAR(4096) NOT NULL COMMENT 'What the provider knows the device by, its registration token';
