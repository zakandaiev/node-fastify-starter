import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { createNotificationDrain, NOTIFICATION_CANCEL_REASON } from '#core/notification/drain.js';
import { notify } from '#core/notification/index.js';
import { readWebhookUrl } from '#core/notification/providers/webhook.js';
import { renderNotification } from '#core/notification/render.js';
import { applyDeliveryReport } from '#core/notification/report.js';
import { checkStuckOutbox, insertOutboxRow, OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { USER_STATUS } from '#enums/user-status.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
} from '#root/tests/helper/alert.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { assertTypeError } from '#root/tests/helper/error.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { getFreePort } from '#root/tests/helper/process.js';
import {
  answerSmsByDefault,
  createSmsReceiver,
  KYIVSTAR_TEST_ENV,
  readSmsSection,
  SMS_PATH,
  TWILIO_TEST_ENV,
} from '#root/tests/helper/sms.js';
import { createSmtpServer, SMTP_STEP } from '#root/tests/helper/smtp.js';
import {
  BOT_API_METHOD,
  BOT_API_REFUSALS,
  createBotApiReceiver,
  readTelegramSection,
  toBotApiPath,
} from '#root/tests/helper/telegram.js';
import { createCertificate, trustCertificate } from '#root/tests/helper/tls.js';
import {
  addToDate,
  convertStringToMs,
  convertStringToSeconds,
  nowUtc,
  toUtcIso,
} from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { compact, omit, pick } from '#utils/object.js';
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
const {
  WEB,
  EMAIL,
  SMS,
  TELEGRAM,
} = NOTIFICATION_CHANNEL;
const { KYIVSTAR, TWILIO } = NOTIFICATION_PROVIDER;
const BOTH = Object.freeze([WEB, EMAIL]);
const WELCOME = NOTIFICATION_TYPE.USER_WELCOME;
const LINKED = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;
const VERIFY = NOTIFICATION_TYPE.USER_VERIFY_EMAIL;
const VERIFY_PHONE = NOTIFICATION_TYPE.USER_VERIFY_PHONE;
const UNDELIVERABLE = NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE;
const TELEGRAM_UNDELIVERABLE = NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE;
const UNKNOWN_TYPE = 'user.unknown';

// The id of a private chat is the id of its Telegram user, above 32 bits.
const CHAT_ID = 7123456789;
const BLOCKED = 'blocked';

const LOOPBACK = '127.0.0.1';
const FROM = 'noreply@app.test';
const LOGIN = Object.freeze({ user: 'mailer', password: 'mailer-password' });
const CERTIFICATE = createCertificate(LOOPBACK);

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
const FIRST_STEP_MS = convertStringToMs(WORKER.backoff[0]);

// One mark of the dedupe of alerts lasts a millisecond: the tests of the file send the same alerts each. A test of the
// dedupe itself holds a mark for longer than it runs.
const SHORT_DEDUPE = '0.001s';
const LONG_DEDUPE = '1h';

// The server counts the wait for a lock in whole seconds.
const LOCK_WAIT = Object.freeze({ lockWaitTimeout: '1s' });
const HANG_TIMEOUT_MS = 15000;

const KYIV = 'Europe/Kyiv';
const UTC = 'UTC';
const STUCK_HOURS = 1;
const HOUR_MS = convertStringToMs('1h');

const SECRET_PAYLOAD = Object.freeze({ firstName: 'Ada', secret: '493201' });
const PUBLIC_PAYLOAD = Object.freeze({ firstName: 'Ada' });
const LINKED_PAYLOAD = Object.freeze({ providerName: 'Google', ip: '203.0.113.7', linkedAt: '2026-11-28T10:15:00.000Z' });

const CODE = '012345';
const TTL_MINUTES = 10;
const TYPED_ADDRESS = ' Ada.Lovelace@Mail.Test ';
const ADDRESS = 'ada.lovelace@mail.test';
const OTHER_ADDRESSES = Object.freeze(['ada.one@mail.test', 'ada.two@mail.test']);

// Far from the moment on either side: the drain compares expiresAt with the clock of its host.
const LIVE_FOR = '1h';
const EXPIRED_FOR = '-1h';

const REFUSED_RCPT = '550 5.1.1 User unknown';
const INVALID_RECIPIENT = 'invalid-recipient';

// A number of Ukraine, which both providers reach, as typed, as stored and as the gateway of Kyivstar takes it; and one
// of the US, which Twilio alone reaches and the calling codes of the app leave out.
const TYPED_PHONE = '+380 (67) 123-45-67';
const PHONE = '+380671234567';
const GATEWAY_PHONE = '380671234567';
const FOREIGN_PHONE = '+12025550123';
const WIDE_CALLING_CODES = Object.freeze(['380', '1']);
const LIVE_FOR_SECONDS = convertStringToSeconds(LIVE_FOR);

// Far below SEND_TIMEOUT: a provider that does not answer fails its attempt in a moment.
const PROVIDER_DEADLINE = '0.5s';

const KYIVSTAR_MESSAGE_ID = answerSmsByDefault({ path: SMS_PATH.KYIVSTAR_SMS }).body.msgId;
const TWILIO_MESSAGE_ID = answerSmsByDefault({ path: SMS_PATH.TWILIO_MESSAGES }).body.sid;

// A refusal of the app (a sender name the gateway does not take), one of the recipient (a number it cannot read as one),
// a server that takes nothing now, and one that never answers.
const SENDER_REFUSED = Object.freeze({ status: 403, body: { errorCode: 1001003, errorMsg: 'Alpha name is not allowed' } });
const RECIPIENT_REFUSED = Object.freeze({ status: 422, body: { errorCode: 1002001, errorMsg: 'Invalid phone number' } });
const UNAVAILABLE = Object.freeze({ status: 503, body: { message: 'Service Unavailable' } });
const HANGING = Object.freeze({ isHanging: true });
const SENDER_REFUSED_REASON = 'code-1001003';

const REFUSED_MESSAGE = 'The channel refused the app: the notification goes to the next provider or is retried by its backoff, the settings of the channel need a person';
const RECIPIENT_MESSAGE = 'The recipient refused the notification: it is cancelled, the same message would be refused again';
const FAILOVER_MESSAGE = 'A provider failed to send the notification and the next one of its channel sent it';
const NO_ANSWER_MESSAGE = 'The provider gave no answer in time or cut the connection: the notification may have gone, so no other provider sends it now, and it is retried by its backoff';

const MARK_FAILED_MESSAGE = 'The undeliverable mark of a contact could not be written: the next send writes it';
const LOCK_WAIT_TIMEOUT_CODE = 'ER_LOCK_WAIT_TIMEOUT';

const NOTHING_DONE = Object.freeze({
  recoveredCount: 0,
  processedCount: 0,
  releasedCount: 0,
  unrecordedCount: 0,
  isFull: false,
});
const ONE_SENT = Object.freeze({ ...NOTHING_DONE, processedCount: 1 });

const TEXT_PART_HEADER = 'Content-Type: text/plain; charset=utf-8';
const BASE64_HEADER = 'Content-Transfer-Encoding: base64';
const PART_BODY_SEPARATOR = '\r\n\r\n';
const PART_END = '\r\n--';

const ALERT_FIELDS = Object.freeze(['message', 'table', 'id', 'type', 'channel', 'provider', 'reason', 'attempts']);

if (!testDb.skip) {
  before(() => up());
  beforeEach(() => testDb.readRows('DELETE FROM notifications'));
}

// TLS by STARTTLS with a certificate every client of the process trusts until the test ends: the app requires it.
async function openSmtp(t, options = {}) {
  trustCertificate(t, CERTIFICATE.cert);

  return createSmtpServer(t, { certificate: CERTIFICATE, ...options });
}

function toSmtpEnv(server, login) {
  if (!server) {
    return {};
  }

  return compact({
    APP_SMTP_HOST: server.host,
    APP_SMTP_PORT: String(server.port),
    APP_SMTP_FROM: FROM,
    APP_SMTP_USER: login?.user,
    APP_SMTP_PASSWORD: login?.password,
  });
}

// The context of a worker: the pool of the test database, the SMTP server of the test or none, the providers of SMS of
// the receiver of the test (readSmsSection()) or none, the bot of the local Bot API of the test (readTelegramSection())
// or none, the alerts to the receiver of the test, the errors it logs to the sink of the test or nowhere.
function openWorker(t, {
  server = null,
  sms = null,
  telegram = null,
  receiver = null,
  login = null,
  db = {},
  channelTimeout = SEND_TIMEOUT,
  dedupeTtl = SHORT_DEDUPE,
  sink = null,
} = {}) {
  return testDb.open({
    env: { ...toSmtpEnv(server, login), ...receiver?.env.webhook },
    notification: compact({ channelTimeout, sms, telegram }),
    worker: WORKER,
    alert: { ...receiver?.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl },
    db,
    logger: sink
      ? { level: 'error', stream: sink.stream }
      : {},
  }, t);
}

// A phone is stored only once a code confirms it.
async function insertUser({
  locale = null,
  timezone = null,
  email = `${uuidv7()}@mail.test`,
  isConfirmed = true,
  phone = null,
} = {}) {
  const user = { id: uuidv7(), email, phone };

  await testDb.readRows(
    `INSERT INTO users (id, email, email_verified_at, phone, phone_verified_at, locale, timezone)
     VALUES (:id, :email, IF(:isConfirmed, CURRENT_TIMESTAMP(3), NULL), :phone, IF(:phone IS NULL, NULL, CURRENT_TIMESTAMP(3)), :locale, :timezone)`,
    {
      ...user,
      isConfirmed,
      locale,
      timezone,
    },
  );

  return user;
}

function notifyIn(worker, user, {
  type = WELCOME,
  payload = PUBLIC_PAYLOAD,
  dedupKey = null,
  to = {},
} = {}) {
  return worker.run(() => withTransaction(() => notify({
    to: { userId: user.id, ...to },
    type,
    payload,
    channels: BOTH,
    dedupKey,
  })));
}

// The id of the email row the notification has got.
async function notifyUser(worker, user, options = {}) {
  const row = (await notifyIn(worker, user, options)).find((item) => item.channel === EMAIL);

  assert.ok(row, 'an email row');

  return row.id;
}

function codePayload(expiresIn = LIVE_FOR) {
  return {
    secret: { code: CODE },
    ttlMinutes: TTL_MINUTES,
    expiresAt: toUtcIso(addToDate(nowUtc(), expiresIn)),
  };
}

// The email row of a code to the address it confirms, as sendVerificationCode() writes it.
function notifyCode(worker, user, address, payload = codePayload()) {
  return notifyUser(worker, user, { type: VERIFY, payload, to: { email: address } });
}

// The sms row of a code to the number it confirms, as sendVerificationCode() writes it; with "phone: null", to the
// confirmed phone of the user.
async function notifyPhone(worker, user, { phone = TYPED_PHONE, payload = codePayload() } = {}) {
  const written = await worker.run(() => withTransaction(() => notify({
    to: { userId: user.id, phone },
    type: VERIFY_PHONE,
    payload,
    channels: [SMS],
  })));

  assert.deepEqual(written.map((row) => row.channel), [SMS]);

  return written[0].id;
}

// The payload of an sms row before its final status: the number of its own joins the code in its secret.
function withNumber(payload, phone = PHONE) {
  return { ...payload, secret: { ...payload.secret, recipient: phone } };
}

// The users of these tests choose no language: the worker writes in the default one.
function renderSms(worker, payload) {
  return worker.run(() => renderNotification({
    type: VERIFY_PHONE,
    channel: SMS,
    payload,
    locale: LOCALE.EN,
    timeZone: UTC,
  })).text;
}

// The answers of the paths a test names; every other path gets the default answer of the receiver.
function answerPaths(answers) {
  return (request) => answers[request.path] ?? null;
}

function withSettings(section, id, settings) {
  return { ...section, providers: { ...section.providers, [id]: { ...section.providers[id], ...settings } } };
}

function countSends(smsReceiver) {
  return {
    [KYIVSTAR]: smsReceiver.findRequests(SMS_PATH.KYIVSTAR_SMS).length,
    [TWILIO]: smsReceiver.findRequests(SMS_PATH.TWILIO_MESSAGES).length,
  };
}

async function readMark(user) {
  const [row] = await testDb.readRows('SELECT email_undeliverable_at FROM users WHERE id = :id', { id: user.id });

  return row.email_undeliverable_at;
}

async function markUndeliverable(user) {
  await testDb.readRows('UPDATE users SET email_undeliverable_at = CURRENT_TIMESTAMP(3) WHERE id = :id', { id: user.id });

  return readMark(user);
}

// The flags of the channels, as the user sets them after notify() wrote the rows and before their send.
function muteChannels(user, { isEmailMuted = false, isSmsMuted = false } = {}) {
  return testDb.readRows('UPDATE users SET is_email_muted = :isEmailMuted, is_sms_muted = :isSmsMuted WHERE id = :id', {
    id: user.id,
    isEmailMuted,
    isSmsMuted,
  });
}

function drainOnce(worker, drain = createNotificationDrain()) {
  return worker.run(() => drain.drain());
}

// What one drain processes until a claim of it comes back short, as the rounds of a worker take it.
async function drainUntilShort(worker, drain = createNotificationDrain(), total = 0) {
  const { processedCount, isFull } = await drainOnce(worker, drain);

  return isFull
    ? drainUntilShort(worker, drain, total + processedCount)
    : total + processedCount;
}

async function readRow(id) {
  const [row] = await testDb.readRows('SELECT * FROM notifications WHERE id = :id', { id });

  return row;
}

// Due STUCK_HOURS ago: the next claim takes the row out of its backoff, and the check of the outbox finds it stuck.
function dateDueLongAgo(id) {
  return testDb.readRows('UPDATE notifications SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :hours HOUR WHERE id = :id', { id, hours: STUCK_HOURS });
}

// The notices of the inbox a new mark writes.
async function readNotices(user, type = UNDELIVERABLE) {
  const rows = await testDb.readRows('SELECT channel, status, payload FROM notifications WHERE user_id = :userId AND type = :type ORDER BY id', {
    userId: user.id,
    type,
  });

  return rows.map((row) => [row.channel, row.status, row.payload]);
}

// A chat linked by a deep link.
function linkChat(user, chatId) {
  return testDb.readRows('UPDATE users SET telegram_chat_id = :chatId, telegram_linked_at = CURRENT_TIMESTAMP(3) WHERE id = :id', { id: user.id, chatId });
}

async function readChatMark(user) {
  const [row] = await testDb.readRows('SELECT telegram_undeliverable_at FROM users WHERE id = :id', { id: user.id });

  return row.telegram_undeliverable_at;
}

// A security notice to the linked chat alone.
function notifyChat(worker, user) {
  return worker.run(() => withTransaction(() => notify({
    to: { userId: user.id },
    type: LINKED,
    payload: LINKED_PAYLOAD,
    channels: [TELEGRAM],
  })));
}

function readRecipients(server) {
  return server.messages.map((message) => message.to);
}

function readMarkFailures(sink) {
  return findLogLines(sink, MARK_FAILED_MESSAGE).map((line) => [line.userId, line.err?.code]);
}

function readAlert(receiver) {
  const [message] = receiver.requests.map((request) => request.body);

  return {
    throttleClass: message.throttleClass,
    error: pick(readBlock(message, 'Error'), ALERT_FIELDS),
  };
}

// The plain text part as its recipient reads it: nodemailer writes a text in Cyrillic in base64.
function readTextPart(data) {
  const headerAt = data.indexOf(TEXT_PART_HEADER);
  const bodyAt = data.indexOf(PART_BODY_SEPARATOR, headerAt) + PART_BODY_SEPARATOR.length;

  assert.ok(headerAt !== -1 && data.slice(headerAt, bodyAt).includes(BASE64_HEADER), 'a plain text part in base64');

  return Buffer.from(data.slice(bodyAt, data.indexOf(PART_END, bodyAt)), 'base64').toString('utf8');
}

// Due by the backoff of the first attempt, by the clock of the database.
function assertFirstBackoff(row, { atStart, atEnd }) {
  const [fromMs, toMs] = [row.next_attempt_at - atStart, row.next_attempt_at - atEnd];

  assert.ok(fromMs >= FIRST_STEP_MS * (1 - WORKER.backoffSpread) - 1 && toMs <= FIRST_STEP_MS * (1 + WORKER.backoffSpread) + 1, `${fromMs}, ${toMs} ms`);
}

async function drainTimed(worker) {
  const atStart = await worker.run(() => now());
  const result = await drainOnce(worker);
  const atEnd = await worker.run(() => now());

  return { result, atStart, atEnd };
}

describe('createNotificationDrain: a send', { skip: testDb.skip }, () => {
  test('sends the email of a pending row once to the confirmed address, marks the row sent and erases its secret: a channel without providers names none', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const user = await insertUser();
    const id = await notifyUser(worker, user, { payload: SECRET_PAYLOAD });

    const result = await drainOnce(worker);
    const row = await readRow(id);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(server.messages.map(({ from, to }) => ({ from, to })), [{ from: FROM, to: [user.email] }]);
    assert.deepEqual(pick(row, ['status', 'attempts', 'payload', 'claim_token', 'last_error', 'provider', 'provider_message_id']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      payload: PUBLIC_PAYLOAD,
      claim_token: null,
      last_error: null,
      provider: null,
      provider_message_id: null,
    });
    assert.ok(row.sent_at instanceof Date);
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
    assert.equal(server.messages.length, 1);
  });

  test('writes the email in the language and the time zone of the user', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const user = await insertUser({ locale: LOCALE.UK, timezone: KYIV });

    await notifyUser(worker, user, { type: LINKED, payload: LINKED_PAYLOAD });
    await drainOnce(worker);

    const [expected, inUtc, inEnglish] = [[LOCALE.UK, KYIV], [LOCALE.UK, UTC], [LOCALE.EN, KYIV]].map(([locale, timeZone]) => worker.run(() => renderNotification({
      type: LINKED,
      channel: EMAIL,
      payload: LINKED_PAYLOAD,
      locale,
      timeZone,
    })));
    const [{ data }] = server.messages;

    assert.equal(readTextPart(data), expected.text);
    assert.match(expected.text, /Спосіб входу: Google/);
    assert.match(expected.text, /12:15/);
    assert.match(inUtc.text, /10:15/);
    assert.notEqual(expected.text, inEnglish.text);
  });

  test('sends a notification repeated with its dedupKey once', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const user = await insertUser();
    const dedupKey = `welcome:${user.id}`;
    const id = await notifyUser(worker, user, { dedupKey });
    const repeat = await notifyIn(worker, user, { dedupKey });

    await drainOnce(worker);

    assert.deepEqual(repeat, []);
    assert.equal((await readRow(id)).status, OUTBOX_STATUS.SENT);
    assert.deepEqual(readRecipients(server), [[user.email]]);
  });

  test('two drains at once, each until a claim of it comes back short, send every email exactly once', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const users = await Promise.all(Array.from({ length: 5 }, () => insertUser()));
    const ids = await Promise.all(users.map((user) => notifyUser(worker, user)));

    const counts = await Promise.all([drainUntilShort(worker), drainUntilShort(worker)]);
    const rows = await Promise.all(ids.map((id) => readRow(id)));

    assert.equal(counts[0] + counts[1], users.length);
    assert.deepEqual(readRecipients(server).toSorted(), users.map((user) => [user.email]).toSorted());
    rows.forEach((row) => assert.deepEqual([row.status, row.attempts], [OUTBOX_STATUS.SENT, 1]));
  });
});

describe('createNotificationDrain: a send that fails', { skip: testDb.skip }, () => {
  test('a 451 puts the row back by the backoff of its first attempt, with its secret, and alerts nobody', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: '451 4.3.0 Temporary lookup failure' } });
    const worker = openWorker(t, { server, receiver });
    const id = await notifyUser(worker, await insertUser(), { payload: SECRET_PAYLOAD });

    const { result, atStart, atEnd } = await drainTimed(worker);
    const row = await readRow(id);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(row, ['status', 'attempts', 'claim_token', 'payload', 'sent_at']), {
      status: OUTBOX_STATUS.PENDING,
      attempts: 1,
      claim_token: null,
      payload: SECRET_PAYLOAD,
      sent_at: null,
    });
    assert.match(row.last_error, /^Error:EENVELOPE:.*451 4\.3\.0 Temporary lookup failure/);
    assertFirstBackoff(row, { atStart, atEnd });
    assert.deepEqual(server.messages, []);
    assert.deepEqual(receiver.requests, []);
  });

  test('a 550 5.1.1 cancels the row at once, erases its secret and warns that the recipient refused it', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: REFUSED_RCPT } });
    const worker = openWorker(t, { server, receiver });
    const id = await notifyUser(worker, await insertUser(), { payload: SECRET_PAYLOAD });

    await drainOnce(worker);

    const row = await readRow(id);

    assert.deepEqual(pick(row, ['status', 'attempts', 'claim_token', 'payload', 'last_error']), {
      status: OUTBOX_STATUS.CANCELLED,
      attempts: 1,
      claim_token: null,
      payload: PUBLIC_PAYLOAD,
      last_error: INVALID_RECIPIENT,
    });
    assert.deepEqual(server.messages, []);
    assert.deepEqual(readTitles(receiver), ['Notification refused by its recipient']);
    assert.deepEqual(readAlert(receiver), {
      throttleClass: 'warning',
      error: {
        message: RECIPIENT_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: WELCOME,
        channel: EMAIL,
        reason: INVALID_RECIPIENT,
        attempts: 1,
      },
    });
  });

  test('a refused login puts the row back by its backoff and alerts at once that the channel refused the app', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const server = await openSmtp(t, { isAuthOffered: true, replies: { [SMTP_STEP.AUTH]: '535 5.7.8 Error: authentication failed' } });
    const worker = openWorker(t, { server, receiver, login: LOGIN });
    const id = await notifyUser(worker, await insertUser());

    const { atStart, atEnd } = await drainTimed(worker);
    const row = await readRow(id);

    assert.deepEqual([row.status, row.attempts, row.claim_token], [OUTBOX_STATUS.PENDING, 1, null]);
    assertFirstBackoff(row, { atStart, atEnd });
    assert.deepEqual(server.logins.map((login) => login.user), [LOGIN.user]);
    assert.deepEqual(readTitles(receiver), ['Notification channel refused the app']);
    assert.deepEqual(readAlert(receiver), {
      throttleClass: 'failure',
      error: {
        message: REFUSED_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: WELCOME,
        channel: EMAIL,
        reason: 'auth',
        attempts: 1,
      },
    });
  });

  test('fails rows at their last attempt with one alert: the replies of the server differ by the address and the session, the cause does not', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: (argument) => `451 4.2.2 ${argument} is over its quota, session ${uuidv7()}` } });
    const worker = openWorker(t, { server, receiver, dedupeTtl: LONG_DEDUPE });
    const ids = [await notifyUser(worker, await insertUser()), await notifyUser(worker, await insertUser())];

    await testDb.readRows('UPDATE notifications SET attempts = :attempts WHERE id IN (:ids)', { ids, attempts: WORKER.maxAttempts - 1 });
    await drainOnce(worker);

    const rows = await Promise.all(ids.map((id) => readRow(id)));

    assert.deepEqual(rows.map((row) => [row.status, row.attempts]), ids.map(() => [OUTBOX_STATUS.FAILED, WORKER.maxAttempts]));
    assert.notEqual(rows[0].last_error, rows[1].last_error);
    assert.deepEqual(readTitles(receiver), ['Notification failed']);
  });

  test('a certificate the app does not trust puts the row back and alerts at once that the channel refused the app', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const server = await createSmtpServer(t, { certificate: CERTIFICATE });
    const worker = openWorker(t, { server, receiver });
    const id = await notifyUser(worker, await insertUser());

    await drainOnce(worker);

    assert.deepEqual(pick(await readRow(id), ['status', 'attempts']), { status: OUTBOX_STATUS.PENDING, attempts: 1 });
    assert.deepEqual(server.messages, []);
    assert.deepEqual(readTitles(receiver), ['Notification channel refused the app']);
    assert.equal(readAlert(receiver).error.reason, 'tls');
  });
});

describe('createNotificationDrain: what it does not send', { skip: testDb.skip }, () => {
  test('cancels the rows of a user blocked since and of an address no longer confirmed, and sends nothing', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const [blocked, unconfirmed] = await Promise.all([insertUser(), insertUser()]);
    const [blockedId, unconfirmedId] = await Promise.all([notifyUser(worker, blocked), notifyUser(worker, unconfirmed)]);

    await testDb.readRows('UPDATE users SET status = :status WHERE id = :id', { status: USER_STATUS.BLOCKED, id: blocked.id });
    await testDb.readRows('UPDATE users SET email_verified_at = NULL WHERE id = :id', { id: unconfirmed.id });
    await drainOnce(worker);

    const rows = await Promise.all([blockedId, unconfirmedId].map((id) => readRow(id)));

    assert.deepEqual(rows.map((row) => [row.status, row.last_error, row.attempts]), [
      [OUTBOX_STATUS.CANCELLED, NOTIFICATION_CANCEL_REASON.USER_BLOCKED, 1],
      [OUTBOX_STATUS.CANCELLED, NOTIFICATION_CANCEL_REASON.NO_RECIPIENT, 1],
    ]);
    assert.deepEqual(server.messages, []);
  });

  test('never claims a row of a type no template knows, a type notify() refuses', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const user = await insertUser();
    const id = await worker.run(() => withTransaction(() => insertOutboxRow(NOTIFICATIONS, {
      userId: user.id,
      type: UNKNOWN_TYPE,
      channel: EMAIL,
      payload: {},
    })));

    const result = await drainOnce(worker);

    assert.deepEqual(result, NOTHING_DONE);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts', 'claim_token']), { status: OUTBOX_STATUS.PENDING, attempts: 0, claim_token: null });
    assert.deepEqual(server.messages, []);
    await assert.rejects(worker.run(() => withTransaction(() => notify({ to: { userId: user.id }, type: UNKNOWN_TYPE, channels: BOTH }))), (error) => assertTypeError(error, /requires type/));
  });

  test('claims no email row without the settings of SMTP, and the row it leaves is reported stuck by its age', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const server = await openSmtp(t);
    const id = await notifyUser(openWorker(t, { server }), await insertUser());
    const offline = openWorker(t, { receiver });

    await dateDueLongAgo(id);

    const result = await drainOnce(offline);
    const finding = await offline.run(() => checkStuckOutbox(NOTIFICATIONS));

    assert.deepEqual(result, NOTHING_DONE);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts']), { status: OUTBOX_STATUS.PENDING, attempts: 0 });
    assert.deepEqual(pick(finding, ['status', 'type', 'channel']), { status: OUTBOX_STATUS.PENDING, type: WELCOME, channel: EMAIL });
    assert.ok(finding.waitedMs >= STUCK_HOURS * HOUR_MS, `${finding.waitedMs} ms`);
    assert.deepEqual(readTitles(receiver), ['Notification outbox is stuck']);
    assert.deepEqual(server.messages, []);
  });

  test('cancels a row past the expiresAt of its payload, whatever its type, as expired: it erases the secret and opens no session', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const code = codePayload(EXPIRED_FOR);
    const welcome = { ...SECRET_PAYLOAD, expiresAt: code.expiresAt };
    const ids = [await notifyCode(worker, await insertUser(), ADDRESS, code), await notifyUser(worker, await insertUser(), { payload: welcome })];

    const count = await drainUntilShort(worker);
    const rows = await Promise.all(ids.map((id) => readRow(id)));
    const expired = {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: NOTIFICATION_CANCEL_REASON.EXPIRED,
      attempts: 1,
      sent_at: null,
    };

    assert.equal(count, ids.length);
    assert.deepEqual(rows.map((row) => pick(row, [...Object.keys(expired), 'payload'])), [
      { ...expired, payload: omit(code, ['secret']) },
      { ...expired, payload: omit(welcome, ['secret']) },
    ]);
    assert.deepEqual(server.commands, []);
  });
});

describe('createNotificationDrain: a muted channel', { skip: testDb.skip }, () => {
  test('cancels the row of a type the user may silence whose channel they muted after notify() wrote it, as muted, before the mail server is asked, and erases its secret', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const user = await insertUser();
    const id = await notifyUser(worker, user, { payload: SECRET_PAYLOAD });

    await muteChannels(user, { isEmailMuted: true });

    const first = await drainOnce(worker);
    const second = await drainOnce(worker);

    assert.deepEqual([first, second], [ONE_SENT, NOTHING_DONE]);
    assert.deepEqual(pick(await readRow(id), ['status', 'last_error', 'attempts', 'payload', 'sent_at']), {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: NOTIFICATION_CANCEL_REASON.MUTED,
      attempts: 1,
      payload: PUBLIC_PAYLOAD,
      sent_at: null,
    });
    assert.deepEqual(server.commands, []);
  });

  test('sends the rows of a type the user may not silence to the channels they have muted: a security notice by email and a code by SMS', async (t) => {
    const server = await openSmtp(t);
    const smsReceiver = await createSmsReceiver(t);
    const worker = openWorker(t, { server, sms: readSmsSection(smsReceiver) });
    const user = await insertUser();
    const ids = [await notifyUser(worker, user, { type: LINKED, payload: LINKED_PAYLOAD }), await notifyPhone(worker, user)];

    await muteChannels(user, { isEmailMuted: true, isSmsMuted: true });

    const count = await drainUntilShort(worker);
    const rows = await Promise.all(ids.map((id) => readRow(id)));

    assert.equal(count, ids.length);
    assert.deepEqual(rows.map((row) => [row.status, row.last_error]), ids.map(() => [OUTBOX_STATUS.SENT, null]));
    assert.deepEqual(readRecipients(server), [[user.email]]);
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 0 });
  });

  test('takes the flag of the channel of the row alone: the email of a type the user may silence goes while they have muted SMS', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const user = await insertUser();
    const id = await notifyUser(worker, user);

    await muteChannels(user, { isSmsMuted: true });
    await drainOnce(worker);

    assert.deepEqual(pick(await readRow(id), ['status', 'last_error']), { status: OUTBOX_STATUS.SENT, last_error: null });
    assert.deepEqual(readRecipients(server), [[user.email]]);
  });
});

describe('createNotificationDrain: an address of the row\'s own', { skip: testDb.skip }, () => {
  test('sends the row there, not to the confirmed address of its user, and erases the address with the secret', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    // In Ukrainian: readTextPart() reads the text part in the base64 nodemailer writes it in for Cyrillic.
    const user = await insertUser({ locale: LOCALE.UK });
    const payload = codePayload();
    const id = await notifyCode(worker, user, TYPED_ADDRESS, payload);

    const result = await drainOnce(worker);
    const row = await readRow(id);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(readRecipients(server), [[ADDRESS]]);
    assert.ok(readTextPart(server.messages[0].data).includes(CODE), 'the code in the email');
    assert.deepEqual(pick(row, ['status', 'attempts', 'payload', 'last_error']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      payload: omit(payload, ['secret']),
      last_error: null,
    });
  });

  test('sends the row to a user whose address is not confirmed, or who has none', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const users = await Promise.all([insertUser({ isConfirmed: false }), insertUser({ email: null, isConfirmed: false })]);
    const ids = await Promise.all(users.map((user, index) => notifyCode(worker, user, OTHER_ADDRESSES[index])));

    const count = await drainUntilShort(worker);
    const rows = await Promise.all(ids.map((id) => readRow(id)));

    assert.equal(count, users.length);
    assert.deepEqual(readRecipients(server).toSorted(), OTHER_ADDRESSES.map((address) => [address]).toSorted());
    assert.deepEqual(rows.map((row) => row.status), ids.map(() => OUTBOX_STATUS.SENT));
  });
});

describe('createNotificationDrain: an sms through its providers', { skip: testDb.skip }, () => {
  test('sends the code once through the first provider of the failover, to the number of the row in the form of that provider, and writes that provider and the id it gave the message with the row sent, its code and number erased', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t);
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver) });
    const payload = codePayload();
    const id = await notifyPhone(worker, await insertUser(), { payload });

    const result = await drainOnce(worker);
    const row = await readRow(id);
    const [{ body }] = smsReceiver.findRequests(SMS_PATH.KYIVSTAR_SMS);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(row, ['status', 'attempts', 'provider', 'provider_message_id', 'payload', 'claim_token', 'last_error', 'delivered_at', 'undelivered_at']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      provider: KYIVSTAR,
      provider_message_id: KYIVSTAR_MESSAGE_ID,
      payload: omit(payload, ['secret']),
      claim_token: null,
      last_error: null,
      delivered_at: null,
      undelivered_at: null,
    });
    assert.ok(row.sent_at instanceof Date);
    assert.deepEqual(pick(body, ['to', 'text']), { to: GATEWAY_PHONE, text: renderSms(worker, payload) });
    assert.ok(body.messageTtlSec > 0 && body.messageTtlSec <= LIVE_FOR_SECONDS, `${body.messageTtlSec} s`);
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 0 });
    assert.deepEqual(receiver.requests, []);
  });

  test('sends a row that names no number of its own to the confirmed phone of its user, through Twilio for a number only it reaches, with the id of the row in the address of its reports', async (t) => {
    const smsReceiver = await createSmsReceiver(t);
    const worker = openWorker(t, { sms: readSmsSection(smsReceiver, { callingCodes: WIDE_CALLING_CODES }) });
    const payload = codePayload();
    const id = await notifyPhone(worker, await insertUser({ phone: FOREIGN_PHONE }), { phone: null, payload });

    await drainOnce(worker);

    const [{ body }] = smsReceiver.findRequests(SMS_PATH.TWILIO_MESSAGES);

    assert.deepEqual(pick(await readRow(id), ['status', 'provider', 'provider_message_id', 'payload']), {
      status: OUTBOX_STATUS.SENT,
      provider: TWILIO,
      provider_message_id: TWILIO_MESSAGE_ID,
      payload: omit(payload, ['secret']),
    });
    assert.deepEqual(pick(body, ['To', 'From', 'Body', 'StatusCallback']), {
      To: FOREIGN_PHONE,
      From: TWILIO_TEST_ENV.APP_SMS_TWILIO_FROM,
      Body: renderSms(worker, payload),
      StatusCallback: `${readWebhookUrl(worker.config, TWILIO)}?id=${id}`,
    });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 0, [TWILIO]: 1 });
    assert.deepEqual(smsReceiver.findRequests(SMS_PATH.KYIVSTAR_TOKEN), []);
  });

  test('a refusal of the app by a provider is told at once, and the next provider of the failover sends the message: the row is sent by it', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: SENDER_REFUSED }));
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver) });
    const id = await notifyPhone(worker, await insertUser());

    const result = await drainOnce(worker);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts', 'provider', 'provider_message_id']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      provider: TWILIO,
      provider_message_id: TWILIO_MESSAGE_ID,
    });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 1 });
    assert.deepEqual(readTitles(receiver), ['Notification channel refused the app']);
    assert.deepEqual(readAlert(receiver), {
      throttleClass: 'failure',
      error: {
        message: REFUSED_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: VERIFY_PHONE,
        channel: SMS,
        provider: KYIVSTAR,
        reason: SENDER_REFUSED_REASON,
        attempts: 1,
      },
    });
  });

  test('a provider that answers with a failure of its own has not taken the message: the next provider sends it, with a warning of the failover', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: UNAVAILABLE }));
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver) });
    const id = await notifyPhone(worker, await insertUser());

    await drainOnce(worker);

    assert.deepEqual(pick(await readRow(id), ['status', 'provider', 'provider_message_id']), { status: OUTBOX_STATUS.SENT, provider: TWILIO, provider_message_id: TWILIO_MESSAGE_ID });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 1 });
    assert.deepEqual(readTitles(receiver), ['Notification provider failed over']);
    assert.deepEqual(readAlert(receiver), {
      throttleClass: 'warning',
      error: {
        message: FAILOVER_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: VERIFY_PHONE,
        channel: SMS,
        provider: KYIVSTAR,
        reason: 'unavailable',
        attempts: 1,
      },
    });
  });

  test('a provider that cannot be reached has surely not taken the message: the next provider sends it, with a warning of the failover', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t);
    const closed = `http://127.0.0.1:${await getFreePort()}`;
    const sms = withSettings(readSmsSection(smsReceiver), KYIVSTAR, { tokenUrl: `${closed}${SMS_PATH.KYIVSTAR_TOKEN}` });
    const worker = openWorker(t, { receiver, sms });
    const id = await notifyPhone(worker, await insertUser());

    await drainOnce(worker);

    assert.deepEqual(pick(await readRow(id), ['status', 'provider']), { status: OUTBOX_STATUS.SENT, provider: TWILIO });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 0, [TWILIO]: 1 });
    assert.deepEqual(readTitles(receiver), ['Notification provider failed over']);
    assert.deepEqual(pick(readAlert(receiver).error, ['provider', 'reason']), { provider: KYIVSTAR, reason: 'unreached' });
  });

  test('a refusal of the recipient cancels the row at once with its reason, asks no other provider, erases its code and number, warns, and is never tried again', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: RECIPIENT_REFUSED }));
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver) });
    const payload = codePayload();
    const id = await notifyPhone(worker, await insertUser(), { payload });

    const first = await drainOnce(worker);
    const second = await drainOnce(worker);

    assert.deepEqual([first, second], [ONE_SENT, NOTHING_DONE]);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts', 'last_error', 'payload', 'provider', 'sent_at']), {
      status: OUTBOX_STATUS.CANCELLED,
      attempts: 1,
      last_error: INVALID_RECIPIENT,
      payload: omit(payload, ['secret']),
      provider: null,
      sent_at: null,
    });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 0 });
    assert.deepEqual(readTitles(receiver), ['Notification refused by its recipient']);
    assert.deepEqual(readAlert(receiver), {
      throttleClass: 'warning',
      error: {
        message: RECIPIENT_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: VERIFY_PHONE,
        channel: SMS,
        provider: KYIVSTAR,
        reason: INVALID_RECIPIENT,
        attempts: 1,
      },
    });
  });

  test('a provider that does not answer within channelTimeout may have taken the message: no other provider is asked in that attempt, the row goes back by its backoff with its code and number, and a warning that never names the number tells the provider gave no answer', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: HANGING }));
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver), channelTimeout: PROVIDER_DEADLINE });
    const payload = codePayload();
    const id = await notifyPhone(worker, await insertUser(), { payload });

    const { result, atStart, atEnd } = await drainTimed(worker);
    const row = await readRow(id);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(row, ['status', 'attempts', 'claim_token', 'payload', 'provider', 'sent_at', 'last_error']), {
      status: OUTBOX_STATUS.PENDING,
      attempts: 1,
      claim_token: null,
      payload: withNumber(payload),
      provider: null,
      sent_at: null,
      last_error: `ProviderChainError::No provider of the sms channel sent the message: ${KYIVSTAR}:unknown:timeout`,
    });
    assertFirstBackoff(row, { atStart, atEnd });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 0 });
    assert.deepEqual(readTitles(receiver), ['Notification provider gave no answer']);
    assert.deepEqual(readAlert(receiver), {
      throttleClass: 'warning',
      error: {
        message: NO_ANSWER_MESSAGE,
        table: NOTIFICATIONS.table,
        id,
        type: VERIFY_PHONE,
        channel: SMS,
        provider: KYIVSTAR,
        reason: 'timeout',
        attempts: 1,
      },
    });
    assert.doesNotMatch(JSON.stringify(receiver.requests), new RegExp(GATEWAY_PHONE));
  });

  test('a row whose delivered_at a report of the provider set after an attempt with no answer is recorded sent at its retry, with no provider asked again: the moment of the report, the provider and the id of the message it wrote are kept, and the code and number erased', async (t) => {
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.TWILIO_MESSAGES]: HANGING }));
    const worker = openWorker(t, { sms: readSmsSection(smsReceiver, { env: TWILIO_TEST_ENV }), channelTimeout: PROVIDER_DEADLINE });
    const payload = codePayload();
    const id = await notifyPhone(worker, await insertUser(), { payload });

    const first = await drainOnce(worker);
    const isApplied = await worker.run(() => applyDeliveryReport({
      provider: TWILIO,
      channel: SMS,
      notificationId: id,
      providerMessageId: TWILIO_MESSAGE_ID,
      isDelivered: true,
      reason: null,
      isAppFailure: false,
    }));
    const reported = await readRow(id);

    await dateDueLongAgo(id);

    const second = await drainOnce(worker);
    const row = await readRow(id);

    assert.deepEqual([first, isApplied, second], [ONE_SENT, true, ONE_SENT]);
    assert.deepEqual(pick(reported, ['status', 'attempts', 'payload', 'provider', 'provider_message_id', 'sent_at']), {
      status: OUTBOX_STATUS.PENDING,
      attempts: 1,
      payload: withNumber(payload),
      provider: TWILIO,
      provider_message_id: TWILIO_MESSAGE_ID,
      sent_at: null,
    });
    assert.ok(reported.delivered_at instanceof Date, `${reported.delivered_at}`);
    assert.deepEqual(pick(row, ['status', 'attempts', 'payload', 'provider', 'provider_message_id', 'delivered_at', 'undelivered_at', 'claim_token', 'last_error']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 2,
      payload: omit(payload, ['secret']),
      provider: TWILIO,
      provider_message_id: TWILIO_MESSAGE_ID,
      delivered_at: reported.delivered_at,
      undelivered_at: null,
      claim_token: null,
      last_error: null,
    });
    assert.ok(row.sent_at instanceof Date, `${row.sent_at}`);
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 0, [TWILIO]: 1 });
  });

  test('a provider that gives the message an id longer than its column has the row recorded sent by it without the id: the message is never sent again', async (t) => {
    const sid = `SM${'f'.repeat(OUTBOX_PROVIDER_MESSAGE_ID_MAX_LENGTH)}`;
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.TWILIO_MESSAGES]: { status: 201, body: { sid, status: 'queued' } } }));
    const worker = openWorker(t, { sms: readSmsSection(smsReceiver, { env: TWILIO_TEST_ENV }) });
    const id = await notifyPhone(worker, await insertUser());

    const first = await drainOnce(worker);

    await dateDueLongAgo(id);

    const second = await drainOnce(worker);

    assert.deepEqual([first, second], [ONE_SENT, NOTHING_DONE]);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts', 'provider', 'provider_message_id']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      provider: TWILIO,
      provider_message_id: null,
    });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 0, [TWILIO]: 1 });
  });

  test('when no provider sends the message, the row goes back by its backoff with its code and number: a refusal of the app is told for its provider, a failure of a provider for a time is not', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: SENDER_REFUSED, [SMS_PATH.TWILIO_MESSAGES]: UNAVAILABLE }));
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver) });
    const payload = codePayload();
    const id = await notifyPhone(worker, await insertUser(), { payload });

    const { atStart, atEnd } = await drainTimed(worker);
    const row = await readRow(id);

    assert.deepEqual(pick(row, ['status', 'attempts', 'payload', 'provider', 'last_error']), {
      status: OUTBOX_STATUS.PENDING,
      attempts: 1,
      payload: withNumber(payload),
      provider: null,
      last_error: `ProviderChainError::No provider of the sms channel sent the message: ${KYIVSTAR}:refused:${SENDER_REFUSED_REASON}, ${TWILIO}:temporary:unavailable`,
    });
    assertFirstBackoff(row, { atStart, atEnd });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 1 });
    assert.deepEqual(readTitles(receiver), ['Notification channel refused the app']);
    assert.deepEqual(pick(readAlert(receiver).error, ['provider', 'reason']), { provider: KYIVSTAR, reason: SENDER_REFUSED_REASON });
  });

  test('a row no provider sends at its last attempt fails with one alert, which names what each provider made of it and never the number', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const smsReceiver = await createSmsReceiver(t, answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: UNAVAILABLE, [SMS_PATH.TWILIO_MESSAGES]: UNAVAILABLE }));
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver) });
    const payload = codePayload();
    const id = await notifyPhone(worker, await insertUser(), { payload });

    await testDb.readRows('UPDATE notifications SET attempts = :attempts WHERE id = :id', { id, attempts: WORKER.maxAttempts - 1 });
    await drainOnce(worker);

    const [message] = receiver.requests.map((request) => request.body);

    assert.deepEqual(pick(await readRow(id), ['status', 'attempts', 'payload', 'provider']), {
      status: OUTBOX_STATUS.FAILED,
      attempts: WORKER.maxAttempts,
      payload: omit(payload, ['secret']),
      provider: null,
    });
    assert.deepEqual(readTitles(receiver), ['Notification failed']);
    assert.equal(readBlock(message, 'Error').cause.message, `No provider of the sms channel sent the message: ${KYIVSTAR}:temporary:unavailable, ${TWILIO}:temporary:unavailable`);
    assert.doesNotMatch(JSON.stringify(receiver.requests), new RegExp(GATEWAY_PHONE));
  });
});

describe('createNotificationDrain: an sms it does not send', { skip: testDb.skip }, () => {
  test('cancels as no-recipient, before any provider is asked, a row whose number the calling codes of the app no longer take, one no provider that is on reaches, and one of a phone no longer confirmed', async (t) => {
    const smsReceiver = await createSmsReceiver(t);
    const wide = openWorker(t, { sms: readSmsSection(smsReceiver, { callingCodes: WIDE_CALLING_CODES }) });
    const narrow = openWorker(t, { sms: readSmsSection(smsReceiver) });
    const kyivstarOnly = openWorker(t, { sms: readSmsSection(smsReceiver, { env: KYIVSTAR_TEST_ENV, callingCodes: WIDE_CALLING_CODES }) });
    const holder = await insertUser({ phone: PHONE });

    const outsideCodes = await notifyPhone(wide, await insertUser(), { phone: FOREIGN_PHONE });

    await drainOnce(narrow);

    const unreached = await notifyPhone(wide, await insertUser(), { phone: FOREIGN_PHONE });

    await drainOnce(kyivstarOnly);

    const unconfirmed = await notifyPhone(narrow, holder, { phone: null });

    await testDb.readRows('UPDATE users SET phone_verified_at = NULL WHERE id = :id', { id: holder.id });
    await drainOnce(narrow);

    const rows = await Promise.all([outsideCodes, unreached, unconfirmed].map((id) => readRow(id)));

    assert.deepEqual(rows.map((row) => [row.status, row.last_error, row.attempts, row.payload.secret]), [
      [OUTBOX_STATUS.CANCELLED, NOTIFICATION_CANCEL_REASON.NO_RECIPIENT, 1, undefined],
      [OUTBOX_STATUS.CANCELLED, NOTIFICATION_CANCEL_REASON.NO_RECIPIENT, 1, undefined],
      [OUTBOX_STATUS.CANCELLED, NOTIFICATION_CANCEL_REASON.NO_RECIPIENT, 1, undefined],
    ]);
    assert.deepEqual(smsReceiver.requests, []);
  });

  test('cancels a row past the expiresAt of its payload as expired, before any provider is asked, its code and number erased', async (t) => {
    const smsReceiver = await createSmsReceiver(t);
    const worker = openWorker(t, { sms: readSmsSection(smsReceiver) });
    const payload = codePayload(EXPIRED_FOR);
    const id = await notifyPhone(worker, await insertUser(), { payload });

    await drainOnce(worker);

    assert.deepEqual(pick(await readRow(id), ['status', 'last_error', 'attempts', 'payload', 'provider', 'sent_at']), {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: NOTIFICATION_CANCEL_REASON.EXPIRED,
      attempts: 1,
      payload: omit(payload, ['secret']),
      provider: null,
      sent_at: null,
    });
    assert.deepEqual(smsReceiver.requests, []);
  });

  test('claims no sms row while no provider is on: the row waits for a worker that has one', async (t) => {
    const smsReceiver = await createSmsReceiver(t);
    const id = await notifyPhone(openWorker(t, { sms: readSmsSection(smsReceiver) }), await insertUser());

    const result = await drainOnce(openWorker(t));

    assert.deepEqual(result, NOTHING_DONE);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts', 'claim_token']), { status: OUTBOX_STATUS.PENDING, attempts: 0, claim_token: null });
    assert.deepEqual(smsReceiver.requests, []);
  });
});

// The reply to the data is held until the row is locked: the send has reached the server, and the update that records
// it waits for the lock until the database gives up.
async function holdRowDuringReply(session, keeper, id) {
  session.socket.cork();

  try {
    await keeper.holdRow(NOTIFICATIONS.table, id);

    return null;
  } catch (error) {
    return error;
  } finally {
    session.socket.uncork();
  }
}

// The answer of a provider waits until the row is locked, as the reply of the mail server above: the error of the lock,
// or null once it holds.
async function holdRowBeforeAnswer(keeper, id) {
  try {
    await keeper.holdRow(NOTIFICATIONS.table, id);

    return null;
  } catch (error) {
    return error;
  }
}

describe('createNotificationDrain: a send it cannot record', { skip: testDb.skip }, () => {
  test('sends no second email: the row stays claimed with an alert, and the next drain records it', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const receiver = await createAlertReceiver(t, accept);
    const hold = { id: null, outcome: null };
    const server = await openSmtp(t, {
      replies: {
        [SMTP_STEP.MESSAGE]: (argument, session) => {
          hold.outcome = holdRowDuringReply(session, keeper, hold.id);

          return null;
        },
      },
    });
    const worker = openWorker(t, { server, receiver, db: LOCK_WAIT });
    const drain = createNotificationDrain();

    hold.id = await notifyUser(worker, await insertUser(), { payload: SECRET_PAYLOAD });

    const first = await drainOnce(worker, drain);
    const held = await readRow(hold.id);

    assert.equal(await hold.outcome, null);
    await keeper.release();

    const second = await drainOnce(worker, drain);
    const recorded = await readRow(hold.id);

    assert.deepEqual(first, { ...ONE_SENT, unrecordedCount: 1 });
    assert.deepEqual([held.status, held.attempts, held.sent_at, held.payload], [OUTBOX_STATUS.PROCESSING, 1, null, SECRET_PAYLOAD]);
    assert.match(held.claim_token, /^[0-9a-f-]{36}$/);
    assert.deepEqual(second, NOTHING_DONE);
    assert.deepEqual(pick(recorded, ['status', 'payload', 'claim_token']), { status: OUTBOX_STATUS.SENT, payload: PUBLIC_PAYLOAD, claim_token: null });
    assert.equal(server.messages.length, 1);
    assert.deepEqual(readTitles(receiver), ['Notification was done but not recorded']);
  });

  test('sends no second sms: the row stays claimed with an alert, and the next drain records it sent with the provider that took it and the id it gave the message', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const receiver = await createAlertReceiver(t, accept);
    const hold = { id: null, outcome: undefined };
    const smsReceiver = await createSmsReceiver(t, async (request) => {
      if (request.path === SMS_PATH.KYIVSTAR_SMS) {
        hold.outcome = await holdRowBeforeAnswer(keeper, hold.id);
      }

      return null;
    });
    const worker = openWorker(t, { receiver, sms: readSmsSection(smsReceiver), db: LOCK_WAIT });
    const drain = createNotificationDrain();
    const payload = codePayload();

    hold.id = await notifyPhone(worker, await insertUser(), { payload });

    const first = await drainOnce(worker, drain);
    const held = await readRow(hold.id);

    await keeper.release();

    const second = await drainOnce(worker, drain);
    const recorded = await readRow(hold.id);

    assert.equal(hold.outcome, null);
    assert.deepEqual(first, { ...ONE_SENT, unrecordedCount: 1 });
    assert.deepEqual(pick(held, ['status', 'attempts', 'sent_at', 'payload', 'provider']), {
      status: OUTBOX_STATUS.PROCESSING,
      attempts: 1,
      sent_at: null,
      payload: withNumber(payload),
      provider: null,
    });
    assert.deepEqual(second, NOTHING_DONE);
    assert.deepEqual(pick(recorded, ['status', 'provider', 'provider_message_id', 'payload', 'claim_token']), {
      status: OUTBOX_STATUS.SENT,
      provider: KYIVSTAR,
      provider_message_id: KYIVSTAR_MESSAGE_ID,
      payload: omit(payload, ['secret']),
      claim_token: null,
    });
    assert.deepEqual(countSends(smsReceiver), { [KYIVSTAR]: 1, [TWILIO]: 0 });
    assert.deepEqual(readTitles(receiver), ['Notification was done but not recorded']);
  });
});

describe('createNotificationDrain: the undeliverable mark', { skip: testDb.skip }, () => {
  test('a 550 5.1.1 of the confirmed address marks it with a notice in the inbox, the marked address still gets the next email, and its delivery clears the mark', async (t) => {
    const rcpt = { reply: REFUSED_RCPT };
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: () => rcpt.reply } });
    const worker = openWorker(t, { server });
    const user = await insertUser();
    const refusedId = await notifyUser(worker, user);

    await drainOnce(worker);

    const marked = await readMark(user);

    rcpt.reply = null;

    const deliveredId = await notifyUser(worker, user);

    await drainOnce(worker);

    assert.deepEqual(pick(await readRow(refusedId), ['status', 'last_error']), { status: OUTBOX_STATUS.CANCELLED, last_error: INVALID_RECIPIENT });
    assert.ok(marked instanceof Date, `${marked}`);
    assert.equal((await readRow(deliveredId)).status, OUTBOX_STATUS.SENT);
    assert.deepEqual(readRecipients(server), [[user.email]]);
    assert.equal(await readMark(user), null);
    assert.deepEqual(await readNotices(user), [[WEB, OUTBOX_STATUS.SENT, { email: user.email }]]);
  });

  test('writes the notice of a new mark once: a refusal of an address marked already writes none', async (t) => {
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: REFUSED_RCPT } });
    const worker = openWorker(t, { server });
    const user = await insertUser();

    await notifyUser(worker, user);
    await drainOnce(worker);
    await notifyUser(worker, user);
    await drainOnce(worker);

    assert.deepEqual(await readNotices(user), [[WEB, OUTBOX_STATUS.SENT, { email: user.email }]]);
  });

  test('a 550 5.1.1 of an address of the row\'s own marks the stored address of its user only when it is that address', async (t) => {
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: REFUSED_RCPT } });
    const worker = openWorker(t, { server });
    const [own, other] = await Promise.all([insertUser(), insertUser()]);
    const ids = await Promise.all([notifyCode(worker, own, own.email.toUpperCase()), notifyCode(worker, other, OTHER_ADDRESSES[0])]);

    await drainUntilShort(worker);

    const rows = await Promise.all(ids.map((id) => readRow(id)));
    const [ownMark, otherMark] = await Promise.all([readMark(own), readMark(other)]);

    assert.deepEqual(rows.map((row) => [row.status, row.last_error]), ids.map(() => [OUTBOX_STATUS.CANCELLED, INVALID_RECIPIENT]));
    assert.ok(ownMark instanceof Date, `${ownMark}`);
    assert.equal(otherMark, null);
    assert.deepEqual(await readNotices(own), [[WEB, OUTBOX_STATUS.SENT, { email: own.email }]]);
    assert.deepEqual(await readNotices(other), []);
  });

  test('a delivery to an address of the row\'s own clears the mark only when it is the stored address', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const [own, other] = await Promise.all([insertUser(), insertUser()]);
    const [, otherMark] = await Promise.all([markUndeliverable(own), markUndeliverable(other)]);

    await Promise.all([notifyCode(worker, own, own.email), notifyCode(worker, other, OTHER_ADDRESSES[0])]);
    await drainUntilShort(worker);

    assert.deepEqual(readRecipients(server).toSorted(), [[own.email], [OTHER_ADDRESSES[0]]].toSorted());
    assert.equal(await readMark(own), null);
    assert.deepEqual(await readMark(other), otherMark);
  });

  test('a bot the user blocked cancels the row as blocked and marks the chat, with a notice of the inbox that names no contact: the next notification writes no row for the chat, which gets nothing more', async (t) => {
    const botApi = await createBotApiReceiver(t, answerPaths({ [toBotApiPath(BOT_API_METHOD.SEND_MESSAGE)]: BOT_API_REFUSALS.BLOCKED }));
    const worker = openWorker(t, { telegram: readTelegramSection(botApi) });
    const user = await insertUser();

    await linkChat(user, CHAT_ID);

    const [{ id }] = await notifyChat(worker, user);
    const result = await drainOnce(worker);
    const again = await notifyChat(worker, user);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(await readRow(id), ['status', 'last_error', 'attempts', 'provider']), {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: BLOCKED,
      attempts: 1,
      provider: null,
    });
    assert.ok(await readChatMark(user) instanceof Date);
    assert.deepEqual(await readNotices(user, TELEGRAM_UNDELIVERABLE), [[WEB, OUTBOX_STATUS.SENT, {}]]);
    assert.deepEqual(again, []);
    assert.deepEqual(await drainOnce(worker), NOTHING_DONE);
    assert.deepEqual(botApi.findCalls(BOT_API_METHOD.SEND_MESSAGE).map((call) => call.body.chat_id), [String(CHAT_ID)]);
  });

  // The drain reads the user without a lock: the row the keeper holds stops the mark alone, until lockWaitTimeout.
  test('a mark it cannot write leaves the row cancelled by the refusal, writes no notice, and logs the error', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const sink = createLogSink();
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: REFUSED_RCPT } });
    const worker = openWorker(t, { server, db: LOCK_WAIT, sink });
    const user = await insertUser();
    const id = await notifyUser(worker, user, { payload: SECRET_PAYLOAD });

    await keeper.holdRow(TABLE.USERS, user.id);

    const result = await drainOnce(worker);

    await keeper.release();

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(pick(await readRow(id), ['status', 'last_error', 'payload', 'claim_token']), {
      status: OUTBOX_STATUS.CANCELLED,
      last_error: INVALID_RECIPIENT,
      payload: PUBLIC_PAYLOAD,
      claim_token: null,
    });
    assert.equal(await readMark(user), null);
    assert.deepEqual(await readNotices(user), []);
    assert.deepEqual(readMarkFailures(sink), [[user.id, LOCK_WAIT_TIMEOUT_CODE]]);
  });

  test('a mark it cannot clear leaves the row sent and sends it once, logs the error, and the next delivery clears the mark', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const sink = createLogSink();
    const server = await openSmtp(t);
    const worker = openWorker(t, { server, db: LOCK_WAIT, sink });
    const user = await insertUser();
    const mark = await markUndeliverable(user);
    const id = await notifyUser(worker, user, { payload: SECRET_PAYLOAD });

    await keeper.holdRow(TABLE.USERS, user.id);

    const first = await drainOnce(worker);

    await keeper.release();

    const second = await drainOnce(worker);
    const row = await readRow(id);
    const recipients = readRecipients(server);
    const kept = await readMark(user);

    await notifyUser(worker, user);
    await drainOnce(worker);

    assert.deepEqual([first, second], [ONE_SENT, NOTHING_DONE]);
    assert.deepEqual(pick(row, ['status', 'attempts', 'payload', 'claim_token']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      payload: PUBLIC_PAYLOAD,
      claim_token: null,
    });
    assert.deepEqual(recipients, [[user.email]]);
    assert.deepEqual(kept, mark);
    assert.deepEqual(readMarkFailures(sink), [[user.id, LOCK_WAIT_TIMEOUT_CODE]]);
    assert.equal(server.messages.length, 2);
    assert.equal(await readMark(user), null);
  });
});
