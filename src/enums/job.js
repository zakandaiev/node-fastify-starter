export const JOB = Object.freeze({
  OUTBOX_STUCK_CHECK: 'outbox.stuck_check',
  SESSION_CLEANUP: 'session.cleanup',
  NOTIFICATION_CLEANUP: 'notification.cleanup',
  TASK_CLEANUP: 'task.cleanup',
  STORAGE_CLEANUP: 'storage.cleanup',
  JOB_RUN_CLEANUP: 'job_run.cleanup',
  VERIFICATION_CODE_CLEANUP: 'verification_code.cleanup',
  SIGN_IN_CODE_CLEANUP: 'sign_in_code.cleanup',
  PUSH_SUBSCRIPTION_CLEANUP: 'push_subscription.cleanup',
  ALERT_CANARY: 'alert.canary',
});
