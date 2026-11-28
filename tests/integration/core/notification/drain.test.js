import { now } from '#core/db/index.js';
import { withTransaction } from '#core/db/transaction.js';
import { createNotificationDrain, NOTIFICATION_CANCEL_REASON } from '#core/notification/drain.js';
import { notify } from '#core/notification/index.js';
import { renderNotification } from '#core/notification/render.js';
import { checkStuckOutbox, insertOutboxRow } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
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
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createSmtpServer, SMTP_STEP } from '#root/tests/helper/smtp.js';
import { createCertificate, trustCertificate } from '#root/tests/helper/tls.js';
import { convertStringToMs } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { compact, pick } from '#utils/object.js';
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
const { WEB, EMAIL } = NOTIFICATION_CHANNEL;
const BOTH = Object.freeze([WEB, EMAIL]);
const WELCOME = NOTIFICATION_TYPE.USER_WELCOME;
const LINKED = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;
const UNKNOWN_TYPE = 'user.unknown';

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

const ALERT_FIELDS = Object.freeze(['message', 'table', 'id', 'type', 'channel', 'reason', 'attempts']);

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

// The context of a worker: the pool of the test database, the SMTP server of the test or none, the alerts to the
// receiver of the test.
function openWorker(t, {
  server = null,
  receiver = null,
  login = null,
  db = {},
  dedupeTtl = SHORT_DEDUPE,
} = {}) {
  return testDb.open({
    env: { ...toSmtpEnv(server, login), ...receiver?.env.webhook },
    notification: { channelTimeout: SEND_TIMEOUT },
    worker: WORKER,
    alert: { ...receiver?.config.alert, throttleWindow: NO_THROTTLE, dedupeTtl },
    db,
  }, t);
}

async function insertUser({ locale = null, timezone = null } = {}) {
  const user = { id: uuidv7(), email: `${uuidv7()}@mail.test` };

  await testDb.readRows(
    'INSERT INTO users (id, email, email_verified_at, locale, timezone) VALUES (:id, :email, CURRENT_TIMESTAMP(3), :locale, :timezone)',
    { ...user, locale, timezone },
  );

  return user;
}

function notifyIn(worker, user, { type = WELCOME, payload = PUBLIC_PAYLOAD, dedupKey = null } = {}) {
  return worker.run(() => withTransaction(() => notify({
    to: { userId: user.id },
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

function readRecipients(server) {
  return server.messages.map((message) => message.to);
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
  test('sends the email of a pending row once to the confirmed address, marks the row sent and erases its secret', async (t) => {
    const server = await openSmtp(t);
    const worker = openWorker(t, { server });
    const user = await insertUser();
    const id = await notifyUser(worker, user, { payload: SECRET_PAYLOAD });

    const result = await drainOnce(worker);
    const row = await readRow(id);

    assert.deepEqual(result, ONE_SENT);
    assert.deepEqual(server.messages.map(({ from, to }) => ({ from, to })), [{ from: FROM, to: [user.email] }]);
    assert.deepEqual(pick(row, ['status', 'attempts', 'payload', 'claim_token', 'last_error']), {
      status: OUTBOX_STATUS.SENT,
      attempts: 1,
      payload: PUBLIC_PAYLOAD,
      claim_token: null,
      last_error: null,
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
    const server = await openSmtp(t, { replies: { [SMTP_STEP.RCPT]: '550 5.1.1 User unknown' } });
    const worker = openWorker(t, { server, receiver });
    const id = await notifyUser(worker, await insertUser(), { payload: SECRET_PAYLOAD });

    await drainOnce(worker);

    const row = await readRow(id);

    assert.deepEqual(pick(row, ['status', 'attempts', 'claim_token', 'payload', 'last_error']), {
      status: OUTBOX_STATUS.CANCELLED,
      attempts: 1,
      claim_token: null,
      payload: PUBLIC_PAYLOAD,
      last_error: 'invalid-recipient',
    });
    assert.deepEqual(server.messages, []);
    assert.deepEqual(readTitles(receiver), ['Notification refused by its recipient']);
    assert.deepEqual(readAlert(receiver), {
      throttleClass: 'warning',
      error: {
        message: 'The recipient refused the notification: it is cancelled, the same message would be refused again',
        table: NOTIFICATIONS.table,
        id,
        type: WELCOME,
        channel: EMAIL,
        reason: 'invalid-recipient',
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
        message: 'The channel refused the app: the notification is retried by its backoff, the settings of the channel need a person',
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

    await testDb.readRows('UPDATE notifications SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :hours HOUR WHERE id = :id', { id, hours: STUCK_HOURS });

    const result = await drainOnce(offline);
    const finding = await offline.run(() => checkStuckOutbox(NOTIFICATIONS));

    assert.deepEqual(result, NOTHING_DONE);
    assert.deepEqual(pick(await readRow(id), ['status', 'attempts']), { status: OUTBOX_STATUS.PENDING, attempts: 0 });
    assert.deepEqual(pick(finding, ['status', 'type', 'channel']), { status: OUTBOX_STATUS.PENDING, type: WELCOME, channel: EMAIL });
    assert.ok(finding.waitedMs >= STUCK_HOURS * HOUR_MS, `${finding.waitedMs} ms`);
    assert.deepEqual(readTitles(receiver), ['Notification outbox is stuck']);
    assert.deepEqual(server.messages, []);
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
});
