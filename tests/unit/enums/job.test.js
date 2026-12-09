import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('JOB', () => {
  test('names the scheduled jobs of the worker, those of the core among them, each name being its value in upper case with an underscore for the dot', () => {
    assert.partialDeepStrictEqual(JOB, {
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
    assert.ok(Object.isFrozen(JOB));
    Object.entries(JOB).forEach(([name, job]) => assert.equal(name, job.replaceAll('.', '_').toUpperCase()));
  });
});

describe('JOB_RUN_STATUS', () => {
  test('names the states of a run of a job, a slot skipped while the run before it was under way among them, each name being its value in upper case', () => {
    assert.deepEqual(JOB_RUN_STATUS, {
      RUNNING: 'running',
      DONE: 'done',
      FAILED: 'failed',
      SKIPPED: 'skipped',
    });
    assert.ok(Object.isFrozen(JOB_RUN_STATUS));
    Object.entries(JOB_RUN_STATUS).forEach(([name, status]) => assert.equal(name, status.toUpperCase()));
  });
});
