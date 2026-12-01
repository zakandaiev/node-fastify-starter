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
import { mapSeries } from '#utils/async.js';
import { rowToCamel } from '#utils/case.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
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

const ROW_SQL = 'SELECT * FROM notifications WHERE id = :id';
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
    const ids = await insertAll(userId, [WELCOME, LINKED]);

    await insertAll(userId, [{ ...WELCOME, channel: NOTIFICATION_CHANNEL.EMAIL }, { type: FUTURE_TYPE, payload: {} }]);

    const rows = await mapSeries(ids.toReversed(), (id) => readRow(id));
    const result = await list(userId, { isRead: false, limit: 1 });

    assert.deepEqual(result.data, [describeNotification(rows[0], user)]);
    assert.ok(result.data[0].createdAt instanceof Date);
    assert.deepEqual(result.pagination, {
      total: 2,
      limit: 1,
      offset: 0,
      totalPages: 2,
      currentPage: 1,
      canLoadMore: true,
    });
    assert.deepEqual(result.filters.map(({ name, value }) => [name, value]), [['isRead', false]]);
    assert.deepEqual(result.sort.map(({ value, isChecked }) => [value, isChecked]), [['newest', true]]);
    assert.deepEqual((await list(userId)).data, rows.map((row) => describeNotification(row, user)));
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
