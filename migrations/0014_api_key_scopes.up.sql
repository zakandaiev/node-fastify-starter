CREATE TABLE api_key_scopes (
  api_key_id UUID NOT NULL,
  scope VARCHAR(64) NOT NULL COMMENT 'An action code of the scope catalog in the code: there is no table of scopes, and a key holds no wildcard',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (api_key_id, scope),
  CONSTRAINT fk_api_key_scopes_api_key FOREIGN KEY (api_key_id) REFERENCES api_keys (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Scopes each API key holds, never wider than its user';
