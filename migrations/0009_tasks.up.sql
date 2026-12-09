-- idx_tasks_ready serves the claim, the recovery of a lease that has ended and the watch for stuck rows, as
-- idx_notifications_ready does for the notifications.
CREATE TABLE tasks (
  id UUID NOT NULL DEFAULT UUID_v7(),
  type VARCHAR(64) NOT NULL COMMENT 'A type of the tasks in the code: the code gives the set, so there is no CHECK',
  user_id UUID NULL COMMENT 'The user the task is about, deleted with them; NULL for a task about no user',
  payload JSON NOT NULL,
  dedup_key VARCHAR(255) NULL COMMENT 'The key of the event that made the task: the event repeated makes no second row',
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status COLLATE utf8mb4_nopad_bin IN ('pending', 'processing', 'done', 'failed', 'cancelled')),
  attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'The attempts started: a claim counts one',
  next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'When a pending row is due; when the lease of a processing row ends',
  claim_token UUID NULL COMMENT 'The claim that holds a processing row',
  done_at DATETIME(3) NULL,
  last_error VARCHAR(500) NULL COMMENT 'Why the last attempt failed or the row was cancelled, cut short and masked',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_tasks_dedup_key (dedup_key),
  KEY idx_tasks_ready (status, next_attempt_at),
  KEY idx_tasks_user (user_id),
  CONSTRAINT fk_tasks_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='One-off tasks of the worker, kept and claimed as the notifications are';
