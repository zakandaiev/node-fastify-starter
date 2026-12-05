import { createContext, runInContext } from '#core/context/index.js';
import { renderNotification } from '#core/notification/render.js';
import { deleteFinishedRows, insertOutboxRow } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { createTestDb, waitForBlockedSessions } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertNoContent,
  assertNotFound,
  assertUnauthenticated,
  openRouteApp,
  patchMeRequest,
  send,
} from '#root/tests/helper/route.js';
import {
  insertUser,
  readAppRows,
  runInApp,
  runInTransaction,
  signIn,
} from '#root/tests/helper/session.js';
import { SMS_TEST_ENV } from '#root/tests/helper/sms.js';
import { mapSeries } from '#utils/async.js';
import { rowToCamel } from '#utils/case.js';
import { toDate } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep, pick } from '#utils/object.js';
import { toJsonTree } from '#utils/serialize.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const NOTIFICATIONS_URL = '/api/v1/notifications';
const READ_ALL_URL = `${NOTIFICATIONS_URL}/read`;
const CHANNELS_URL = `${NOTIFICATIONS_URL}/channels`;

// Nothing is sent: the settings of SMTP and of the SMS providers only turn their channels on.
const CHANNELS_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
  ...SMS_TEST_ENV,
});

// A phone a code has confirmed, of the country of config.notification.sms.callingCodes, with SMS muted.
const PHONE_SQL = 'UPDATE users SET phone = :phone, phone_verified_at = CURRENT_TIMESTAMP(3), is_sms_muted = TRUE WHERE id = :id';
const PHONE = '+380671234567';

const FIELDS = Object.freeze(['body', 'createdAt', 'id', 'isRead', 'readAt', 'title', 'type', 'url']);

// A type a newer version of the server may write: this one has no template for it.
const FUTURE_TYPE = 'user.future';

const KYIV = 'Europe/Kyiv';
const IP = '203.0.113.7';

const WELCOME = freezeDeep({ type: NOTIFICATION_TYPE.USER_WELCOME, payload: { firstName: 'Anna' } });
const LINKED = freezeDeep({
  type: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  payload: { providerName: 'Google', ip: IP, linkedAt: '2026-11-20T10:15:00.000Z' },
});

// Two of them made at one moment: the id orders them, the later one first.
const TWIN_MOMENT = '2026-11-22T08:00:00.000Z';
const LISTED = freezeDeep([
  { ...WELCOME, createdAt: '2026-11-20T08:00:00.000Z' },
  { ...LINKED, createdAt: '2026-11-21T08:00:00.000Z' },
  { ...WELCOME, createdAt: TWIN_MOMENT },
  { ...LINKED, createdAt: TWIN_MOMENT },
  { ...LINKED, createdAt: '2026-11-23T08:00:00.000Z', readAt: '2026-11-24T09:00:00.000Z' },
]);
const NEWEST_FIRST = Object.freeze([4, 3, 2, 1, 0]);
const READ_INDEX = 4;

// Rows of the user that no list shows and no mark writes, each newer than every listed one: an email, sent and pending,
// a web row of a type this server does not know, and a web row that is not sent, which notify() never writes.
const UNLISTED = freezeDeep([
  { ...WELCOME, channel: NOTIFICATION_CHANNEL.EMAIL, createdAt: '2026-11-25T08:00:00.000Z' },
  {
    ...LINKED,
    channel: NOTIFICATION_CHANNEL.EMAIL,
    isDone: false,
    createdAt: '2026-11-25T09:00:00.000Z',
  },
  { type: FUTURE_TYPE, payload: { title: 'From the future' }, createdAt: '2026-11-25T10:00:00.000Z' },
  { ...WELCOME, isDone: false, createdAt: '2026-11-25T11:00:00.000Z' },
]);

// The rows the cleanup deletes, and those it keeps beside them.
const OLD_ROWS = 3;
const KEPT_ROWS = 2;
const KEEP_FOR = '1d';
const OLD_DAYS = 2;
const CLEANUP_LIMIT = 1000;

// What the locked read of the cleanup ends with, and what the UPDATE of the mark holds, as the server lists it.
const LOCKED_READ_TEXT = 'FOR UPDATE SKIP LOCKED';
const MARK_TEXT = 'SET read_at';

const MOMENTS_SQL = 'UPDATE notifications SET created_at = :createdAt, read_at = :readAt WHERE id = :id';
const AGE_SQL = `
  UPDATE notifications
  SET created_at = CURRENT_TIMESTAMP(3) - INTERVAL :days DAY, next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :days DAY
  WHERE id IN (:ids)
`;
const ROW_SQL = 'SELECT id, type, payload, read_at, created_at, updated_at FROM notifications WHERE id = :id';
const USER_ROWS_SQL = 'SELECT id, read_at, updated_at FROM notifications WHERE user_id = :userId ORDER BY id';
const DELETE_USER_SQL = 'DELETE FROM users WHERE id = :id';

function listRequest(query = '') {
  return { method: 'GET', url: `${NOTIFICATIONS_URL}${query}` };
}

function readRequest(id) {
  return { method: 'PUT', url: `${NOTIFICATIONS_URL}/${id}/read` };
}

function readAllRequest() {
  return { method: 'PUT', url: READ_ALL_URL };
}

// A row as notify() leaves one, at the moments the test names: web rows are sent as they are written.
async function insertNotification(fastify, {
  createdAt,
  readAt = null,
  channel = NOTIFICATION_CHANNEL.WEB,
  isDone = true,
  ...row
}) {
  const id = await runInTransaction(fastify, () => insertOutboxRow(OUTBOX_QUEUE.NOTIFICATIONS, {
    ...row,
    channel,
    isDone,
  }));

  await readAppRows(fastify, MOMENTS_SQL, { id, createdAt: toDate(createdAt), readAt: toDate(readAt) });

  return id;
}

function insertAll(fastify, userId, rows) {
  return mapSeries(rows, (row) => insertNotification(fastify, { ...row, userId }));
}

async function readRow(fastify, id) {
  const [row] = await readAppRows(fastify, ROW_SQL, { id });

  return rowToCamel(row);
}

function readUserRows(fastify, userId) {
  return readAppRows(fastify, USER_ROWS_SQL, { userId });
}

// A user who has signed in, with the language and the time zone of their profile.
async function signInUser(fastify, { locale = null, timezone = null } = {}) {
  const userId = await insertUser(fastify, { locale, timezone });
  const device = await signIn(fastify, { userId });

  return {
    userId,
    locale,
    timezone,
    device,
  };
}

// What the API answers about a row: its web message rendered by the core for the user, the payload left out.
function describeNotification(fastify, row, { locale, timezone }) {
  const message = runInApp(fastify, () => renderNotification({
    type: row.type,
    channel: NOTIFICATION_CHANNEL.WEB,
    payload: row.payload,
    locale,
    timeZone: timezone,
  }));

  return toJsonTree({
    id: row.id,
    type: row.type,
    ...message,
    isRead: row.readAt !== null,
    readAt: row.readAt,
    createdAt: row.createdAt,
  });
}

async function describeRows(fastify, ids, user) {
  const rows = await mapSeries(ids, (id) => readRow(fastify, id));

  return rows.map((row) => describeNotification(fastify, row, user));
}

function pickIndexes(list, indexes) {
  return indexes.map((index) => list[index]);
}

function readData(response) {
  assert.equal(response.statusCode, 200, response.body);

  return response.json().data;
}

// The cleanup of the notifications on a pool of its own, held after the locked read of its first batch until the test
// lets it go. The release is a hook ahead of the close of the pool, which does not close while the cleanup waits.
function startHeldCleanup(t) {
  const taken = Promise.withResolvers();
  const released = Promise.withResolvers();

  t.after(() => released.resolve(true));

  const pool = testDb.open({}, t);

  async function query(sql, binding, options) {
    const result = await pool.db.query(sql, binding, options);

    if (sql.includes(LOCKED_READ_TEXT)) {
      taken.resolve(result.rows.length);
      await released.promise;
    }

    return result;
  }

  const context = createContext({ config: pool.config, log: pool.context.log, db: Object.freeze({ ...pool.db, query }) });
  const cleaning = runInContext(context, () => deleteFinishedRows(OUTBOX_QUEUE.NOTIFICATIONS, { keepFor: KEEP_FOR, limit: CLEANUP_LIMIT }));

  return { taken: taken.promise, release: () => released.resolve(true), cleaning };
}

function pageOf(total, { limit = 20, nextCursor = null } = {}) {
  return {
    total,
    limit,
    nextCursor,
    canLoadMore: nextCursor !== null,
  };
}

// A cursor that does not move on would walk for ever: past this many pages the walk fails instead.
const WALK_MAX_PAGES = 20;

// The pages of a walk of the list, each read with the nextCursor of the one before, to the last.
async function walkPages(fastify, device, query, cursor = null, pages = []) {
  assert.ok(pages.length < WALK_MAX_PAGES, `the walk of ${query} has not ended after ${WALK_MAX_PAGES} pages`);

  const suffix = cursor === null
    ? ''
    : `&cursor=${cursor}`;
  const response = await send(fastify, device, listRequest(`${query}${suffix}`));
  const walked = [...pages, response];
  const { nextCursor } = response.json().pagination;

  return nextCursor === null
    ? walked
    : walkPages(fastify, device, query, nextCursor, walked);
}

describe('GET /api/v1/notifications', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('lists the web notifications of the user alone, of the types this server knows, the newest first and the later id first of two made at one moment, each written in the language of the user, with every field of a notification and neither its payload nor its dedup key', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify, { locale: LOCALE.UK, timezone: KYIV });
    const stranger = await signInUser(fastify);
    const ids = await insertAll(fastify, user.userId, LISTED);

    await insertAll(fastify, user.userId, UNLISTED);

    const [strangerId] = await insertAll(fastify, stranger.userId, [{ ...WELCOME, dedupKey: `welcome:${stranger.userId}:web`, createdAt: '2026-11-26T08:00:00.000Z' }]);
    const [response, ofStranger] = await mapSeries([user, stranger], ({ device }) => send(fastify, device, listRequest()));
    const listed = await describeRows(fastify, ids, user);
    const body = response.json();

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(body.data, pickIndexes(listed, NEWEST_FIRST));
    assert.deepEqual(body.data.map((item) => Object.keys(item).toSorted()), body.data.map(() => FIELDS));
    assert.deepEqual(body.pagination, pageOf(LISTED.length));
    assert.deepEqual(body.sort, [{
      label: 'Newest first',
      value: 'newest',
      isChecked: true,
      isDefault: true,
    }]);
    assert.deepEqual(body.filters, [{
      type: 'boolean',
      name: 'isRead',
      label: 'Read',
      isDisabled: false,
      value: null,
    }]);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(['payload', 'dedupKey', IP, 'From the future'].filter((text) => response.body.includes(text)), []);
    assert.deepEqual(readData(ofStranger), await describeRows(fastify, [strangerId], stranger));
    assert.ok(!ofStranger.body.includes('dedup'), ofStranger.body);
  });

  test('renders each in the language of the profile and in the default one without it: the same rows read in two languages, and the language a change of the profile names from the next read on', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const english = await signInUser(fastify);
    const ukrainian = await signInUser(fastify, { locale: LOCALE.UK });
    const [englishIds, ukrainianIds] = await mapSeries([english, ukrainian], ({ userId }) => insertAll(fastify, userId, LISTED));
    const [ofEnglish, ofUkrainian] = await mapSeries([english, ukrainian], ({ device }) => send(fastify, device, listRequest()));
    const englishItems = readData(ofEnglish);
    const ukrainianItems = readData(ofUkrainian);

    assert.deepEqual(englishItems, pickIndexes(await describeRows(fastify, englishIds, { locale: LOCALE.EN }), NEWEST_FIRST));
    assert.deepEqual(ukrainianItems, pickIndexes(await describeRows(fastify, ukrainianIds, { locale: LOCALE.UK }), NEWEST_FIRST));
    englishItems.forEach((item, index) => {
      assert.notEqual(item.title, ukrainianItems[index].title);
      assert.notEqual(item.body, ukrainianItems[index].body);
      assert.equal(item.url, ukrainianItems[index].url);
    });

    assert.equal((await send(fastify, english.device, patchMeRequest({ locale: LOCALE.UK, timezone: KYIV }))).statusCode, 200);
    assert.deepEqual(readData(await send(fastify, english.device, listRequest())), pickIndexes(await describeRows(fastify, englishIds, { locale: LOCALE.UK, timezone: KYIV }), NEWEST_FIRST));
  });

  test('gives the read ones or the unread ones by isRead, its total counted after the filter, and drops the offset of an older client for the first page', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);
    const ids = await insertAll(fastify, user.userId, LISTED);
    const listed = await describeRows(fastify, ids, user);
    const unread = NEWEST_FIRST.filter((index) => index !== READ_INDEX);
    const pages = [
      ['?isRead=true', [READ_INDEX], pageOf(1)],
      ['?isRead=false', unread, pageOf(unread.length)],
      ['?sort=newest', NEWEST_FIRST, pageOf(LISTED.length)],
      ['?offset=4', NEWEST_FIRST, pageOf(LISTED.length)],
    ];
    const responses = await mapSeries(pages, ([query]) => send(fastify, user.device, listRequest(query)));

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json().data, response.json().pagination]),
      pages.map(([, indexes, pagination]) => [200, pickIndexes(listed, indexes), pagination]),
    );
    assert.deepEqual(responses.slice(0, 2).map((response) => response.json().filters[0].value), [true, false]);
  });

  test('gives a page at a time from where the cursor of the page before points, across two rows made at one moment, the total on every page', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);
    const ids = await insertAll(fastify, user.userId, LISTED);
    const listed = await describeRows(fastify, ids, user);
    const unread = NEWEST_FIRST.filter((index) => index !== READ_INDEX);
    const [all, ofUnread] = await mapSeries(['?limit=2', '?isRead=false&limit=3'], (query) => walkPages(fastify, user.device, query));

    assert.deepEqual(all.map((response) => readData(response)), [NEWEST_FIRST.slice(0, 2), NEWEST_FIRST.slice(2, 4), NEWEST_FIRST.slice(4)].map((indexes) => pickIndexes(listed, indexes)));
    assert.deepEqual(ofUnread.map((response) => readData(response)), [unread.slice(0, 3), unread.slice(3)].map((indexes) => pickIndexes(listed, indexes)));
    assert.deepEqual(all.map((response) => response.json().pagination), all.map((response, index) => pageOf(LISTED.length, {
      limit: 2,
      nextCursor: index < all.length - 1
        ? response.json().pagination.nextCursor
        : null,
    })));
    assert.deepEqual(ofUnread.map((response) => response.json().pagination.total), [unread.length, unread.length]);
  });

  test('answers 422 VALIDATION_ERROR to a cursor no page wrote and to one longer than a page writes, and reads only the own rows past the place the cursor of another user marks', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [user, stranger] = await mapSeries([1, 2], () => signInUser(fastify));
    const ids = await insertAll(fastify, user.userId, LISTED);

    await insertAll(fastify, stranger.userId, LISTED);

    const [firstOfStranger] = await walkPages(fastify, stranger.device, '?limit=2');
    const refused = await mapSeries(['not-a-cursor', 'a'.repeat(2049)], (cursor) => send(fastify, user.device, listRequest(`?cursor=${cursor}`)));
    const crossed = await send(fastify, user.device, listRequest(`?limit=2&cursor=${firstOfStranger.json().pagination.nextCursor}`));
    const crossedIds = readData(crossed).map((item) => item.id);

    assert.deepEqual(refused.map((response) => [response.statusCode, response.json().code, response.json().validation[0].column]), [[422, 'VALIDATION_ERROR', 'cursor'], [422, 'VALIDATION_ERROR', 'cursor']]);
    assert.deepEqual([crossedIds.length, crossedIds.every((id) => ids.includes(id)), crossedIds.includes(ids[NEWEST_FIRST[0]])], [2, true, false]);
  });

  test('answers an empty list to a user who has no notification', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);
    const empty = await send(fastify, user.device, listRequest());

    assert.deepEqual([readData(empty), empty.json().pagination], [[], pageOf(0)]);
  });

  // Deleted outside the API, the user takes their rows along through the foreign keys, and no version of the cache
  // moves: a profile read before the deletion would still be served from the cache.
  test('answers 401 AUTHENTICATION_ERROR once the row of the user is gone while their session is still taken for alive', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);

    await insertAll(fastify, user.userId, [LISTED[0]]);
    await readAppRows(fastify, DELETE_USER_SQL, { id: user.userId });
    assertUnauthenticated(await send(fastify, user.device, listRequest()));
  });
});

describe('GET /api/v1/notifications/channels', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('answers the channels that are on, as the user has each: the inbox always, email and SMS by the contacts a code has confirmed and the flags the user has set', async (t) => {
    const fastify = await openRouteApp(t, testDb, { env: CHANNELS_ENV });
    const userId = await insertUser(fastify, { email: `${uuidv7()}@mail.test`, emailVerifiedAt: new Date() });

    await readAppRows(fastify, PHONE_SQL, { id: userId, phone: PHONE });

    const response = await send(fastify, await signIn(fastify, { userId }), { method: 'GET', url: CHANNELS_URL });

    assert.deepEqual(readData(response), [
      {
        channel: NOTIFICATION_CHANNEL.WEB,
        isMutable: false,
        isMuted: false,
        isReachable: true,
      },
      {
        channel: NOTIFICATION_CHANNEL.EMAIL,
        isMutable: true,
        isMuted: false,
        isReachable: true,
      },
      {
        channel: NOTIFICATION_CHANNEL.SMS,
        isMutable: true,
        isMuted: true,
        isReachable: true,
      },
    ]);
    assert.equal(response.headers['cache-control'], 'no-store');
  });

  test('answers 401 AUTHENTICATION_ERROR once the row of the user is gone while their session is still taken for alive', async (t) => {
    const fastify = await openRouteApp(t, testDb, { env: CHANNELS_ENV });
    const user = await signInUser(fastify);

    await readAppRows(fastify, DELETE_USER_SQL, { id: user.userId });
    assertUnauthenticated(await send(fastify, user.device, { method: 'GET', url: CHANNELS_URL }));
  });
});

describe('PUT /api/v1/notifications/:id/read', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('marks a web notification of the user read and answers 204, which the list shows; the same id once more answers 204 and writes nothing, and a row read before keeps its moment', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);
    const [unreadId, readId] = await insertAll(fastify, user.userId, [LISTED[0], LISTED[READ_INDEX]]);
    const readBefore = await readRow(fastify, readId);

    assertNoContent(await send(fastify, user.device, readRequest(unreadId)));

    const marked = await readRow(fastify, unreadId);

    assert.ok(marked.readAt instanceof Date, marked.readAt);
    assert.deepEqual(readData(await send(fastify, user.device, listRequest())), await describeRows(fastify, [readId, unreadId], user));
    assert.deepEqual(pick(readData(await send(fastify, user.device, listRequest())).find((item) => item.id === unreadId), ['isRead', 'readAt']), {
      isRead: true,
      readAt: marked.readAt.toISOString(),
    });

    assertNoContent(await send(fastify, user.device, readRequest(unreadId)));
    assertNoContent(await send(fastify, user.device, readRequest(readId)));
    assert.deepEqual(await mapSeries([unreadId, readId], (id) => readRow(fastify, id)), [marked, readBefore]);
  });

  test('answers 404 to the id of a notification of another user, of an email, of a type this server does not know, of a web row that is not sent, of none, to the id in capitals and to what is no id, and writes nothing', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);
    const stranger = await signInUser(fastify);
    const [ownId] = await insertAll(fastify, user.userId, [LISTED[0]]);
    const unlistedIds = await insertAll(fastify, user.userId, UNLISTED);
    const [foreignId] = await insertAll(fastify, stranger.userId, [LISTED[0]]);
    const ids = [foreignId, ...unlistedIds, uuidv7(), ownId.toUpperCase(), 'not-a-uuid', 'null'];
    const rowsBefore = await mapSeries([user, stranger], ({ userId }) => readUserRows(fastify, userId));
    const responses = await mapSeries(ids, (id) => send(fastify, user.device, readRequest(id)));

    responses.forEach((response) => assertNotFound(response));
    assert.deepEqual(await mapSeries([user, stranger], ({ userId }) => readUserRows(fastify, userId)), rowsBefore);
  });
});

describe('PUT /api/v1/notifications/read', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('marks every unread web notification of the user read and answers 204: one read before keeps its moment, and the rows of another user, an email and a type this server does not know stay as they were; once more it answers 204 and writes nothing', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);
    const stranger = await signInUser(fastify);
    const ids = await insertAll(fastify, user.userId, LISTED);
    const unlistedIds = await insertAll(fastify, user.userId, UNLISTED);
    const [foreignId] = await insertAll(fastify, stranger.userId, [LISTED[0]]);
    const keptBefore = await mapSeries([ids[READ_INDEX], ...unlistedIds, foreignId], (id) => readRow(fastify, id));

    assertNoContent(await send(fastify, user.device, readAllRequest()));

    const items = readData(await send(fastify, user.device, listRequest()));
    const userRows = await readUserRows(fastify, user.userId);

    assert.deepEqual(items.map((item) => item.isRead), items.map(() => true));
    assert.deepEqual(await mapSeries([ids[READ_INDEX], ...unlistedIds, foreignId], (id) => readRow(fastify, id)), keptBefore);
    assert.deepEqual(readData(await send(fastify, user.device, listRequest('?isRead=false'))), []);

    assertNoContent(await send(fastify, user.device, readAllRequest()));
    assert.deepEqual(await readUserRows(fastify, user.userId), userRows);
  });

  test('answers 204 to a user who has nothing to mark', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);

    assertNoContent(await send(fastify, user.device, readAllRequest()));
  });

  test('answers 204 while the cleanup holds old rows of the user between its locked read and its DELETE: the mark waits for them without a deadlock, they go, and the rest are marked read', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signInUser(fastify);
    const ids = await insertAll(fastify, user.userId, Array.from({ length: OLD_ROWS + KEPT_ROWS }, () => LISTED[0]));
    const keptIds = ids.slice(OLD_ROWS);

    // The old rows first in the inbox too: the locked read of the cleanup also holds the row past its range, the first
    // kept one, and a mark through the inbox that met it first would wait there and never meet an old row.
    await readAppRows(fastify, AGE_SQL, { ids: ids.slice(0, OLD_ROWS), days: OLD_DAYS });
    await readAppRows(fastify, AGE_SQL, { ids: keptIds, days: 0 });

    const cleanup = startHeldCleanup(t);

    assert.equal(await cleanup.taken, OLD_ROWS);

    const answering = send(fastify, user.device, readAllRequest());

    await waitForBlockedSessions(testDb, MARK_TEXT, 1);
    cleanup.release();

    const [response, count] = await Promise.all([answering, cleanup.cleaning]);
    const rows = await readUserRows(fastify, user.userId);

    assertNoContent(response);
    assert.equal(count, OLD_ROWS);
    assert.deepEqual(rows.map((row) => [row.id, row.read_at instanceof Date]), keptIds.toSorted().map((id) => [id, true]));
  });
});
