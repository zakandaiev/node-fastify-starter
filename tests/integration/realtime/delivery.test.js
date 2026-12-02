import { createContext, runInContext } from '#core/context/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { notify } from '#core/notification/index.js';
import { renderNotification } from '#core/notification/render.js';
import { REALTIME_WAKE_CHANNEL } from '#core/realtime/bus.js';
import { publish } from '#core/redis/index.js';
import { COOKIE } from '#enums/cookie.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import { readRequestId } from '#root/tests/helper/app.js';
import { rejectionOf, waitFor } from '#root/tests/helper/async.js';
import { createTestDb, SMALL_POOL } from '#root/tests/helper/db.js';
import { findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  createAclUser,
  createTestRedis,
  REDIS_DOWN_ENV,
  waitUntilReady,
} from '#root/tests/helper/redis.js';
import { openLoggedRouteApp, openRouteApp, send } from '#root/tests/helper/route.js';
import {
  insertUser,
  runInApp,
  runInTransaction,
  signIn,
} from '#root/tests/helper/session.js';
import { readEventStream } from '#root/tests/helper/sse.js';
import { mapSeries } from '#utils/async.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const LOOPBACK = '127.0.0.1';

const NOTIFICATIONS_URL = '/api/v1/notifications';
const STREAM_URL = `${NOTIFICATIONS_URL}/stream`;

const CAUGHT_UP_MESSAGE = 'The catch-up of the streams found rows they lacked: their wakes were late or lost';
const UNREADABLE_MESSAGE = 'A wake of the streams cannot be read';

// A look of the catch-up a test can wait for, far enough from the next one for the pull it asks for to end in between.
const QUICK_CATCH_UP = Object.freeze({ catchUpInterval: '1s' });

// Nothing is sent: the settings of SMTP only turn the email channel on, and no worker runs beside the apps.
const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
});

const NO_PUBLISH_RULES = Object.freeze(['+@all', '-publish']);

const KYIV = 'Europe/Kyiv';
const MESSAGE_FIELDS = Object.freeze(['title', 'body', 'url']);

const WELCOME = freezeDeep({ type: NOTIFICATION_TYPE.USER_WELCOME, payload: { firstName: 'Anna' } });
const LINKED = freezeDeep({
  type: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  payload: { providerName: 'Google', ip: '203.0.113.7', linkedAt: '2026-11-20T10:15:00.000Z' },
});

const ROLLBACK_MESSAGE = 'The event failed after notify()';

// What no process of this version writes on the bus: a text, the id of a user in capitals, an id inside JSON, nothing.
const JUNK_WAKES = Object.freeze(['not-a-user', uuidv7().toUpperCase(), JSON.stringify({ userId: uuidv7() }), '']);

// The keys and the channels of one test, under those of the file: the apps of other tests do not hear its wakes.
function createKeyPrefix() {
  return `${testRedis.keyPrefix}${uuidv7()}:`;
}

async function listen(fastify) {
  await fastify.listen({ host: LOOPBACK, port: 0 });

  return fastify;
}

// A subscription is in place once Redis counts it: a wake published before that would be lost.
function waitForListeners(fastify, count) {
  const channel = fastify.redis.toChannel(REALTIME_WAKE_CHANNEL);

  return waitFor(async () => (await testRedis.admin.pubsub('NUMSUB', channel))[1] === count, `${count} subscriptions to the wakes of the streams`);
}

async function signInUser(fastify, profile = {}) {
  const userId = await insertUser(fastify, profile);

  return { userId, device: await signIn(fastify, { userId }) };
}

// As a page opens it, with the cookie of its session, on a connection of its own that goes when the test ends: the
// answer, and its body read as it comes.
async function openStream(t, fastify, device, headers = {}) {
  const controller = new AbortController();

  t.after(() => controller.abort());

  const response = await fetch(`http://${LOOPBACK}:${fastify.server.address().port}${STREAM_URL}`, {
    headers: { [HEADER.COOKIE]: `${COOKIE.ACCESS_TOKEN}=${device.issued.accessToken}`, ...headers },
    signal: controller.signal,
  });

  if (response.status !== HTTP_STATUS.OK) {
    assert.fail(`The stream answered ${response.status}: ${await response.text()}`);
  }

  return { response, reader: readEventStream(response.body) };
}

function webOf(userId, notification = WELCOME) {
  return { to: { userId }, ...notification, channels: [NOTIFICATION_CHANNEL.WEB] };
}

// Inside a transaction: the id of the web row it writes.
async function notifyWeb(userId, notification) {
  const [{ id }] = await notify(webOf(userId, notification));

  return id;
}

function notifyIn(fastify, userId, notification) {
  return runInTransaction(fastify, () => notifyWeb(userId, notification));
}

function waitForEventOf(reader, id) {
  return reader.waitForEvent((event) => event.id === id, `the event of the notification ${id}`);
}

function listEventIds(reader) {
  return reader.events().map((event) => event.id);
}

async function readListItem(fastify, device, id) {
  const response = await send(fastify, device, { method: 'GET', url: NOTIFICATIONS_URL });

  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  return response.json().data.find((item) => item.id === id);
}

// A client of its own on the bus of the test: every wake it carries, in order.
function listenToWakes(t, keyPrefix) {
  const wakes = [];
  const { redis } = testRedis.open({ redis: { keyPrefix } });

  t.after(() => redis.close());
  redis.subscribe(REALTIME_WAKE_CHANNEL, (message) => wakes.push(message));

  return wakes;
}

// The wakes so far, ended by a mark the process publishes after them: Redis passes on what one connection publishes in
// order, so a wake the process published before has come by the time the mark has.
async function takeWakes(fastify, wakes) {
  const mark = uuidv7();

  await publish(REALTIME_WAKE_CHANNEL, mark, { redis: fastify.redis });
  await waitFor(() => wakes.includes(mark), 'the mark among the wakes');

  return wakes.slice(0, wakes.indexOf(mark));
}

// As the worker builds its context: the database and Redis, and no hub of streams.
async function openWorkerContext(t, keyPrefix) {
  const pool = testDb.open({}, t);
  const { redis } = testRedis.open({ redis: { keyPrefix } });

  t.after(() => redis.close());
  await waitUntilReady(redis);

  return createContext({ ...pool.context, redis });
}

// Each line counts what one look of the catch-up found missing. A look that comes before the pull it asked for has
// ended finds the same rows again: a slow pull may add a line just like it.
function assertCaughtUp(sink, realtime) {
  const lines = findLogLines(sink, CAUGHT_UP_MESSAGE).map((line) => pick(line, ['level', 'realtime']));
  const expected = { level: LOG_LEVEL.INFO, realtime };

  assert.ok(lines.length > 0 && lines.every((line) => isDeepStrictEqual(line, expected)), JSON.stringify(lines));
}

describe('the stream of notifications: what reaches it', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a notify() of one process reaches the stream of the user on another as one event: the id of the row, and as its data the item the list gives for it, written in the language and the time zone of the user', async (t) => {
    const keyPrefix = createKeyPrefix();
    const writer = await openRouteApp(t, testDb, { redis: { keyPrefix } });
    const reader = await listen(await openRouteApp(t, testDb, { redis: { keyPrefix } }));

    await waitForListeners(reader, 2);

    const user = await signInUser(reader, { locale: LOCALE.UK, timezone: KYIV });
    const stream = await openStream(t, reader, user.device);
    const id = await notifyIn(writer, user.userId, LINKED);
    const event = await waitForEventOf(stream.reader, id);
    const item = await readListItem(reader, user.device, id);
    const message = runInApp(reader, () => renderNotification({
      ...LINKED,
      channel: NOTIFICATION_CHANNEL.WEB,
      locale: LOCALE.UK,
      timeZone: KYIV,
    }));
    const controlId = await notifyIn(writer, user.userId);

    await waitForEventOf(stream.reader, controlId);

    assert.deepEqual([event.event, JSON.parse(event.data)], [REALTIME_EVENT.NOTIFICATION, item]);
    assert.deepEqual(pick(item, MESSAGE_FIELDS), pick(message, MESSAGE_FIELDS));
    assert.deepEqual(listEventIds(stream.reader), [id, controlId]);
  });

  test('a notify() rolled back, one rolled back to its savepoint and one of email alone wake no stream and send it nothing: the wake of the next notify() is the only one on the bus, and its event comes alone', async (t) => {
    const keyPrefix = createKeyPrefix();
    const writer = await openRouteApp(t, testDb, { redis: { keyPrefix }, env: SMTP_ENV });
    const reader = await listen(await openRouteApp(t, testDb, { redis: { keyPrefix } }));
    const wakes = listenToWakes(t, keyPrefix);

    await waitForListeners(reader, 3);

    const user = await signInUser(reader, { email: `${uuidv7()}@mail.test`, emailVerifiedAt: new Date() });
    const stream = await openStream(t, reader, user.device);
    const rolledBack = await rejectionOf(runInTransaction(writer, async () => {
      await notifyWeb(user.userId);

      throw new Error(ROLLBACK_MESSAGE);
    }));
    const rolledBackToSavepoint = await runInTransaction(writer, () => rejectionOf(withTransaction(async () => {
      await notifyWeb(user.userId);

      throw new Error(ROLLBACK_MESSAGE);
    })));
    const emailed = await runInTransaction(writer, () => notify({ ...webOf(user.userId), channels: [NOTIFICATION_CHANNEL.EMAIL] }));
    const controlId = await notifyIn(writer, user.userId);

    await waitForEventOf(stream.reader, controlId);

    assert.deepEqual([rolledBack.message, rolledBackToSavepoint.message], [ROLLBACK_MESSAGE, ROLLBACK_MESSAGE]);
    assert.deepEqual(emailed.map((row) => row.channel), [NOTIFICATION_CHANNEL.EMAIL]);
    assert.deepEqual(listEventIds(stream.reader), [controlId]);
    assert.deepEqual(await takeWakes(writer, wakes), [user.userId]);
  });

  test('a notify() in the context of the worker, which has the database and Redis and no hub of streams, reaches the stream of the user on the app', async (t) => {
    const keyPrefix = createKeyPrefix();
    const fastify = await listen(await openRouteApp(t, testDb, { redis: { keyPrefix } }));
    const worker = await openWorkerContext(t, keyPrefix);

    await waitForListeners(fastify, 1);

    const user = await signInUser(fastify);
    const stream = await openStream(t, fastify, user.device);
    const id = await runInContext(worker, () => withTransaction(() => notifyWeb(user.userId)));

    await waitForEventOf(stream.reader, id);

    assert.equal(worker.realtime, null);
    assert.deepEqual(listEventIds(stream.reader), [id]);
  });

  test('with Redis down a notify() wakes the streams of its own process: the stream of the user there gets the event without the bus, long before a catch-up', async (t) => {
    const fastify = await testDb.buildApp({ env: REDIS_DOWN_ENV, db: SMALL_POOL });

    t.after(() => fastify.close());
    fastify.redis.connect();
    await listen(fastify);

    const user = await signInUser(fastify);
    const stream = await openStream(t, fastify, user.device);
    const id = await notifyIn(fastify, user.userId);

    await waitForEventOf(stream.reader, id);

    assert.equal(fastify.redis.isReady(), false);
    assert.deepEqual(listEventIds(stream.reader), [id]);
  });
});

describe('the stream of notifications: a wake that is lost or unreadable', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a notify() whose wake Redis refuses to publish reaches the stream of the user on another process at its next catch-up, which logs at info the row it found missing', async (t) => {
    const keyPrefix = createKeyPrefix();
    const { fastify: reader, sink } = await openLoggedRouteApp(t, testDb, { redis: { keyPrefix }, realtime: QUICK_CATCH_UP });
    const account = await createAclUser(testRedis.admin, NO_PUBLISH_RULES);
    const writer = await openRouteApp(t, testDb, { redis: { keyPrefix }, env: account.env });

    t.after(() => account.remove());
    await listen(reader);
    await waitForListeners(reader, 2);

    const user = await signInUser(reader);
    const stream = await openStream(t, reader, user.device);
    const id = await notifyIn(writer, user.userId);

    await waitForEventOf(stream.reader, id);

    assert.deepEqual(listEventIds(stream.reader), [id]);
    assertCaughtUp(sink, { rowCount: 1, streamCount: 1 });
  });

  test('what is no id of a user on the bus is let go of with a warning for each, and the wakes after it still reach the streams', async (t) => {
    const { fastify, sink } = await openLoggedRouteApp(t, testDb, { redis: { keyPrefix: createKeyPrefix() }, level: 'warn' });

    await listen(fastify);
    await waitForListeners(fastify, 1);

    const user = await signInUser(fastify);
    const stream = await openStream(t, fastify, user.device);
    const channel = fastify.redis.toChannel(REALTIME_WAKE_CHANNEL);

    await mapSeries(JUNK_WAKES, (message) => testRedis.admin.publish(channel, message));
    await waitFor(() => findLogLines(sink, UNREADABLE_MESSAGE).length === JUNK_WAKES.length, 'a warning for each unreadable wake');

    const id = await notifyIn(fastify, user.userId);

    await waitForEventOf(stream.reader, id);

    assert.deepEqual(findLogLines(sink, UNREADABLE_MESSAGE).map((line) => line.level), JUNK_WAKES.map(() => LOG_LEVEL.WARN));
    assert.deepEqual(listEventIds(stream.reader), [id]);
  });
});

describe('the stream of notifications: its head', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('answers 200 in text/event-stream, no-store and no-transform, unbuffered by a proxy, with the id of the request and the CORS of an allowed origin, and uncompressed for a client that takes br and gzip', async (t) => {
    const fastify = await listen(await openRouteApp(t, testDb, { redis: { keyPrefix: createKeyPrefix() } }));
    const [origin] = fastify.config.cors.allowedOrigins;
    const user = await signInUser(fastify);
    const { response, reader } = await openStream(t, fastify, user.device, { origin, [HEADER.ACCEPT_ENCODING]: 'br, gzip' });
    const headers = Object.fromEntries(response.headers);
    const head = await waitFor(() => reader.blocks[0], 'the head of the stream');

    readRequestId({ headers });
    assert.deepEqual(pick(headers, [
      HEADER.CONTENT_TYPE,
      HEADER.CACHE_CONTROL,
      HEADER.X_ACCEL_BUFFERING,
      'access-control-allow-origin',
      'access-control-allow-credentials',
    ]), {
      [HEADER.CONTENT_TYPE]: 'text/event-stream',
      [HEADER.CACHE_CONTROL]: 'no-store, no-transform',
      [HEADER.X_ACCEL_BUFFERING]: 'no',
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
    });
    assert.equal(headers[HEADER.CONTENT_ENCODING], undefined);
    assert.ok(Object.hasOwn(head, 'retry'), JSON.stringify(head));
  });
});
