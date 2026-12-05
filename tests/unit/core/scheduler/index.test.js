import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { assertScheduleConfig, runJobOnce, startScheduler } from '#core/scheduler/index.js';
import { JOB } from '#enums/job.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { convertMsToString, convertStringToMs } from '#utils/date.js';
import { omit } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CLEANUP_SETTINGS = Object.freeze(['batchSize', 'maxBatches', 'keepFor']);
const ENDED_CLEANUP_SETTINGS = Object.freeze(['batchSize', 'maxBatches']);
const STORAGE_SETTINGS = Object.freeze(['batchSize', 'maxBatches', 'minAge']);
const OFF_REASON = 'no alert channel has its settings';

const DURATION_KEYS = Object.freeze(['tickInterval', 'tickStaleAfter', 'finishGrace']);
const UNREADABLE_DURATIONS = Object.freeze(['1 minute', undefined, 15]);
const NOT_COUNTS = Object.freeze([0, -1, 1.5, '10', null, undefined]);
const NOT_DURATIONS = Object.freeze(['0s', '30 days', 30, null, undefined]);

const DEFAULT_JOBS = createTestConfig().schedule.jobs;

function runNothing() {
  return assert.fail('A check of the config ran a job');
}

// The handlers of the jobs, as they are written: what each of them requires of its settings, and the switch of the canary.
const HANDLERS = Object.freeze({
  [JOB.OUTBOX_STUCK_CHECK]: { run: runNothing },
  [JOB.SESSION_CLEANUP]: { run: runNothing, requires: CLEANUP_SETTINGS },
  [JOB.NOTIFICATION_CLEANUP]: { run: runNothing, requires: CLEANUP_SETTINGS },
  [JOB.TASK_CLEANUP]: { run: runNothing, requires: CLEANUP_SETTINGS },
  [JOB.STORAGE_CLEANUP]: { run: runNothing, requires: STORAGE_SETTINGS },
  [JOB.JOB_RUN_CLEANUP]: { run: runNothing, requires: CLEANUP_SETTINGS },
  [JOB.VERIFICATION_CODE_CLEANUP]: { run: runNothing, requires: CLEANUP_SETTINGS },
  [JOB.SIGN_IN_CODE_CLEANUP]: { run: runNothing, requires: CLEANUP_SETTINGS },
  [JOB.PUSH_SUBSCRIPTION_CLEANUP]: { run: runNothing, requires: ENDED_CLEANUP_SETTINGS },
  [JOB.ALERT_CANARY]: { run: runNothing, isEnabled: () => false, offReason: OFF_REASON },
});

// A database that fails the test on its first statement: what is checked here must be decided before one goes.
const NO_DB = Object.freeze({
  query: () => assert.fail('A statement went to the database'),
});

// Each job of "jobs" over the settings of the app, merged key by key; null takes the job out.
function withJobs(jobs = {}) {
  return Object.fromEntries(Object.entries({ ...DEFAULT_JOBS, ...jobs })
    .filter(([, settings]) => settings !== null)
    .map(([name, settings]) => [name, { ...DEFAULT_JOBS[name], ...settings }]));
}

function configWith({ jobs, schedule = {}, ...sections } = {}) {
  return createTestConfig({ ...sections, schedule: { ...schedule, jobs: withJobs(jobs) } });
}

function assertRefused(sections, message, handlers = HANDLERS) {
  assert.throws(() => assertScheduleConfig(configWith(sections), { handlers }), { name: 'TypeError', message }, JSON.stringify(sections));
}

function openContext(config) {
  return createContext({ config, log: createLogger(config.logger), db: NO_DB });
}

describe('assertScheduleConfig', () => {
  test('takes the config of the app with the handlers of its jobs', () => {
    assert.equal(assertScheduleConfig(createTestConfig(), { handlers: HANDLERS }), true);
  });

  test('requires the result of createConfig() and handlers by the name of the job', () => {
    const config = createTestConfig();

    [
      undefined,
      null,
      {},
      { schedule: {} },
      { schedule: config.schedule },
      { ...config, schedule: { ...config.schedule, jobs: null } },
      omit(config, ['verification']),
    ].forEach((value) => {
      assert.throws(() => assertScheduleConfig(value, { handlers: HANDLERS }), /^TypeError: assertScheduleConfig\(config\) requires the result of createConfig\(\)$/);
    });
    [null, [], 'handlers', () => HANDLERS].forEach((handlers) => {
      assert.throws(() => assertScheduleConfig(config, { handlers }), /requires handlers: the handler of each job, by its name/);
    });
  });

  test('refuses a duration of the schedule nobody can read, and one of zero', () => {
    DURATION_KEYS.forEach((key) => UNREADABLE_DURATIONS.forEach((value) => {
      assert.throws(() => assertScheduleConfig(configWith({ schedule: { [key]: value } }), { handlers: HANDLERS }), TypeError, `${key}: ${value}`);
    }));
    DURATION_KEYS.forEach((key) => {
      assertRefused({ schedule: { [key]: '0s' } }, /^config\.schedule requires tickInterval, tickStaleAfter, finishGrace to be above zero$/);
    });
  });

  test('requires a scheduler to count as stale only after a tick has had its time', () => {
    assertRefused({ schedule: { tickInterval: '1m', tickStaleAfter: '1m' } }, /^config\.schedule requires tickStaleAfter to be longer than tickInterval$/);
    assertRefused({ schedule: { tickInterval: '2m', tickStaleAfter: '1m' } }, /tickStaleAfter to be longer than tickInterval/);
    assert.equal(assertScheduleConfig(configWith({ schedule: { tickInterval: '59.999s', tickStaleAfter: '1m' } }), { handlers: HANDLERS }), true);
  });

  test('keeps a job of JOB without settings off: the schedule may run none of them', () => {
    assert.equal(assertScheduleConfig(createTestConfig({ schedule: { jobs: {} } }), { handlers: {} }), true);
    assert.equal(assertScheduleConfig(createTestConfig({ schedule: { jobs: { [JOB.TASK_CLEANUP]: DEFAULT_JOBS[JOB.TASK_CLEANUP] } } }), { handlers: HANDLERS }), true);
  });

  test('refuses a job that is none of JOB and a job of JOB that has no handler', () => {
    assertRefused({ jobs: { 'task.purge': { schedule: { every: '1h' }, timeout: '1m' } } }, /^config\.schedule\.jobs has "task\.purge", which is none of JOB: outbox\.stuck_check, /);
    assertRefused({}, /^config\.schedule\.jobs\["alert\.canary"\] has no handler to run it$/, omit(HANDLERS, [JOB.ALERT_CANARY]));
    assert.throws(() => assertScheduleConfig(createTestConfig(), { handlers: {} }), /^TypeError: config\.schedule\.jobs\["outbox\.stuck_check"\] has no handler to run it$/);
  });

  test('refuses a handler without run, with a setting it cannot require, with a switch that gives no reason, or that says it resumes with no boolean', () => {
    const name = JOB.TASK_CLEANUP;
    const message = /^The handler of "task\.cleanup" requires run to be a function, requires a list of batchSize, maxBatches, keepFor, minAge, isResumable a boolean, and isEnabled a function together with offReason/;

    [
      null,
      runNothing,
      {},
      { run: 'run' },
      { run: runNothing, requires: 'keepFor' },
      { run: runNothing, requires: ['keepFor', 'retention'] },
      { run: runNothing, isEnabled: () => true },
      { run: runNothing, isEnabled: true, offReason: OFF_REASON },
      { run: runNothing, isEnabled: () => true, offReason: '' },
      { run: runNothing, isResumable: 'true' },
      { run: runNothing, isResumable: 1 },
      { run: runNothing, isResumable: null },
    ].forEach((handler) => assertRefused({}, message, { ...HANDLERS, [name]: handler }));
    [true, false].forEach((isResumable) => {
      assert.equal(assertScheduleConfig(createTestConfig(), { handlers: { ...HANDLERS, [name]: { run: runNothing, isResumable } } }), true);
    });
  });

  test('refuses settings that are not a plain object, and names the job of a schedule nobody can read', () => {
    assert.throws(
      () => assertScheduleConfig(createTestConfig({ schedule: { jobs: { [JOB.TASK_CLEANUP]: 'daily' } } }), { handlers: HANDLERS }),
      /^TypeError: config\.schedule\.jobs\["task\.cleanup"\] requires the settings of the job: a plain object$/,
    );
    assertRefused({ jobs: { [JOB.TASK_CLEANUP]: { schedule: { dailyAt: '24:00' } } } }, /^config\.schedule\.jobs\["task\.cleanup"\]\.schedule requires dailyAt/);
    assertRefused({ jobs: { [JOB.TASK_CLEANUP]: { schedule: { every: '1h', offset: '1h' } } } }, /^config\.schedule\.jobs\["task\.cleanup"\]\.schedule requires offset/);
    assertRefused({ jobs: { [JOB.TASK_CLEANUP]: { schedule: '03:30' } } }, /^config\.schedule\.jobs\["task\.cleanup"\]\.schedule requires a schedule/);
  });

  test('refuses a timeout that is not a duration above zero', () => {
    NOT_DURATIONS.forEach((timeout) => {
      assertRefused({ jobs: { [JOB.OUTBOX_STUCK_CHECK]: { timeout } } }, /^config\.schedule\.jobs\["outbox\.stuck_check"\] requires timeout to be a duration above zero$/);
    });
  });

  test('requires each setting the handler of the job lists, and checks none it does not', () => {
    NOT_COUNTS.forEach((value) => {
      assertRefused({ jobs: { [JOB.SESSION_CLEANUP]: { batchSize: value } } }, /^config\.schedule\.jobs\["session\.cleanup"\] requires batchSize to be a positive integer$/);
      assertRefused({ jobs: { [JOB.STORAGE_CLEANUP]: { maxBatches: value } } }, /^config\.schedule\.jobs\["storage\.cleanup"\] requires maxBatches to be a positive integer$/);
    });
    NOT_DURATIONS.forEach((value) => {
      assertRefused({ jobs: { [JOB.NOTIFICATION_CLEANUP]: { keepFor: value } } }, /^config\.schedule\.jobs\["notification\.cleanup"\] requires keepFor to be a duration above zero$/);
      assertRefused({ jobs: { [JOB.STORAGE_CLEANUP]: { minAge: value } } }, /^config\.schedule\.jobs\["storage\.cleanup"\] requires minAge to be a duration above zero$/);
    });
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.OUTBOX_STUCK_CHECK]: { batchSize: 'all', keepFor: 'ever' } } }), { handlers: HANDLERS }), true);
  });

  test('keeps the runs of job_run.cleanup longer than the period of every job, the slot of the canary among them', () => {
    const message = /^config\.schedule\.jobs\["job_run\.cleanup"\] requires keepFor to be longer than the period of every job: the run of a current slot would be deleted, and the slot run again$/;

    assertRefused({ jobs: { [JOB.JOB_RUN_CLEANUP]: { keepFor: '1w' } } }, message);
    assertRefused({ jobs: { [JOB.JOB_RUN_CLEANUP]: { keepFor: '2d' }, [JOB.ALERT_CANARY]: { schedule: { every: '3d' } } } }, message);
    assertRefused({ jobs: { [JOB.JOB_RUN_CLEANUP]: { keepFor: '1d' }, [JOB.ALERT_CANARY]: null } }, message);
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.JOB_RUN_CLEANUP]: { keepFor: '1.001d' }, [JOB.ALERT_CANARY]: null } }), { handlers: HANDLERS }), true);
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.JOB_RUN_CLEANUP]: null } }), { handlers: HANDLERS }), true);
  });

  test('requires the keepFor of job_run.cleanup for that check also when its handler does not', () => {
    const handlers = { ...HANDLERS, [JOB.JOB_RUN_CLEANUP]: { run: runNothing } };

    assertRefused({ jobs: { [JOB.JOB_RUN_CLEANUP]: { keepFor: undefined } } }, /requires keepFor to be longer than the period of every job/, handlers);
  });

  test('keeps a file of the storage longer than a lease of the worker, and than a request with its transaction', () => {
    const message = /^config\.schedule\.jobs\["storage\.cleanup"\] requires minAge to be longer than config\.worker\.lease, and than config\.app\.requestTimeout and config\.db\.transactionTimeout together/;
    const config = configWith({ worker: { lease: '1m' } });
    const requestMs = convertStringToMs(config.app.requestTimeout) + convertStringToMs(config.db.transactionTimeout);

    assertRefused({ jobs: { [JOB.STORAGE_CLEANUP]: { minAge: '10m' } }, worker: { lease: '10m' } }, message);
    assertRefused({ jobs: { [JOB.STORAGE_CLEANUP]: { minAge: '11m' } }, worker: { lease: '12m' } }, message);
    assertRefused({ jobs: { [JOB.STORAGE_CLEANUP]: { minAge: convertMsToString(requestMs) } }, worker: { lease: '1m' } }, message);
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.STORAGE_CLEANUP]: { minAge: convertMsToString(requestMs + 1) } }, worker: { lease: '1m' } }), { handlers: HANDLERS }), true);
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.STORAGE_CLEANUP]: { minAge: '10.001m' } }, worker: { lease: '10m' } }), { handlers: HANDLERS }), true);
  });

  test('looks for stuck rows of the outbox more often than config.worker.stuckAfter', () => {
    const message = /^config\.schedule\.jobs\["outbox\.stuck_check"\] requires a period shorter than config\.worker\.stuckAfter: a stuck row would wait longer than that to be reported$/;

    assertRefused({ jobs: { [JOB.OUTBOX_STUCK_CHECK]: { schedule: { every: '15m' } } }, worker: { stuckAfter: '15m' } }, message);
    assertRefused({ jobs: { [JOB.OUTBOX_STUCK_CHECK]: { schedule: { dailyAt: '00:00' } } } }, message);
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.OUTBOX_STUCK_CHECK]: { schedule: { every: '14.999m' } } }, worker: { stuckAfter: '15m' } }), { handlers: HANDLERS }), true);
  });

  test('keeps the codes of verification_code.cleanup at least as long as config.verification.dailyWindow, whose caps count them', () => {
    const message = /^config\.schedule\.jobs\["verification_code\.cleanup"\] requires keepFor not to be shorter than config\.verification\.dailyWindow: the daily caps count the codes it would delete$/;

    assertRefused({ jobs: { [JOB.VERIFICATION_CODE_CLEANUP]: { keepFor: '23.99h' } } }, message);
    assertRefused({ verification: { dailyWindow: '1.001d' } }, message);
    assertRefused({ jobs: { [JOB.VERIFICATION_CODE_CLEANUP]: { keepFor: '1w' } }, verification: { dailyWindow: '8d' } }, message);
    assert.equal(assertScheduleConfig(configWith({ verification: { dailyWindow: '24h' } }), { handlers: HANDLERS }), true);
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.VERIFICATION_CODE_CLEANUP]: { keepFor: '2d' } }, verification: { dailyWindow: '2d' } }), { handlers: HANDLERS }), true);
    assert.equal(assertScheduleConfig(configWith({ jobs: { [JOB.VERIFICATION_CODE_CLEANUP]: null }, verification: { dailyWindow: '1w' } }), { handlers: HANDLERS }), true);
  });

  test('refuses a dailyWindow of config.verification nobody can read while the cleanup of the codes is on, and requires its keepFor for that check also when its handler does not', () => {
    const message = /requires keepFor not to be shorter than config\.verification\.dailyWindow/;
    const handlers = { ...HANDLERS, [JOB.VERIFICATION_CODE_CLEANUP]: { run: runNothing } };

    assertRefused({ verification: { dailyWindow: '1 day' } }, message);
    assertRefused({ verification: { dailyWindow: undefined } }, message);
    assertRefused({ jobs: { [JOB.VERIFICATION_CODE_CLEANUP]: { keepFor: undefined } } }, message, handlers);
  });
});

describe('startScheduler', () => {
  test('requires the context of a worker with its database, and checks its config before it starts anything', () => {
    const config = createTestConfig();
    const log = createLogger(config.logger);

    [undefined, {}, createContext({ config, log })].forEach((context) => {
      assert.throws(() => startScheduler(context, { handlers: HANDLERS }), /^TypeError: startScheduler\(context, \{ handlers \}\) requires the context of the worker, with its database$/);
    });
    assert.throws(() => startScheduler(openContext(configWith({ schedule: { finishGrace: '0s' } })), { handlers: HANDLERS }), /finishGrace to be above zero/);
    assert.throws(() => startScheduler(openContext(config), { handlers: {} }), /has no handler to run it/);
  });
});

describe('runJobOnce', () => {
  test('requires the name of a job of JOB', async () => {
    await Promise.all(['task.purge', undefined, null, 'TASK_CLEANUP'].map((name) => assert.rejects(
      runJobOnce(name, { handlers: HANDLERS }),
      /^TypeError: runJobOnce\(name, \{ handlers, signal \}\) requires the name of a job: outbox\.stuck_check, /,
    )));
  });

  test('refuses a job without settings and one its handler keeps off, without a statement', async () => {
    const context = openContext(configWith({ jobs: { [JOB.TASK_CLEANUP]: null } }));

    assert.deepEqual(await runInContext(context, () => runJobOnce(JOB.TASK_CLEANUP, { handlers: HANDLERS })), {
      status: 'refused',
      reason: 'the job has no settings in config.schedule.jobs',
    });
    assert.deepEqual(await runInContext(context, () => runJobOnce(JOB.ALERT_CANARY, { handlers: HANDLERS })), {
      status: 'refused',
      reason: OFF_REASON,
    });
  });

  test('checks the config before it refuses anything', async () => {
    const context = openContext(configWith({ jobs: { [JOB.SESSION_CLEANUP]: { batchSize: 0 } } }));

    await assert.rejects(runInContext(context, () => runJobOnce(JOB.TASK_CLEANUP, { handlers: HANDLERS })), /requires batchSize to be a positive integer/);
  });
});
