-- uq_job_runs_job_slot decides each slot of a job once, whichever process claims it first, and finds the last run of a
-- job. idx_job_runs_status finds the runs under way, idx_job_runs_slot the old runs the cleanup removes.
CREATE TABLE job_runs (
  id UUID NOT NULL DEFAULT UUID_v7(),
  job VARCHAR(64) NOT NULL COMMENT 'A job of the schedule in the code: the code gives the set, so there is no CHECK',
  slot DATETIME(3) NOT NULL COMMENT 'The start of the slot the run is for; the moment of the claim for a run started by hand',
  status VARCHAR(16) NOT NULL CHECK (status COLLATE utf8mb4_nopad_bin IN ('running', 'done', 'failed', 'skipped')),
  started_at DATETIME(3) NULL COMMENT 'NULL for a slot skipped while the run before it was under way',
  deadline_at DATETIME(3) NULL COMMENT 'When a row still running is taken for abandoned: the timeout of the job and the grace to record itself',
  finished_at DATETIME(3) NULL,
  result JSON NULL COMMENT 'What a finished run did: its count, whether it stopped at its ceiling, where it stopped',
  error VARCHAR(500) NULL COMMENT 'Why the run failed, cut short and masked',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_job_runs_job_slot (job, slot),
  KEY idx_job_runs_status (status),
  KEY idx_job_runs_slot (slot)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin COMMENT='Runs of the scheduled jobs of the worker: one row for each slot of a job, kept until it is cleaned up';
