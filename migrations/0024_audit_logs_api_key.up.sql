ALTER TABLE audit_logs
  ADD COLUMN api_key_id UUID NULL COMMENT 'The API key the actor acted by, kept once the key is deleted; NULL for a session and for the system' AFTER actor_id;
