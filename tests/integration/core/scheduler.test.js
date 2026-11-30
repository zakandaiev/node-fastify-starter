import { toErrorText } from '#core/alert/message.js';
import { now } from '#core/db/index.js';
import { runJobOnce, startScheduler } from '#core/scheduler/index.js';
import {
  ABANDONED_RUN_ERROR,
  abandonRuns,
  claimRun,
  deleteOldRuns,
  finishRun,
  readLastCursor,
  readRunningRuns,
  skipSlot,
} from '#core/scheduler/runs.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { TABLE } from '#enums/table.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createDownDb, createTestDb, findSessionId } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTcpProxy } from '#root/tests/helper/redis.js';
import { getServiceAddress } from '#root/tests/helper/service.js';
import { sortBy } from '#utils/array.js';
import { mapSeries, runBatches, sleep } from '#utils/async.js';
import { convertMsToString, convertStringToMs, toDate } from '#utils/date.js';
import { isUuid, uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import { inspect } from 'node:util';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const {
  RUNNING,
  DONE,
  FAILED,
  SKIPPED,
} = JOB_RUN_STATUS;

// Real names of jobs, run by the handlers of each test.
const NAME = JOB.TASK_CLEANUP;
const OTHER = JOB.SESSION_CLEANUP;

const PERIOD = '1h';
const PERIOD_MS = convertStringToMs(PERIOD);
const TIMEOUT = '5s';
const SHORT_TIMEOUT = '0.2s';
const CLAIM_TIMEOUT_MS = 1500;

// Only the first tick of a scheduler falls within a test: every slot it decides is decided at its start.
const ONE_TICK = Object.freeze({ tickInterval: '1h', tickStaleAfter: '2h' });
const FAST_TICK = Object.freeze({ tickInterval: '0.05s', tickStaleAfter: '1s' });

// One mark of the dedupe of alerts lasts a millisecond: the tests of the file send the same alerts each.
const SHORT_DEDUPE = '0.001s';

// Long enough for a stop() that does not wait to have resolved before the run records itself.
const LATE_MS = 200;
const LONG_MS = 30_000;

// The clock of the database steps back by about 1.4 s now and then: a row is dated well away from it.
const PAST_SECONDS = -60;
const FUTURE_SECONDS = 3600;
const DAY_SECONDS = 86_400;
const CLOCK_SLACK_MS = 5000;

// A slot of the schedule caught up after a run by hand ends this much later than that run.
const ENDED_LATER_MS = 60_000;

const ERROR_MAX_LENGTH = 500;

const STARTED_MESSAGE = 'Scheduler started';
const TICK_FAILED_MESSAGE = 'Scheduler tick failed: the next tick tries again';
const SKIPPED_MESSAGE = 'Scheduled job skipped: its previous run is still under way';
const ABANDONED_MESSAGE = 'Scheduled job abandoned: its run passed its deadline without an outcome';
const DONE_MESSAGE = 'Scheduled job done';
const CAPPED_MESSAGE = 'Scheduled job stopped at its ceiling: the rest waits for the next slot';
const STOPPED_MESSAGE = 'Scheduled job stopped with the worker: the rest waits for the next slot';
const FAILED_MESSAGE = 'Scheduled job failed';
const FAILED_ALERT_MESSAGE = 'A scheduled job failed: its next slot runs it again';

const ABANDONED_TITLE = 'Scheduled job abandoned';
const FAILED_TITLE = 'Scheduled job failed';

const REFUSED = 'refused';
const NO_SETTINGS_REASON = 'the job has no settings in config.schedule.jobs';

// The statement of a claim, which the proxy loses the answer to once the server has run it.
const CLAIM_MARK = 'INSERT INTO job_runs';
const FINISH_MARK = 'UPDATE job_runs';

const CEILING_RESULT = Object.freeze({ count: 2, isCapped: true, cursor: 'at-the-ceiling' });

const RUNS_SQL = 'SELECT * FROM job_runs WHERE job = :job ORDER BY slot';
const RUN_SQL = 'SELECT * FROM job_runs WHERE job = :job AND slot = :slot';
const INSERT_RUN_SQL = `
  INSERT INTO job_runs (id, job, slot, status, started_at, deadline_at, finished_at, result)
  VALUES (:id, :job, :slot, :status, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3) + INTERVAL :deadlineSeconds SECOND,
    IF(:status = :running, NULL, COALESCE(:finishedAt, CURRENT_TIMESTAMP(3))), :result)
`;
const INSERT_AGED_SQL = `
  INSERT INTO job_runs (id, job, slot, status, started_at, deadline_at, finished_at)
  VALUES (:id, :job, CURRENT_TIMESTAMP(3) - INTERVAL :ageSeconds SECOND, :status, CURRENT_TIMESTAMP(3),
    CURRENT_TIMESTAMP(3), IF(:status = :running, NULL, CURRENT_TIMESTAMP(3)))
`;

if (!testDb.skip) {
  before(() => up());
  beforeEach(() => testDb.readRows('DELETE FROM job_runs'));
}

function readDbNow() {
  return testDb.run(() => now());
}

// A schedule whose current slot started half a period ago by the clock of the database: no test reaches the next slot.
async function readSlots() {
  const currentMs = (await readDbNow()).getTime() - PERIOD_MS / 2;
  const offsetMs = ((currentMs % PERIOD_MS) + PERIOD_MS) % PERIOD_MS;

  return {
    schedule: { every: PERIOD, offset: convertMsToString(offsetMs) },
    current: toDate(currentMs),
    previous: toDate(currentMs - PERIOD_MS),
    beforePrevious: toDate(currentMs - 2 * PERIOD_MS),
  };
}

function toJobs(schedule, names, settings = {}) {
  return Object.fromEntries(names.map((name) => [name, { schedule, timeout: TIMEOUT, ...settings }]));
}

// A pool of its own for each replica a test stands for, closed once its schedulers have stopped: the hooks of a test run
// in the order they were made, and a pool closed first would fail the runs a stop waits for.
function openReplica(t, {
  jobs,
  receiver = null,
  sink = null,
  schedule = ONE_TICK,
  env = {},
} = {}) {
  const opened = testDb.open({
    env: { ...env, ...receiver?.env.webhook },
    alert: { throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
    schedule: { ...schedule, jobs },
    logger: sink
      ? { level: 'info', stream: sink.stream }
      : {},
  });
  const schedulers = [];

  t.after(async () => {
    await Promise.all(schedulers.map((scheduler) => scheduler.stop()));
    await opened.db.close();
  });

  function start(handlers) {
    const scheduler = startScheduler(opened.context, { handlers });

    schedulers.push(scheduler);

    return scheduler;
  }

  return {
    start,
    runOnce: (name, handlers, options = {}) => opened.run(() => runJobOnce(name, { handlers, ...options })),
  };
}

// A handler that records what each run was given and answers with what "answer" makes of it and of the call number.
function createJob(answer = () => ({ count: 1 })) {
  const calls = [];

  async function run(input) {
    calls.push(input);

    return answer(input, calls.length);
  }

  return { calls, handler: { run } };
}

function whenAborted(signal) {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    signal.addEventListener('abort', resolve, { once: true });
  });
}

function insertRun({
  job = NAME,
  slot,
  status = RUNNING,
  deadlineSeconds = FUTURE_SECONDS,
  result = null,
  finishedAt = null,
}) {
  return testDb.readRows(INSERT_RUN_SQL, {
    id: uuidv7(),
    job,
    slot,
    status,
    running: RUNNING,
    deadlineSeconds,
    finishedAt,
    result: result === null
      ? null
      : JSON.stringify(result),
  });
}

function readRuns(job = NAME) {
  return testDb.readRows(RUNS_SQL, { job });
}

async function readRun(job, slot) {
  const [row = null] = await testDb.readRows(RUN_SQL, { job, slot });

  return row;
}

// Within testDb.run(): a claim under an id of its own.
function claimSlot(job, slot) {
  return claimRun({
    id: uuidv7(),
    job,
    slot,
    timeoutMs: CLAIM_TIMEOUT_MS,
  });
}

function waitForRun(slot, status, job = NAME) {
  return waitFor(async () => {
    const row = await readRun(job, slot);

    return row?.status === status && row;
  }, `the run of ${job} for ${slot.toISOString()} to be ${status}`);
}

function waitForTicks(schedulers) {
  return waitFor(() => schedulers.every((scheduler) => scheduler.readState().lastTickPerfNow !== null), 'the first tick of every scheduler');
}

// Until its first tick is over, a scheduler has no run under way yet either: a list without the job tells nothing then.
async function waitForRunEnd(scheduler, slot) {
  await waitForTicks([scheduler]);
  await waitFor(() => !scheduler.readState().running.includes(NAME), `the run of ${NAME} to end`);

  return readRun(NAME, slot);
}

function waitForTitle(receiver, title) {
  return waitFor(() => receiver.requests.find((request) => request.body.title === title), `the alert "${title}"`);
}

function describeRows(rows) {
  return rows.map((row) => [row.slot.toISOString(), row.status]);
}

// A job that reaches its ceiling once the keeper holds the row of its run: the record of its outcome waits for the row
// until the keeper lets it go. whenRecording() resolves once that record is on its way; a run that ends first, as one
// that fails before the hold, fails the test with what "ending" gives instead of leaving it waiting.
function createHeldJob(keeper) {
  const held = Promise.withResolvers();
  const job = createJob(async ({ slot }) => {
    const { id } = await readRun(NAME, slot);

    await keeper.holdRow(TABLE.JOB_RUNS, id);
    held.resolve(id);

    return CEILING_RESULT;
  });

  async function whenRecording(ending) {
    const heldId = await Promise.race([held.promise, ending]);

    assert.ok(isUuid(heldId), `The run has ended, or never started, before the keeper held its row: ${inspect(heldId)}`);

    return findSessionId(testDb, `${FINISH_MARK}%${heldId}`);
  }

  return { handler: job.handler, whenRecording };
}

describe('startScheduler', { skip: testDb.skip }, () => {
  test('runs the slot of a job once for two schedulers on one database: the second finds it decided', async (t) => {
    const slots = await readSlots();
    const gate = Promise.withResolvers();
    const job = createJob(async () => {
      await gate.promise;

      return { count: 1 };
    });
    const handlers = { [NAME]: job.handler };
    const schedulers = [1, 2].map(() => openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) }).start(handlers));

    await waitForTicks(schedulers);

    assert.deepEqual(schedulers.flatMap((scheduler) => scheduler.readState().running), [NAME]);
    assert.ok(schedulers.every((scheduler) => scheduler.readState().isRunning));

    gate.resolve();
    await waitForRun(slots.current, DONE);
    await Promise.all(schedulers.map((scheduler) => scheduler.stop()));

    assert.equal(job.calls.length, 1);
    assert.deepEqual(job.calls[0].slot, slots.current);
    assert.deepEqual(describeRows(await readRuns()), [[slots.current.toISOString(), DONE]]);
    assert.deepEqual(schedulers.map((scheduler) => pick(scheduler.readState(), ['isRunning', 'running'])), [
      { isRunning: false, running: [] },
      { isRunning: false, running: [] },
    ]);
  });

  test('runs at its start the slot missed while no scheduler ran, only the latest one, and a restart runs it no more', async (t) => {
    const slots = await readSlots();
    const job = createJob(() => ({ count: 2 }));
    const handlers = { [NAME]: job.handler };
    const sink = createLogSink();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), sink });

    await insertRun({ slot: slots.beforePrevious, status: DONE });

    const scheduler = replica.start(handlers);
    const row = await waitForRun(slots.current, DONE);

    await scheduler.stop();

    const restarted = replica.start(handlers);

    await waitForTicks([restarted]);
    await restarted.stop();

    assert.equal(job.calls.length, 1);
    assert.deepEqual(describeRows(await readRuns()), [
      [slots.beforePrevious.toISOString(), DONE],
      [slots.current.toISOString(), DONE],
    ]);
    assert.deepEqual(row.result, { count: 2, isCapped: false, cursor: null });
    assert.deepEqual(findLogLines(sink, DONE_MESSAGE).map((line) => pick(line.job, ['name', 'slot', 'count', 'isCapped'])), [
      {
        name: NAME, slot: slots.current.toISOString(), count: 2, isCapped: false,
      },
    ]);
  });

  test('logs the jobs it runs and those it keeps off, each job without settings among them, and never runs one it keeps off', async (t) => {
    const slots = await readSlots();
    const sink = createLogSink();
    const job = createJob();
    const off = createJob();
    const offReason = 'it is off in this test';
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME, OTHER]), sink });
    const scheduler = replica.start({
      [NAME]: job.handler,
      [OTHER]: { ...off.handler, isEnabled: () => false, offReason },
    });

    await waitForRun(slots.current, DONE);
    await scheduler.stop();

    assert.deepEqual(findLogLines(sink, STARTED_MESSAGE).map((line) => line.scheduler), [{
      jobs: [NAME],
      off: Object.values(JOB).filter((name) => name !== NAME).map((name) => ({
        job: name,
        reason: name === OTHER
          ? offReason
          : NO_SETTINGS_REASON,
      })),
    }]);
    assert.equal(off.calls.length, 0);
    assert.deepEqual(await readRuns(OTHER), []);
  });

  test('skips the slot of a job whose previous run is still under way: the row of the slot says so, and the job is not run', async (t) => {
    const slots = await readSlots();
    const sink = createLogSink();
    const job = createJob();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), sink });

    await insertRun({ slot: slots.previous });

    const scheduler = replica.start({ [NAME]: job.handler });
    const row = await waitForRun(slots.current, SKIPPED);

    await scheduler.stop();

    assert.equal(job.calls.length, 0);
    assert.deepEqual(pick(row, ['started_at', 'deadline_at', 'result', 'error']), {
      started_at: null,
      deadline_at: null,
      result: null,
      error: null,
    });
    assert.ok(row.finished_at instanceof Date);
    assert.equal((await readRun(NAME, slots.previous)).status, RUNNING);
    assert.deepEqual(findLogLines(sink, SKIPPED_MESSAGE).map((line) => line.job), [{ name: NAME, slot: slots.current.toISOString() }]);
  });

  test('abandons a run of any job past its deadline with a warning and an alert, and then runs the slot of its job', async (t) => {
    const slots = await readSlots();
    const receiver = await createAlertReceiver(t, accept);
    const sink = createLogSink();
    const job = createJob();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), receiver, sink });

    await insertRun({ slot: slots.previous, deadlineSeconds: PAST_SECONDS });
    await insertRun({ job: OTHER, slot: slots.previous, deadlineSeconds: PAST_SECONDS });

    const scheduler = replica.start({ [NAME]: job.handler });

    await waitForRun(slots.current, DONE);
    await waitFor(() => readTitles(receiver).length === 2, 'the alerts of both abandoned runs');
    await scheduler.stop();

    const abandoned = [await readRun(NAME, slots.previous), await readRun(OTHER, slots.previous)];

    assert.deepEqual(abandoned.map((row) => [row.status, row.error, row.finished_at instanceof Date]), [
      [FAILED, ABANDONED_RUN_ERROR, true],
      [FAILED, ABANDONED_RUN_ERROR, true],
    ]);
    assert.deepEqual(readTitles(receiver), [ABANDONED_TITLE, ABANDONED_TITLE]);
    assert.deepEqual(sortBy(receiver.requests.map((request) => readBlock(request.body, 'Error')), 'job'), sortBy([NAME, OTHER].map((name) => ({
      message: ABANDONED_RUN_ERROR,
      job: name,
      slot: slots.previous.toISOString(),
    })), 'job'));
    assert.deepEqual(findLogLines(sink, ABANDONED_MESSAGE).map((line) => [line.level, line.job.name]).toSorted(), [
      [LOG_LEVEL.WARN, NAME],
      [LOG_LEVEL.WARN, OTHER],
    ].toSorted());
    assert.equal(job.calls.length, 1);
  });

  test('ends a run that reached its ceiling done and capped, and the next run goes on from its cursor', async (t) => {
    const slots = await readSlots();
    const sink = createLogSink();
    const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const seen = [];
    const job = createJob(async ({ settings, signal, cursor }) => {
      const walk = { position: cursor ?? 0 };
      const { count, isCapped } = await runBatches(({ limit }) => {
        const batch = items.slice(walk.position, walk.position + limit);

        seen.push(...batch);
        walk.position += batch.length;

        return batch.length;
      }, { batchSize: settings.batchSize, maxBatches: settings.maxBatches, signal });

      return { count, isCapped, cursor: isCapped ? walk.position : null };
    });
    const handlers = { [NAME]: { ...job.handler, requires: ['batchSize', 'maxBatches'], isResumable: true } };
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME], { batchSize: 2, maxBatches: 2 }), sink });
    const scheduler = replica.start(handlers);
    const row = await waitForRun(slots.current, DONE);

    await scheduler.stop();

    assert.deepEqual(row.result, { count: 4, isCapped: true, cursor: 4 });
    assert.deepEqual(findLogLines(sink, CAPPED_MESSAGE).map((line) => [line.level, pick(line.job, ['name', 'count', 'isCapped'])]), [
      [LOG_LEVEL.WARN, { name: NAME, count: 4, isCapped: true }],
    ]);
    assert.deepEqual(await replica.runOnce(NAME, handlers), {
      status: DONE,
      count: 3,
      isCapped: false,
      isStopped: false,
      error: null,
    });
    assert.deepEqual(job.calls.map((call) => call.cursor), [null, 4]);
    assert.deepEqual(seen, items);
    assert.equal(await testDb.run(() => readLastCursor(NAME)), null);
  });

  test('ends a run that reached its ceiling capped also when stop() comes while its outcome is recorded: its work was over', async (t) => {
    const slots = await readSlots();
    const sink = createLogSink();
    const keeper = await testDb.openKeeper(t);
    const job = createHeldJob(keeper);
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), sink });
    const scheduler = replica.start({ [NAME]: job.handler });

    await job.whenRecording(waitForRunEnd(scheduler, slots.current));

    const stopping = scheduler.stop();

    await keeper.release();
    await stopping;

    assert.deepEqual(findLogLines(sink, CAPPED_MESSAGE).map((line) => [line.level, pick(line.job, ['name', 'count', 'isCapped'])]), [
      [LOG_LEVEL.WARN, { name: NAME, count: CEILING_RESULT.count, isCapped: true }],
    ]);
    assert.equal(findLogLines(sink, STOPPED_MESSAGE).length, 0);
    assert.deepEqual(pick(await readRun(NAME, slots.current), ['status', 'result']), { status: DONE, result: CEILING_RESULT });
  });

  test('ends a run that its timeout aborted done and capped, and the next run goes on from its cursor', async (t) => {
    const slots = await readSlots();
    const sink = createLogSink();
    const reasons = [];
    const job = createJob(async ({ signal }, call) => {
      if (call > 1) {
        return { count: 0, isCapped: false };
      }

      await whenAborted(signal);
      reasons.push(signal.reason);

      return { count: 1, isCapped: true, cursor: 'after-the-first' };
    });
    const handlers = { [NAME]: { ...job.handler, isResumable: true } };
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME], { timeout: SHORT_TIMEOUT }), sink });
    const scheduler = replica.start(handlers);
    const row = await waitForRun(slots.current, DONE);

    await scheduler.stop();

    assert.deepEqual(reasons.map((reason) => [reason instanceof DOMException, reason.name]), [[true, 'TimeoutError']]);
    assert.deepEqual(row.result, { count: 1, isCapped: true, cursor: 'after-the-first' });
    assert.equal(findLogLines(sink, CAPPED_MESSAGE).length, 1);
    assert.equal(findLogLines(sink, STOPPED_MESSAGE).length, 0);

    await replica.runOnce(NAME, handlers);

    assert.deepEqual(job.calls.map((call) => call.cursor), [null, 'after-the-first']);
  });

  test('records a job that fails as failed, with its error, a log line and an alert', async (t) => {
    const slots = await readSlots();
    const receiver = await createAlertReceiver(t, accept);
    const sink = createLogSink();
    const error = new Error('The batch could not be read');
    const job = createJob(() => {
      throw error;
    });
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), receiver, sink });
    const scheduler = replica.start({ [NAME]: job.handler });
    const row = await waitForRun(slots.current, FAILED);
    const alert = await waitForTitle(receiver, FAILED_TITLE);

    await scheduler.stop();

    assert.deepEqual(pick(row, ['error', 'result']), { error: toErrorText(error, ERROR_MAX_LENGTH), result: null });
    assert.match(row.error, /The batch could not be read/);
    assert.deepEqual(pick(readBlock(alert.body, 'Error'), ['message', 'job', 'slot']), {
      message: FAILED_ALERT_MESSAGE,
      job: NAME,
      slot: slots.current.toISOString(),
    });
    assert.match(JSON.stringify(readBlock(alert.body, 'Error').cause), /The batch could not be read/);
    assert.deepEqual(findLogLines(sink, FAILED_MESSAGE).map((line) => [line.level, line.job.name, line.err.message]), [
      [LOG_LEVEL.ERROR, NAME, error.message],
    ]);
  });

  test('stop() aborts a run and waits for it: the run records its outcome before the stop resolves', async (t) => {
    const slots = await readSlots();
    const sink = createLogSink();
    const started = Promise.withResolvers();
    const job = createJob(async ({ signal }) => {
      started.resolve();
      await whenAborted(signal);
      await sleep(LATE_MS);

      return { count: 2, isCapped: true, cursor: 'where-it-stopped' };
    });
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), sink });
    const scheduler = replica.start({ [NAME]: job.handler });

    await started.promise;

    assert.equal(await scheduler.stop(), true);

    const row = await readRun(NAME, slots.current);

    assert.deepEqual(pick(row, ['status', 'result']), { status: DONE, result: { count: 2, isCapped: true, cursor: 'where-it-stopped' } });
    assert.deepEqual(findLogLines(sink, STOPPED_MESSAGE).map((line) => [line.level, line.job.name, line.job.isCapped]), [
      [LOG_LEVEL.INFO, NAME, true],
    ]);
    assert.equal(findLogLines(sink, CAPPED_MESSAGE).length, 0);
    assert.deepEqual(pick(scheduler.readState(), ['isRunning', 'running']), { isRunning: false, running: [] });
    assert.equal(await scheduler.stop(), true);
  });

  test('takes a job that gives up at stop() with the reason of its signal for stopped: done and capped, its cursor kept, no alert', async (t) => {
    const slots = await readSlots();
    const receiver = await createAlertReceiver(t, accept);
    const started = Promise.withResolvers();
    const job = createJob(async ({ signal }) => {
      started.resolve();
      await sleep(LONG_MS, { signal });

      return { count: 9 };
    });
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), receiver });

    await insertRun({ slot: slots.previous, status: DONE, result: { count: 5, isCapped: true, cursor: 'from-before' } });

    const scheduler = replica.start({ [NAME]: { ...job.handler, isResumable: true } });

    await started.promise;
    await scheduler.stop();

    assert.deepEqual((await readRun(NAME, slots.current)).result, { count: null, isCapped: true, cursor: 'from-before' });
    assert.equal(job.calls[0].cursor, 'from-before');
    assert.deepEqual(receiver.requests, []);
  });

  test('gives a job that does not resume no cursor, whatever its last run kept: each run starts over', async (t) => {
    const slots = await readSlots();
    const job = createJob();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) });

    await insertRun({ slot: slots.previous, status: DONE, result: { count: 5, isCapped: true, cursor: 'from-before' } });

    const scheduler = replica.start({ [NAME]: job.handler });

    await waitForRun(slots.current, DONE);
    await scheduler.stop();

    assert.deepEqual(job.calls.map((call) => call.cursor), [null]);
  });

  test('takes up at the next tick a claim whose answer was lost after it landed: the job runs once for its slot, and nothing is abandoned', async (t) => {
    const slots = await readSlots();
    const proxy = await createTcpProxy(t, getServiceAddress('mariadb'));
    const receiver = await createAlertReceiver(t, accept);
    const sink = createLogSink();
    const job = createJob();
    const replica = openReplica(t, {
      jobs: toJobs(slots.schedule, [NAME]),
      receiver,
      sink,
      schedule: FAST_TICK,
      env: proxy.databaseEnv,
    });

    proxy.cutAnswerTo((bytes) => bytes.includes(CLAIM_MARK));

    const scheduler = replica.start({ [NAME]: job.handler });

    await waitForRun(slots.current, DONE);
    await scheduler.stop();

    assert.deepEqual(findLogLines(sink, TICK_FAILED_MESSAGE).map((line) => line.err.type), ['DbError']);
    assert.equal(job.calls.length, 1);
    assert.deepEqual(job.calls[0].slot, slots.current);
    assert.deepEqual(describeRows(await readRuns()), [[slots.current.toISOString(), DONE]]);
    assert.equal(findLogLines(sink, SKIPPED_MESSAGE).length, 0);
    assert.deepEqual(readTitles(receiver), []);
  });

  test('logs a tick that fails, and ticks again', async (t) => {
    const slots = await readSlots();
    const sink = createLogSink();
    const down = await createDownDb(t, {
      schedule: { ...FAST_TICK, jobs: toJobs(slots.schedule, [NAME]) },
      logger: { level: 'info', stream: sink.stream },
    });
    const job = createJob();
    const scheduler = startScheduler(down.context, { handlers: { [NAME]: job.handler } });

    await waitFor(() => findLogLines(sink, TICK_FAILED_MESSAGE).length >= 2, 'two ticks that failed');

    const { isRunning, lastTickPerfNow } = scheduler.readState();

    await scheduler.stop();

    assert.equal(isRunning, true);
    assert.ok(Number.isFinite(lastTickPerfNow) && lastTickPerfNow <= performance.now(), String(lastTickPerfNow));
    assert.equal(job.calls.length, 0);
    assert.ok(findLogLines(sink, TICK_FAILED_MESSAGE).every((line) => line.level === LOG_LEVEL.ERROR && line.err));
  });
});

describe('runJobOnce', { skip: testDb.skip }, () => {
  test('runs a free job at the moment it claims, on the path of a scheduled run', async (t) => {
    const slots = await readSlots();
    const job = createJob(() => ({ count: 7 }));
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) });
    const dbNow = await readDbNow();
    const result = await replica.runOnce(NAME, { [NAME]: job.handler });
    const [row] = await readRuns();

    assert.deepEqual(result, {
      status: DONE,
      count: 7,
      isCapped: false,
      isStopped: false,
      error: null,
    });
    assert.equal(row.status, DONE);
    assert.deepEqual(job.calls[0].slot, row.slot);
    assert.ok(Math.abs(row.slot.getTime() - dbNow.getTime()) < CLOCK_SLACK_MS, `${row.slot.toISOString()} against ${dbNow.toISOString()}`);
  });

  test('runs a job whose claim lost its answer after it landed: the row under way with the id of the claim is the row of the run', async (t) => {
    const slots = await readSlots();
    const proxy = await createTcpProxy(t, getServiceAddress('mariadb'));
    const job = createJob(() => ({ count: 4 }));
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), env: proxy.databaseEnv });

    proxy.cutAnswerTo((bytes) => bytes.includes(CLAIM_MARK));

    assert.deepEqual(await replica.runOnce(NAME, { [NAME]: job.handler }), {
      status: DONE,
      count: 4,
      isCapped: false,
      isStopped: false,
      error: null,
    });
    assert.equal(job.calls.length, 1);
    assert.deepEqual((await readRuns()).map((row) => [row.status, row.result]), [[DONE, { count: 4, isCapped: false, cursor: null }]]);
  });

  test('refuses a job without settings and a job whose run is under way, and writes no row', async (t) => {
    const slots = await readSlots();
    const job = createJob();
    const handlers = { [NAME]: job.handler, [OTHER]: job.handler };
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) });

    assert.deepEqual(await replica.runOnce(OTHER, handlers), { status: REFUSED, reason: 'the job has no settings in config.schedule.jobs' });

    await insertRun({ slot: slots.previous });

    assert.deepEqual(await replica.runOnce(NAME, handlers), { status: REFUSED, reason: 'its previous run is still under way' });
    assert.equal(job.calls.length, 0);
    assert.deepEqual(describeRows(await readRuns()), [[slots.previous.toISOString(), RUNNING]]);
    assert.deepEqual(await readRuns(OTHER), []);
  });

  test('abandons a run past its deadline first, and then runs the job', async (t) => {
    const slots = await readSlots();
    const receiver = await createAlertReceiver(t, accept);
    const job = createJob();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), receiver });

    await insertRun({ slot: slots.previous, deadlineSeconds: PAST_SECONDS });

    assert.equal((await replica.runOnce(NAME, { [NAME]: job.handler })).status, DONE);
    assert.equal((await readRun(NAME, slots.previous)).status, FAILED);
    assert.deepEqual(readTitles(receiver), [ABANDONED_TITLE]);
  });

  test('answers failed with the error of a job that throws, and alerts it', async (t) => {
    const slots = await readSlots();
    const receiver = await createAlertReceiver(t, accept);
    const error = new TypeError('The job was called wrong');
    const job = createJob(() => {
      throw error;
    });
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]), receiver });

    assert.deepEqual(await replica.runOnce(NAME, { [NAME]: job.handler }), {
      status: FAILED,
      count: null,
      isCapped: false,
      isStopped: false,
      error,
    });
    assert.deepEqual(readTitles(receiver), [FAILED_TITLE]);
    assert.deepEqual((await readRuns()).map((row) => row.status), [FAILED]);
  });

  test('ends a run its signal stops as stop() ends one: done, capped and stopped, with its row recorded', async (t) => {
    const slots = await readSlots();
    const controller = new AbortController();
    const job = createJob(async ({ signal }) => {
      controller.abort();
      await whenAborted(signal);

      return { count: 2, isCapped: true };
    });
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) });

    assert.deepEqual(await replica.runOnce(NAME, { [NAME]: job.handler }, { signal: controller.signal }), {
      status: DONE,
      count: 2,
      isCapped: true,
      isStopped: true,
      error: null,
    });
    assert.deepEqual((await readRuns()).map((row) => [row.status, row.result]), [[DONE, { count: 2, isCapped: true, cursor: null }]]);
  });

  test('answers a run that reached its ceiling capped, not stopped, when its signal comes while its outcome is recorded', async (t) => {
    const slots = await readSlots();
    const keeper = await testDb.openKeeper(t);
    const job = createHeldJob(keeper);
    const controller = new AbortController();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) });
    const running = replica.runOnce(NAME, { [NAME]: job.handler }, { signal: controller.signal });

    await job.whenRecording(running);
    controller.abort();
    await keeper.release();

    assert.deepEqual(await running, {
      status: DONE,
      count: CEILING_RESULT.count,
      isCapped: true,
      isStopped: false,
      error: null,
    });
    assert.deepEqual((await readRuns()).map((row) => [row.status, row.result]), [[DONE, CEILING_RESULT]]);
  });

  test('refuses a run whose signal ended before its claim, and writes no row', async (t) => {
    const slots = await readSlots();
    const job = createJob();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) });
    const signal = AbortSignal.abort();

    assert.deepEqual(await replica.runOnce(NAME, { [NAME]: job.handler }, { signal }), {
      status: REFUSED,
      reason: 'it was stopped before its run started',
    });
    assert.equal(job.calls.length, 0);
    assert.deepEqual(await readRuns(), []);
  });

  test('refuses a signal that is no AbortSignal before anything else', async (t) => {
    const slots = await readSlots();
    const job = createJob();
    const replica = openReplica(t, { jobs: toJobs(slots.schedule, [NAME]) });

    await assert.rejects(replica.runOnce(NAME, { [NAME]: job.handler }, { signal: { aborted: false } }), {
      name: 'TypeError',
      message: 'runJobOnce(name, { handlers, signal }) requires signal to be an AbortSignal',
    });
    assert.deepEqual(await readRuns(), []);
  });
});

describe('job_runs', { skip: testDb.skip }, () => {
  test('claimRun writes a running row under the id it is given, due to be abandoned after the timeout and the grace, and null for a slot decided', async () => {
    const slot = await readDbNow();
    const id = uuidv7();
    const claimed = await testDb.run(() => claimRun({
      id,
      job: NAME,
      slot,
      timeoutMs: CLAIM_TIMEOUT_MS,
    }));
    const [row] = await readRuns();
    const graceMs = convertStringToMs(testDb.config.schedule.finishGrace);

    assert.deepEqual(claimed, { id });
    assert.equal(row.id, id);
    assert.deepEqual(pick(row, ['status', 'slot', 'finished_at', 'result', 'error']), {
      status: RUNNING,
      slot,
      finished_at: null,
      result: null,
      error: null,
    });
    assert.equal(row.deadline_at.getTime() - row.started_at.getTime(), CLAIM_TIMEOUT_MS + graceMs);
    assert.equal(await testDb.run(() => claimSlot(NAME, slot)), null);
    assert.equal(await testDb.run(() => skipSlot({ job: NAME, slot })), false);
    assert.ok(await testDb.run(() => claimSlot(OTHER, slot)));
  });

  test('skipSlot writes a finished row that never started, and false for a slot decided', async () => {
    const slot = await readDbNow();

    assert.equal(await testDb.run(() => skipSlot({ job: NAME, slot })), true);
    assert.equal(await testDb.run(() => skipSlot({ job: NAME, slot })), false);
    assert.equal(await testDb.run(() => claimSlot(NAME, slot)), null);

    const [row] = await readRuns();

    assert.deepEqual(pick(row, ['status', 'started_at', 'deadline_at']), { status: SKIPPED, started_at: null, deadline_at: null });
    assert.ok(row.finished_at instanceof Date);
  });

  test('readRunningRuns reads the runs under way with the clock of the database, and abandonRuns takes those past their deadline only', async () => {
    const slots = await readSlots();

    await insertRun({ slot: slots.beforePrevious, deadlineSeconds: PAST_SECONDS });
    await insertRun({ slot: slots.previous });
    await insertRun({ slot: slots.current, status: DONE, deadlineSeconds: PAST_SECONDS });

    const running = await testDb.run(() => readRunningRuns());
    const ids = (await readRuns()).map((row) => row.id);

    assert.deepEqual(running.map((row) => Object.keys(row).toSorted()), [
      ['deadlineAt', 'id', 'job', 'now', 'slot', 'startedAt'],
      ['deadlineAt', 'id', 'job', 'now', 'slot', 'startedAt'],
    ]);
    assert.deepEqual(running.filter((row) => row.deadlineAt <= row.now).map((row) => row.slot), [slots.beforePrevious]);
    assert.equal(await testDb.run(() => abandonRuns(ids)), 1);
    assert.equal(await testDb.run(() => abandonRuns([])), 0);
    assert.deepEqual(describeRows(await readRuns()), [
      [slots.beforePrevious.toISOString(), FAILED],
      [slots.previous.toISOString(), RUNNING],
      [slots.current.toISOString(), DONE],
    ]);
  });

  test('finishRun records an outcome once, over a row still running only', async () => {
    const slot = await readDbNow();
    const { id } = await testDb.run(() => claimSlot(NAME, slot));
    const other = await testDb.run(() => claimSlot(OTHER, slot));
    const error = new Error('boom');
    const result = { count: 3, isCapped: false, cursor: null };

    assert.equal(await testDb.run(() => finishRun({ id, status: DONE, result })), true);
    assert.equal(await testDb.run(() => finishRun({ id, status: FAILED, error })), false);
    assert.equal(await testDb.run(() => finishRun({ id: other.id, status: FAILED, error })), true);

    const [[done], [failed]] = [await readRuns(NAME), await readRuns(OTHER)];

    assert.deepEqual(pick(done, ['status', 'result', 'error']), { status: DONE, result, error: null });
    assert.deepEqual(pick(failed, ['status', 'result', 'error']), { status: FAILED, result: null, error: toErrorText(error, ERROR_MAX_LENGTH) });
    assert.ok([done, failed].every((row) => row.finished_at instanceof Date));
  });

  test('finishRun leaves a run taken for abandoned as it is', async () => {
    const slots = await readSlots();

    await insertRun({ slot: slots.previous, deadlineSeconds: PAST_SECONDS });

    const [{ id }] = await readRuns();

    await testDb.run(() => abandonRuns([id]));

    assert.equal(await testDb.run(() => finishRun({ id, status: DONE, result: { count: 1 } })), false);
    assert.deepEqual(pick((await readRuns())[0], ['status', 'error', 'result']), { status: FAILED, error: ABANDONED_RUN_ERROR, result: null });
  });

  test('readLastCursor gives the cursor of the run done that ended last, not of the latest slot: a run by hand takes the moment of its claim for its slot', async () => {
    const slots = await readSlots();
    const endedAt = toDate(slots.current.getTime() + ENDED_LATER_MS);

    await insertRun({
      slot: slots.current, status: DONE, result: { cursor: 'by-hand' }, finishedAt: slots.current,
    });
    await insertRun({
      slot: slots.beforePrevious, status: DONE, result: { cursor: 'caught-up' }, finishedAt: endedAt,
    });
    await insertRun({ slot: toDate(slots.current.getTime() + 1), status: FAILED });
    await insertRun({
      job: OTHER, slot: slots.current, status: DONE, result: { cursor: 'of-another-job' },
    });

    assert.equal(await testDb.run(() => readLastCursor(NAME)), 'caught-up');
    assert.equal(await testDb.run(() => readLastCursor(JOB.STORAGE_CLEANUP)), null);

    await insertRun({
      slot: slots.previous, status: DONE, result: { cursor: 'same-end-later-slot' }, finishedAt: endedAt,
    });

    assert.equal(await testDb.run(() => readLastCursor(NAME)), 'same-end-later-slot');

    await insertRun({ slot: toDate(slots.current.getTime() + 2), status: DONE, finishedAt: toDate(endedAt.getTime() + 1) });

    assert.equal(await testDb.run(() => readLastCursor(NAME)), null);
  });

  test('deleteOldRuns removes the finished runs older than keepFor, the oldest slots first, a batch at a time', async () => {
    const aged = [
      [50 * DAY_SECONDS, DONE],
      [45 * DAY_SECONDS, FAILED],
      [40 * DAY_SECONDS, SKIPPED],
      [60 * DAY_SECONDS, RUNNING],
      [DAY_SECONDS, DONE],
    ];

    await mapSeries(aged, ([ageSeconds, status]) => testDb.readRows(INSERT_AGED_SQL, {
      id: uuidv7(),
      job: NAME,
      ageSeconds,
      status,
      running: RUNNING,
    }));

    assert.equal(await testDb.run(() => deleteOldRuns({ keepFor: '30d', limit: 2 })), 2);
    assert.deepEqual((await readRuns()).map((row) => row.status), [RUNNING, SKIPPED, DONE]);
    assert.equal(await testDb.run(() => deleteOldRuns({ keepFor: '30d', limit: 2 })), 1);
    assert.equal(await testDb.run(() => deleteOldRuns({ keepFor: '30d', limit: 2 })), 0);
    assert.deepEqual((await readRuns()).map((row) => row.status), [RUNNING, DONE]);
  });

  test('refuses a wrong call with a TypeError, before any statement', async () => {
    const slot = new Date();

    const id = uuidv7();

    await Promise.all([
      claimRun({ job: NAME, slot, timeoutMs: 1 }),
      claimRun({
        id: 'id', job: NAME, slot, timeoutMs: 1,
      }),
      claimRun({
        id, job: 'task.purge', slot, timeoutMs: 1,
      }),
      claimRun({
        id, job: NAME, slot: '2026-11-29T00:00:00.000Z', timeoutMs: 1,
      }),
      claimRun({
        id, job: NAME, slot: new Date(Number.NaN), timeoutMs: 1,
      }),
      claimRun({
        id, job: NAME, slot, timeoutMs: 0,
      }),
      claimRun(),
      skipSlot({ job: NAME }),
      abandonRuns('id'),
      abandonRuns(['not-a-uuid']),
      finishRun({ id: uuidv7(), status: SKIPPED }),
      finishRun({ id: 'id', status: DONE }),
      finishRun({ id: uuidv7(), status: DONE, result: 'done' }),
      readLastCursor('task.purge'),
      deleteOldRuns({ keepFor: '0s', limit: 1 }),
      deleteOldRuns({ keepFor: '30d', limit: 0 }),
    ].map((pending) => assert.rejects(pending, TypeError)));
  });
});
