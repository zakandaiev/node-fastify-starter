import { JOB } from '#enums/job.js';
import { freezeDeep } from '#utils/object.js';

export function createScheduleConfig() {
  return freezeDeep({
    // How often the scheduler of the worker reads the clock of the database: a due slot waits at most this long.
    tickInterval: '15s',

    // A scheduler whose last tick ended longer ago than this is down in the health of the worker: a tick hangs on a
    // database that stopped answering.
    tickStaleAfter: '1m',

    // A run past its timeout gets this long to end its batch and record itself; after it, a row still running is taken
    // for abandoned: its process stopped or hung.
    finishGrace: '1m',

    // A job has a schedule, { every, offset } or { dailyAt: 'HH:MM' } in UTC, and the time one run may take. A job that
    // works in batches has the rows of a batch and the batches of a run: what is left past them waits for the next slot.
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

        // After its refresh token can no longer be used: a revoked session expires as a live one does.
        keepFor: '30d',
      },
      [JOB.NOTIFICATION_CLEANUP]: {
        schedule: { dailyAt: '03:20' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,

        // After the row reached its final status: the web notifications of the inbox go with the others.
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

        // After the code was sent: not shorter than config.verification.dailyWindow, whose caps count these rows.
        keepFor: '1d',
      },
      [JOB.SIGN_IN_CODE_CLEANUP]: {
        schedule: { dailyAt: '04:10' },
        timeout: '10m',
        batchSize: 1000,
        maxBatches: 100,

        // After the code expired: nobody can exchange it by then, and a day of them is left to look into a failed sign-in.
        keepFor: '1d',
      },
      [JOB.PUSH_SUBSCRIPTION_CLEANUP]: {
        // Every hour, not at night: the token of a device whose session has ended goes within the hour.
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
