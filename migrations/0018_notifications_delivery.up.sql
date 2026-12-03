-- A delivery report finds its row by the id the signed address of its callback carries: no index of a provider id.
ALTER TABLE notifications
  ADD COLUMN provider VARCHAR(32) NULL COMMENT 'The provider that took the message of a channel with providers; NULL for the others and until it is sent' AFTER channel,
  ADD COLUMN provider_message_id VARCHAR(128) NULL COMMENT 'The id the provider gave the message, for its support and console' AFTER provider,
  ADD COLUMN delivered_at DATETIME(3) NULL COMMENT 'When a delivery report of the provider said the message reached its recipient' AFTER sent_at,
  ADD COLUMN undelivered_at DATETIME(3) NULL COMMENT 'When a delivery report of the provider said the message never reached its recipient' AFTER delivered_at;
