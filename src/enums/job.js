export const JOB = Object.freeze({
  OUTBOX_STUCK_CHECK: 'outbox.stuck_check',
  SESSION_CLEANUP: 'session.cleanup',
  NOTIFICATION_CLEANUP: 'notification.cleanup',
  TASK_CLEANUP: 'task.cleanup',
  STORAGE_CLEANUP: 'storage.cleanup',
  JOB_RUN_CLEANUP: 'job_run.cleanup',
  ALERT_CANARY: 'alert.canary',
});
