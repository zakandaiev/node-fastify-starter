import { revokeSession } from '#core/auth/session.js';
import { createQuery } from '#core/db/query.js';
import { notify } from '#core/notification/index.js';
import { REALTIME_WAKE_CHANNEL, wakeStreams } from '#core/realtime/bus.js';
import { readReplayOverlapMs } from '#core/realtime/settings.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import { timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertRefused, UNAVAILABLE } from '#root/tests/helper/guard.js';
import { findLogLines, forgetLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  createTcpProxy,
  createTestRedis,
  FAST_RECONNECT,
  waitUntilReady,
} from '#root/tests/helper/redis.js';
import {
  LOOPBACK,
  openLoggedRouteApp,
  openRouteApp,
  send,
} from '#root/tests/helper/route.js';
import { getServiceAddress } from '#root/tests/helper/service.js';
import {
  insertUser,
  LONG_MEMORY,
  readAppRows,
  REVOKED_MARK,
  runInApp,
  runInTransaction,
  signIn,
  toRegistryKey,
} from '#root/tests/helper/session.js';
import { openRawConnection, parseRawResponse } from '#root/tests/helper/socket.js';
import { readEventStream } from '#root/tests/helper/sse.js';
import { mapSeries } from '#utils/async.js';
import {
  convertMsToMicroseconds,
  convertStringToMs,
  convertStringToSeconds,
  convertStringToWholeSeconds,
} from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const STREAM_URL = '/api/v1/notifications/stream';
const CRLF = '\r\n';
const HEAD_END = `${CRLF}${CRLF}`;

// The channel of src/core/auth/registry.js: every app subscribes to it at its build, beside the wakes of its streams.
const REVOKE_CHANNEL = 'auth:revoke';

const PULL_FAILED_MESSAGE = 'A stream could not read its feed: the next wake or catch-up tries again';
const SLOW_CLIENT_MESSAGE = 'A stream was cut: its client does not read what it is sent';
const CONNECTIONS_CUT_MESSAGE = 'The close cut the connections that had not ended in time';
const HANDLERS_CUT_MESSAGE = 'The close stopped waiting for the handlers still running';

const CLOSE_BLOCK = freezeDeep({ comments: [], event: REALTIME_EVENT.CLOSE, data: JSON.stringify({ code: ERROR_CODE.SESSION_REVOKED }) });

const WELCOME = freezeDeep({ type: NOTIFICATION_TYPE.USER_WELCOME, payload: { firstName: 'Anna' }, channels: [NOTIFICATION_CHANNEL.WEB] });

const TOO_MANY_STREAMS = Object.freeze({ statusCode: 429, code: 'RATE_LIMIT_ERROR', message: 'Rate limit exceeded' });

// A process takes a session it has found alive for alive a millisecond: every pull of a stream asks Redis about it.
const FORGETFUL = Object.freeze({ registryMemoryTtl: '0.001s' });

const SHORT_READ_TIMEOUT = '0.3s';
const IMPATIENT = Object.freeze({ ...FAST_RECONNECT, commandTimeout: '0.3s', socketTimeout: '0.6s' });

// The kernels of both ends take in a few hundred KiB on Windows and some MiB on Linux before the stream holds a byte of
// what its client does not read.
const SLOW_MAX_BUFFERED_BYTES = 64 * 1024;

// Each event a quarter of what the stream may hold: a pull of up to three of them is sent, one of more is a reset.
const LARGE_LINKED = freezeDeep({
  type: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  payload: { providerName: 'G'.repeat(SLOW_MAX_BUFFERED_BYTES / 4), ip: '203.0.113.7', linkedAt: '2026-11-28T10:15:00.000Z' },
  channels: [NOTIFICATION_CHANNEL.WEB],
});

// Far more than the kernels of either system take in: a stream not cut by then has not been cut at all.
const SLOW_CLIENT_MAX_ROWS = 2000;
const SLOW_CLIENT_TIMEOUT_MS = 60_000;

// A revocation the registry hears nothing of: no message, and no mark.
const REVOKE_ROW_SQL = 'UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP(3) WHERE id = :sid';

// The clock of the database steps back now and then: the session idle the longest is dated well before the rest.
const IDLE_SQL = 'UPDATE sessions SET rotated_at = CURRENT_TIMESTAMP(3) - INTERVAL 1 DAY WHERE id = :sid';

// Each row a whole overlap after the one before it: a pull reads the new rows and the newest sent one, not every row the
// stream has sent before them.
const LATER_SQL = 'UPDATE notifications SET created_at = CURRENT_TIMESTAMP(3) + INTERVAL :microseconds MICROSECOND WHERE id = :id';
const GAP_SLACK_MS = 1000;

// A close that waits for no stream: well below app.closeTimeout, and above the scheduling of a loaded machine.
const CLOSE_LIMIT_MS = 1500;

// More than the kernels of either system take in, in one pull that the stream may hold whole: the end of the stream
// cannot reach its client.
const BACKLOG_ROWS = 32;
const BACKLOG_LINKED = freezeDeep({ ...LARGE_LINKED, payload: { ...LARGE_LINKED.payload, providerName: 'U'.repeat(256 * 1024) } });
const BACKLOG_MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const SHORT_STREAM_CLOSE_TIMEOUT = '0.2s';

// A timer may fire a little before its time by the clock of performance.now().
const EARLY_MS = 20;

// A held check of a session that a regression never lets go of fails its test at this, instead of holding the run.
const HANG_TIMEOUT_MS = 20_000;

// The keys and the channels of one test: no app of another test hears its wakes or counts among its listeners.
function isolateRedis(sections = {}) {
  return { ...sections, keyPrefix: `${testRedis.keyPrefix}${uuidv7()}:` };
}

function openStreamApp(t, { redis, ...sections } = {}) {
  return openRouteApp(t, testDb, { ...sections, redis: isolateRedis(redis) });
}

function openLoggedStreamApp(t, { redis, ...sections } = {}) {
  return openLoggedRouteApp(t, testDb, { level: 'warn', ...sections, redis: isolateRedis(redis) });
}

async function countListeners(fastify, channel) {
  const [, count] = await testRedis.admin.pubsub('NUMSUB', fastify.redis.toChannel(channel));

  return count;
}

// A message published before Redis counts a subscription is lost: every app subscribes on its own connection.
function waitForListeners(fastify, count, channels = [REALTIME_WAKE_CHANNEL]) {
  return Promise.all(channels.map((channel) => waitFor(async () => (await countListeners(fastify, channel)) === count, `${count} listeners of ${channel}`)));
}

function streamRequest() {
  return { method: 'GET', url: STREAM_URL };
}

// A refusal comes before any head of a stream: inject() reads it whole.
function requestStreams(fastify, devices) {
  return Promise.all(devices.map((device) => send(fastify, device, streamRequest())));
}

// A stream as inject() gives it, read as it comes. Its abort is a hook made after the close of the app: the close ends it
// first.
async function openStream(t, fastify, device) {
  const controller = new AbortController();

  t.after(() => controller.abort());

  const response = await fastify.inject({
    ...streamRequest(),
    headers: device.bearer,
    payloadAsStream: true,
    signal: controller.signal,
  });

  assert.equal(response.statusCode, 200);

  return { reader: readEventStream(response.stream()), abort: () => controller.abort() };
}

async function listen(fastify) {
  await fastify.listen({ host: LOOPBACK, port: 0 });

  return fastify.server.address().port;
}

async function fetchStream(t, port, device) {
  const controller = new AbortController();

  t.after(() => controller.abort());

  const response = await fetch(`http://${LOOPBACK}:${port}${STREAM_URL}`, {
    headers: { ...device.bearer, [HEADER.ACCEPT]: MEDIA_TYPE.EVENT_STREAM },
    signal: controller.signal,
  });

  assert.equal(response.status, 200);

  return readEventStream(response.body);
}

function toRawStreamRequest(device) {
  return [
    `GET ${STREAM_URL} HTTP/1.1`,
    'Host: localhost',
    `Authorization: ${device.bearer[HEADER.AUTHORIZATION]}`,
    `Accept: ${MEDIA_TYPE.EVENT_STREAM}`,
    '',
    '',
  ].join(CRLF);
}

function readReceived(connection) {
  return Buffer.concat(connection.received.chunks).toString('latin1');
}

// The wake of the streams goes out after the commit, as from the event of a module.
async function notifyUser(fastify, userId, notification = WELCOME) {
  const [{ id }] = await runInTransaction(fastify, () => notify({ ...notification, to: { userId } }));

  return id;
}

function waitForNotification(reader, id) {
  return reader.waitForEvent((block) => block.id === id, `the notification ${id}`);
}

function assertNotification(event, id) {
  assert.deepEqual([event.event, JSON.parse(event.data).id], [REALTIME_EVENT.NOTIFICATION, id]);
}

function assertClosedAsRevoked(reader) {
  assert.equal(reader.isEnded, true);
  assert.ok(reader.blocks[0].retry !== undefined, JSON.stringify(reader.blocks[0]));
  assert.deepEqual(reader.blocks.slice(1), [CLOSE_BLOCK]);
}

function readCloseRetryRange(config) {
  const delayMs = convertStringToMs(config.realtime.reconnectDelay);

  return [delayMs, delayMs + convertStringToMs(config.realtime.closeReconnectWindow)];
}

function readCloseRetry(reader, [minMs, maxMs]) {
  const block = reader.blocks.at(-1);
  const retryMs = Number(block.retry);

  assert.deepEqual(block, { comments: [], retry: String(retryMs) });
  assert.ok(Number.isInteger(retryMs) && retryMs >= minMs && retryMs <= maxMs, `retry ${block.retry} out of [${minMs}, ${maxMs}]`);

  return retryMs;
}

// The slots of the limiter of the realtime reads, taken until the test ends: a read of a stream waits behind them.
function holdRealtimeReads(t, fastify) {
  const released = Promise.withResolvers();

  t.after(() => released.resolve(true));

  Array.from({ length: fastify.config.realtime.dbConcurrency }, () => fastify.realtime.limit(() => released.promise));

  return true;
}

async function notifyLater(fastify, userId, index) {
  const gapMs = readReplayOverlapMs(fastify.config) + GAP_SLACK_MS;

  return runInTransaction(fastify, async () => {
    const [{ id }] = await notify({ ...LARGE_LINKED, to: { userId } });

    await createQuery(LATER_SQL, { id, microseconds: convertMsToMicroseconds(gapMs * index) }).execute();

    return id;
  });
}

async function notifyUntilCut(fastify, userId, index = 1) {
  if (fastify.realtime.countConnections() === 0) {
    return index - 1;
  }

  assert.ok(index <= SLOW_CLIENT_MAX_ROWS, `The stream was not cut after ${SLOW_CLIENT_MAX_ROWS} notifications`);
  await notifyLater(fastify, userId, index);

  return notifyUntilCut(fastify, userId, index + 1);
}

describe('GET /api/v1/notifications/stream: the session behind a stream', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a revocation in this process ends the stream of the session at once, with the event close of SESSION_REVOKED and no wake, while the stream of another session of the user gets the next notification', async (t) => {
    const fastify = await openStreamApp(t);

    await waitForListeners(fastify, 1);

    const userId = await insertUser(fastify);
    const [revoked, kept] = [await signIn(fastify, { userId }), await signIn(fastify, { userId })];
    const ending = await openStream(t, fastify, revoked);
    const going = await openStream(t, fastify, kept);

    assert.equal(fastify.realtime.countConnections(), 2);
    assert.equal(await runInApp(fastify, () => revokeSession({ sid: revoked.sid, userId })), true);
    assert.equal(fastify.realtime.countConnections(), 1, 'The stream leaves the hub with the revocation itself');

    await ending.reader.waitForEnd();
    assertClosedAsRevoked(ending.reader);

    const id = await notifyUser(fastify, userId);

    assertNotification(await waitForNotification(going.reader, id), id);
    assert.deepEqual(going.reader.events().map((event) => event.id), [id]);
    assert.equal(going.reader.isEnded, false);
  });

  test('a revocation in another process ends the stream at once through its message, though this process still remembers the session alive, while the stream of another session of the user gets the next notification of that process', async (t) => {
    const redis = isolateRedis();
    const first = await openRouteApp(t, testDb, { redis, auth: LONG_MEMORY });
    const second = await openRouteApp(t, testDb, { redis, auth: LONG_MEMORY });

    await waitForListeners(first, 2, [REVOKE_CHANNEL, REALTIME_WAKE_CHANNEL]);

    const userId = await insertUser(first);
    const [revoked, kept] = [await signIn(first, { userId }), await signIn(first, { userId })];
    const ending = await openStream(t, second, revoked);
    const going = await openStream(t, second, kept);

    assert.equal(await runInApp(first, () => revokeSession({ sid: revoked.sid, userId })), true);

    await ending.reader.waitForEnd();
    assertClosedAsRevoked(ending.reader);
    assert.equal(second.realtime.countConnections(), 1);

    const id = await notifyUser(first, userId);

    assertNotification(await waitForNotification(going.reader, id), id);
    assert.deepEqual(going.reader.events().map((event) => event.id), [id]);
  });

  test('a sign-in past maxSessions that ends the session idle the longest closes its stream as a revocation does: a stream is no activity of its session', async (t) => {
    const fastify = await openStreamApp(t);
    const userId = await insertUser(fastify);
    const oldest = await signIn(fastify, { userId });

    await readAppRows(fastify, IDLE_SQL, { sid: oldest.sid });

    const { reader } = await openStream(t, fastify, oldest);

    await mapSeries(Array.from({ length: fastify.config.auth.maxSessions }), () => signIn(fastify, { userId }));
    await reader.waitForEnd();

    assertClosedAsRevoked(reader);
    assert.equal(fastify.realtime.countConnections(), 0);
  });

  test('a revocation that comes while the stream still waits for its first read answers it with 200 and the event close alone, and the hub lets it go', async (t) => {
    const fastify = await openStreamApp(t);
    const device = await signIn(fastify);

    holdRealtimeReads(t, fastify);

    const opening = openStream(t, fastify, device);

    await waitFor(() => fastify.realtime.countConnections() === 1, 'the stream to wait for its first read');
    assert.equal(await runInApp(fastify, () => revokeSession({ sid: device.sid, userId: device.userId })), true);

    const { reader } = await opening;

    await reader.waitForEnd();

    assert.deepEqual(reader.events(), [CLOSE_BLOCK]);
    assert.equal(fastify.realtime.countConnections(), 0);
  });

  test('a session that Redis has marked "0" and one whose row is no longer live while Redis holds no mark, neither told by a message, keep their streams until the next wake, which ends both with the event close of SESSION_REVOKED while a live session of the user gets the notification that woke them', async (t) => {
    const fastify = await openStreamApp(t, { auth: FORGETFUL });

    await waitForListeners(fastify, 1);

    const userId = await insertUser(fastify);
    const [marked, unmarked, live] = [await signIn(fastify, { userId }), await signIn(fastify, { userId }), await signIn(fastify, { userId })];
    const [first, second, third] = await mapSeries([marked, unmarked, live], (device) => openStream(t, fastify, device));
    const { keyPrefix } = fastify.config.redis;

    await testRedis.admin.set(toRegistryKey(keyPrefix, marked.sid), REVOKED_MARK, 'EX', convertStringToSeconds(fastify.config.auth.accessTtl));
    await readAppRows(fastify, REVOKE_ROW_SQL, { sid: unmarked.sid });
    await testRedis.admin.unlink(toRegistryKey(keyPrefix, unmarked.sid));

    assert.equal(fastify.realtime.countConnections(), 3, 'Nothing tells a stream of its session until a pull asks');

    const id = await notifyUser(fastify, userId);

    assertNotification(await waitForNotification(third.reader, id), id);
    await Promise.all([first, second].map(({ reader }) => reader.waitForEnd()));
    [first, second].forEach(({ reader }) => assertClosedAsRevoked(reader));
    assert.equal(fastify.realtime.countConnections(), 1);
  });

  test('a stream whose session neither Redis nor the database can answer for stays open: its pull is skipped, taken neither for a revocation nor for a failure, and once both are back the next one sends what has come', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const redisProxy = await createTcpProxy(t, getServiceAddress('redis'));
    const databaseProxy = await createTcpProxy(t, getServiceAddress('mariadb'));
    const { fastify, sink } = await openLoggedStreamApp(t, {
      env: { ...redisProxy.env, ...databaseProxy.databaseEnv },
      redis: IMPATIENT,
      auth: { ...FORGETFUL, readTimeout: SHORT_READ_TIMEOUT },
    });

    await waitForListeners(fastify, 1);

    const device = await signIn(fastify);
    const { reader } = await openStream(t, fastify, device);

    redisProxy.freeze();
    redisProxy.kill();
    databaseProxy.freeze();
    await waitFor(() => !fastify.redis.isReady(), 'the app to lose Redis');

    // Redis takes no wake: the hub of this process gets it, and its pull asks the database about the session.
    assert.equal(await runInApp(fastify, () => wakeStreams(device.userId)), false);
    await waitFor(() => fastify.db.getStats().activeCount === 1, 'the check of the session to wait for the database');

    // The next pull waits for that one: its check takes the other connection only once the first has given up.
    assert.equal(await runInApp(fastify, () => wakeStreams(device.userId)), false);
    await waitFor(() => fastify.db.getStats().activeCount === 2, 'the check of the next pull to wait for the database');

    assert.deepEqual([fastify.realtime.countConnections(), reader.isEnded, reader.blocks.length], [1, false, 1]);

    databaseProxy.thaw();
    redisProxy.thaw();
    await waitUntilReady(fastify.redis);
    await waitForListeners(fastify, 1);

    const id = await notifyUser(fastify, device.userId);

    assertNotification(await waitForNotification(reader, id), id);
    assert.deepEqual(reader.blocks.slice(1).map((block) => block.event), [REALTIME_EVENT.NOTIFICATION]);
    assert.deepEqual(findLogLines(sink, PULL_FAILED_MESSAGE), []);

    // While its services are back: the hooks of the proxies, made before that of the app, would take them first.
    await fastify.close();
  });
});

describe('GET /api/v1/notifications/stream: the caps of a process', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a stream of a user past maxConnectionsPerUser is refused with 429 RATE_LIMIT_ERROR and a Retry-After of reconnectDelay, from another session too; the one open goes on, and the place it leaves lets the next one in', async (t) => {
    const fastify = await openStreamApp(t, { realtime: { maxConnectionsPerUser: 1 } });
    const userId = await insertUser(fastify);
    const [first, second] = [await signIn(fastify, { userId }), await signIn(fastify, { userId })];
    const opened = await openStream(t, fastify, first);
    const refused = await requestStreams(fastify, [first, second]);

    assertRefused(refused, { ...TOO_MANY_STREAMS, retryAfter: String(convertStringToWholeSeconds(fastify.config.realtime.reconnectDelay)) });
    assert.deepEqual([fastify.realtime.countConnections(), opened.reader.isEnded], [1, false]);

    opened.abort();
    await waitFor(() => fastify.realtime.countConnections() === 0, 'the hub to let the stream go');

    const reopened = await openStream(t, fastify, second);

    assert.deepEqual([fastify.realtime.countConnections(), reopened.reader.isEnded], [1, false]);
  });

  test('a stream past maxConnections of the process is refused with 503 SERVICE_UNAVAILABLE_ERROR and its Retry-After, whoever asks for it', async (t) => {
    const fastify = await openStreamApp(t, { realtime: { maxConnections: 1, maxConnectionsPerUser: 1 } });
    const [owner, stranger] = [await signIn(fastify), await signIn(fastify)];

    await openStream(t, fastify, owner);

    assertRefused(await requestStreams(fastify, [stranger, owner]), UNAVAILABLE);
    assert.equal(fastify.realtime.countConnections(), 1);
  });

  test('a client that stops reading is cut once what its stream holds passes maxBufferedBytes: a warn line tells the bytes, the connection ends without the event close, and the hub gives its place to the next stream of the user', async (t) => {
    const { fastify, sink } = await openLoggedStreamApp(t, { realtime: { maxBufferedBytes: SLOW_MAX_BUFFERED_BYTES, maxConnectionsPerUser: 1 } });

    await waitForListeners(fastify, 1);

    const port = await listen(fastify);
    const device = await signIn(fastify);
    const connection = await openRawConnection(port, { timeoutMs: SLOW_CLIENT_TIMEOUT_MS });
    const closed = connection.closed.then((text) => ({ text }), (error) => ({ error }));

    t.after(() => connection.socket.destroy());
    await connection.write(toRawStreamRequest(device));
    await waitFor(() => readReceived(connection).includes(HEAD_END), 'the head of the stream');
    connection.socket.pause();

    const rowCount = await notifyUntilCut(fastify, device.userId);
    const lines = findLogLines(sink, SLOW_CLIENT_MESSAGE);

    assert.deepEqual(lines.map((line) => [line.level, line.realtime.bufferedBytes > SLOW_MAX_BUFFERED_BYTES]), [[LOG_LEVEL.WARN, true]]);

    connection.socket.resume();

    const { text, error } = await closed;

    assert.equal(error, undefined);

    const answer = parseRawResponse(text);

    assert.deepEqual([answer.statusCode, answer.headers[HEADER.CONTENT_TYPE]], [200, MEDIA_TYPE.EVENT_STREAM]);
    assert.ok(answer.body.includes(`event: ${REALTIME_EVENT.NOTIFICATION}`), `${rowCount} notifications sent, none received`);
    assert.ok(!answer.body.includes(`event: ${REALTIME_EVENT.CLOSE}`));

    const reopened = await openStream(t, fastify, device);

    assert.deepEqual([fastify.realtime.countConnections(), reopened.reader.isEnded], [1, false]);
  });
});

describe('GET /api/v1/notifications/stream: the close of the app', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a close on a real listen() ends every open stream with a retry of its own between reconnectDelay and reconnectDelay + closeReconnectWindow, takes under 1.5 s, leaves the closing plugin no handler to wait for, and takes the subscription to the wakes with it', async (t) => {
    const { fastify, sink } = await openLoggedStreamApp(t);

    await waitForListeners(fastify, 1);

    const port = await listen(fastify);
    const userId = await insertUser(fastify);
    const devices = [await signIn(fastify, { userId }), await signIn(fastify, { userId }), await signIn(fastify)];
    const readers = await Promise.all(devices.map((device) => fetchStream(t, port, device)));

    await Promise.all(readers.map((reader) => waitFor(() => reader.blocks.length === 1, 'the head of a stream')));

    const range = readCloseRetryRange(fastify.config);

    forgetLines(sink);

    const { durationMs } = await timeIt(() => fastify.close());

    await Promise.all(readers.map((reader) => reader.waitForEnd()));

    const retries = readers.map((reader) => readCloseRetry(reader, range));

    assert.ok(durationMs < CLOSE_LIMIT_MS, `the close took ${durationMs} ms`);
    assert.ok(new Set(retries).size > 1, `one retry for every stream: ${retries}`);
    assert.deepEqual(readers.map((reader) => reader.blocks.length), [2, 2, 2]);
    assert.deepEqual([...findLogLines(sink, HANDLERS_CUT_MESSAGE), ...findLogLines(sink, CONNECTIONS_CUT_MESSAGE)], []);
    assert.equal(fastify.realtime.countConnections(), 0);
    await waitFor(async () => (await countListeners(fastify, REALTIME_WAKE_CHANNEL)) === 0, 'the subscription to the wakes to go');
  });

  test('a stream still in its first pull when the close begins ends at once with the retry of the close alone: the close does not wait for the read it has left behind, and writes no line above info', async (t) => {
    const { fastify, sink } = await openLoggedStreamApp(t);
    const port = await listen(fastify);
    const device = await signIn(fastify);

    holdRealtimeReads(t, fastify);

    const opening = fetchStream(t, port, device);

    await waitFor(() => fastify.realtime.countConnections() === 1, 'the stream to wait for its first read');
    forgetLines(sink);

    const { durationMs } = await timeIt(() => fastify.close());
    const reader = await opening;

    await reader.waitForEnd();
    readCloseRetry(reader, readCloseRetryRange(fastify.config));

    assert.equal(reader.blocks.length, 1);
    assert.ok(durationMs < convertStringToMs(fastify.config.realtime.closeTimeout), `the close took ${durationMs} ms`);
    assert.deepEqual(sink.lines.filter((line) => line.level > LOG_LEVEL.INFO), []);
  });

  test('a close with a client that reads nothing waits for its stream no longer than realtime.closeTimeout: the stream is cut with a warn line that counts it, and the closing plugin has no handler left to wait for', async (t) => {
    const { fastify, sink } = await openLoggedStreamApp(t, {
      realtime: { maxBufferedBytes: BACKLOG_MAX_BUFFERED_BYTES, closeTimeout: SHORT_STREAM_CLOSE_TIMEOUT },
    });

    await waitForListeners(fastify, 1);

    const port = await listen(fastify);
    const accepted = [];

    fastify.server.on('connection', (socket) => accepted.push(socket));

    const device = await signIn(fastify);
    const connection = await openRawConnection(port, { timeoutMs: SLOW_CLIENT_TIMEOUT_MS });

    t.after(() => connection.socket.destroy());
    await connection.write(toRawStreamRequest(device));
    await waitFor(() => readReceived(connection).includes(HEAD_END), 'the head of the stream');
    connection.socket.pause();
    await runInTransaction(fastify, () => mapSeries(Array.from({ length: BACKLOG_ROWS }), () => notify({ ...BACKLOG_LINKED, to: { userId: device.userId } })));
    await waitFor(() => accepted[0].writableLength > 0, 'the connection to hold what its client does not read');
    forgetLines(sink);

    const { durationMs } = await timeIt(() => fastify.close());
    const closeTimeoutMs = convertStringToMs(SHORT_STREAM_CLOSE_TIMEOUT);

    assert.ok(durationMs >= closeTimeoutMs - EARLY_MS && durationMs < CLOSE_LIMIT_MS, `the close took ${durationMs} ms`);
    assert.deepEqual(findLogLines(sink, CONNECTIONS_CUT_MESSAGE).map((line) => [line.level, line.realtime]), [[LOG_LEVEL.WARN, { connectionCount: 1 }]]);
    assert.deepEqual(findLogLines(sink, HANDLERS_CUT_MESSAGE), []);
    assert.equal(fastify.realtime.countConnections(), 0);
  });

  test('a client that leaves while its stream waits for the first read is let go at once: the hub no longer counts it, its handler ends, and the close that follows waits for nothing and writes no line above info', async (t) => {
    const { fastify, sink } = await openLoggedStreamApp(t);
    const port = await listen(fastify);
    const device = await signIn(fastify);

    holdRealtimeReads(t, fastify);

    const connection = await openRawConnection(port);

    await connection.write(toRawStreamRequest(device));
    await waitFor(() => fastify.realtime.countConnections() === 1, 'the stream to wait for its first read');
    forgetLines(sink);
    connection.socket.destroy();

    assert.equal(await connection.closed, '');
    await waitFor(() => fastify.realtime.countConnections() === 0, 'the hub to let the stream go');

    const { durationMs } = await timeIt(() => fastify.close());

    assert.ok(durationMs < convertStringToMs(fastify.config.realtime.closeTimeout), `the close took ${durationMs} ms`);
    assert.deepEqual(sink.lines.filter((line) => line.level > LOG_LEVEL.INFO), []);
  });
});
