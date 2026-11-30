import { resolvePath } from '#config/path.js';
import { closeRedisAfterAlerts } from '#core/alert/index.js';
import { createContext, runInContext } from '#core/context/index.js';
import { now } from '#core/db/index.js';
import { migrateUp } from '#core/db/migrator.js';
import { withTransaction } from '#core/db/transaction.js';
import { createLogger } from '#core/logger/index.js';
import { notify } from '#core/notification/index.js';
import { WAKE_CHANNEL } from '#core/outbox/index.js';
import { createRedisClients } from '#core/redis/index.js';
import { JOB } from '#enums/job.js';
import { JOB_RUN_STATUS } from '#enums/job-run-status.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import packageData from '#root/package.json' with { type: 'json' };
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig, TEST_ENV } from '#root/tests/helper/config.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { parseLogLines } from '#root/tests/helper/log.js';
import { describePendingRefusal, REPOSITORY_MIGRATIONS } from '#root/tests/helper/migration.js';
import { listStored, toStorageKeyAt } from '#root/tests/helper/multipart.js';
import {
  createWorkDir,
  runNode,
  startNode,
  waitForOutput,
} from '#root/tests/helper/process.js';
import {
  connectAdmin,
  createTcpProxy,
  readRedisEnv,
  REDIS_DOWN_ENV,
  removeKeys,
  waitUntilReady,
} from '#root/tests/helper/redis.js';
import { getServiceAddress, getServiceSkip } from '#root/tests/helper/service.js';
import { createSmtpServer } from '#root/tests/helper/smtp.js';
import { createCertificate } from '#root/tests/helper/tls.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import nodePath from 'node:path';
import { platform } from 'node:process';
import { before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const WORKER = 'src/worker.js';
const LOOPBACK = '127.0.0.1';
const FROM = 'noreply@app.test';
const CERTIFICATE = createCertificate(LOOPBACK);
const CA_FILE = 'smtp-ca.pem';

const STARTED_MESSAGE = 'Worker started';
const STOPPING_MESSAGE = 'Worker is stopping';
const FAILED_MESSAGE = 'Worker failed to start';
const STOP_FAILED_MESSAGE = 'Worker failed to stop cleanly';
const STARTED = new RegExp(`"msg":"${STARTED_MESSAGE}"`);

// Exact: "Redis is ready" alone would also match the line of its subscriber.
const MAIN_READY = /"msg":"Redis is ready"/;
const UNREACHABLE_MESSAGE = 'Redis is not reachable';
const UNREACHABLE = new RegExp(`"msg":"${UNREACHABLE_MESSAGE}"`);

const HEALTH_MESSAGE = 'Health server is listening';
const HEALTH_LISTENING = new RegExp(`"msg":"${HEALTH_MESSAGE}"`);

const SCHEDULER_MESSAGE = 'Scheduler started';
const SCHEDULER_STARTED = new RegExp(`"msg":"${SCHEDULER_MESSAGE}"`);
const CANARY_OFF_REASON = 'no alert channel has its settings (APP_ALERT_*)';

const UPLOAD_DIRECTORY = 'upload';
const UPLOAD_BYTES = Buffer.from('RIFF0000WEBPVP8 ');

// A line on stdin is SIGTERM to the worker: a stop also where no signal can be sent.
const STOP_ON_INPUT = Object.freeze({ NODE_OPTIONS: `--import=${pathToFileURL(resolvePath('tests/fixture/stop-on-input.js')).href}` });
const STOP_LINE = 'stop\n';

// Far below the poll interval of the worker: a timer of its loop left behind would hold the process that long.
const PROMPT_EXIT_MS = 5000;

// The round of the start, on a database with no rows, is over by then: the timer of the next poll is armed.
const ROUND_OVER_MS = 500;

const testDb = await createTestDb();
const redisSkip = await getServiceSkip(['redis']);

// What the worker keeps in Redis belongs to its database, as it does for the app.
const WORKER_KEY_PREFIX = `${createTestConfig().app.name}:${testDb.name}:`;

const { schedule, worker: WORKER_SETTINGS, db: DB_SETTINGS } = createTestConfig();
const { jobs: JOBS } = schedule;

// A tick of the scheduler and a poll of the loop each start within this once the database has gone silent, and hang on
// it; a stop then waits for them up to stopTimeout, and for the close of the database up to its closeTimeout.
const HANG_WAIT_MS = Math.max(convertStringToMs(schedule.tickInterval), convertStringToMs(WORKER_SETTINGS.pollInterval)) + 1000;
const STOP_TIMEOUT_MS = convertStringToMs(WORKER_SETTINGS.stopTimeout);
const CLOSE_TIMEOUT_MS = convertStringToMs(DB_SETTINGS.closeTimeout);
const HUNG_STOP_SLACK_MS = 10_000;

function toSmtpEnv(smtp) {
  return { APP_SMTP_HOST: smtp.host, APP_SMTP_PORT: String(smtp.port), APP_SMTP_FROM: FROM };
}

// The worker trusts the certificate of the SMTP server of the test as an authority of its own, as the tests do in their
// process: the app requires TLS. Redis is down unless a test gives it.
async function spawnWorker(t, env = {}, { args = [], processEnv = {}, uploads = [] } = {}) {
  const cwd = await createWorkDir(t, {
    ...TEST_ENV,
    ...REDIS_DOWN_ENV,
    ...testDb.env,
    ...env,
  });
  const caFile = nodePath.join(cwd, CA_FILE);
  const uploadRoot = nodePath.join(cwd, UPLOAD_DIRECTORY);

  await writeFile(caFile, CERTIFICATE.cert);
  await mkdir(uploadRoot);
  await Promise.all(uploads.map((key) => writeFile(nodePath.join(uploadRoot, key), UPLOAD_BYTES)));

  return startNode(WORKER, { args, cwd, env: { NODE_EXTRA_CA_CERTS: caFile, ...processEnv } });
}

async function insertUser() {
  const user = { id: uuidv7(), email: `${uuidv7()}@mail.test` };

  await testDb.readRows('INSERT INTO users (id, email, email_verified_at) VALUES (:id, :email, CURRENT_TIMESTAMP(3))', user);

  return user;
}

function notifyEmail(context, user) {
  return runInContext(context, async () => {
    const rows = await withTransaction(() => notify({
      to: { userId: user.id },
      type: NOTIFICATION_TYPE.USER_WELCOME,
      payload: { firstName: 'Ada' },
      channels: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
    }));

    return rows.find((row) => row.channel === NOTIFICATION_CHANNEL.EMAIL).id;
  });
}

async function readStatus(id) {
  const [row] = await testDb.readRows('SELECT status FROM notifications WHERE id = :id', { id });

  return row.status;
}

function waitUntilSent(id) {
  return waitFor(async () => (await readStatus(id)) === OUTBOX_STATUS.SENT, `the email of ${id} to be sent`);
}

async function readRunStatuses(job) {
  const rows = await testDb.readRows('SELECT status FROM job_runs WHERE job = :job', { job });

  return rows.map((row) => row.status);
}

async function readHealthPort(worker) {
  const lines = parseLogLines(await waitForOutput(worker, HEALTH_LISTENING));

  return lines.find((line) => line.msg === HEALTH_MESSAGE).health.port;
}

async function probeHealth(port, name) {
  const response = await fetch(`http://${LOOPBACK}:${port}/health/${name}`);

  return { status: response.status, body: await response.json() };
}

function readCheckStatuses(checks) {
  return Object.fromEntries(Object.entries(checks).map(([name, check]) => [name, check.status]));
}

// A client on the keys of the worker, for a wake of its own channel; it and whatever the worker left there go after the test.
async function openWorkerRedis(t, config) {
  const clients = createRedisClients({ ...config.redis, keyPrefix: WORKER_KEY_PREFIX }, { log: createLogger(config.logger) });
  const admin = connectAdmin();

  t.after(async () => {
    await closeRedisAfterAlerts(clients);
    await removeKeys(admin, WORKER_KEY_PREFIX);
    admin.disconnect();
  });
  clients.redis.connect();
  await Promise.all([admin.connect(), waitUntilReady(clients.redis)]);

  return { redis: clients.redis, admin };
}

describe('worker', { skip: testDb.skip }, () => {
  before(async () => {
    await testDb.run(() => migrateUp());
  });

  test('sends the email of a notification written before it started, once the checks of its start have passed, and says so', async (t) => {
    const smtp = await createSmtpServer(t, { certificate: CERTIFICATE });
    const pool = testDb.open({ env: toSmtpEnv(smtp) }, t);
    const user = await insertUser();
    const id = await notifyEmail(pool.context, user);
    const worker = await spawnWorker(t, toSmtpEnv(smtp));

    const lines = parseLogLines(await waitForOutput(worker, STARTED));
    const started = lines.find((line) => line.msg === STARTED_MESSAGE);

    assert.deepEqual(started.app, { name: packageData.name, version: packageData.version, mode: 'prod' });
    assert.match(started.database.version, /^\d+\.\d+\.\d+-MariaDB/);
    assert.deepEqual(started.notification, { channels: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL] });

    await waitUntilSent(id);
    assert.deepEqual(smtp.messages.map((message) => message.to), [[user.email]]);
  });

  test('starts without Redis: Redis only speeds it up, the poll is there for the wakes it loses', async (t) => {
    const worker = await spawnWorker(t);

    await waitForOutput(worker, STARTED);

    const lines = parseLogLines(await waitForOutput(worker, UNREACHABLE));
    const unreachable = lines.find((line) => line.msg === UNREACHABLE_MESSAGE);

    assert.equal(unreachable.level, 40);
    assert.equal(unreachable.err.code, 'ECONNREFUSED');
    assert.deepEqual(lines.find((line) => line.msg === STARTED_MESSAGE).notification, { channels: [NOTIFICATION_CHANNEL.WEB] });
  });

  test('starts its scheduler with every job of the schedule but the canary, which is off without an alert channel, and runs the slot of the stuck check at once', async (t) => {
    await testDb.readRows('DELETE FROM job_runs WHERE job = :job', { job: JOB.OUTBOX_STUCK_CHECK });

    const worker = await spawnWorker(t);
    const lines = parseLogLines(await waitForOutput(worker, SCHEDULER_STARTED));

    assert.deepEqual(lines.find((line) => line.msg === SCHEDULER_MESSAGE).scheduler, {
      jobs: Object.keys(JOBS).filter((name) => name !== JOB.ALERT_CANARY),
      off: [{ job: JOB.ALERT_CANARY, reason: CANARY_OFF_REASON }],
    });
    await waitFor(async () => (await readRunStatuses(JOB.OUTBOX_STUCK_CHECK)).includes(JOB_RUN_STATUS.DONE), 'the run of the stuck check');
  });

  test('cleans the upload folder of its own working directory, never the one of the repository', async (t) => {
    const minAgeMs = convertStringToMs(JOBS[JOB.STORAGE_CLEANUP].minAge);
    const orphan = toStorageKeyAt((await testDb.run(() => now())).getTime() - 2 * minAgeMs);

    await testDb.readRows('DELETE FROM job_runs WHERE job = :job', { job: JOB.STORAGE_CLEANUP });

    const worker = await spawnWorker(t, {}, { uploads: [orphan] });

    await waitFor(async () => (await readRunStatuses(JOB.STORAGE_CLEANUP)).includes(JOB_RUN_STATUS.DONE), 'the run of the storage cleanup');
    assert.deepEqual(await listStored(nodePath.join(worker.cwd, UPLOAD_DIRECTORY)), []);
  });

  test('answers /health/scheduler 200 once the first tick of its scheduler has ended, and /health/ready 200 degraded while Redis is down', async (t) => {
    const worker = await spawnWorker(t, {}, { args: ['--port=0'] });
    const port = await readHealthPort(worker);
    const scheduler = await waitFor(async () => {
      const answer = await probeHealth(port, 'scheduler');

      return answer.status === 200 && answer;
    }, 'the scheduler of the worker to be ready');
    const ready = await probeHealth(port, 'ready');

    assert.deepEqual(Object.keys(scheduler.body.data), ['status', 'latencyMs']);
    assert.equal(scheduler.body.data.status, 'ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.body.data.status, 'degraded');
    assert.deepEqual(readCheckStatuses(ready.body.data.checks), {
      mariadb: 'ready',
      redis: 'down',
      migration: 'ready',
      scheduler: 'ready',
    });
  });

  test('answers /health/ready 503 and its scheduler down while it waits for a database that hangs', async (t) => {
    const proxy = await createTcpProxy(t, getServiceAddress('mariadb'));

    proxy.freeze();

    const worker = await spawnWorker(t, proxy.databaseEnv, { args: ['--port=0'] });
    const port = await readHealthPort(worker);
    const [ready, scheduler] = await Promise.all([probeHealth(port, 'ready'), probeHealth(port, 'scheduler')]);

    assert.deepEqual([ready.status, ready.body.code, ready.body.data.status], [503, 'SERVICE_UNAVAILABLE_ERROR', 'unhealthy']);
    assert.deepEqual(readCheckStatuses(ready.body.data.checks), {
      mariadb: 'timeout',
      redis: 'down',
      migration: 'timeout',
      scheduler: 'down',
    });
    assert.deepEqual([scheduler.status, scheduler.body.data.status], [503, 'down']);
  });

  test('wakes on its channel of Redis: an email notified while it runs goes out long before its poll', { skip: redisSkip }, async (t) => {
    const smtp = await createSmtpServer(t, { certificate: CERTIFICATE });
    const pool = testDb.open({ env: toSmtpEnv(smtp) }, t);
    const worker = await spawnWorker(t, { ...readRedisEnv(), ...toSmtpEnv(smtp) });
    const { redis, admin } = await openWorkerRedis(t, pool.config);
    const channel = redis.toChannel(WAKE_CHANNEL);
    const user = await insertUser();

    await Promise.all([waitForOutput(worker, STARTED), waitForOutput(worker, MAIN_READY)]);
    await waitFor(async () => (await admin.pubsub('NUMSUB', channel))[1] === 1, 'the subscription of the worker');

    const id = await notifyEmail(createContext({ ...pool.context, redis, cacheRedis: redis }), user);

    await waitUntilSent(id);
    assert.deepEqual(smtp.messages.map((message) => message.to), [[user.email]]);
  });

  test('does not start on a database without the migrations of the build, and names them', async (t) => {
    const empty = await testDb.createNeighbour(t);
    const cwd = await createWorkDir(t, {
      ...TEST_ENV,
      ...REDIS_DOWN_ENV,
      ...testDb.env,
      APP_DATABASE_NAME: empty,
    });
    const { code, stdout } = await runNode(WORKER, { cwd });
    const lines = parseLogLines(stdout);

    assert.equal(code, 1);
    assert.equal(lines.find((line) => line.msg === FAILED_MESSAGE).err.message, describePendingRefusal(REPOSITORY_MIGRATIONS));
    assert.equal(lines.some((line) => line.msg === STARTED_MESSAGE), false);
  });

  test('ends at once on a stop that comes while it waits for the database: before its start the signal has no handler, and nothing is claimed yet', async (t) => {
    const proxy = await createTcpProxy(t, getServiceAddress('mariadb'));

    proxy.freeze();

    const worker = await spawnWorker(t, proxy.databaseEnv, { args: ['--port=0'], processEnv: STOP_ON_INPUT });

    await waitForOutput(worker, HEALTH_LISTENING);
    await waitFor(() => proxy.countConnections() > 0, 'the connection of the worker to the database');
    worker.child.stdin.write(STOP_LINE);

    const { code, stdout } = await worker.exit;
    const messages = parseLogLines(stdout).map((line) => line.msg);

    assert.notEqual(code, 0);
    assert.deepEqual(messages.filter((message) => [STARTED_MESSAGE, STOPPING_MESSAGE, FAILED_MESSAGE].includes(message)), []);
  });

  test('stops a running loop at once, closes everything it holds and exits with 0 by itself', async (t) => {
    const worker = await spawnWorker(t, {}, { args: ['--port=0'], processEnv: STOP_ON_INPUT });
    const { port } = parseLogLines(await waitForOutput(worker, STARTED)).find((line) => line.msg === HEALTH_MESSAGE).health;

    await sleep(ROUND_OVER_MS);
    worker.child.stdin.write(STOP_LINE);

    const { result: { code, stdout }, durationMs } = await timeIt(() => worker.exit);
    const messages = parseLogLines(stdout).map((line) => line.msg);

    assert.equal(code, 0);
    assert.ok(messages.indexOf(STOPPING_MESSAGE) > messages.indexOf(STARTED_MESSAGE));
    assert.ok(durationMs < PROMPT_EXIT_MS, `The worker exited ${Math.round(durationMs)} ms after it was told to stop`);
    await assert.rejects(fetch(`http://${LOOPBACK}:${port}/health/live`));
  });

  test('stops on a database gone silent: past config.worker.stopTimeout the database closes under the statements that hang, and it exits with 1 by itself', {
    timeout: HANG_WAIT_MS + STOP_TIMEOUT_MS + CLOSE_TIMEOUT_MS + 3 * HUNG_STOP_SLACK_MS,
  }, async (t) => {
    const proxy = await createTcpProxy(t, getServiceAddress('mariadb'));
    const worker = await spawnWorker(t, proxy.databaseEnv, { processEnv: STOP_ON_INPUT });

    await waitForOutput(worker, STARTED);
    proxy.freeze();
    await sleep(HANG_WAIT_MS);
    worker.child.stdin.write(STOP_LINE);

    const { result: { code, stdout }, durationMs } = await timeIt(() => worker.exit);
    const failed = parseLogLines(stdout).filter((line) => line.msg === STOP_FAILED_MESSAGE);

    assert.equal(code, 1);
    assert.deepEqual(failed.map((line) => [line.stop.step, line.err.message]).slice(0, 1), [['work', `The operation timed out after ${STOP_TIMEOUT_MS} ms`]]);
    assert.ok(durationMs >= STOP_TIMEOUT_MS, `The worker exited ${Math.round(durationMs)} ms after it was told to stop`);
    assert.ok(durationMs < STOP_TIMEOUT_MS + CLOSE_TIMEOUT_MS + HUNG_STOP_SLACK_MS, `The worker exited ${Math.round(durationMs)} ms after it was told to stop`);
  });

  test('stops, closes and exits with 0 on SIGTERM', { skip: platform === 'win32' && 'Windows cannot deliver SIGTERM to a process' }, async (t) => {
    const worker = await spawnWorker(t, {}, { args: ['--port=0'] });

    await waitForOutput(worker, STARTED);

    const { code, stdout } = await worker.stop();
    const messages = parseLogLines(stdout).map((line) => line.msg);

    assert.equal(code, 0);
    assert.ok(messages.indexOf(STOPPING_MESSAGE) > messages.indexOf(STARTED_MESSAGE));
  });
});
