import { readCursorOrders } from '#core/db/cursor.js';
import { renderNotification } from '#core/notification/render.js';
import { insertOutboxRow } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import {
  listNotificationChannels,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '#modules/notifications/notifications.service.js';
import { findNotifications } from '#modules/notifications/notifications.repository.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import {
  createDownDb,
  createTestDb,
  REFUSED_CONNECTION_CODE,
  SMALL_POOL,
} from '#root/tests/helper/db.js';
import { assertAppError, assertTypeError, REFUSAL } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  connectAppRedis,
  insertUser,
  readAppRows,
  runInApp,
  runInTransaction,
} from '#root/tests/helper/session.js';
import { SMS_TEST_ENV } from '#root/tests/helper/sms.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import * as notificationSchema from '#schemas/entity/notification.js';
import { mapSeries } from '#utils/async.js';
import { rowToCamel } from '#utils/case.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import { serializeValue } from '#utils/serialize.js';
import { isArray, isObject } from '#utils/type.js';
import assert from 'node:assert/strict';
import {
  after,
  before,
  describe,
  test,
} from 'node:test';
import { inspect } from 'node:util';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const SIGNATURE = Object.freeze({
  LIST: 'listNotifications(userId, payload)',
  MARK: 'markNotificationRead({ userId, id })',
  MARK_ALL: 'markAllNotificationsRead(userId)',
  CHANNELS: 'listNotificationChannels(userId)',
});

const A_USER = 'a user';
const A_NOTIFICATION = 'a notification';

const FUTURE_TYPE = 'user.future';
const KYIV = 'Europe/Kyiv';

const WELCOME = freezeDeep({ type: NOTIFICATION_TYPE.USER_WELCOME, payload: { firstName: 'Olha' } });
const LINKED = freezeDeep({
  type: NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
  payload: { providerName: 'Google', ip: '203.0.113.7', linkedAt: '2026-11-20T10:15:00.000Z' },
});

const INBOX_INDEX = 'idx_notifications_inbox';
const PRIMARY_INDEX = 'PRIMARY';
const QUERY_VALUES_MESSAGE = 'Database query with its values';

// Rows enough for the server to read the range of one user, as it would in a table of many, and the page of the plan.
const ANALYZED_ROWS = 40;
const ANALYZED_LIMIT = 5;
const PAGE_HEAD = 'SELECT * FROM (';

const ROW_SQL = 'SELECT * FROM notifications WHERE id = :id';
const MOMENT_SQL = 'UPDATE notifications SET created_at = :createdAt WHERE id = :id';
const FIRST_MOMENT_MS = Date.parse('2026-11-20T08:00:00.000Z');
const MOMENT_STEP_MS = 1000;
const USER_ROWS_SQL = 'SELECT id, read_at, updated_at FROM notifications WHERE user_id = :userId ORDER BY id';
const DELETE_USER_SQL = 'DELETE FROM users WHERE id = :id';
const CHANNELS_SQL = `
  UPDATE users
  SET
    phone = :phone,
    phone_verified_at = :phoneVerifiedAt,
    telegram_chat_id = :chatId,
    telegram_linked_at = :linkedAt,
    telegram_undeliverable_at = :blockedAt,
    is_email_muted = :isEmailMuted,
    is_sms_muted = :isSmsMuted,
    is_telegram_muted = :isTelegramMuted
  WHERE id = :id
`;

// Nothing is sent: the settings of SMTP, of the SMS providers and of the bot only turn their channels on.
const CHANNELS_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
  ...SMS_TEST_ENV,
  ...TELEGRAM_BOT_ENV,
});

const VERIFIED_AT = new Date('2026-11-19T10:00:00.000Z');
const BLOCKED_AT = new Date('2026-11-20T08:00:00.000Z');

// A number of the country of config.notification.sms.callingCodes, and one of a country the list leaves out.
const PHONE = '+380671234567';
const FOREIGN_PHONE = '+12025550123';

// The ids of private chats, which are the ids of their Telegram users: one chat belongs to one account.
const CHAT_IDS = Object.freeze([7123456789, 7123456790, 7123456791]);

const INBOX = freezeDeep({
  channel: NOTIFICATION_CHANNEL.WEB,
  isMutable: false,
  isMuted: false,
  isReachable: true,
});

let fastify = null;

function insertNotification(userId, { channel = NOTIFICATION_CHANNEL.WEB, isDone = true, ...row }) {
  return runInTransaction(fastify, () => insertOutboxRow(OUTBOX_QUEUE.NOTIFICATIONS, {
    ...row,
    userId,
    channel,
    isDone,
  }));
}

function insertAll(userId, rows) {
  return mapSeries(rows, (row) => insertNotification(userId, row));
}

// Each row gets a later moment than the one before: DEFAULT CURRENT_TIMESTAMP(3) reads the clock of the database,
// which steps back, so a row inserted later could come out older.
async function insertInOrder(userId, rows) {
  const ids = await insertAll(userId, rows);

  await mapSeries(ids, (id, index) => readAppRows(fastify, MOMENT_SQL, { id, createdAt: new Date(FIRST_MOMENT_MS + index * MOMENT_STEP_MS) }));

  return ids;
}

async function readRow(id) {
  const [row] = await readAppRows(fastify, ROW_SQL, { id });

  return rowToCamel(row);
}

function readUserRows(userId) {
  return readAppRows(fastify, USER_ROWS_SQL, { userId });
}

function list(userId, payload = {}) {
  return runInApp(fastify, () => listNotifications(userId, payload));
}

function mark(userId, id) {
  return runInApp(fastify, () => markNotificationRead({ userId, id }));
}

function markAll(userId) {
  return runInApp(fastify, () => markAllNotificationsRead(userId));
}

function listChannels(app, userId) {
  return runInApp(app, () => listNotificationChannels(userId));
}

// A user with the contacts a code has confirmed, the chat a deep link has linked, a bot they may have blocked there, and the
// flags of the channels they have set.
async function insertChannelUser(app, {
  isEmailConfirmed = false,
  phone = null,
  chatId = null,
  isBotBlocked = false,
  isEmailMuted = false,
  isSmsMuted = false,
  isTelegramMuted = false,
} = {}) {
  const confirmedEmail = isEmailConfirmed
    ? { email: `${uuidv7()}@mail.test`, emailVerifiedAt: VERIFIED_AT }
    : {};
  const userId = await insertUser(app, confirmedEmail);

  await readAppRows(app, CHANNELS_SQL, {
    id: userId,
    phone,
    phoneVerifiedAt: phone === null
      ? null
      : VERIFIED_AT,
    chatId,
    linkedAt: chatId === null
      ? null
      : VERIFIED_AT,
    blockedAt: isBotBlocked
      ? BLOCKED_AT
      : null,
    isEmailMuted,
    isSmsMuted,
    isTelegramMuted,
  });

  return userId;
}

function settingOf(channel, { isMuted = false, isReachable = true } = {}) {
  return {
    channel,
    isMutable: true,
    isMuted,
    isReachable,
  };
}

// What the service gives for a row: its moments as the driver reads them, its web message rendered for the user.
function describeNotification(row, { locale = null, timezone = null } = {}) {
  const message = runInApp(fastify, () => renderNotification({
    type: row.type,
    channel: NOTIFICATION_CHANNEL.WEB,
    payload: row.payload,
    locale,
    timeZone: timezone,
  }));

  return {
    id: row.id,
    type: row.type,
    title: message.title,
    body: message.body,
    url: message.url,
    isRead: row.readAt !== null,
    readAt: row.readAt,
    createdAt: row.createdAt,
  };
}

// The tables of a plan of ANALYZE FORMAT=JSON, at any depth: a derived table the server did not merge is one of them.
function findTables(node) {
  if (isArray(node)) {
    return node.flatMap((item) => findTables(item));
  }

  if (!isObject(node)) {
    return [];
  }

  const own = Object.hasOwn(node, 'table_name')
    ? [node]
    : [];

  return [...own, ...Object.values(node).flatMap((value) => findTables(value))];
}

function idRefusal(signature, what) {
  return `${signature} requires the UUID of ${what}`;
}

// Each call with an id that is wrong, and the message of its refusal.
function listWrongCalls(userId) {
  const id = uuidv7();
  const wrongIds = [undefined, null, '', 'user-1', 42, id.toUpperCase(), { id }, [id]];

  return [
    [() => listNotifications(), idRefusal(SIGNATURE.LIST, A_USER)],
    [() => markNotificationRead(), idRefusal(SIGNATURE.MARK, A_USER)],
    [() => markAllNotificationsRead(), idRefusal(SIGNATURE.MARK_ALL, A_USER)],
    [() => listNotificationChannels(), idRefusal(SIGNATURE.CHANNELS, A_USER)],
    ...wrongIds.flatMap((wrong) => [
      [() => listNotifications(wrong, {}), idRefusal(SIGNATURE.LIST, A_USER)],
      [() => markNotificationRead({ userId: wrong, id }), idRefusal(SIGNATURE.MARK, A_USER)],
      [() => markNotificationRead({ userId, id: wrong }), idRefusal(SIGNATURE.MARK, A_NOTIFICATION)],
      [() => markAllNotificationsRead(wrong), idRefusal(SIGNATURE.MARK_ALL, A_USER)],
      [() => listNotificationChannels(wrong), idRefusal(SIGNATURE.CHANNELS, A_USER)],
    ]),
  ];
}

describe('the service of notifications', { skip: testRedis.skip || testDb.skip }, () => {
  before(async () => {
    await up();

    fastify = await testDb.buildApp({ db: SMALL_POOL });
    await connectAppRedis(fastify);
  });

  after(() => fastify?.close());

  test('refuses with a TypeError an id of a user or of a notification that is no UUID in every call, before any statement: with the database down as with it up, where nothing is written', async (t) => {
    const down = await createDownDb(t);
    const userId = await insertUser(fastify);
    const [id] = await insertAll(userId, [WELCOME]);
    const calls = listWrongCalls(userId);
    const rowsBefore = await readUserRows(userId);
    const downErrors = await mapSeries(calls, ([call]) => rejectionOf(down.run(call)));
    const upErrors = await mapSeries(calls, ([call]) => rejectionOf(runInApp(fastify, call)));
    const reached = await rejectionOf(down.run(() => markNotificationRead({ userId, id })));

    [downErrors, upErrors].forEach((errors) => errors.forEach((error, index) => assertTypeError(error, calls[index][1])));
    assert.equal(reached.code, REFUSED_CONNECTION_CODE, inspect(reached));
    assert.deepEqual(await readUserRows(userId), rowsBefore);
  });

  test('lists the web rows of the user rendered in the language and the time zone of their profile, the moments as dates, with the filters, the order and the page of the list', async () => {
    const user = { locale: LOCALE.UK, timezone: KYIV };
    const userId = await insertUser(fastify, user);
    const ids = await insertInOrder(userId, [WELCOME, LINKED]);

    await insertAll(userId, [{ ...WELCOME, channel: NOTIFICATION_CHANNEL.EMAIL }, { type: FUTURE_TYPE, payload: {} }]);

    const rows = await mapSeries(ids.toReversed(), (id) => readRow(id));
    const result = await list(userId, { isRead: false, limit: 1 });
    const next = await list(userId, { isRead: false, limit: 1, cursor: result.pagination.nextCursor });

    assert.deepEqual(result.data, [describeNotification(rows[0], user)]);
    assert.ok(result.data[0].createdAt instanceof Date);
    assert.deepEqual(result.pagination, {
      total: 2,
      limit: 1,
      nextCursor: result.pagination.nextCursor,
      canLoadMore: true,
    });
    assert.match(result.pagination.nextCursor, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual([next.data, next.pagination.nextCursor], [[describeNotification(rows[1], user)], null]);
    assert.deepEqual(result.filters.map(({ name, value }) => [name, value]), [['isRead', false]]);
    assert.deepEqual(result.sort.map(({ value, isChecked }) => [value, isChecked]), [['newest', true]]);
    assert.deepEqual((await list(userId)).data, rows.map((row) => describeNotification(row, user)));
  });

  test('reads the page after a cursor through the range of the index of the inbox, in its order, reading about the rows of the page', async (t) => {
    const sink = createLogSink();
    const logged = testDb.open({ logger: { level: 'debug', stream: sink.stream } }, t);
    const [userId, strangerId] = await mapSeries([1, 2], () => insertUser(fastify));

    await insertAll(strangerId, Array.from({ length: ANALYZED_ROWS }, () => WELCOME));
    await insertAll(userId, Array.from({ length: ANALYZED_ROWS }, () => WELCOME));

    const first = await list(userId, { limit: ANALYZED_LIMIT });

    await logged.run(() => findNotifications(userId, { limit: ANALYZED_LIMIT, cursor: first.pagination.nextCursor }));

    const statement = findLogLines(sink, QUERY_VALUES_MESSAGE).map((line) => line.sql).find((sql) => sql.startsWith(PAGE_HEAD));
    const [plan] = await testDb.readRows(`ANALYZE FORMAT=JSON ${statement}`);
    const text = Object.values(plan)[0];
    const tables = findTables(JSON.parse(text));

    assert.match(statement, /^SELECT \* FROM \(SELECT id, type, payload, read_at, created_at FROM notifications WHERE .+\) q WHERE created_at < .+ ORDER BY created_at DESC, id DESC LIMIT 6$/s);
    assert.deepEqual(tables.map((table) => [table.table_name, table.access_type, table.key]), [['notifications', 'range', INBOX_INDEX]], text);
    assert.ok(tables[0].r_rows <= ANALYZED_LIMIT + 1, text);
    assert.deepEqual(tables[0].used_key_parts, ['user_id', 'channel', 'created_at', 'id'], text);
    assert.ok(!text.includes('filesort'), text);
  });

  test('a cursor walks the unread rows while the user marks each page read and a newer row comes in: no row of the list is skipped, none comes twice, the newer one stays out', async () => {
    const userId = await insertUser(fastify);
    const ids = await insertInOrder(userId, Array.from({ length: 5 }, () => WELCOME));
    const first = await list(userId, { isRead: false, limit: 2 });

    await mapSeries(first.data, ({ id }) => mark(userId, id));
    await insertNotification(userId, WELCOME);

    const second = await list(userId, { isRead: false, limit: 2, cursor: first.pagination.nextCursor });

    await mapSeries(second.data, ({ id }) => mark(userId, id));

    const third = await list(userId, { isRead: false, limit: 2, cursor: second.pagination.nextCursor });

    assert.deepEqual([first, second, third].flatMap((page) => page.data.map(({ id }) => id)), ids.toReversed());
    assert.deepEqual([first, second, third].map((page) => page.pagination.total), [5, 4, 2]);
    assert.equal(third.pagination.nextCursor, null);
  });

  test('refuses with 422 VALIDATION_ERROR a cursor no page of the inbox wrote, a moment where its id is due among them', async () => {
    const userId = await insertUser(fastify);
    const { tag } = readCursorOrders(notificationSchema.sort, notificationSchema.properties, 'inbox').get('newest');
    const moment = new Date('2026-11-20T10:00:00.000Z');
    const cursors = ['not-a-cursor', encodeBase64Url(serializeValue([tag, moment, moment])), encodeBase64Url(serializeValue(['AAAAAAAA', moment, uuidv7()]))];
    const errors = await mapSeries(cursors, (cursor) => rejectionOf(list(userId, { cursor })));

    errors.forEach((error, index) => {
      assertAppError(error, REFUSAL.VALIDATION);
      assert.deepEqual(error.validation, [{
        column: 'cursor',
        columnValue: cursors[index],
        operator: 'format',
        operatorValue: 'cursor',
      }]);
    });
  });

  test('reads a cursor whose id is no UUID as no id at all: the rows before its moment, never an error of the database', async () => {
    const userId = await insertUser(fastify);
    const ids = await insertInOrder(userId, Array.from({ length: 3 }, () => WELCOME));
    const { tag } = readCursorOrders(notificationSchema.sort, notificationSchema.properties, 'inbox').get('newest');
    const moment = new Date(FIRST_MOMENT_MS + MOMENT_STEP_MS);
    const forgedIds = ['zzz', 'z'.repeat(1400), String.fromCharCode(0xd800)];
    const pages = await mapSeries(forgedIds, (id) => list(userId, { cursor: encodeBase64Url(serializeValue([tag, moment, id])) }));

    assert.deepEqual(pages.map((page) => page.data.map((item) => item.id)), forgedIds.map(() => [ids[0]]));
  });

  test('refuses with 401 AUTHENTICATION_ERROR the list of a user who is there no more', async () => {
    const userId = await insertUser(fastify);

    await readAppRows(fastify, DELETE_USER_SQL, { id: userId });
    assertAppError(await rejectionOf(list(userId)), REFUSAL.UNAUTHENTICATED);
  });

  test('marks a web row of the user read once: true for the call that writes it, false for one after it, which writes nothing', async () => {
    const userId = await insertUser(fastify);
    const [id] = await insertAll(userId, [WELCOME]);
    const isMarked = await mark(userId, id);
    const marked = await readRow(id);
    const isMarkedAgain = await mark(userId, id);

    assert.deepEqual([isMarked, isMarkedAgain], [true, false]);
    assert.ok(marked.readAt instanceof Date, inspect(marked.readAt));
    assert.deepEqual(await readRow(id), marked);
  });

  test('refuses with 404 NOT_FOUND_ERROR a row of another user, an email, a row of a type this process has no template for, a web row that is not sent and an id of no row, and writes nothing', async () => {
    const userId = await insertUser(fastify);
    const strangerId = await insertUser(fastify);
    const ownIds = await insertAll(userId, [
      { ...WELCOME, channel: NOTIFICATION_CHANNEL.EMAIL },
      { type: FUTURE_TYPE, payload: {} },
      { ...WELCOME, isDone: false },
    ]);
    const [foreignId] = await insertAll(strangerId, [WELCOME]);
    const rowsBefore = await mapSeries([userId, strangerId], (id) => readUserRows(id));
    const errors = await mapSeries([foreignId, ...ownIds, uuidv7()], (id) => rejectionOf(mark(userId, id)));

    errors.forEach((error) => assertAppError(error, REFUSAL.NOT_FOUND));
    assert.deepEqual(await mapSeries([userId, strangerId], (id) => readUserRows(id)), rowsBefore);
  });

  test('marks every unread web row of the user read and gives their count, then 0 with nothing left to mark: the rows of another user, an email and a type this process has no template for stay unread', async () => {
    const userId = await insertUser(fastify);
    const strangerId = await insertUser(fastify);
    const [readId] = await insertAll(userId, [WELCOME]);

    await mark(userId, readId);

    const readBefore = await readRow(readId);
    const ids = await insertAll(userId, [LINKED, WELCOME]);
    const keptIds = [
      ...await insertAll(userId, [{ ...LINKED, channel: NOTIFICATION_CHANNEL.EMAIL }, { type: FUTURE_TYPE, payload: {} }]),
      ...await insertAll(strangerId, [WELCOME]),
    ];
    const counts = [await markAll(userId), await markAll(userId)];
    const marked = await mapSeries(ids, (id) => readRow(id));
    const kept = await mapSeries(keptIds, (id) => readRow(id));

    assert.deepEqual(counts, [ids.length, 0]);
    assert.deepEqual(marked.map((row) => row.readAt instanceof Date), ids.map(() => true));
    assert.deepEqual(kept.map((row) => row.readAt), keptIds.map(() => null));
    assert.deepEqual(await readRow(readId), readBefore);
  });

  test('reads and marks the rows of the user without waiting for a row of another user that a transaction beside holds', async (t) => {
    const keeper = await testDb.openKeeper(t);
    const userId = await insertUser(fastify);
    const strangerId = await insertUser(fastify);
    const ids = await insertAll(userId, [WELCOME, LINKED]);
    const [heldId] = await insertAll(strangerId, [WELCOME]);

    await keeper.holdRow('notifications', heldId);

    const listed = await list(userId);
    const isMarked = await mark(userId, ids[0]);
    const count = await markAll(userId);

    await keeper.release();
    assert.deepEqual([listed.data.length, isMarked, count], [ids.length, true, 1]);
  });

  test('lists the channels that are on, in the order of their registry, as the user has each: the inbox always reaches them and has no flag, the others by the flags the user has set and the contacts they have, a chat of Telegram whose bot they have not blocked among them', async (t) => {
    const app = await testDb.buildApp({ db: SMALL_POOL, env: CHANNELS_ENV });

    t.after(() => app.close());

    const users = await mapSeries([
      {
        isEmailConfirmed: true,
        phone: PHONE,
        chatId: CHAT_IDS[0],
        isSmsMuted: true,
        isTelegramMuted: true,
      },
      { isEmailMuted: true, isSmsMuted: true },
      {
        isEmailConfirmed: true,
        phone: FOREIGN_PHONE,
        chatId: CHAT_IDS[1],
        isBotBlocked: true,
        isEmailMuted: true,
      },
    ], (user) => insertChannelUser(app, user));
    const lists = await mapSeries(users, (userId) => listChannels(app, userId));

    assert.deepEqual(lists, [
      [
        INBOX,
        settingOf(NOTIFICATION_CHANNEL.EMAIL),
        settingOf(NOTIFICATION_CHANNEL.SMS, { isMuted: true }),
        settingOf(NOTIFICATION_CHANNEL.TELEGRAM, { isMuted: true }),
      ],
      [
        INBOX,
        settingOf(NOTIFICATION_CHANNEL.EMAIL, { isMuted: true, isReachable: false }),
        settingOf(NOTIFICATION_CHANNEL.SMS, { isMuted: true, isReachable: false }),
        settingOf(NOTIFICATION_CHANNEL.TELEGRAM, { isReachable: false }),
      ],
      [
        INBOX,
        settingOf(NOTIFICATION_CHANNEL.EMAIL, { isMuted: true }),
        settingOf(NOTIFICATION_CHANNEL.SMS, { isReachable: false }),
        settingOf(NOTIFICATION_CHANNEL.TELEGRAM, { isReachable: false }),
      ],
    ]);
  });

  test('lists the inbox alone while no other channel is on, whatever contacts and flags the user has', async () => {
    const userId = await insertChannelUser(fastify, {
      isEmailConfirmed: true,
      phone: PHONE,
      chatId: CHAT_IDS[2],
      isEmailMuted: true,
      isSmsMuted: true,
      isTelegramMuted: true,
    });

    assert.deepEqual(await listChannels(fastify, userId), [INBOX]);
  });

  test('refuses with 401 AUTHENTICATION_ERROR the channels of a user who is there no more', async () => {
    const userId = await insertUser(fastify);

    await readAppRows(fastify, DELETE_USER_SQL, { id: userId });
    assertAppError(await rejectionOf(listChannels(fastify, userId)), REFUSAL.UNAUTHENTICATED);
  });

  // A table of one row is enough for the server to pick another index by itself: that of the ready rows, which spans the
  // rows of every user.
  test('reads the unread rows of the user through the index of the inbox and marks them by the primary key, as the statements name', async (t) => {
    const sink = createLogSink();
    const logged = testDb.open({ logger: { level: 'debug', stream: sink.stream } }, t);
    const userId = await insertUser(fastify);

    await insertAll(userId, [WELCOME]);
    await logged.run(() => markAllNotificationsRead(userId));

    const statements = findLogLines(sink, QUERY_VALUES_MESSAGE).map((line) => line.sql);
    const plans = await mapSeries(statements, (statement) => testDb.readRows(`EXPLAIN ${statement}`));

    assert.equal(statements.length, 2, inspect(statements));
    assert.match(statements[0], /^\s*SELECT id\s+FROM notifications FORCE INDEX \(idx_notifications_inbox\)/);
    assert.match(statements[1], /^UPDATE notifications FORCE INDEX \(PRIMARY\) SET read_at/);
    assert.deepEqual(plans.map(([plan]) => plan.key), [INBOX_INDEX, PRIMARY_INDEX]);
  });
});
