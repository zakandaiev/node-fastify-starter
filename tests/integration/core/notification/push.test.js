import { linkProvider } from '#core/auth/account.js';
import { createApiKey } from '#core/auth/api-key.js';
import { withTransaction } from '#core/db/transaction.js';
import { createNotificationDrain, NOTIFICATION_CANCEL_REASON } from '#core/notification/drain.js';
import { notify } from '#core/notification/index.js';
import { toSiteUrl } from '#core/notification/link.js';
import { savePushSubscription } from '#core/notification/push-subscription.js';
import { renderNotification } from '#core/notification/render.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { SCOPE } from '#enums/scope.js';
import { createTelegramLink, removeTelegram, takeTelegramUpdate } from '#modules/users/telegram.service.js';
import { confirmEmail, sendEmailCode } from '#modules/users/users.service.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  createFcmReceiver,
  createWebPushReceiver,
  createWebPushSubscriber,
  createWebPushSubscription,
  FCM_REFUSALS,
  FCM_TEST_ENV,
  readPushSection,
  readVapidAuthorization,
  readWebPush,
  WEB_PUSH_HTTP_SECTION,
  WEB_PUSH_TEST_ENV,
} from '#root/tests/helper/push.js';
import { grantScopes, profileOf, TEST_REQUEST } from '#root/tests/helper/session.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import {
  convertStringToMicroseconds,
  convertStringToSeconds,
  nowUtc,
  toUnixSeconds,
} from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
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
const { WEB, PUSH } = NOTIFICATION_CHANNEL;
const { FCM, WEBPUSH } = NOTIFICATION_PROVIDER;
const LINKED = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;
const WELCOME = NOTIFICATION_TYPE.USER_WELCOME;

const LINKED_PAYLOAD = Object.freeze({ providerName: 'Google', ip: '203.0.113.7', linkedAt: '2026-12-05T10:15:00.000Z' });

const PUSH_ENV = Object.freeze({ ...FCM_TEST_ENV, ...WEB_PUSH_TEST_ENV });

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

// Far past a moment on either clock: the drain compares the end of a row with the clock of its host, a claim the moment a
// row is due with that of the database, and the two differ.
const PAST_END = '1h';

const LIFE_LEFT = '1h';

// The end of a push counts from the created_at of its row, a moment of the database, and the seconds left to it by the
// clock of this process: the two clocks differ, so the seconds FCM gets are compared within this.
const CLOCK_TOLERANCE_SECONDS = 5;

// The flows only write the rows of their notifications: nothing listens on this port, and nothing has to.
const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
});

// The id of a private chat is the id of its Telegram user, above 32 bits.
const CHAT_ID = 7123456789;
const UPDATE_ID = 816000001;
const PRIVATE_CHAT = 'private';
const START_PARAMETER = 'start';

const GOOGLE = 'google';
const KEY_NAME = 'Nightly import';

const ROW_FIELDS = Object.freeze(['status', 'attempts', 'provider', 'provider_message_id', 'last_error']);
const DELETED_LINE_FIELDS = Object.freeze(['level', 'notificationId', 'subscriptionId', 'provider', 'reason']);
const ALERT_FIELDS = Object.freeze(['message', 'table', 'id', 'type', 'channel', 'provider', 'reason', 'attempts']);

const NOTHING_DONE = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});
const ONE_SENT = Object.freeze({ ...NOTHING_DONE, processedCount: 1 });

const DELETED_MESSAGE = 'A push subscription is deleted: its provider refused it for good';
const REFUSED_MESSAGE = 'The channel refused the app: the notification goes to the next provider or is retried by its backoff, the settings of the channel need a person';
const UNREGISTERED_REASON = 'fcm:unregistered';
const KEY_CHANGED_REASON = 'webpush:key-changed';

const GONE_ANSWER = Object.freeze({ status: 410 });
const UUID_SEPARATOR = '-';
const PATH_SEPARATOR = '/';

const USER_SQL = `
  INSERT INTO users (id, email, email_verified_at, is_push_muted)
  VALUES (:id, :email, IF(:email IS NULL, NULL, CURRENT_TIMESTAMP(3)), :isPushMuted)
`;

// By the clock of the database, as every statement on sessions judges a session.
const SESSION_SQL = `
  INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, revoked_at)
  VALUES (
    :id, :userId, :hash, CURRENT_TIMESTAMP(3) + INTERVAL IF(:isExpired, -1, 1) DAY, IF(:isRevoked, CURRENT_TIMESTAMP(3), NULL)
  )
`;
const REVOKE_SQL = 'UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP(3) WHERE id = :id';
const DEVICES_SQL = 'SELECT id FROM push_subscriptions WHERE user_id = :userId ORDER BY id';
const ROW_SQL = 'SELECT * FROM notifications WHERE id = :id';
const STORED_SQL = 'SELECT status, payload, attempts FROM notifications WHERE id = :id';
const AGE_SQL = 'UPDATE notifications SET created_at = CURRENT_TIMESTAMP(3) - INTERVAL :microseconds MICROSECOND WHERE id = :id';
const DUE_SQL = 'UPDATE notifications SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :microseconds MICROSECOND WHERE id = :id';
const PUSH_ROWS_SQL = 'SELECT type FROM notifications WHERE user_id = :userId AND channel = :channel ORDER BY id';
const CODE_SQL = 'SELECT payload FROM notifications WHERE user_id = :userId AND type = :type ORDER BY id DESC LIMIT 1';

if (!testDb.skip) {
  before(() => up());
  beforeEach(() => testDb.readRows('DELETE FROM notifications'));
}

// A token of its own for each device: the hash of one is kept once in the whole table.
function createToken() {
  return `${uuidv7()}:APA91b-${uuidv7()}`;
}

async function insertPerson({ email = null, isPushMuted = false } = {}) {
  const id = uuidv7();

  await testDb.readRows(USER_SQL, { id, email, isPushMuted });

  return id;
}

async function insertSession(userId, { isRevoked = false, isExpired = false } = {}) {
  const sessionId = uuidv7();

  await testDb.readRows(SESSION_SQL, {
    id: sessionId,
    userId,
    hash: sha256(sessionId),
    isRevoked,
    isExpired,
  });

  return sessionId;
}

// A device registered under a session of its own, which may have ended since.
async function insertDevice(userId, states = {}) {
  const sessionId = await insertSession(userId, states);
  const token = createToken();
  const id = await testDb.run(() => savePushSubscription({
    userId,
    sessionId,
    provider: FCM,
    token,
  }));

  return { id, sessionId, token };
}

// A browser subscribed at the receiver under a session of its own, for the key of the app unless another one is named.
async function insertWebPushDevice(userId, webPush, { publicKey } = {}) {
  const sessionId = await insertSession(userId);
  const { subscriber, subscription } = createWebPushSubscription(webPush, { publicKey });
  const id = await testDb.run(() => savePushSubscription({
    userId,
    sessionId,
    provider: WEBPUSH,
    token: subscription.token,
    keys: pick(subscription, ['p256dh', 'auth']),
    vapidKeyHash: subscription.vapidKeyHash,
  }));

  return { id, endpoint: subscription.token, subscriber };
}

// The context of a worker: FCM at its receiver and, with its env, Web Push to the push services of the tests on this
// machine; the alerts to the receiver of the test, the lines it logs to the sink of the test or nowhere.
function openWorker(t, {
  fcm,
  alerts,
  sink = null,
  env = FCM_TEST_ENV,
}) {
  return testDb.open({
    env: { ...alerts.env.webhook },
    notification: { channelTimeout: SEND_TIMEOUT, push: readPushSection(fcm, { env }) },
    http: WEB_PUSH_HTTP_SECTION,
    worker: WORKER,
    alert: { ...alerts.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl: SHORT_DEDUPE },
    logger: sink
      ? { level: 'info', stream: sink.stream }
      : {},
  }, t);
}

async function openDrain(t, respond, options = {}) {
  const fcm = await createFcmReceiver(t, respond);
  const alerts = await createAlertReceiver(t, accept);

  return {
    fcm,
    alerts,
    worker: openWorker(t, { fcm, alerts, ...options }),
  };
}

async function openPushDrain(t, { respondFcm, respondWebPush, sink } = {}) {
  const fcm = await createFcmReceiver(t, respondFcm);
  const webPush = await createWebPushReceiver(t, respondWebPush);
  const alerts = await createAlertReceiver(t, accept);

  return {
    fcm,
    webPush,
    alerts,
    worker: openWorker(t, {
      fcm,
      alerts,
      sink,
      env: PUSH_ENV,
    }),
  };
}

function notifyIn(pool, userId, { type = LINKED, payload = LINKED_PAYLOAD, channels = [PUSH] } = {}) {
  return pool.run(() => withTransaction(() => notify({
    to: { userId },
    type,
    payload,
    channels,
  })));
}

// The id of the push row of a security notice.
async function notifyPush(pool, userId) {
  const [row] = await notifyIn(pool, userId);

  assert.equal(row?.channel, PUSH);

  return row.id;
}

function drainOnce(worker) {
  return worker.run(() => createNotificationDrain().drain());
}

async function readRow(id) {
  const [row] = await testDb.readRows(ROW_SQL, { id });

  return pick(row, ROW_FIELDS);
}

async function readDeviceIds(userId) {
  return (await testDb.readRows(DEVICES_SQL, { userId })).map((row) => row.id);
}

async function readPushTypes(userId) {
  return (await testDb.readRows(PUSH_ROWS_SQL, { userId, channel: PUSH })).map((row) => row.type);
}

// What FCM got: the message of each send, in the order the sends came.
function readMessages(fcm) {
  return fcm.findSends().map((request) => request.body.message);
}

function readSentTokens(fcm) {
  return readMessages(fcm).map((message) => message.token).toSorted();
}

// The endpoints the push service of the tests took a push at, in the order the pushes came.
function readPushedEndpoints(webPush) {
  return webPush.findPushes().map((request) => `${webPush.url}${request.path}`);
}

// The push as the drain writes it for a user who chose neither a language nor a time zone.
function renderPush(worker) {
  return worker.run(() => renderNotification({
    type: LINKED,
    channel: PUSH,
    payload: LINKED_PAYLOAD,
    locale: LOCALE.EN,
  }));
}

function readAlert(alerts) {
  const [message] = alerts.requests.map((request) => request.body);

  return {
    throttleClass: message.throttleClass,
    error: pick(readBlock(message, 'Error'), ALERT_FIELDS),
  };
}

function rowOf(status, { attempts = 1, lastError = null } = {}) {
  return {
    status,
    attempts,
    provider: null,
    provider_message_id: null,
    last_error: lastError,
  };
}

function startUpdate(token) {
  return {
    update_id: UPDATE_ID,
    message: {
      message_id: 1,
      date: toUnixSeconds(nowUtc()),
      chat: { id: CHAT_ID, type: PRIVATE_CHAT, first_name: 'Anna' },
      from: {
        id: CHAT_ID,
        is_bot: false,
        first_name: 'Anna',
        language_code: LOCALE.EN,
      },
      text: `/${START_PARAMETER} ${token}`,
    },
  };
}

// A chat linked as a user links one: a deep link of the user, Start pressed in the chat.
async function linkChat(pool, userId) {
  const { url } = await pool.run(() => createTelegramLink(userId));

  return pool.run(() => takeTelegramUpdate(startUpdate(new URL(url).searchParams.get(START_PARAMETER))));
}

// A new address, confirmed by the code its message carries, which no worker has sent.
async function changeEmail(pool, userId) {
  const email = `${uuidv7()}@mail.test`;

  await pool.run(() => sendEmailCode({ userId, email }));

  const [{ payload }] = await testDb.readRows(CODE_SQL, { userId, type: NOTIFICATION_TYPE.USER_VERIFY_EMAIL });

  return pool.run(() => confirmEmail({
    userId,
    email,
    code: payload.secret.code,
    request: TEST_REQUEST,
  }));
}

describe('notify: the push channel', { skip: testDb.skip }, () => {
  test('writes a push row of a security notice for a user with a device of a live session alone: none for a user without a device, nor for one whose only device is of a revoked or of an expired session, while each gets the inbox row', async (t) => {
    const pool = testDb.open({ env: FCM_TEST_ENV }, t);
    const users = await mapSeries([1, 2, 3, 4], () => insertPerson());
    const [live, , revoked, expired] = users;

    await insertDevice(live);
    await insertDevice(revoked, { isRevoked: true });
    await insertDevice(expired, { isExpired: true });

    const written = await mapSeries(users, (userId) => notifyIn(pool, userId, { channels: [WEB, PUSH] }));
    const [pushRow] = await testDb.readRows(STORED_SQL, { id: written[0][1].id });

    assert.deepEqual(written.map((rows) => rows.map((row) => row.channel)), [[WEB, PUSH], [WEB], [WEB], [WEB]]);
    assert.deepEqual(pushRow, { status: OUTBOX_STATUS.PENDING, payload: LINKED_PAYLOAD, attempts: 0 });
  });

  test('writes a push row of a security notice for a user whose one device is a browser while Web Push is on, and none while it is off', async (t) => {
    const webPush = await createWebPushReceiver(t);
    const userId = await insertPerson();

    await insertWebPushDevice(userId, webPush);

    const pools = [testDb.open({ env: PUSH_ENV }, t), testDb.open({ env: FCM_TEST_ENV }, t)];
    const written = await mapSeries(pools, (pool) => notifyIn(pool, userId, { channels: [WEB, PUSH] }));

    assert.deepEqual(written.map((rows) => rows.map((row) => row.channel)), [[WEB, PUSH], [WEB]]);
  });

  test('writes the push row of a security notice to a user who has muted push, as no type with a push may be silenced, and none of the welcome, which has no push', async (t) => {
    const pool = testDb.open({ env: FCM_TEST_ENV }, t);
    const userId = await insertPerson({ isPushMuted: true });

    await insertDevice(userId);

    const written = await mapSeries([LINKED, WELCOME], (type) => notifyIn(pool, userId, { type, channels: [WEB, PUSH] }));

    assert.deepEqual(written.map((rows) => rows.map((row) => row.channel)), [[WEB, PUSH], [WEB]]);
  });
});

describe('the drain: a push through FCM', { skip: testDb.skip }, () => {
  test('sends a push row to every device of the user at once, under one access token, each with the push of its template, its type and its id as the tag and none of the IP of the payload, and records the row sent with no provider', async (t) => {
    const { fcm, alerts, worker } = await openDrain(t);
    const userId = await insertPerson();
    const devices = await mapSeries([1, 2], () => insertDevice(userId));
    const id = await notifyPush(worker, userId);

    const result = await drainOnce(worker);
    const { title, body } = renderPush(worker);
    const messages = readMessages(fcm);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.SENT));
    assert.deepEqual(readSentTokens(fcm), devices.map((device) => device.token).toSorted());
    assert.deepEqual(
      messages.map((message) => [message.notification, message.data.type, message.android.notification.tag]),
      devices.map(() => [{ title, body }, LINKED, id]),
    );
    assert.ok(!JSON.stringify(messages).includes(LINKED_PAYLOAD.ip), 'a push holds the IP of the payload');
    assert.equal(fcm.findTokenCalls().length, 1);
    assert.deepEqual(alerts.requests, []);
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
  });

  test('deletes a device FCM no longer knows while the other device takes the push: the row is sent, a line of the log names the subscription and never its token, and nobody is alerted', async (t) => {
    const sink = createLogSink();
    const gone = { token: null };
    const { fcm, alerts, worker } = await openDrain(t, (request) => (request.body?.message?.token === gone.token ? FCM_REFUSALS.UNREGISTERED : null), { sink });
    const userId = await insertPerson();
    const [kept, unknown] = await mapSeries([1, 2], () => insertDevice(userId));

    gone.token = unknown.token;

    const id = await notifyPush(worker, userId);

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.SENT));
    assert.deepEqual(readSentTokens(fcm), [kept.token, unknown.token].toSorted());
    assert.deepEqual(await readDeviceIds(userId), [kept.id]);
    assert.deepEqual(findLogLines(sink, DELETED_MESSAGE).map((line) => pick(line, DELETED_LINE_FIELDS)), [{
      level: LOG_LEVEL.INFO,
      notificationId: id,
      subscriptionId: unknown.id,
      provider: FCM,
      reason: 'unregistered',
    }]);
    assert.ok(!JSON.stringify(sink.lines).includes(unknown.token), 'a line of the log holds the token');
    assert.deepEqual(alerts.requests, []);
  });

  test('cancels a row none of whose devices FCM knows any more as fcm:unregistered, with no alert: each device is deleted, and the row is never tried again', async (t) => {
    const { fcm, alerts, worker } = await openDrain(t, (request) => (request.body?.message === undefined ? null : FCM_REFUSALS.UNREGISTERED));
    const userId = await insertPerson();
    const devices = await mapSeries([1, 2], () => insertDevice(userId));
    const id = await notifyPush(worker, userId);

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.CANCELLED, { lastError: UNREGISTERED_REASON }));
    assert.deepEqual(readSentTokens(fcm), devices.map((device) => device.token).toSorted());
    assert.deepEqual(await readDeviceIds(userId), []);
    assert.deepEqual(alerts.requests, []);
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
  });

  test('tells a refusal of the app by FCM at once and puts the row back by its backoff, the device kept; the next attempt, once FCM takes the message, sends it under the same access token', async (t) => {
    const state = { isRefusing: true };
    const { fcm, alerts, worker } = await openDrain(t, (request) => (state.isRefusing && request.body?.message !== undefined ? FCM_REFUSALS.PERMISSION_DENIED : null));
    const userId = await insertPerson();
    const device = await insertDevice(userId);
    const id = await notifyPush(worker, userId);

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.PENDING, { lastError: 'FanOutError::No device of the push channel took the message: fcm:refused:code-403' }));
    assert.deepEqual(await readDeviceIds(userId), [device.id]);
    assert.deepEqual(readTitles(alerts), ['Notification channel refused the app']);
    assert.deepEqual(readAlert(alerts), {
      throttleClass: 'failure',
      error: {
        message: REFUSED_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: LINKED,
        channel: PUSH,
        provider: FCM,
        reason: 'code-403',
        attempts: 1,
      },
    });
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);

    state.isRefusing = false;
    await testDb.readRows(DUE_SQL, { id, microseconds: convertStringToMicroseconds(PAST_END) });

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.SENT, { attempts: 2 }));
    assert.deepEqual(readSentTokens(fcm), [device.token, device.token]);
    assert.equal(fcm.findTokenCalls().length, 1);
    assert.equal(alerts.requests.length, 1);
  });

  test('cancels a row past the life of a push as expired before any call to FCM', async (t) => {
    const { fcm, alerts, worker } = await openDrain(t);
    const userId = await insertPerson();

    await insertDevice(userId);

    const id = await notifyPush(worker, userId);

    await testDb.readRows(AGE_SQL, {
      id,
      microseconds: convertStringToMicroseconds(worker.config.notification.push.ttl) + convertStringToMicroseconds(PAST_END),
    });

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.CANCELLED, { lastError: NOTIFICATION_CANCEL_REASON.EXPIRED }));
    assert.deepEqual(fcm.requests, []);
    assert.deepEqual(alerts.requests, []);
  });

  test('gives FCM the life a push has left from when its row was written: a row sent late goes with what remains of push.ttl, not with a whole one', async (t) => {
    const { fcm, worker } = await openDrain(t);
    const userId = await insertPerson();
    const secondsLeft = convertStringToSeconds(LIFE_LEFT);

    await insertDevice(userId);

    const id = await notifyPush(worker, userId);

    await testDb.readRows(AGE_SQL, {
      id,
      microseconds: convertStringToMicroseconds(worker.config.notification.push.ttl) - convertStringToMicroseconds(LIFE_LEFT),
    });

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.SENT));

    const [{ android, webpush }] = readMessages(fcm);
    const ttl = Number(webpush.headers.TTL);

    assert.ok(Math.abs(ttl - secondsLeft) <= CLOCK_TOLERANCE_SECONDS, `TTL is ${ttl}, not about ${secondsLeft}`);
    assert.equal(android.ttl, `${ttl}s`);
  });

  test('sends to the devices of the live sessions alone: a device whose session was revoked after the row was written gets nothing, and a row whose every device has since gone with its session is cancelled as no-recipient before any call', async (t) => {
    const { fcm, alerts, worker } = await openDrain(t);
    const [userId, otherId] = await mapSeries([1, 2], () => insertPerson());
    const [revoked, live] = await mapSeries([1, 2], () => insertDevice(userId));
    const lost = await insertDevice(otherId);
    const ids = await mapSeries([userId, otherId], (id) => notifyPush(worker, id));

    await mapSeries([revoked, lost], (device) => testDb.readRows(REVOKE_SQL, { id: device.sessionId }));

    assert.deepEqual(await drainOnce(worker), { ...NOTHING_DONE, processedCount: WORKER.batchSize, isFull: true });
    assert.deepEqual(await mapSeries(ids, (id) => readRow(id)), [
      rowOf(OUTBOX_STATUS.SENT),
      rowOf(OUTBOX_STATUS.CANCELLED, { lastError: NOTIFICATION_CANCEL_REASON.NO_RECIPIENT }),
    ]);
    assert.deepEqual(readSentTokens(fcm), [live.token]);
    assert.deepEqual(await readDeviceIds(userId), [revoked, live].map((device) => device.id).toSorted());
    assert.deepEqual(alerts.requests, []);
  });
});

describe('the drain: a push through Web Push', { skip: testDb.skip }, () => {
  test('sends a push row to the browser and to the phone of the user at once: the browser reads the push of its template, its type, its id as the tag and the Topic and its absolute url, under a VAPID token of the app for its push service, and the row is sent with no provider', async (t) => {
    const {
      fcm,
      webPush,
      alerts,
      worker,
    } = await openPushDrain(t);
    const userId = await insertPerson();
    const phone = await insertDevice(userId);
    const browser = await insertWebPushDevice(userId, webPush);
    const id = await notifyPush(worker, userId);

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.SENT));

    const { title, body, url } = renderPush(worker);
    const [push] = webPush.findPushes();
    const { subject } = worker.config.notification.push.providers[WEBPUSH];

    assert.deepEqual(readSentTokens(fcm), [phone.token]);
    assert.deepEqual(readPushedEndpoints(webPush), [browser.endpoint]);
    assert.deepEqual(readWebPush(push, browser.subscriber).payload, {
      tag: id,
      type: LINKED,
      title,
      body,
      url: worker.run(() => toSiteUrl(url)),
    });
    assert.equal(push.headers.topic, id.replaceAll(UUID_SEPARATOR, ''));
    assert.deepEqual(readVapidAuthorization(push, { audience: webPush.origin, subject }).failed, []);
    assert.deepEqual(alerts.requests, []);
  });

  test('deletes a browser whose push service answers 410 while the phone takes the push: the row is sent, a line of the log names the subscription and never its endpoint, and nobody is alerted', async (t) => {
    const sink = createLogSink();
    const {
      fcm,
      webPush,
      alerts,
      worker,
    } = await openPushDrain(t, { respondWebPush: () => GONE_ANSWER, sink });
    const userId = await insertPerson();
    const phone = await insertDevice(userId);
    const browser = await insertWebPushDevice(userId, webPush);
    const id = await notifyPush(worker, userId);

    assert.deepEqual(await drainOnce(worker), ONE_SENT);
    assert.deepEqual(await readRow(id), rowOf(OUTBOX_STATUS.SENT));
    assert.deepEqual([readSentTokens(fcm), readPushedEndpoints(webPush)], [[phone.token], [browser.endpoint]]);
    assert.deepEqual(await readDeviceIds(userId), [phone.id]);
    assert.deepEqual(findLogLines(sink, DELETED_MESSAGE).map((line) => pick(line, DELETED_LINE_FIELDS)), [{
      level: LOG_LEVEL.INFO,
      notificationId: id,
      subscriptionId: browser.id,
      provider: WEBPUSH,
      reason: 'gone',
    }]);
    assert.ok(!JSON.stringify(sink.lines).includes(browser.endpoint.split(PATH_SEPARATOR).at(-1)), 'a line of the log holds the endpoint');
    assert.deepEqual(alerts.requests, []);
  });

  test('deletes without a call a browser subscribed for a key the app no longer signs with: beside a browser of the current key the row is sent, alone it is cancelled as webpush:key-changed, and nobody is alerted', async (t) => {
    const { webPush, alerts, worker } = await openPushDrain(t);
    const [userId, otherId] = await mapSeries([1, 2], () => insertPerson());
    const formerKey = createWebPushSubscriber().p256dh;
    const current = await insertWebPushDevice(userId, webPush);

    await mapSeries([userId, otherId], (id) => insertWebPushDevice(id, webPush, { publicKey: formerKey }));

    const ids = await mapSeries([userId, otherId], (id) => notifyPush(worker, id));

    assert.deepEqual(await drainOnce(worker), { ...NOTHING_DONE, processedCount: WORKER.batchSize, isFull: true });
    assert.deepEqual(await mapSeries(ids, (id) => readRow(id)), [
      rowOf(OUTBOX_STATUS.SENT),
      rowOf(OUTBOX_STATUS.CANCELLED, { lastError: KEY_CHANGED_REASON }),
    ]);
    assert.deepEqual(readPushedEndpoints(webPush), [current.endpoint]);
    assert.deepEqual(await mapSeries([userId, otherId], (id) => readDeviceIds(id)), [[current.id], []]);
    assert.deepEqual(alerts.requests, []);
  });
});

describe('the security notices of an account', { skip: testDb.skip }, () => {
  test('each writes a push row to a user with a device: a linked identity, a new email confirmed by its code with a confirmed address before it and without one, a chat of Telegram linked and unlinked, and a new API key', async (t) => {
    const pool = testDb.open({ env: { ...SMTP_ENV, ...TELEGRAM_BOT_ENV, ...FCM_TEST_ENV } }, t);
    const userId = await insertPerson({ email: `${uuidv7()}@mail.test` });
    const otherId = await insertPerson();

    await mapSeries([userId, otherId], (id) => insertDevice(id));
    await pool.run(() => linkProvider({
      userId,
      providerId: GOOGLE,
      profile: profileOf(),
      request: TEST_REQUEST,
    }));
    await mapSeries([userId, otherId], (id) => changeEmail(pool, id));
    await linkChat(pool, userId);
    await pool.run(() => removeTelegram({ userId, request: TEST_REQUEST }));
    await grantScopes(pool, userId, [SCOPE.USERS_READ]);
    await pool.run(() => createApiKey({
      userId,
      name: KEY_NAME,
      scopes: [SCOPE.USERS_READ],
      request: TEST_REQUEST,
    }));

    assert.deepEqual(await mapSeries([userId, otherId], (id) => readPushTypes(id)), [
      [
        NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
        NOTIFICATION_TYPE.USER_EMAIL_CHANGED,
        NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
        NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
        NOTIFICATION_TYPE.USER_API_KEY_CREATED,
      ],
      [NOTIFICATION_TYPE.USER_EMAIL_CHANGED],
    ]);
  });
});
