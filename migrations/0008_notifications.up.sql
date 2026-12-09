-- idx_notifications_ready serves the claim of the worker, the recovery of an ended lease and the watch for stuck rows,
-- each read in the order of the index: a claim sorted another way would lock every ready row, not only those it takes.
-- idx_notifications_inbox serves the list of a user and the foreign key; a delivery report finds its row by its id.
CREATE TABLE notifications (
  id UUID NOT NULL DEFAULT UUID_v7(),
  user_id UUID NOT NULL,
  channel VARCHAR(16) NOT NULL COMMENT 'A channel of the notifications in the code: the code gives the set, so there is no CHECK',
  provider VARCHAR(32) NULL COMMENT 'The provider that took the message of a channel with providers; NULL for the others and until it is sent',
  provider_message_id VARCHAR(128) NULL COMMENT 'The id the provider gave the message, for its support and console',
  type VARCHAR(64) NOT NULL COMMENT 'A type of the notifications in the code: the code gives the set, so there is no CHECK',
  payload JSON NOT NULL COMMENT 'What the template renders; its secret is erased once the row is final',
  dedup_key VARCHAR(255) NULL COMMENT 'The key of the event and the channel of the row: the event repeated makes no second row',
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status COLLATE utf8mb4_nopad_bin IN ('pending', 'processing', 'sent', 'failed', 'cancelled')),
  attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'The attempts started: a claim counts one',
  next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'When a pending row is due; when the lease of a processing row ends',
  claim_token UUID NULL COMMENT 'The claim that holds a processing row',
  sent_at DATETIME(3) NULL,
  delivered_at DATETIME(3) NULL COMMENT 'When a delivery report of the provider said the message reached its recipient',
  undelivered_at DATETIME(3) NULL COMMENT 'When a delivery report of the provider said the message never reached its recipient',
  read_at DATETIME(3) NULL COMMENT 'When the user read a row of the web channel; NULL while it is unread',
  last_error VARCHAR(500) NULL COMMENT 'Why the last attempt failed or the row was cancelled, cut short and masked',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_notifications_dedup_key (dedup_key),
  KEY idx_notifications_ready (status, next_attempt_at),
  KEY idx_notifications_inbox (user_id, channel, created_at),
  CONSTRAINT fk_notifications_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Notifications, a row for each channel: the outbox of the worker, the inbox of the user and the state of the delivery at once';
