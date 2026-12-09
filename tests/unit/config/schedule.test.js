import { createConfig } from '#config/index.js';
import { createScheduleConfig } from '#config/schedule.js';
import { JOB } from '#enums/job.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const DAILY = '1d';
const MONDAY = 1;
const CANARY_HOUR = 9;

const ROW_CLEANUP = Object.freeze({ timeout: '10m', batchSize: 1000, maxBatches: 100 });

const SCHEDULE = Object.freeze({
  tickInterval: '15s',
  tickStaleAfter: '1m',
  finishGrace: '1m',
  jobs: {
    [JOB.OUTBOX_STUCK_CHECK]: { schedule: { every: '5m' }, timeout: '1m' },
    [JOB.SESSION_CLEANUP]: { schedule: { dailyAt: '03:10' }, ...ROW_CLEANUP, keepFor: '30d' },
    [JOB.NOTIFICATION_CLEANUP]: { schedule: { dailyAt: '03:20' }, ...ROW_CLEANUP, keepFor: '90d' },
    [JOB.TASK_CLEANUP]: { schedule: { dailyAt: '03:30' }, ...ROW_CLEANUP, keepFor: '30d' },
    [JOB.STORAGE_CLEANUP]: {
      schedule: { dailyAt: '03:40' }, timeout: '20m', batchSize: 500, maxBatches: 200, minAge: '1d',
    },
    [JOB.JOB_RUN_CLEANUP]: { schedule: { dailyAt: '03:50' }, ...ROW_CLEANUP, keepFor: '30d' },
    [JOB.VERIFICATION_CODE_CLEANUP]: { schedule: { dailyAt: '04:00' }, ...ROW_CLEANUP, keepFor: '1d' },
    [JOB.SIGN_IN_CODE_CLEANUP]: { schedule: { dailyAt: '04:10' }, ...ROW_CLEANUP, keepFor: '1d' },
    [JOB.PUSH_SUBSCRIPTION_CLEANUP]: { schedule: { every: '1h' }, ...ROW_CLEANUP },
    [JOB.ALERT_CANARY]: { schedule: { every: '1w', offset: '105h' }, timeout: '5m' },
  },
});

function buildConfig(env) {
  return createConfig(createTestEnv(env));
}

function readPeriodMs({ every = DAILY }) {
  return convertStringToMs(every);
}

describe('config.schedule', () => {
  test('takes nothing from env: it is the same in every mode', () => {
    const schedule = createScheduleConfig();

    assert.deepEqual(buildConfig({ APP_MODE: 'prod' }).schedule, schedule);
    assert.deepEqual(buildConfig({ APP_MODE: 'dev' }).schedule, schedule);
  });

  test('is frozen with every job, its schedule and its settings', () => {
    assert.ok(isDeepFrozen(createScheduleConfig()));
    assert.ok(isDeepFrozen(buildConfig().schedule));
  });

  test('ticks every 15 seconds, and runs each job of the core on its schedule with its timeout and its batches: the stuck check every 5 minutes, the cleanups at night ten minutes apart but that of the devices of ended sessions every hour, the canary once a week', () => {
    const schedule = createScheduleConfig();

    assert.deepEqual({ ...schedule, jobs: null }, { ...SCHEDULE, jobs: null });
    Object.entries(SCHEDULE.jobs).forEach(([name, job]) => assert.deepEqual(schedule.jobs[name], job, name));
  });

  test('has the settings of every job of JOB and of no other: a job without them would be off', () => {
    assert.deepEqual(Object.keys(createScheduleConfig().jobs).toSorted(), Object.values(JOB).toSorted());
  });

  test('takes a scheduler for down only when its last tick ended longer ago than the wait between two ticks', () => {
    const { tickInterval, tickStaleAfter } = createScheduleConfig();

    assert.ok(convertStringToMs(tickStaleAfter) > convertStringToMs(tickInterval));
  });

  test('keeps a run longer than the period of every job: the run of a slot that is still current is never cleaned up', () => {
    const { jobs } = createScheduleConfig();
    const keepForMs = convertStringToMs(jobs[JOB.JOB_RUN_CLEANUP].keepFor);

    Object.entries(jobs).forEach(([job, { schedule }]) => assert.ok(readPeriodMs(schedule) < keepForMs, job));
  });

  test('leaves a file alone longer than a task under its lease, or a request with its transaction, may take to write the row that names it', () => {
    const {
      schedule, worker, app, db,
    } = buildConfig();
    const minAgeMs = convertStringToMs(schedule.jobs[JOB.STORAGE_CLEANUP].minAge);

    assert.ok(minAgeMs > convertStringToMs(worker.lease));
    assert.ok(minAgeMs > convertStringToMs(app.requestTimeout) + convertStringToMs(db.transactionTimeout));
  });

  test('keeps a code at least as long as the window of the daily caps of verification: they count the codes of that window, whatever became of them', () => {
    const { schedule, verification } = buildConfig();

    assert.ok(convertStringToMs(schedule.jobs[JOB.VERIFICATION_CODE_CLEANUP].keepFor) >= convertStringToMs(verification.dailyWindow));
  });

  test('looks for stuck rows more often than a row waits to be taken for stuck', () => {
    const { schedule, worker } = buildConfig();

    assert.ok(readPeriodMs(schedule.jobs[JOB.OUTBOX_STUCK_CHECK].schedule) < convertStringToMs(worker.stuckAfter));
  });

  test('sends the alert canary on Mondays at 09:00 UTC: the slots of a week count from 1970-01-01, a Thursday', () => {
    const slot = new Date(convertStringToMs(createScheduleConfig().jobs[JOB.ALERT_CANARY].schedule.offset));

    assert.deepEqual([slot.getUTCDay(), slot.getUTCHours(), slot.getUTCMinutes()], [MONDAY, CANARY_HOUR, 0]);
  });

  test('is replaced one value at a time by a test, its jobs kept', () => {
    const { schedule } = createTestConfig({ schedule: { tickInterval: '1s' } });

    assert.equal(schedule.tickInterval, '1s');
    assert.deepEqual(schedule.jobs, buildConfig().schedule.jobs);
    assert.ok(isDeepFrozen(schedule));
  });
});
