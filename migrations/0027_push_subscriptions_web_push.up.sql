ALTER TABLE push_subscriptions
  MODIFY COLUMN token VARCHAR(4096) NOT NULL COMMENT 'What the provider knows the device by: the registration token of FCM, the endpoint of Web Push',
  ADD COLUMN p256dh VARCHAR(87) NULL COMMENT 'The public key of the browser a push of Web Push is encrypted to, in base64url; NULL for FCM' AFTER token_hash,
  ADD COLUMN auth VARCHAR(22) NULL COMMENT 'The secret of the browser a push of Web Push is encrypted with, in base64url; NULL for FCM' AFTER p256dh,
  ADD COLUMN vapid_key_hash VARCHAR(64) NULL COMMENT 'SHA-256, in hex, of the public key of the app the browser subscribed with: its push service refuses a push signed with another; NULL for FCM' AFTER auth;
