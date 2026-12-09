import { JOB } from '#enums/job.js';
import { freezeDeep } from '#utils/object.js';

export function createScheduleConfig() {
  return freezeDeep({
    tickInterval: '15s',

    tickStaleAfter: '1m',

    finishGrace: '1m',

    // A schedule is { every, offset } or { dailyAt: 'HH:MM' }, in UTC.
    jobs: {
      [JOB.OUTBOX_STUCK_CHECK]: {
        schedule: { every: '5m' },
        timeout: '1m',
      },
      [JOB.SESSION_CLEANUP]: {
        schedule: { dailyAt: '03:10' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,
        keepFor: '30d',
      },
      [JOB.NOTIFICATION_CLEANUP]: {
        schedule: { dailyAt: '03:20' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,
        keepFor: '90d',
      },
      [JOB.TASK_CLEANUP]: {
        schedule: { dailyAt: '03:30' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,
        keepFor: '30d',
      },
      [JOB.STORAGE_CLEANUP]: {
        schedule: { dailyAt: '03:40' },
        timeout: '20m',
        batchSize: 500,
        maxBatches: 200,

        // A younger file may belong to a request or a task that has not committed its row yet.
        minAge: '1d',
      },
      [JOB.JOB_RUN_CLEANUP]: {
        schedule: { dailyAt: '03:50' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,

        // Longer than the period of every job: the run of a slot that is still current stays, or the slot would run again.
        keepFor: '30d',
      },
      [JOB.VERIFICATION_CODE_CLEANUP]: {
        schedule: { dailyAt: '04:00' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,

        // Not shorter than config.verification.dailyWindow, whose caps count these rows.
        keepFor: '1d',
      },
      [JOB.SIGN_IN_CODE_CLEANUP]: {
        schedule: { dailyAt: '04:10' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,
        keepFor: '1d',
      },
      [JOB.PUSH_SUBSCRIPTION_CLEANUP]: {
        schedule: { every: '1h' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,
      },
      [JOB.ALERT_CANARY]: {
        // Mondays at 09:00: the slots of "every" count from 1970-01-01, a Thursday.
        schedule: { every: '1w', offset: '105h' },
        timeout: '5m',
      },
    },
  });
}
