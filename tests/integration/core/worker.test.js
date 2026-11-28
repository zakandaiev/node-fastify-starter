import { closeRedisAfterAlerts } from '#core/alert/index.js';
import { invalidateCacheTables } from '#core/cache/index.js';
import { createContext, runInContext } from '#core/context/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { createLogger } from '#core/logger/index.js';
import { notify } from '#core/notification/index.js';
import { WAKE_CHANNEL } from '#core/outbox/index.js';
import { createRedisClients } from '#core/redis/index.js';
import { startWorker } from '#core/worker/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TASK_TYPE } from '#enums/task-type.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis, REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import { createSmtpServer, SMTP_STEP } from '#root/tests/helper/smtp.js';
import { createCertificate, trustCertificate } from '#root/tests/helper/tls.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const testDb = await createTestDb();
const testRedis = await createTestRedis();
const { up } = bindMigrator(testDb);

const { WEB, EMAIL } = NOTIFICATION_CHANNEL;
const BOTH = Object.freeze([WEB, EMAIL]);

const LOOPBACK = '127.0.0.1';
const FROM = 'noreply@app.test';
const CERTIFICATE = createCertificate(LOOPBACK);

// Far below the 20s of the app: a send that hangs fails its test in seconds.
const SEND_TIMEOUT = '5s';

// No poll within a test unless it asks for one: a row sent at once was sent by the start or by a wake.
const NO_POLL = '1h';
const FAST = '0.05s';

// One mark of the dedupe of alerts lasts a millisecond.
const SHORT_DEDUPE = '0.001s';

// Long enough for what a timer or a wake would start to have shown itself: what is not there by then never started.
const SETTLE_MS = 300;

// Both subscribers of a channel get a message at once: the one of the worker has it this soon after the one of the test.
const DELIVERY_MS = 100;

// The server counts the wait for a lock in whole seconds.
const LOCK_WAIT = Object.freeze({ lockWaitTimeout: '1s' });
const HANG_TIMEOUT_MS = 15000;

// Two claims come back full of the rows of five users, the third does not.
const FULL_BATCH = 2;
const BACKLOG = 2 * FULL_BATCH + 1;

const UNKNOWN_TYPE = 'user.unknown';
const STUCK_TITLE = 'Task outbox is stuck';
const UNRECORDED_TITLE = 'Notification was done but not recorded';
const DRAINED_MESSAGE = 'Outbox rows processed';
const RETRIED_TABLE = 'worker_retried';

const ROW_SQL = 'SELECT status, attempts, claim_token, next_attempt_at <= CURRENT_TIMESTAMP(3) AS is_due FROM notifications WHERE id = :id';
const STUCK_TASK_SQL = `INSERT INTO tasks (id, type, payload, next_attempt_at) VALUES (:id, '${UNKNOWN_TYPE}', '{}', CURRENT_TIMESTAMP(3) - INTERVAL 1 HOUR)`;
const EXPIRED_TASK_SQL = `
  INSERT INTO tasks (id, type, payload, status, claim_token, attempts, next_attempt_at)
  VALUES (:id, :type, '{}', :status, :token, 1, CURRENT_TIMESTAMP(3) - INTERVAL 1 HOUR)
`;

if (!testDb.skip) {
  before(() => up());
  beforeEach(() => Promise.all([testDb.readRows('DELETE FROM notifications'), testDb.readRows('DELETE FROM tasks')]));
}

// A channel of its own for each test, under the prefix of the file: a subscriber of another test is never counted.
function openRedis(name) {
  return testRedis.open({ redis: { keyPrefix: `${testRedis.keyPrefix}${name}:` } }).redis;
}

// Nothing listens on the port: the wake of a notification is lost, as while Redis is down.
function openDownRedis(t) {
  const config = createTestConfig({ env: REDIS_DOWN_ENV });
  const clients = createRedisClients(config.redis, { log: createLogger(config.logger) });

  clients.redis.connect();
  t.after(() => closeRedisAfterAlerts(clients));

  return clients.redis;
}

async function openSmtp(t, options = {}) {
  trustCertificate(t, CERTIFICATE.cert);

  return createSmtpServer(t, { certificate: CERTIFICATE, ...options });
}

function toSmtpEnv(smtp) {
  return smtp
    ? { APP_SMTP_HOST: smtp.host, APP_SMTP_PORT: String(smtp.port), APP_SMTP_FROM: FROM }
    : {};
}

// The context of a worker on the test database, with one client as its main and its cache Redis.
function openWorker(t, {
  redis,
  smtp = null,
  receiver = null,
  sink = null,
  worker = {},
  db = {},
} = {}) {
  const opened = testDb.open({
    env: { ...toSmtpEnv(smtp), ...receiver?.env.webhook },
    notification: { channelTimeout: SEND_TIMEOUT },
    worker: { pollInterval: NO_POLL, ...worker },
    alert: { ...receiver?.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
    logger: sink
      ? { level: 'info', stream: sink.stream }
      : {},
    db,
  }, t);
  const context = createContext({ ...opened.context, redis, cacheRedis: redis });

  return { context, run: (fn) => runInContext(context, fn) };
}

function launch(t, worker) {
  const started = startWorker(worker.context);

  t.after(() => started.stop());

  return started;
}

async function insertUser() {
  const user = { id: uuidv7(), email: `${uuidv7()}@mail.test` };

  await testDb.readRows('INSERT INTO users (id, email, email_verified_at) VALUES (:id, :email, CURRENT_TIMESTAMP(3))', user);

  return user;
}

// The id of the email row of a welcome, written as the event writes it: its wake goes out after the commit.
async function notifyEmail(worker, user) {
  const rows = await worker.run(() => withTransaction(() => notify({
    to: { userId: user.id },
    type: NOTIFICATION_TYPE.USER_WELCOME,
    payload: { firstName: 'Ada' },
    channels: BOTH,
  })));

  return rows.find((row) => row.channel === EMAIL).id;
}

async function readRow(id) {
  const [row] = await testDb.readRows(ROW_SQL, { id });

  return row;
}

function waitForStatus(id, status) {
  return waitFor(async () => (await readRow(id)).status === status, `the row ${id} to be ${status}`);
}

async function countSubscribers(redis) {
  const [, count] = await testRedis.admin.pubsub('NUMSUB', redis.toChannel(WAKE_CHANNEL));

  return count;
}

function waitForSubscribers(redis, count) {
  return waitFor(async () => (await countSubscribers(redis)) === count, `${count} subscriber(s) of the wake channel`);
}

// The answer to the first message is held until release(): the worker is in the middle of a round meanwhile.
function holdFirstMessage(t) {
  const held = Promise.withResolvers();
  const state = { session: null };

  function reply(argument, session) {
    if (state.session === null) {
      state.session = session;
      session.socket.cork();
      held.resolve();
    }

    return null;
  }

  function release() {
    state.session?.socket.uncork();

    return true;
  }

  t.after(release);

  return { reply, whenHeld: held.promise, release };
}

// The reply to the data is held until the row is locked: the email has reached the server, and the update that records
// it waits for the lock until the database gives up.
async function holdRowDuringReply(session, keeper, id) {
  session.socket.cork();

  try {
    await keeper.holdRow('notifications', id);

    return null;
  } catch (error) {
    return error;
  } finally {
    session.socket.uncork();
  }
}

function readRecipients(smtp) {
  return smtp.messages.map((message) => message.to);
}

function readDrained(sink) {
  return findLogLines(sink, DRAINED_MESSAGE).map(({ outbox }) => [outbox.table, outbox.processedCount, outbox.recoveredCount]);
}

describe('startWorker: rounds', { skip: testDb.skip || testRedis.skip }, () => {
  test('a wake drains at once: an email notified after the start goes out with no poll', async (t) => {
    const smtp = await openSmtp(t);
    const redis = openRedis('wake');
    const worker = openWorker(t, { redis, smtp });
    const user = await insertUser();
    const started = launch(t, worker);

    await waitForSubscribers(redis, 1);

    const id = await notifyEmail(worker, user);

    await waitForStatus(id, OUTBOX_STATUS.SENT);
    assert.deepEqual(readRecipients(smtp), [[user.email]]);
    await started.stop();
  });

  test('the poll drains without Redis: a row written after the round of the start goes out by the next poll', async (t) => {
    const smtp = await openSmtp(t);
    const worker = openWorker(t, { redis: openDownRedis(t), smtp, worker: { pollInterval: '0.2s' } });
    const [first, second] = [await insertUser(), await insertUser()];
    const firstId = await notifyEmail(worker, first);
    const started = launch(t, worker);

    await waitForStatus(firstId, OUTBOX_STATUS.SENT);

    const secondId = await notifyEmail(worker, second);

    await waitForStatus(secondId, OUTBOX_STATUS.SENT);
    assert.deepEqual(readRecipients(smtp), [[first.email], [second.email]]);
    await started.stop();
  });

  test('a wake during a round gives one more round: the row it tells of does not wait for the poll', async (t) => {
    const hold = holdFirstMessage(t);
    const smtp = await openSmtp(t, { replies: { [SMTP_STEP.MESSAGE]: hold.reply } });
    const redis = openRedis('again');
    const probe = openRedis('again');
    const wakes = [];
    const worker = openWorker(t, { redis, smtp });
    const [first, second] = [await insertUser(), await insertUser()];
    const firstId = await notifyEmail(worker, first);

    probe.subscribe(WAKE_CHANNEL, (message) => wakes.push(message));

    const started = launch(t, worker);

    await hold.whenHeld;
    await waitForSubscribers(redis, 2);

    const secondId = await notifyEmail(worker, second);

    await waitFor(() => wakes.length === 1, 'the wake of the second row');
    await sleep(DELIVERY_MS);
    hold.release();

    await waitForStatus(secondId, OUTBOX_STATUS.SENT);
    assert.equal((await readRow(firstId)).status, OUTBOX_STATUS.SENT);
    assert.deepEqual(readRecipients(smtp), [[first.email], [second.email]]);
    await started.stop();
  });

  test('a claim that comes back full gives one more round at once: the queues take turns, and the backlog goes out with no wake and no poll', async (t) => {
    const smtp = await openSmtp(t);
    const sink = createLogSink();
    const worker = openWorker(t, {
      redis: openDownRedis(t),
      smtp,
      sink,
      worker: { batchSize: FULL_BATCH },
    });
    const users = await mapSeries(Array.from({ length: BACKLOG }), () => insertUser());
    const ids = await mapSeries(users, (user) => notifyEmail(worker, user));

    await testDb.readRows(EXPIRED_TASK_SQL, {
      id: uuidv7(),
      type: TASK_TYPE.USER_PROVIDER_PICTURE,
      status: OUTBOX_STATUS.PROCESSING,
      token: uuidv7(),
    });

    const started = launch(t, worker);

    await Promise.all(ids.map((id) => waitForStatus(id, OUTBOX_STATUS.SENT)));
    await started.stop();

    assert.deepEqual(readDrained(sink), [
      ['notifications', FULL_BATCH, 0],
      ['tasks', 0, 1],
      ['notifications', FULL_BATCH, 0],
      ['notifications', 1, 0],
    ]);
    assert.deepEqual(readRecipients(smtp).toSorted(), users.map((user) => [user.email]).toSorted());
  });
});

describe('startWorker: stop', { skip: testDb.skip || testRedis.skip }, () => {
  test('ends the round before it resolves, and the rows of the claim it has not tried are due again at once', async (t) => {
    const hold = holdFirstMessage(t);
    const smtp = await openSmtp(t, { replies: { [SMTP_STEP.MESSAGE]: hold.reply } });
    const worker = openWorker(t, { redis: openRedis('release'), smtp, worker: { batchSize: 2 } });
    const users = [await insertUser(), await insertUser()];
    const ids = [await notifyEmail(worker, users[0]), await notifyEmail(worker, users[1])];
    const started = launch(t, worker);

    await hold.whenHeld;

    const stopping = started.stop();

    hold.release();
    await stopping;

    const rows = await Promise.all(ids.map((id) => readRow(id)));
    const sentIndex = rows.findIndex((row) => row.status === OUTBOX_STATUS.SENT);
    const released = rows[1 - sentIndex];

    assert.notEqual(sentIndex, -1);
    assert.deepEqual(readRecipients(smtp), [[users[sentIndex].email]]);
    assert.deepEqual(pick(released, ['status', 'attempts', 'claim_token', 'is_due']), {
      status: OUTBOX_STATUS.PENDING,
      attempts: 0,
      claim_token: null,
      is_due: 1,
    });
  });

  test('clears every timer and unsubscribes: after it neither a wake, nor the poll, nor the watch of stuck rows starts anything', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smtp = await openSmtp(t);
    const redis = openRedis('stopped');
    const worker = openWorker(t, {
      redis,
      smtp,
      receiver,
      worker: { pollInterval: FAST, stuckCheckInterval: FAST, cacheRetryInterval: FAST },
    });
    const user = await insertUser();
    const started = launch(t, worker);

    await waitForSubscribers(redis, 1);
    assert.equal(await started.stop(), true);
    await waitForSubscribers(redis, 0);

    const id = await notifyEmail(worker, user);

    await testDb.readRows(STUCK_TASK_SQL, { id: uuidv7() });
    await sleep(SETTLE_MS);

    assert.deepEqual(pick(await readRow(id), ['status', 'attempts']), { status: OUTBOX_STATUS.PENDING, attempts: 0 });
    assert.deepEqual(smtp.messages, []);
    assert.deepEqual(receiver.requests, []);
    assert.equal(await started.stop(), true);
  });

  test('records a send it could not record before it resolves, once the database answers: no other attempt sends it again', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const receiver = await createAlertReceiver(t, accept);
    const hold = { id: null, outcome: null };
    const smtp = await openSmtp(t, {
      replies: {
        [SMTP_STEP.MESSAGE]: (argument, session) => {
          hold.outcome = holdRowDuringReply(session, keeper, hold.id);

          return null;
        },
      },
    });
    const worker = openWorker(t, {
      redis: openRedis('flush'),
      smtp,
      receiver,
      db: LOCK_WAIT,
    });

    hold.id = await notifyEmail(worker, await insertUser());

    const started = launch(t, worker);

    await waitFor(() => readTitles(receiver).includes(UNRECORDED_TITLE), 'the alert of the send that was not recorded');
    assert.equal(await hold.outcome, null);
    await keeper.release();
    await started.stop();

    assert.deepEqual(pick(await readRow(hold.id), ['status', 'attempts', 'claim_token']), { status: OUTBOX_STATUS.SENT, attempts: 1, claim_token: null });
    assert.equal(smtp.messages.length, 1);
  });
});

describe('startWorker: timers', { skip: testDb.skip || testRedis.skip }, () => {
  test('the watch of stuck rows alerts a row that has waited too long, by its age', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const worker = openWorker(t, { redis: openRedis('stuck'), receiver, worker: { stuckCheckInterval: FAST } });

    await testDb.readRows(STUCK_TASK_SQL, { id: uuidv7() });

    const started = launch(t, worker);
    const [alert] = await waitFor(() => receiver.requests.length > 0 && receiver.requests, 'the alert of the stuck row');
    const error = readBlock(alert.body, 'Error');

    assert.ok(readTitles(receiver).every((title) => title === STUCK_TITLE), readTitles(receiver).join(', '));
    assert.equal(alert.body.title, STUCK_TITLE);
    assert.deepEqual(pick(error, ['table', 'status', 'type']), { table: 'tasks', status: OUTBOX_STATUS.PENDING, type: UNKNOWN_TYPE });
    assert.ok(error.waitedMs > 0);
    await started.stop();
  });

  test('the retry of the cache bumps a table whose bump failed, with no read of the table', async (t) => {
    const redis = openRedis('retry');
    const worker = openWorker(t, { redis, worker: { cacheRetryInterval: FAST } });
    const versionKey = `${redis.keyPrefix}table-version:${RETRIED_TABLE}`;

    await worker.run(() => invalidateCacheTables([RETRIED_TABLE]));
    await testRedis.admin.set(versionKey, 'not a number');
    assert.equal(await worker.run(() => invalidateCacheTables([RETRIED_TABLE])), false);
    await testRedis.admin.set(versionKey, '41');

    const started = launch(t, worker);

    await waitFor(async () => (await testRedis.admin.get(versionKey)) === '42', 'the bump of the table');
    await started.stop();
  });
});
