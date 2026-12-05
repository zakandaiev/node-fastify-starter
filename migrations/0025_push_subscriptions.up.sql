-- A send reads the devices of a user through idx_push_subscriptions_user, which serves its foreign key too.
-- uq_push_subscriptions_session keeps one device to a session and serves the foreign key of the session, whose delete
-- takes the row along; uq_push_subscriptions_token_hash keeps a device under one session: a registration under another
-- moves it there. The delete of a device its provider has forgotten and the cleanup go by the primary key.
CREATE TABLE push_subscriptions (
  id UUID NOT NULL DEFAULT UUID_v7(),
  user_id UUID NOT NULL,
  session_id UUID NOT NULL COMMENT 'The session the device registered under: a push goes to the device only while it is live',
  provider VARCHAR(16) NOT NULL COMMENT 'A push provider of the code, the one the device is registered with: the code gives the set, so there is no CHECK',
  token VARCHAR(4096) NOT NULL COMMENT 'What the provider knows the device by, its registration token',
  token_hash VARCHAR(64) NOT NULL COMMENT 'SHA-256, in hex, of the token, which is too long for an index: a device is kept once, under the session that registered it last',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_push_subscriptions_session (session_id),
  UNIQUE KEY uq_push_subscriptions_token_hash (token_hash),
  KEY idx_push_subscriptions_user (user_id),
  CONSTRAINT fk_push_subscriptions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_push_subscriptions_session FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Devices that take the pushes of their user, one for a session at most: each gets them while its session is live';
