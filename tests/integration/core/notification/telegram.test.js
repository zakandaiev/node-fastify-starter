import { withTransaction } from '#core/db/transaction.js';
import { telegramChannel } from '#core/notification/channels/telegram.js';
import { createNotificationDrain } from '#core/notification/drain.js';
import { notify } from '#core/notification/index.js';
import { findNotifiedUser } from '#core/notification/recipient.js';
import { renderNotification } from '#core/notification/render.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { takeTelegramUpdate } from '#modules/users/telegram.service.js';
import {
  accept,
  ACCEPTED,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertTypeError } from '#root/tests/helper/error.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  BOT_API_MESSAGE_ID,
  BOT_API_METHOD,
  BOT_API_REFUSALS,
  createBotApiReceiver,
  readTelegramSection,
} from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import { nowUtc, toUnixSeconds } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const { NOTIFICATIONS } = OUTBOX_QUEUE;
const { WEB, TELEGRAM } = NOTIFICATION_CHANNEL;
const LINKED = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;
const UNLINKED = NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED;
const UNDELIVERABLE = NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE;
const LINKED_PAYLOAD = Object.freeze({ providerName: 'Google', ip: '203.0.113.7', linkedAt: '2026-11-28T10:15:00.000Z' });
const UNLINKED_PAYLOAD = Object.freeze({ unlinkedAt: '2026-12-01T10:15:00.000Z' });

// The last write to the row of every user of these tests, long before the test: a write of the test moves it on.
const CHANGED_AT = new Date('2026-11-01T09:00:00.000Z');

const PRIVATE_CHAT = 'private';
const MEMBER_STATUS = Object.freeze({ KICKED: 'kicked', MEMBER: 'member' });

const UTC = 'UTC';

// Far below the 20s of the app: a send that hangs fails its test in seconds.
const SEND_TIMEOUT = '5s';

const WORKER = Object.freeze({
  batchSize: 2,
  lease: '10m',
  backoff: ['1m', '5m'],
  backoffSpread: 0.2,
  maxAttempts: 3,
  stuckAfter: '15m',
});

// One mark of the dedupe of alerts lasts a millisecond: the tests of the file send the same alerts each.
const SHORT_DEDUPE = '0.001s';

const NOTHING_DONE = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});
const ONE_SENT = Object.freeze({ ...NOTHING_DONE, processedCount: 1 });

const BLOCKED_REASON = 'blocked';
const NO_RECIPIENT_REASON = 'no-recipient';
const RECIPIENT_MESSAGE = 'The recipient refused the notification: it is cancelled, the same message would be refused again';
const ALERT_FIELDS = Object.freeze(['message', 'table', 'id', 'type', 'channel', 'provider', 'reason', 'attempts']);

// Private chats of users of Telegram: the id of each is the id of its user, one chat for each account. Updates are
// counted as Telegram counts them.
const counters = { chatId: 5550001000, updateId: 916000000 };

if (!testDb.skip) {
  before(() => up());
  beforeEach(() => testDb.readRows('DELETE FROM notifications'));
}

function nextChatId() {
  counters.chatId += 1;

  return counters.chatId;
}

// The update the webhook gets when the user blocks the bot in the chat ("kicked") or unblocks it ("member").
function memberUpdateOf(user, status) {
  counters.updateId += 1;

  return {
    update_id: counters.updateId,
    my_chat_member: {
      date: toUnixSeconds(nowUtc()),
      chat: { id: user.chatId, type: PRIVATE_CHAT },
      new_chat_member: { status },
    },
  };
}

// As the server takes an update: in a context of its own, not in the one of the worker.
function takeUpdate(update) {
  return testDb.run(() => takeTelegramUpdate(update));
}

// The context of a worker: the pool of the test database, the bot of the receiver of the test, the alerts to a receiver
// of their own or nowhere.
function openWorker(t, { receiver, alerts = null }) {
  return testDb.open({
    env: { ...alerts?.env.webhook },
    notification: { channelTimeout: SEND_TIMEOUT, telegram: readTelegramSection(receiver) },
    worker: WORKER,
    alert: { ...alerts?.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
  }, t);
}

// A user whose chat a deep link linked; "isBlocked", one who has blocked the bot since.
async function insertLinkedUser({ isBlocked = false } = {}) {
  const user = { id: uuidv7(), email: `${uuidv7()}@mail.test`, chatId: nextChatId() };

  await testDb.readRows(
    `INSERT INTO users (id, email, email_verified_at, telegram_chat_id, telegram_linked_at, telegram_undeliverable_at, updated_at)
     VALUES (:id, :email, CURRENT_TIMESTAMP(3), :chatId, CURRENT_TIMESTAMP(3), IF(:isBlocked, CURRENT_TIMESTAMP(3), NULL), :changedAt)`,
    { ...user, isBlocked, changedAt: CHANGED_AT },
  );

  return user;
}

function notifyIn(worker, user) {
  return worker.run(() => withTransaction(() => notify({
    to: { userId: user.id },
    type: LINKED,
    payload: LINKED_PAYLOAD,
    channels: [WEB, TELEGRAM],
  })));
}

// The notice of a chat a change has left, told at the address of that chat.
function notifyUnlinkedIn(worker, user, { type = UNLINKED, telegramChatId }) {
  return worker.run(() => withTransaction(() => notify({
    to: { userId: user.id, telegramChatId },
    type,
    payload: UNLINKED_PAYLOAD,
    channels: [TELEGRAM],
  })));
}

// The id of the telegram row the notification has got.
async function notifyChat(worker, user) {
  const row = (await notifyIn(worker, user)).find((item) => item.channel === TELEGRAM);

  assert.ok(row, 'a telegram row');

  return row.id;
}

// The users of these tests choose no language: the worker writes in the default one.
function renderTelegram(worker, type = LINKED, payload = LINKED_PAYLOAD) {
  return worker.run(() => renderNotification({
    type,
    channel: TELEGRAM,
    payload,
    locale: LOCALE.EN,
    timeZone: UTC,
  })).text;
}

function drainOnce(worker) {
  return worker.run(() => createNotificationDrain().drain());
}

async function readRow(id) {
  const [row] = await testDb.readRows('SELECT * FROM notifications WHERE id = :id', { id });

  return row;
}

async function readMark(user) {
  const [row] = await testDb.readRows('SELECT telegram_undeliverable_at FROM users WHERE id = :id', { id: user.id });

  return row.telegram_undeliverable_at;
}

function markBlocked(user) {
  return testDb.readRows('UPDATE users SET telegram_undeliverable_at = CURRENT_TIMESTAMP(3) WHERE id = :id', { id: user.id });
}

// The notices of the inbox a new mark writes.
async function readNotices(user) {
  const rows = await testDb.readRows('SELECT channel, status, payload FROM notifications WHERE user_id = :userId AND type = :type ORDER BY id', {
    userId: user.id,
    type: UNDELIVERABLE,
  });

  return rows.map((row) => [row.channel, row.status, row.payload]);
}

function readAlerts(alerts) {
  return alerts.requests.map((request) => ({
    throttleClass: request.body.throttleClass,
    error: pick(readBlock(request.body, 'Error'), ALERT_FIELDS),
  }));
}

function readUserIn(worker, userId) {
  return worker.run(() => findNotifiedUser(userId));
}

// As the drain marks a refusal: with the user as it read them for the send, given or read just before.
async function markRefusedIn(worker, userId, recipient, user = null) {
  const read = user ?? await readUserIn(worker, userId);

  return worker.run(() => telegramChannel.markRefused({ userId, user: read, recipient }));
}

describe('createNotificationDrain: a message to Telegram', { skip: testDb.skip }, () => {
  test('sends the row once to the linked chat through the Bot API, as HTML without a preview of a link, and records it sent by the telegram provider with the id Telegram gave the message', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();
    const id = await notifyChat(worker, user);

    const result = await drainOnce(worker);
    const row = await readRow(id);
    const [request] = receiver.findCalls(BOT_API_METHOD.SEND_MESSAGE);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(row, ['status', 'attempts', 'provider', 'provider_message_id', 'payload', 'claim_token', 'last_error']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      provider: NOTIFICATION_PROVIDER.TELEGRAM,
      provider_message_id: String(BOT_API_MESSAGE_ID),
      payload: LINKED_PAYLOAD,
      claim_token: null,
      last_error: null,
    });
    assert.ok(row.sent_at instanceof Date);
    assert.deepEqual(request.body, {
      chat_id: String(user.chatId),
      text: renderTelegram(worker),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
    assert.equal(receiver.requests.length, 1);
    assert.equal(await readMark(user), null);
  });

  test('writes no telegram row for a user without a linked chat, and sends nothing', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const user = { id: uuidv7() };

    await testDb.readRows('INSERT INTO users (id, email, email_verified_at) VALUES (:id, :email, CURRENT_TIMESTAMP(3))', { id: user.id, email: `${uuidv7()}@mail.test` });

    const written = await notifyIn(worker, user);

    assert.deepEqual(written.map((row) => row.channel), [WEB]);
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
    assert.deepEqual(receiver.requests, []);
  });
});

describe('createNotificationDrain: a bot the user blocked', { skip: testDb.skip }, () => {
  test('cancels the row as blocked, marks the chat with one notice in the inbox that names no chat, and warns that the recipient refused it', async (t) => {
    const alerts = await createAlertReceiver(t, accept);
    const receiver = await createBotApiReceiver(t, () => BOT_API_REFUSALS.BLOCKED);
    const worker = openWorker(t, { receiver, alerts });
    const user = await insertLinkedUser();
    const id = await notifyChat(worker, user);

    const result = await drainOnce(worker);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts', 'provider', 'last_error']), {
      status: OUTBOX_STATUS.CANCELLED,
      attempts: 1,
      provider: null,
      last_error: BLOCKED_REASON,
    });
    assert.ok(await readMark(user) instanceof Date);
    assert.deepEqual(await readNotices(user), [[WEB, OUTBOX_STATUS.SENT, {}]]);
    assert.deepEqual(readTitles(alerts), ['Notification refused by its recipient']);
    assert.deepEqual(readAlerts(alerts), [{
      throttleClass: 'warning',
      error: {
        message: RECIPIENT_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: LINKED,
        channel: TELEGRAM,
        provider: NOTIFICATION_PROVIDER.TELEGRAM,
        reason: BLOCKED_REASON,
        attempts: 1,
      },
    }]);
    assert.equal(JSON.stringify(alerts.requests).includes(String(user.chatId)), false);
  });

  test('then sends nothing to the chat while it is marked: notify writes no telegram row, the inbox still gets its own', async (t) => {
    const receiver = await createBotApiReceiver(t, () => BOT_API_REFUSALS.BLOCKED);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();

    await notifyChat(worker, user);
    await drainOnce(worker);

    const written = await notifyIn(worker, user);

    assert.deepEqual(written.map((row) => row.channel), [WEB]);
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
    assert.equal(receiver.findCalls(BOT_API_METHOD.SEND_MESSAGE).length, 1);
    assert.equal((await readNotices(user)).length, 1);
  });

  test('cancels a row written before the mark as no-recipient, with no call of the Bot API and no second notice', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();
    const id = await notifyChat(worker, user);

    await markBlocked(user);

    const result = await drainOnce(worker);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(await readRow(id), ['status', 'last_error']), { status: OUTBOX_STATUS.CANCELLED, last_error: NO_RECIPIENT_REASON });
    assert.deepEqual(receiver.requests, []);
    assert.deepEqual(await readNotices(user), []);
  });

  test('writes the notice of a new mark once when two rows of the chat are refused: the mark is there for the second', async (t) => {
    const receiver = await createBotApiReceiver(t, () => BOT_API_REFUSALS.BLOCKED);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();
    const ids = [await notifyChat(worker, user), await notifyChat(worker, user)];

    await drainOnce(worker);

    const rows = await Promise.all(ids.map((id) => readRow(id)));

    rows.forEach((row) => assert.equal(row.status, OUTBOX_STATUS.CANCELLED, row.last_error));
    assert.ok(await readMark(user) instanceof Date);
    assert.deepEqual(await readNotices(user), [[WEB, OUTBOX_STATUS.SENT, {}]]);
  });

  test('marks nothing after the webhook took a block and then an unblock of the chat while the drain waited for the alert of the refusal: the chat stays clear, with the one notice of the block', async (t) => {
    const user = await insertLinkedUser();
    const alerts = await createAlertReceiver(t, async () => {
      await takeUpdate(memberUpdateOf(user, MEMBER_STATUS.KICKED));
      await takeUpdate(memberUpdateOf(user, MEMBER_STATUS.MEMBER));

      return ACCEPTED;
    });
    const receiver = await createBotApiReceiver(t, () => BOT_API_REFUSALS.BLOCKED);
    const worker = openWorker(t, { receiver, alerts });
    const id = await notifyChat(worker, user);

    const result = await drainOnce(worker);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(await readRow(id), ['status', 'last_error']), { status: OUTBOX_STATUS.CANCELLED, last_error: BLOCKED_REASON });
    assert.deepEqual(readTitles(alerts), ['Notification refused by its recipient']);
    assert.equal(await readMark(user), null);
    assert.deepEqual(await readNotices(user), [[WEB, OUTBOX_STATUS.SENT, {}]]);
  });
});

describe('createNotificationDrain: a chat of its own', { skip: testDb.skip }, () => {
  test('keeps the chat in the secret of the row, sends the row to that chat and not to the linked one, and erases the chat at the final status', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();
    const chatId = nextChatId();
    const written = await notifyUnlinkedIn(worker, user, { telegramChatId: chatId });

    assert.deepEqual(written.map((row) => row.channel), [TELEGRAM]);
    assert.deepEqual((await readRow(written[0].id)).payload, { ...UNLINKED_PAYLOAD, secret: { recipient: String(chatId) } });

    const result = await drainOnce(worker);
    const row = await readRow(written[0].id);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(row, ['status', 'provider', 'payload']), { status: OUTBOX_STATUS.SENT, provider: NOTIFICATION_PROVIDER.TELEGRAM, payload: UNLINKED_PAYLOAD });
    assert.deepEqual(receiver.findCalls(BOT_API_METHOD.SEND_MESSAGE).map((request) => pick(request.body, ['chat_id', 'text'])), [{
      chat_id: String(chatId),
      text: renderTelegram(worker, UNLINKED, UNLINKED_PAYLOAD),
    }]);
  });

  test('cancels the row as blocked when that chat refuses it, and marks nothing: the chat linked to the user is another one', async (t) => {
    const receiver = await createBotApiReceiver(t, () => BOT_API_REFUSALS.BLOCKED);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();
    const [written] = await notifyUnlinkedIn(worker, user, { telegramChatId: nextChatId() });

    await drainOnce(worker);

    assert.deepEqual(pick(await readRow(written.id), ['status', 'last_error', 'payload']), {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: BLOCKED_REASON,
      payload: UNLINKED_PAYLOAD,
    });
    assert.equal(await readMark(user), null);
    assert.deepEqual(await readNotices(user), []);
  });

  test('refuses a chat that is no id of a private chat, and a chat of its own for a type written for the linked chat alone', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();
    const refusals = [
      [{ telegramChatId: -1001234567890 }, /requires to\.telegramChatId to be an address of the telegram channel$/],
      [{ telegramChatId: nextChatId(), type: LINKED }, /takes an address of its own only for a type whose template is isAddressable/],
    ];
    const errors = await mapSeries(refusals, ([options]) => rejectionOf(notifyUnlinkedIn(worker, user, options)));

    errors.forEach((error, index) => assertTypeError(error, refusals[index][1]));
    assert.deepEqual(await testDb.readRows('SELECT id FROM notifications WHERE user_id = :userId', { userId: user.id }), []);
  });
});

describe('createNotificationDrain: a refusal of the bot itself', { skip: testDb.skip }, () => {
  test('a token Telegram refuses puts the row back by its backoff, alerts at once that the channel refused the app, and marks no chat', async (t) => {
    const alerts = await createAlertReceiver(t, accept);
    const receiver = await createBotApiReceiver(t, () => BOT_API_REFUSALS.UNAUTHORIZED);
    const worker = openWorker(t, { receiver, alerts });
    const user = await insertLinkedUser();
    const id = await notifyChat(worker, user);

    await drainOnce(worker);

    const row = await readRow(id);

    assert.deepEqual(pick(row, ['status', 'attempts', 'provider']), { status: OUTBOX_STATUS.PENDING, attempts: 1, provider: null });
    assert.match(row.last_error, /sent the message: telegram:refused:auth$/);
    assert.equal(await readMark(user), null);
    assert.deepEqual(await readNotices(user), []);
    assert.deepEqual(readTitles(alerts), ['Notification channel refused the app']);
    assert.deepEqual(pick(readAlerts(alerts)[0].error, ['channel', 'provider', 'reason']), { channel: TELEGRAM, provider: NOTIFICATION_PROVIDER.TELEGRAM, reason: 'auth' });
  });
});

describe('telegramChannel.markRefused()', { skip: testDb.skip }, () => {
  test('marks the chat the message went to once: a chat linked to the user no longer, another user and a chat marked already are not written', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const [user, other] = await Promise.all([insertLinkedUser(), insertLinkedUser()]);
    const chat = String(user.chatId);

    assert.equal(await markRefusedIn(worker, user.id, String(other.chatId)), false);
    assert.equal(await markRefusedIn(worker, other.id, chat), false);
    assert.deepEqual([await readMark(user), await readMark(other)], [null, null]);

    assert.equal(await markRefusedIn(worker, user.id, chat), true);

    const marked = await readMark(user);

    assert.ok(marked instanceof Date);
    assert.equal(await markRefusedIn(worker, user.id, chat), false);
    assert.deepEqual(await readMark(user), marked);
    assert.equal(await readMark(other), null);
  });

  test('marks nothing once the row of the user was written since the read the send went by, and marks by a read made after the write', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();
    const chat = String(user.chatId);
    const read = await readUserIn(worker, user.id);

    await testDb.readRows('UPDATE users SET first_name = :firstName WHERE id = :id', { id: user.id, firstName: 'Anna' });

    assert.deepEqual(read.updatedAt, CHANGED_AT);
    assert.equal(await markRefusedIn(worker, user.id, chat, read), false);
    assert.equal(await readMark(user), null);
    assert.equal(await markRefusedIn(worker, user.id, chat), true);
    assert.ok(await readMark(user) instanceof Date);
  });

  test('marks nothing for a user without a linked chat', async (t) => {
    const receiver = await createBotApiReceiver(t);
    const worker = openWorker(t, { receiver });
    const user = await insertLinkedUser();

    await testDb.readRows('UPDATE users SET telegram_chat_id = NULL WHERE id = :id', { id: user.id });

    assert.equal(await markRefusedIn(worker, user.id, String(user.chatId)), false);
    assert.equal(await readMark(user), null);
  });
});
