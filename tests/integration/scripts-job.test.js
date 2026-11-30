import { resolvePath } from '#config/path.js';
import { migrateUp } from '#core/db/migrator.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { runJob } from '#root/scripts/job.js';
import { createAlertReceiver, readTitles } from '#root/tests/helper/alert.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig, PROCESS_KEY_PREFIX, TEST_ENV } from '#root/tests/helper/config.js';
import { createTestDb, DATABASE_PREFIX, waitForBlockedSessions } from '#root/tests/helper/db.js';
import { readScriptKeyPrefix } from '#root/tests/helper/migration.js';
import {
  createWorkDir,
  listAddedStopHandlers,
  listStopHandlers,
  runNode,
  startNode,
} from '#root/tests/helper/process.js';
import { connectAdmin, readRedisEnv, removeKeys } from '#root/tests/helper/redis.js';
import { getServiceSkip } from '#root/tests/helper/service.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const JOB_SCRIPT = 'scripts/job.js';

const testDb = await createTestDb();
const redisSkip = await getServiceSkip(['redis']);

// What the script keeps in Redis belongs to its database, as it does for the worker.
const SCRIPT_KEY_PREFIX = readScriptKeyPrefix(testDb.name);

// Older than the keepFor of task.cleanup in the config of the app, which the script reads: 30 days.
const OLD_DAYS = 31;
const OLD_ROWS = 3;
const ALL_ROWS = OLD_ROWS + 1;

const FILL_TASKS_SQL = `
  INSERT INTO tasks (type, payload, status, next_attempt_at)
  SELECT 'user.provider_picture', '{}', 'done', CURRENT_TIMESTAMP(3) - INTERVAL IF(seq <= ${OLD_ROWS}, ${OLD_DAYS}, 0) DAY
  FROM seq_1_to_${ALL_ROWS}
`;
const RUNNING_SQL = `
  INSERT INTO job_runs (job, slot, status, started_at, deadline_at)
  VALUES (:job, CURRENT_TIMESTAMP(3), :status, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3) + INTERVAL 1 HOUR)
`;
const RUNS_SQL = 'SELECT status, result, error, started_at IS NOT NULL AS is_started, finished_at IS NOT NULL AS is_finished FROM job_runs WHERE job = :job';

const CANARY_TITLE = 'Alert canary';

// A line on stdin is SIGTERM to the script: a stop also where no signal can be sent.
const STOP_ON_INPUT = Object.freeze({ NODE_OPTIONS: `--import=${pathToFileURL(resolvePath('tests/fixture/stop-on-input.js')).href}` });
const STOP_LINE = 'stop\n';

// One more than a batch of task.cleanup in the config of the app: the first batch is full, so a stop before the second
// leaves the run short of its work.
const BATCH_ROWS = 1000;
const LOCKED_MARK = 'FROM tasks FORCE INDEX (idx_tasks_ready)';

if (!testDb.skip) {
  before(() => testDb.run(() => migrateUp()));
  beforeEach(() => Promise.all([testDb.readRows('DELETE FROM tasks'), testDb.readRows('DELETE FROM job_runs')]));
}

// Whatever a run of the script left under the keys of its database goes after the test.
function removeScriptKeys(t) {
  const admin = connectAdmin();

  t.after(async () => {
    await removeKeys(admin, SCRIPT_KEY_PREFIX);
    admin.disconnect();
  });

  return admin.connect();
}

// The script as npm runs it. Started in the root of the project it would run on the database of the developer: so the
// .env of its directory names the database of this file, and only a database of the tests is let through.
async function prepareJobProcess(t, env) {
  const fileEnv = {
    ...TEST_ENV,
    ...readRedisEnv(),
    ...testDb.env,
    ...env,
  };

  if (!String(fileEnv.APP_DATABASE_NAME).startsWith(DATABASE_PREFIX)) {
    throw new Error(`The job script works on a database of the tests only: APP_DATABASE_NAME must start with ${DATABASE_PREFIX}`);
  }

  await removeScriptKeys(t);

  return createWorkDir(t, fileEnv);
}

function readOutput({ code, stdout, stderr }) {
  const lines = stdout.split('\n').filter(Boolean);

  return {
    code,
    stderr,
    printed: lines.filter((line) => !line.startsWith('{')),
    logged: lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)),
  };
}

async function runJobProcess(t, args, env = {}) {
  return readOutput(await runNode(JOB_SCRIPT, { args, cwd: await prepareJobProcess(t, env) }));
}

function readRuns(job) {
  return testDb.readRows(RUNS_SQL, { job });
}

async function countTasks() {
  const [{ total }] = await testDb.readRows('SELECT COUNT(*) AS total FROM tasks');

  return total;
}

// A run of the script in the process of the test, on its keys: they go after the test.
async function removeProcessKeys(t) {
  const admin = connectAdmin();

  t.after(async () => {
    await removeKeys(admin, PROCESS_KEY_PREFIX);
    admin.disconnect();
  });
  await admin.connect();
}

describe('job', { skip: testDb.skip || redisSkip }, () => {
  test('runs a cleanup once: its old rows go, its run is recorded done with its count, and it prints the count and exits with 0', async (t) => {
    await testDb.readRows(FILL_TASKS_SQL);

    const result = await runJobProcess(t, [`--name=${JOB.TASK_CLEANUP}`]);

    assert.deepEqual([result.code, result.printed, result.logged, result.stderr], [0, [`✅ ${JOB.TASK_CLEANUP} done: ${OLD_ROWS}`], [], '']);
    assert.equal(await countTasks(), ALL_ROWS - OLD_ROWS);
    assert.deepEqual(await readRuns(JOB.TASK_CLEANUP), [{
      status: JOB_RUN_STATUS.DONE,
      result: { count: OLD_ROWS, isCapped: false, cursor: null },
      error: null,
      is_started: 1,
      is_finished: 1,
    }]);
  });

  test('ends a run a signal stops with its outcome recorded, not left running for a later run to abandon, and exits with 1', { timeout: 30000 }, async (t) => {
    const keeper = await testDb.openKeeper(t);

    await testDb.readRows(`
      INSERT INTO tasks (type, payload, status, next_attempt_at)
      SELECT 'user.provider_picture', '{}', 'done', CURRENT_TIMESTAMP(3) - INTERVAL ${OLD_DAYS} DAY
      FROM seq_1_to_${BATCH_ROWS + 1}
    `);
    await keeper.lockTables(['tasks'], 'WRITE');

    const script = startNode(JOB_SCRIPT, {
      args: [`--name=${JOB.TASK_CLEANUP}`],
      cwd: await prepareJobProcess(t, {}),
      env: STOP_ON_INPUT,
    });

    await waitForBlockedSessions(testDb, LOCKED_MARK, 1);
    script.child.stdin.write(STOP_LINE);
    await keeper.release();

    const result = readOutput(await script.exit);

    assert.deepEqual([result.code, result.printed], [1, [`❌ ${JOB.TASK_CLEANUP} stopped by a signal after ${BATCH_ROWS}: the rest waits for the next run`]]);
    assert.equal(await countTasks(), 1);
    assert.deepEqual((await readRuns(JOB.TASK_CLEANUP)).map((run) => [run.status, run.result]), [
      [JOB_RUN_STATUS.DONE, { count: BATCH_ROWS, isCapped: true, cursor: null }],
    ]);
  });

  test('takes the first signal of either kind for both and the next one within the echo window for its echo: no handler of the run is left on SIGINT or SIGTERM after the window, so a later signal ends the process by its default action', { timeout: 30000 }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const lines = [];
    const handlers = listStopHandlers();

    await removeProcessKeys(t);
    await testDb.readRows(FILL_TASKS_SQL);
    await keeper.lockTables(['tasks'], 'WRITE');

    const running = runJob({
      readConfig: () => createTestConfig({ env: { ...readRedisEnv(), ...testDb.env } }),
      args: [`--name=${JOB.TASK_CLEANUP}`],
      print: (line) => lines.push(line),
    });

    await waitForBlockedSessions(testDb, LOCKED_MARK, 1);

    const added = listAddedStopHandlers(handlers);

    added.forEach((listener) => listener('SIGINT'));
    added.forEach((listener) => listener('SIGTERM'));

    const kept = listStopHandlers();

    await waitFor(() => isDeepStrictEqual(listStopHandlers(), handlers), 'the handlers of the run to go after the echo window');
    await keeper.release();

    assert.equal(added.length, 1);
    assert.deepEqual(kept, { SIGINT: [...handlers.SIGINT, ...added], SIGTERM: [...handlers.SIGTERM, ...added] });
    assert.equal(await running, 0);
    assert.deepEqual(lines, [`✅ ${JOB.TASK_CLEANUP} done: ${OLD_ROWS}`]);
  });

  test('refuses a job whose run is still under way, writes no run of its own, and exits with 1', async (t) => {
    await testDb.readRows(FILL_TASKS_SQL);
    await testDb.readRows(RUNNING_SQL, { job: JOB.TASK_CLEANUP, status: JOB_RUN_STATUS.RUNNING });

    const result = await runJobProcess(t, [`--name=${JOB.TASK_CLEANUP}`]);

    assert.deepEqual([result.code, result.printed], [1, [`❌ ${JOB.TASK_CLEANUP} refused: its previous run is still under way`]]);
    assert.equal(await countTasks(), ALL_ROWS);
    assert.deepEqual((await readRuns(JOB.TASK_CLEANUP)).map((run) => run.status), [JOB_RUN_STATUS.RUNNING]);
  });

  test('refuses the canary while no alert channel has its settings, and exits with 1', async (t) => {
    const result = await runJobProcess(t, [`--name=${JOB.ALERT_CANARY}`]);

    assert.deepEqual([result.code, result.printed], [1, [`❌ ${JOB.ALERT_CANARY} refused: no alert channel has its settings (APP_ALERT_*)`]]);
    assert.deepEqual(await readRuns(JOB.ALERT_CANARY), []);
  });

  test('reports a job that failed with its error, records and alerts the failure, and exits with 1', async (t) => {
    const receiver = await createAlertReceiver(t, (request) => (request.body.title === CANARY_TITLE
      ? { status: 500 }
      : { status: 204 }));
    const result = await runJobProcess(t, [`--name=${JOB.ALERT_CANARY}`], receiver.env.webhook);
    const failure = 'The alert canary did not reach every channel: webhook (failed)';
    const [run] = await readRuns(JOB.ALERT_CANARY);

    assert.deepEqual([result.code, result.printed], [1, [`❌ ${JOB.ALERT_CANARY} failed: ${failure}`]]);
    assert.ok(result.logged.some((line) => line.msg === 'Scheduled job failed' && line.err.message === failure), JSON.stringify(result.logged));
    assert.deepEqual(readTitles(receiver), [CANARY_TITLE, 'Scheduled job failed']);
    assert.equal(run.status, JOB_RUN_STATUS.FAILED);
    assert.ok(run.error.endsWith(failure), run.error);
  });
});
