import { afterCommit, withTransaction } from '#core/db/transaction.js';
import { notify } from '#core/notification/index.js';
import { insertOutboxRow } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { REALTIME_WAKE_CHANNEL, wakeStreams } from '#core/realtime/bus.js';
import { readReplayOverlapMs } from '#core/realtime/settings.js';
import { COOKIE } from '#enums/cookie.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { REALTIME_EVENT } from '#enums/realtime-event.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createGate, createTestDb, waitAtGate } from '#root/tests/helper/db.js';
import { findLogLines, forgetLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import { openLoggedRouteApp, send } from '#root/tests/helper/route.js';
import {
  insertUser,
  readAppRows,
  runInTransaction,
  signIn,
} from '#root/tests/helper/session.js';
import { readEventStream } from '#root/tests/helper/sse.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs, toDate } from '#utils/date.js';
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

const { NOTIFICATION, RESET } = REALTIME_EVENT;
const RESET_DATA = '{}';

// How far back from its cursor a read of a stream looks again: a row of a transaction still open commits within it.
const OVERLAP_MS = readReplayOverlapMs(createTestConfig());

// Rows around a cursor: past the overlap before it, inside it, and after the cursor by less than the overlap, so the
// read that follows the replay still sees the row inside it.
const OUTSIDE_MS = OVERLAP_MS + convertStringToMs('1s');
const INSIDE_MS = OVERLAP_MS / 3;
const AFTER_MS = OVERLAP_MS / 5;

// Older than the row of the transaction beside it by more than a step back of the clock of the database.
const LATE_SHIFT_SECONDS = 5;

// A cap a test passes with a few rows, and a look of the catch-up it can wait for.
const SMALL_REPLAY = Object.freeze({ replayMaxRows: 3, catchUpInterval: '1s' });

// A test that waits at a gate a regression never opens fails at this, instead of holding the run.
const HANG_TIMEOUT_MS = 20_000;

const KYIV = 'Europe/Kyiv';
const FUTURE_TYPE = 'user.future';
const NOT_AN_ID = 'not-a-uuid';

const WELCOME = freezeDeep({ type: NOTIFICATION_TYPE.USER_WELCOME, payload: { firstName: 'Anna' } });
const LINKED = freezeDeep({
  type: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  payload: { providerName: 'Google', ip: '203.0.113.7', linkedAt: '2026-11-20T10:15:00.000Z' },
});

// Days apart, far past the overlap: a reconnect from the second gets the third and the fourth, the read one too, and
// neither the first nor the email after them.
const HISTORY = freezeDeep([
  { ...WELCOME, createdAt: '2026-11-20T08:00:00.000Z' },
  { ...LINKED, createdAt: '2026-11-21T08:00:00.000Z' },
  { ...WELCOME, createdAt: '2026-11-22T08:00:00.000Z' },
  { ...LINKED, createdAt: '2026-11-23T08:00:00.000Z', readAt: '2026-11-24T09:00:00.000Z' },
  {
    ...WELCOME,
    channel: NOTIFICATION_CHANNEL.EMAIL,
    isDone: false,
    createdAt: '2026-11-25T08:00:00.000Z',
  },
]);
const HISTORY_CURSOR = 1;
const REPLAYED = Object.freeze([2, 3]);

const CURSOR_AT = Date.parse('2026-11-21T08:00:00.000Z');
const AROUND_CURSOR = freezeDeep([CURSOR_AT - OUTSIDE_MS, CURSOR_AT - INSIDE_MS, CURSOR_AT, CURSOR_AT + AFTER_MS].map((ms) => ({
  ...WELCOME,
  createdAt: new Date(ms),
})));

// The inbox of a user, and what it does not show, newer than its newest notification: an email and a type this server
// does not know.
const INBOX = freezeDeep([
  { ...WELCOME, createdAt: '2026-11-20T08:00:00.000Z' },
  { ...LINKED, createdAt: '2026-11-21T08:00:00.000Z' },
  {
    ...WELCOME,
    channel: NOTIFICATION_CHANNEL.EMAIL,
    isDone: false,
    createdAt: '2026-11-22T08:00:00.000Z',
  },
  { type: FUTURE_TYPE, payload: { title: 'From the future' }, createdAt: '2026-11-23T08:00:00.000Z' },
]);
const INBOX_NEWEST = 1;
const INBOX_EMAIL = 2;
const INBOX_FUTURE = 3;

const MOMENTS_SQL = 'UPDATE notifications SET created_at = :createdAt, read_at = :readAt WHERE id = :id';
const SHIFT_SQL = 'UPDATE notifications SET created_at = created_at - INTERVAL :seconds SECOND WHERE id = :id';
const CREATED_SQL = 'SELECT id, created_at FROM notifications WHERE id IN (:ids)';
const NEWEST_SQL = `
  SELECT id
  FROM notifications
  WHERE user_id = :userId AND channel = :channel
  ORDER BY created_at DESC, id DESC
  LIMIT 1
`;

// An app of the test, with a log the test reads, listening, its bus on a prefix of its own and subscribed: a wake
// published before Redis counts the subscription would be lost.
async function openStreamApp(t, sections = {}) {
  const { fastify, sink } = await openLoggedRouteApp(t, testDb, { ...sections, redis: { keyPrefix: `${testRedis.keyPrefix}${uuidv7()}:` } });
  const channel = fastify.redis.toChannel(REALTIME_WAKE_CHANNEL);

  await fastify.listen({ host: LOOPBACK, port: 0 });
  await waitFor(async () => (await testRedis.admin.pubsub('NUMSUB', channel))[1] === 1, 'the subscription to the wakes of the streams');

  return { fastify, sink };
}

async function signInUser(fastify, profile = {}) {
  const userId = await insertUser(fastify, profile);

  return { userId, device: await signIn(fastify, { userId }) };
}

// As a browser opens it again, with the cookie of its session and the last id it was given, on a connection of its own
// that goes when the test ends: the answer, and its body read as it comes.
async function openStream(t, fastify, device, lastEventId = null) {
  const controller = new AbortController();

  t.after(() => controller.abort());

  const response = await fetch(`http://${LOOPBACK}:${fastify.server.address().port}${STREAM_URL}`, {
    headers: {
      [HEADER.COOKIE]: `${COOKIE.ACCESS_TOKEN}=${device.issued.accessToken}`,
      ...(lastEventId !== null && { [HEADER.LAST_EVENT_ID]: lastEventId }),
    },
    signal: controller.signal,
  });

  if (response.status !== HTTP_STATUS.OK) {
    assert.fail(`The stream answered ${response.status}: ${await response.text()}`);
  }

  return readEventStream(response.body);
}

// The first block of a stream, its retry hint checked: reconnectDelay moved by up to reconnectSpread of itself.
async function readHead(reader, { reconnectDelay, reconnectSpread }) {
  const { retry, ...head } = await waitFor(() => reader.blocks[0], 'the head of the stream');
  const delayMs = convertStringToMs(reconnectDelay);
  const retryMs = Number(retry);

  assert.ok(Number.isInteger(retryMs) && Math.abs(retryMs - delayMs) <= delayMs * reconnectSpread, `retry: ${retry}`);

  return head;
}

function resetTo(id) {
  return {
    comments: [],
    id,
    event: RESET,
    data: RESET_DATA,
  };
}

// A row as notify() leaves one, at the moments the test names: web rows are sent as they are written.
async function insertNotification(fastify, {
  createdAt,
  readAt = null,
  channel = NOTIFICATION_CHANNEL.WEB,
  isDone = true,
  ...row
}) {
  const id = await runInTransaction(fastify, () => insertOutboxRow(OUTBOX_QUEUE.NOTIFICATIONS, { ...row, channel, isDone }));

  await readAppRows(fastify, MOMENTS_SQL, { id, createdAt: toDate(createdAt), readAt: toDate(readAt) });

  return id;
}

function insertAll(fastify, userId, rows) {
  return mapSeries(rows, (row) => insertNotification(fastify, { ...row, userId }));
}

// Inside a transaction: the id of the web row it writes.
async function notifyWeb(userId) {
  const [{ id }] = await notify({ to: { userId }, ...WELCOME, channels: [NOTIFICATION_CHANNEL.WEB] });

  return id;
}

function notifyIn(fastify, userId) {
  return runInTransaction(fastify, () => notifyWeb(userId));
}

// The row and the wake of notify(), without its lock of the user: two of them for one user commit side by side, where
// that lock would hold the later one until the first commits.
async function writeUnlocked(userId) {
  const id = await insertOutboxRow(OUTBOX_QUEUE.NOTIFICATIONS, {
    ...WELCOME,
    userId,
    channel: NOTIFICATION_CHANNEL.WEB,
    isDone: true,
  });

  await afterCommit(() => wakeStreams(userId));

  return id;
}

async function readNewestId(fastify, userId) {
  const [{ id }] = await readAppRows(fastify, NEWEST_SQL, { userId, channel: NOTIFICATION_CHANNEL.WEB });

  return id;
}

async function readCreatedAt(fastify, ids) {
  const rows = await readAppRows(fastify, CREATED_SQL, { ids });

  return ids.map((id) => rows.find((row) => row.id === id).created_at.getTime());
}

async function readListItems(fastify, device) {
  const response = await send(fastify, device, { method: 'GET', url: NOTIFICATIONS_URL });

  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  return new Map(response.json().data.map((item) => [item.id, item]));
}

function waitForEventOf(reader, id) {
  return reader.waitForEvent((event) => event.id === id, `the event of ${id}`);
}

// Each line counts what one look of the catch-up found missing. A look that comes before the pull it asked for has
// ended finds the same rows again: a slow pull may add a line just like it.
function assertCaughtUp(lines, realtime) {
  const expected = { level: LOG_LEVEL.INFO, realtime };

  assert.ok(lines.length > 0 && lines.every((line) => isDeepStrictEqual(line, expected)), JSON.stringify(lines));
}

function describeEvents(reader) {
  return reader.events().map((event) => [event.event, event.id]);
}

describe('the stream of notifications: a reconnect', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a reconnect with the id of an older notification starts with the retry hint alone and gets the newer ones first, the oldest first and a read one too, each as the item the list gives for it, and none from before its id or of another channel; then each new one alone', async (t) => {
    const { fastify } = await openStreamApp(t);
    const user = await signInUser(fastify, { locale: LOCALE.UK, timezone: KYIV });
    const ids = await insertAll(fastify, user.userId, HISTORY);
    const reader = await openStream(t, fastify, user.device, ids[HISTORY_CURSOR]);
    const replayed = await mapSeries(REPLAYED, (index) => waitForEventOf(reader, ids[index]));
    const items = await readListItems(fastify, user.device);
    const controlId = await notifyIn(fastify, user.userId);

    await waitForEventOf(reader, controlId);

    assert.deepEqual(await readHead(reader, fastify.config.realtime), { comments: [] });
    assert.deepEqual(replayed.map((event) => JSON.parse(event.data)), REPLAYED.map((index) => items.get(ids[index])));
    assert.deepEqual(describeEvents(reader), [...REPLAYED.map((index) => [NOTIFICATION, ids[index]]), [NOTIFICATION, controlId]]);
  });

  test('a reconnect sends once a notification made within the overlap before its id, and none made before that', async (t) => {
    const { fastify } = await openStreamApp(t);
    const user = await signInUser(fastify);
    const [, insideId, cursorId, afterId] = await insertAll(fastify, user.userId, AROUND_CURSOR);
    const reader = await openStream(t, fastify, user.device, cursorId);
    const controlId = await notifyIn(fastify, user.userId);

    await waitForEventOf(reader, controlId);

    assert.deepEqual(describeEvents(reader), [[NOTIFICATION, insideId], [NOTIFICATION, afterId], [NOTIFICATION, controlId]]);
  });

  test('a notification whose transaction commits after a newer one was sent still comes: a read looks back from the newest row it has sent by the overlap', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const gate = await createGate(t);
    const { fastify } = await openStreamApp(t);
    const user = await signInUser(fastify);
    const reader = await openStream(t, fastify, user.device);
    const late = runInTransaction(fastify, async () => {
      const id = await writeUnlocked(user.userId);

      await fastify.db.query(SHIFT_SQL, { id, seconds: LATE_SHIFT_SECONDS });
      await fastify.db.query(gate.statement);

      return id;
    });

    await waitAtGate(t, testDb, { gate, running: late });

    const newerId = await runInTransaction(fastify, () => writeUnlocked(user.userId));

    await waitForEventOf(reader, newerId);
    await gate.open();

    const lateId = await late;

    await waitForEventOf(reader, lateId);

    const [lateAt, newerAt] = await readCreatedAt(fastify, [lateId, newerId]);

    assert.ok(lateAt < newerAt && newerAt - lateAt < OVERLAP_MS, `${lateAt} and ${newerAt}`);
    assert.deepEqual(describeEvents(reader), [[NOTIFICATION, newerId], [NOTIFICATION, lateId]]);
  });
});

describe('the stream of notifications: a cursor it cannot take', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('the id of a notification of another user, an unknown one, what is no id, the id of an email of the user and one of a type this server does not know each get a reset that names the newest notification of the inbox, and the stream goes on from then', async (t) => {
    const { fastify } = await openStreamApp(t);
    const user = await signInUser(fastify);
    const stranger = await signInUser(fastify);
    const ids = await insertAll(fastify, user.userId, INBOX);
    const [foreignId] = await insertAll(fastify, stranger.userId, [{ ...WELCOME, createdAt: '2026-11-24T08:00:00.000Z' }]);
    const cursors = [foreignId, uuidv7(), NOT_AN_ID, ids[INBOX_EMAIL], ids[INBOX_FUTURE]];
    const readers = await mapSeries(cursors, (cursor) => openStream(t, fastify, user.device, cursor));
    const heads = await mapSeries(readers, (reader) => readHead(reader, fastify.config.realtime));
    const controlId = await notifyIn(fastify, user.userId);

    await Promise.all(readers.map((reader) => waitForEventOf(reader, controlId)));

    assert.deepEqual(heads, cursors.map(() => resetTo(ids[INBOX_NEWEST])));
    assert.deepEqual(readers.map((reader) => describeEvents(reader)), cursors.map(() => [[RESET, ids[INBOX_NEWEST]], [NOTIFICATION, controlId]]));
  });

  test('an unknown id of a user who has no notification gets a reset that names none, and the stream goes on from then', async (t) => {
    const { fastify } = await openStreamApp(t);
    const user = await signInUser(fastify);
    const reader = await openStream(t, fastify, user.device, uuidv7());
    const head = await readHead(reader, fastify.config.realtime);
    const controlId = await notifyIn(fastify, user.userId);

    await waitForEventOf(reader, controlId);

    assert.deepEqual(head, resetTo(''));
    assert.deepEqual(describeEvents(reader), [[RESET, ''], [NOTIFICATION, controlId]]);
  });
});

describe('the stream of notifications: a fresh connect', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('a fresh connect starts with the retry hint and the id of the newest notification, sends none the page has read already, also those made a moment before, and then each new one alone', async (t) => {
    const { fastify } = await openStreamApp(t);
    const user = await signInUser(fastify);

    await notifyIn(fastify, user.userId);
    await notifyIn(fastify, user.userId);

    const newestId = await readNewestId(fastify, user.userId);
    const reader = await openStream(t, fastify, user.device);
    const controlId = await notifyIn(fastify, user.userId);

    await waitForEventOf(reader, controlId);

    assert.deepEqual(await readHead(reader, fastify.config.realtime), { comments: [], id: newestId });
    assert.deepEqual(describeEvents(reader), [[NOTIFICATION, controlId]]);
  });

  test('a fresh connect of a user who has no notification starts with the retry hint alone, and then gets each new one', async (t) => {
    const { fastify } = await openStreamApp(t);
    const user = await signInUser(fastify);
    const reader = await openStream(t, fastify, user.device);
    const controlId = await notifyIn(fastify, user.userId);

    await waitForEventOf(reader, controlId);

    assert.deepEqual(await readHead(reader, fastify.config.realtime), { comments: [] });
    assert.deepEqual(describeEvents(reader), [[NOTIFICATION, controlId]]);
  });
});

describe('the stream of notifications: more than it sends in one go', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  // The canary is a row no wake tells of: only a look of the catch-up brings it, and that look reads the rows of the
  // reset as well.
  test('more rows in one transaction than a stream sends in one go give it one reset that names the newest and no event of them; a look of the catch-up after it finds none of them missing, and a newer row then comes alone', async (t) => {
    const { fastify, sink } = await openStreamApp(t, { realtime: SMALL_REPLAY });
    const user = await signInUser(fastify);
    const canary = await signInUser(fastify);
    const reader = await openStream(t, fastify, user.device);
    const canaryReader = await openStream(t, fastify, canary.device);
    const { replayMaxRows } = fastify.config.realtime;

    await runInTransaction(fastify, () => mapSeries(Array.from({ length: replayMaxRows + 2 }), () => notifyWeb(user.userId)));

    const reset = await reader.waitForEvent((event) => event.event === RESET, 'the reset');
    const newestId = await readNewestId(fastify, user.userId);

    // A look that came between the commit and the pull of the wake found the rows missing as well, and logged them by
    // then: a late wake, not the miss this test is after.
    forgetLines(sink);

    const unwokenId = await testDb.run(() => withTransaction(() => notifyWeb(canary.userId)));

    await waitForEventOf(canaryReader, unwokenId);

    const caughtUp = findLogLines(sink, CAUGHT_UP_MESSAGE).map((line) => pick(line, ['level', 'realtime']));
    const newerId = await notifyIn(fastify, user.userId);

    await waitForEventOf(reader, newerId);

    assert.deepEqual(reset, resetTo(newestId));
    assert.deepEqual(describeEvents(reader), [[RESET, newestId], [NOTIFICATION, newerId]]);
    assertCaughtUp(caughtUp, { rowCount: 1, streamCount: 2 });
  });
});
