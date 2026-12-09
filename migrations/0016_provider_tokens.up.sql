-- uq_provider_tokens_identity_client keeps the last token of each client of an identity and serves its foreign key; the
-- revocations of a deleted user read the tokens of each identity through it.
CREATE TABLE provider_tokens (
  id UUID NOT NULL DEFAULT UUID_v7(),
  identity_id UUID NOT NULL,
  client_id VARCHAR(255) NOT NULL COMMENT 'The client the provider issued the token to, which its revocation names: the site or an app',
  refresh_token VARCHAR(1024) NOT NULL COMMENT 'The refresh token of the last sign-in of the identity through this client',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_provider_tokens_identity_client (identity_id, client_id),
  CONSTRAINT fk_provider_tokens_identity FOREIGN KEY (identity_id) REFERENCES user_identities (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Refresh tokens of providers whose grants go back when the user is deleted, one for each identity and client';
