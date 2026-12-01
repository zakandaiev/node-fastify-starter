import { VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { SESSION_TRANSACTION } from '#core/auth/session.js';
import { getDb } from '#core/db/index.js';
import { isInTransaction, withTransaction } from '#core/db/transaction.js';
import { createNotificationDrain, NOTIFICATION_CANCEL_REASON } from '#core/notification/drain.js';
import { claimRows, retryRow } from '#core/outbox/index.js';
import { OUTBOX_QUEUE } from '#core/outbox/queue.js';
import {
  alertVerificationCap,
  confirmVerificationCode,
  deleteOldVerificationCodes,
  readVerificationCode,
  sendVerificationCode,
  VerificationCapError,
} from '#core/verification/index.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { DELIVERY_STATE } from '#enums/delivery-state.js';
import { ERROR_CATALOG, ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { USER_STATUS } from '#enums/user-status.js';
import { createAlertReceiver, NO_THROTTLE, readBlock } from '#root/tests/helper/alert.js';
import { rejectionOf, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createTestDb, findSessionId } from '#root/tests/helper/db.js';
import { assertAppError, assertTypeError, REFUSAL } from '#root/tests/helper/error.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createSmsReceiver, readSmsSection } from '#root/tests/helper/sms.js';
import { mapSeries, sleep } from '#utils/async.js';
import { convertStringToMs, convertStringToWholeSeconds } from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { pick } from '#utils/object.js';
import { ALPHABET, randomString } from '#utils/random.js';
import assert from 'node:assert/strict';
import {
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import { inspect } from 'node:util';

function toRefusal(code) {
  return Object.freeze({ code, statusCode: ERROR_CATALOG[code].statusCode });
}

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

// A code goes out only as a row of the email channel: nothing listens on this port, and no worker runs to send it.
const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
});

const { verification: VERIFICATION } = createTestConfig();
const {
  maxAttempts: MAX_ATTEMPTS,
  dailyLimit: DAILY_LIMIT,
  addressDailyLimit: ADDRESS_DAILY_LIMIT,
} = VERIFICATION;

const TTL_MS = convertStringToMs(VERIFICATION.ttl);
const TTL_S = convertStringToWholeSeconds(VERIFICATION.ttl);
const TTL_MINUTES = TTL_MS / convertStringToMs('1m');
const COOLDOWN_S = convertStringToWholeSeconds(VERIFICATION.cooldown);
const DAY_S = convertStringToWholeSeconds(VERIFICATION.dailyWindow);
const HOUR_S = convertStringToWholeSeconds('1h');

// The clock of the database steps back now and then: a wait it counts is compared within this many seconds.
const TOLERANCE_S = 5;

const KEEP_FOR = '1d';
const LIMIT = 1000;
const SMALL_LIMIT = 2;

// How long ago a code was sent, far from every boundary: within the daily window, an hour short of keepFor, and twice the
// window ago, which is past keepFor too.
const HOURS_AGO = Object.freeze({
  RECENT: 1,
  EARLIER: 2,
  KEPT: convertStringToWholeSeconds(KEEP_FOR) / HOUR_S - 1,
  OUT_OF_WINDOW: (2 * DAY_S) / HOUR_S,
});
const OLD_CODE_HOURS = Object.freeze([HOURS_AGO.OUT_OF_WINDOW + 2, HOURS_AGO.OUT_OF_WINDOW + 1, HOURS_AGO.OUT_OF_WINDOW]);
const OLD_CODES = 3;

const { EMAIL, PHONE } = CONTACT_TYPE;
const { SMS } = NOTIFICATION_CHANNEL;

// A type the code does not know, which the table would take all the same.
const UNKNOWN_CONTACT_TYPE = 'fax';

const CODE_CHANNELS = Object.freeze({
  [EMAIL]: NOTIFICATION_CHANNEL.EMAIL,
  [PHONE]: SMS,
});
const PHONE_FILTER = Object.freeze({ types: [NOTIFICATION_TYPE.USER_VERIFY_PHONE], channels: [SMS] });

// A mobile number of the country of config.notification.sms.callingCodes, of its own for each test: the cap of a number
// counts the codes of every user. And one of a country the list leaves out.
const INTERNATIONAL_PREFIX = '+';
const TRUNK_PREFIX = '0';
const COUNTRY_CODE = `${INTERNATIONAL_PREFIX}380`;
const MOBILE_PREFIX = `${COUNTRY_CODE}67`;
const SUBSCRIBER_DIGITS = 7;
const FOREIGN_NUMBER = '+12025550123';

// How people write a number: " +380 (67) 123-45-67 ".
const NUMBER_PARTS_REGEXP = /^(\+\d{3})(\d{2})(\d{3})(\d{2})(\d{2})$/;
const TYPED_NUMBER = ' $1 ($2) $3-$4-$5 ';

const TYPE_LIMIT = 3;

// The receiver of the alerts never answers, and the alert waits for it longer than a test may run: a call that waited
// for its alert would not come back, and one that does not returns long before this.
const HELD_ALERT_TIMEOUT = '10m';
const HELD_ALERT_RETURN_MS = 5000;
const CAP_ALERT_TITLE = 'Verification codes reached their daily cap';

const DOMAIN = '@mail.test';
const TAG = '+news';
const CODE_KEY_PREFIX = 'verification-code:';
const CODE_REGEXP = new RegExp(`^[0-9]{${VERIFICATION_CODE_LENGTH}}$`);
const CODE_MODULUS = 10 ** VERIFICATION_CODE_LENGTH;
const WHOLE_SECONDS_REGEXP = /^\d+$/;

const CONFIRMED = 'confirmed';
const FAILURE_MESSAGE = 'The write the code confirms has failed';
const FIRST_NAME = 'Anna';

const RATE_LIMITED = toRefusal(ERROR_CODE.RATE_LIMIT_ERROR);
const CODE_INVALID = toRefusal(ERROR_CODE.CODE_INVALID);
const CODE_EXPIRED = toRefusal(ERROR_CODE.CODE_EXPIRED);

const OUTSIDE_MESSAGE = /runs inside withTransaction\(\)/;
const INSIDE_MESSAGE = /runs a transaction of its own/;
const USER_REFUSAL = /requires the UUID of a user/;
const CONTACT_TYPE_REFUSAL = /requires contactType to be a value of CONTACT_TYPE/;
const ADDRESS_REFUSAL = /requires address to be an address of its contact type/;
const CODE_REFUSAL = `confirmVerificationCode({ userId, contactType, address, code, onConfirmed }) requires code to be ${VERIFICATION_CODE_LENGTH} digits and onConfirmed a function`;
function readNoMessageText(channel) {
  return `sendVerificationCode() wrote no message: the ${channel} channel is off or sends nothing to the address, and a code goes only where its message does`;
}

const CHANNEL_OFF_MESSAGE = readNoMessageText(NOTIFICATION_CHANNEL.EMAIL);
const UNTEXTABLE_MESSAGE = readNoMessageText(NOTIFICATION_CHANNEL.SMS);
const CLEANUP_REFUSAL = 'deleteOldVerificationCodes({ keepFor, limit }) requires keepFor to be a positive duration, such as "1d", and limit a positive integer';

const DELIVERIES = Object.freeze([
  [OUTBOX_STATUS.PENDING, DELIVERY_STATE.PENDING],
  [OUTBOX_STATUS.PROCESSING, DELIVERY_STATE.PENDING],
  [OUTBOX_STATUS.SENT, DELIVERY_STATE.SENT],
  [OUTBOX_STATUS.FAILED, DELIVERY_STATE.UNDELIVERABLE],
  [OUTBOX_STATUS.CANCELLED, DELIVERY_STATE.UNDELIVERABLE],
]);

// What the provider may have reported of the SMS of a code beside its status: a report may come before the drain has
// recorded the send.
const PHONE_DELIVERIES = Object.freeze([
  [{ status: OUTBOX_STATUS.PENDING, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.PENDING],
  [{ status: OUTBOX_STATUS.SENT, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.SENT],
  [{ status: OUTBOX_STATUS.SENT, isDelivered: true, isUndelivered: false }, DELIVERY_STATE.DELIVERED],
  [{ status: OUTBOX_STATUS.SENT, isDelivered: false, isUndelivered: true }, DELIVERY_STATE.UNDELIVERABLE],
  [{ status: OUTBOX_STATUS.PROCESSING, isDelivered: true, isUndelivered: false }, DELIVERY_STATE.DELIVERED],
  [{ status: OUTBOX_STATUS.PROCESSING, isDelivered: false, isUndelivered: true }, DELIVERY_STATE.UNDELIVERABLE],
  [{ status: OUTBOX_STATUS.FAILED, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.UNDELIVERABLE],
]);

// A statement that waits for a row another transaction holds fails in a second, not in the seconds of the tests.
const HURRIED_DB = Object.freeze({ lockWaitTimeout: '1s' });

// How long a test holds a cleanup open: well below the lockWaitTimeout of the tests (3 s).
const CLEANUP_HOLD_MS = 300;

// The lock of lockAccount(), as the server lists it while it waits.
const LOCK_USERS_MARK = 'FROM users WHERE id IN';

const USER_SQL = `
  INSERT INTO users (id, email, email_verified_at, status)
  VALUES (:id, :email, IF(:email IS NULL, NULL, CURRENT_TIMESTAMP(3)), :status)
`;
const FIRST_NAME_SQL = 'SELECT first_name FROM users WHERE id = :id';
const DELETE_USERS_SQL = 'DELETE FROM users WHERE id IN (:ids)';
const NAME_SQL = 'UPDATE users SET first_name = :firstName WHERE id = :id';
const CODES_SQL = 'SELECT * FROM verification_codes WHERE user_id = :userId ORDER BY created_at, id';
const USED_SQL = 'SELECT used_at FROM verification_codes WHERE id = :id';
const MESSAGES_SQL = 'SELECT * FROM notifications WHERE user_id = :userId ORDER BY created_at, id';
const MESSAGE_SQL = 'SELECT payload FROM notifications WHERE dedup_key = :dedupKey';
const MESSAGE_STATE_SQL = 'SELECT status, last_error, payload FROM notifications WHERE dedup_key = :dedupKey';
const DELIVERY_SQL = 'UPDATE notifications SET status = :status WHERE dedup_key = :dedupKey';
const REPORT_SQL = `
  UPDATE notifications
  SET status = :status, delivered_at = IF(:isDelivered, CURRENT_TIMESTAMP(3), NULL),
    undelivered_at = IF(:isUndelivered, CURRENT_TIMESTAMP(3), NULL)
  WHERE dedup_key = :dedupKey
`;
const DROP_MESSAGE_SQL = 'DELETE FROM notifications WHERE dedup_key = :dedupKey';

// Due a day ago, before every other message of the file: a claim of one row takes this one.
const DUE_FIRST_SQL = 'UPDATE notifications SET next_attempt_at = CURRENT_TIMESTAMP(3) - INTERVAL :seconds SECOND WHERE dedup_key = :dedupKey';
const AGE_LIVE_SQL = `
  UPDATE verification_codes
  SET created_at = created_at - INTERVAL :seconds SECOND
  WHERE user_id = :userId AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
`;
const EXPIRE_SQL = 'UPDATE verification_codes SET expires_at = CURRENT_TIMESTAMP(3) - INTERVAL 1 HOUR WHERE user_id = :userId';
const USE_UP_SQL = 'UPDATE verification_codes SET attempts = :attempts, used_at = created_at WHERE id = :id';

// Codes sent hours ago that expired untyped: they hold no cooldown, and the caps count those of the daily window.
function toPastCodesSql(count) {
  return `
    INSERT INTO verification_codes (user_id, contact_type, address_hash, code_hash, expires_at, created_at)
    SELECT :userId, :contactType, :addressHash, SHA2(CONCAT(:userId, seq), 256),
      CURRENT_TIMESTAMP(3) - INTERVAL :hours HOUR + INTERVAL :ttlSeconds SECOND, CURRENT_TIMESTAMP(3) - INTERVAL :hours HOUR
    FROM seq_1_to_${count}
  `;
}

const app = testDb.skip
  ? null
  : testDb.open({ env: SMTP_ENV });

if (!testDb.skip) {
  before(() => up());

  // The cleanup deletes the old codes of every user.
  beforeEach(() => testDb.readRows('DELETE FROM verification_codes'));
}

// A mailbox of its own for each test: the cap of a mailbox counts the codes of every user.
function createAddress() {
  return `${uuidv7()}${DOMAIN}`;
}

function createNumber() {
  return `${MOBILE_PREFIX}${randomString(SUBSCRIBER_DIGITS, ALPHABET.DIGITS)}`;
}

function toTypedNumber(number) {
  return number.replace(NUMBER_PARTS_REGEXP, TYPED_NUMBER);
}

function holdAlert() {
  return { isHanging: true };
}

// The SMS channel on, its providers at a receiver of the test, its own or one the test reads: no worker runs here, so a
// code goes no further than its row unless the test drains it.
async function openPhonePool(t, { env, receiver = null, ...sections } = {}) {
  const smsReceiver = receiver ?? await createSmsReceiver(t);

  return testDb.open({
    ...sections,
    env: { ...SMTP_ENV, ...env },
    notification: { sms: readSmsSection(smsReceiver) },
  }, t);
}

// The same mailbox under a tag: most providers deliver "anna+news@" to "anna@".
function withTag(address) {
  return address.replace(DOMAIN, `${TAG}${DOMAIN}`);
}

function toWrongCode(code) {
  return String((Number(code) + 1) % CODE_MODULUS).padStart(VERIFICATION_CODE_LENGTH, '0');
}

function toCodeKey(codeId, channel = NOTIFICATION_CHANNEL.EMAIL) {
  return `${CODE_KEY_PREFIX}${codeId}:${channel}`;
}

async function insertUser({ email = null, status = USER_STATUS.ACTIVE } = {}) {
  const id = uuidv7();

  await testDb.readRows(USER_SQL, { id, email, status });

  return id;
}

function insertPastCodes({
  userId,
  count,
  hours,
  mailbox = createAddress(),
  contactType = EMAIL,
}) {
  return testDb.readRows(toPastCodesSql(count), {
    userId,
    contactType,
    addressHash: sha256(mailbox),
    hours,
    ttlSeconds: TTL_S,
  });
}

function sendTo(pool, { userId, contactType, address }) {
  return pool.run(() => withTransaction(() => sendVerificationCode({ userId, contactType, address }), SESSION_TRANSACTION));
}

function send(userId, address, pool = app) {
  return sendTo(pool, { userId, contactType: EMAIL, address });
}

function sendPhone(pool, userId, number) {
  return sendTo(pool, { userId, contactType: PHONE, address: number });
}

function readState(userId, contactType = EMAIL) {
  return app.run(() => readVerificationCode({ userId, contactType }));
}

function confirm({
  userId,
  address,
  code,
  onConfirmed = () => CONFIRMED,
  contactType = EMAIL,
}) {
  return app.run(() => confirmVerificationCode({
    userId,
    contactType,
    address,
    code,
    onConfirmed,
  }));
}

function cleanUp(limit = LIMIT, pool = app) {
  return pool.run(() => deleteOldVerificationCodes({ keepFor: KEEP_FOR, limit }));
}

function readCodes(userId) {
  return testDb.readRows(CODES_SQL, { userId });
}

async function readCodeIds(userId) {
  return (await readCodes(userId)).map((row) => row.id);
}

async function readAttempts(userId) {
  return (await readCodes(userId)).map((row) => pick(row, ['attempts', 'used_at']));
}

function readMessages(userId) {
  return testDb.readRows(MESSAGES_SQL, { userId });
}

// The newest code of a user and its plain text, which only the payload of its message carries.
async function readLastCode(userId) {
  const { id, contact_type: contactType } = (await readCodes(userId)).at(-1);
  const [{ payload }] = await testDb.readRows(MESSAGE_SQL, { dedupKey: toCodeKey(id, CODE_CHANNELS[contactType]) });

  return { id, code: payload.secret.code };
}

async function readMessageState(codeId, channel) {
  const [row] = await testDb.readRows(MESSAGE_STATE_SQL, { dedupKey: toCodeKey(codeId, channel) });

  return {
    status: row.status,
    lastError: row.last_error,
    hasSecret: Object.hasOwn(row.payload, 'secret'),
    cancelReason: row.payload.cancelReason ?? null,
  };
}

function ageLiveCode(userId, seconds = HOUR_S) {
  return testDb.readRows(AGE_LIVE_SQL, { userId, seconds });
}

async function refusalOf(promise, refusal) {
  const error = await rejectionOf(promise);

  assertAppError(error, refusal);

  return error;
}

async function readRetryAfterOf(sending) {
  const error = await refusalOf(sending, RATE_LIMITED);
  const retryAfter = error.headers?.[HEADER.RETRY_AFTER];

  assert.match(retryAfter, WHOLE_SECONDS_REGEXP);

  return Number(retryAfter);
}

function readRetryAfter(userId, address) {
  return readRetryAfterOf(send(userId, address));
}

function assertAbout(actual, expected, what) {
  assert.ok(Math.abs(actual - expected) <= TOLERANCE_S, `${what} is ${actual}, not about ${expected}`);
}

describe('sendVerificationCode', { skip: testDb.skip }, () => {
  test('writes one code and its email in the transaction of its caller: the code hashed with its user and the address in lower case, the mailbox hashed without its tag, the plain code only in the secret of the email, which ends with the code', async () => {
    const userId = await insertUser();
    const mailbox = createAddress();
    const address = withTag(mailbox);
    const answer = await send(userId, address.toUpperCase());
    const codes = await readCodes(userId);
    const messages = await readMessages(userId);

    assert.equal(codes.length, 1);
    assert.equal(messages.length, 1);

    const [row] = codes;
    const [message] = messages;
    const { code } = message.payload.secret;

    assert.match(code, CODE_REGEXP);
    assert.deepEqual(pick(row, ['contact_type', 'address_hash', 'code_hash', 'attempts', 'used_at']), {
      contact_type: EMAIL,
      address_hash: sha256(mailbox),
      code_hash: sha256(`${userId}:${address}:${code}`),
      attempts: 0,
      used_at: null,
    });
    assert.equal(row.expires_at - row.created_at, TTL_MS);
    assert.deepEqual(pick(message, ['channel', 'type', 'status', 'dedup_key', 'payload']), {
      channel: NOTIFICATION_CHANNEL.EMAIL,
      type: NOTIFICATION_TYPE.USER_VERIFY_EMAIL,
      status: OUTBOX_STATUS.PENDING,
      dedup_key: toCodeKey(row.id),
      payload: {
        secret: { code, recipient: address },
        ttlMinutes: TTL_MINUTES,
        expiresAt: row.expires_at.toISOString(),
      },
    });
    assert.deepEqual(Object.keys(answer).toSorted(), ['expiresIn', 'resendIn']);
    assertAbout(answer.expiresIn, TTL_S, 'expiresIn');
    assertAbout(answer.resendIn, COOLDOWN_S, 'resendIn');
  });

  test('writes neither the code nor its email when the transaction of its caller rolls back, and so holds no cooldown', async () => {
    const userId = await insertUser();
    const address = createAddress();
    const thrown = new Error(FAILURE_MESSAGE);
    const error = await rejectionOf(app.run(() => withTransaction(async () => {
      await sendVerificationCode({ userId, contactType: EMAIL, address });

      throw thrown;
    }, SESSION_TRANSACTION)));

    assert.equal(error, thrown);
    assert.deepEqual(await readCodes(userId), []);
    assert.deepEqual(await readMessages(userId), []);

    await send(userId, address);

    assert.equal((await readCodes(userId)).length, 1);
  });

  test('refuses to run outside a transaction, before any statement', async () => {
    const userId = await insertUser();
    const error = await rejectionOf(app.run(() => sendVerificationCode({ userId, contactType: EMAIL, address: createAddress() })));

    assert.equal(error instanceof TypeError, false);
    assert.match(error.message, OUTSIDE_MESSAGE);
    assert.deepEqual(await readCodes(userId), []);
  });

  test('refuses with a TypeError a user that is not a UUID, a contact type outside CONTACT_TYPE and an address that is no email', async () => {
    const userId = await insertUser();
    const address = createAddress();
    const refusals = [
      [{ userId: 'nobody', contactType: EMAIL, address }, USER_REFUSAL],
      [{ userId, contactType: UNKNOWN_CONTACT_TYPE, address }, CONTACT_TYPE_REFUSAL],
      [{ userId, contactType: undefined, address }, CONTACT_TYPE_REFUSAL],
      [{ userId, contactType: EMAIL, address: 'anna' }, ADDRESS_REFUSAL],
      [{ userId, contactType: EMAIL, address: null }, ADDRESS_REFUSAL],
    ];

    await mapSeries(refusals, ([options, message]) => assert.rejects(
      app.run(() => withTransaction(() => sendVerificationCode(options), SESSION_TRANSACTION)),
      (error) => assertTypeError(error, message),
    ));
    assert.deepEqual(await readCodes(userId), []);
  });

  test('refuses a blocked user and a user who is gone, and writes nothing', async () => {
    const blocked = await insertUser({ status: USER_STATUS.BLOCKED });

    await refusalOf(send(blocked, createAddress()), REFUSAL.FORBIDDEN);
    await refusalOf(send(uuidv7(), createAddress()), REFUSAL.UNAUTHENTICATED);
    assert.deepEqual(await readCodes(blocked), []);
    assert.deepEqual(await readMessages(blocked), []);
  });

  test('throws while the email channel is off and leaves no code: a code nobody was sent would hold the cooldown', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await assert.rejects(send(userId, address, testDb), { name: 'Error', message: CHANNEL_OFF_MESSAGE });
    assert.deepEqual(await readCodes(userId), []);
    assert.deepEqual(await readMessages(userId), []);

    await send(userId, address);

    assert.equal((await readCodes(userId)).length, 1);
  });

  test('refuses another code of the user, to any address, while the live one is younger than the cooldown: RATE_LIMIT_ERROR with a Retry-After within the resendIn it told, and nothing written', async () => {
    const userId = await insertUser();
    const address = createAddress();
    const { resendIn } = await send(userId, address);
    const retryAfters = await mapSeries([address, createAddress()], (other) => readRetryAfter(userId, other));

    retryAfters.forEach((retryAfter) => assert.ok(retryAfter > 0 && retryAfter <= resendIn, `Retry-After ${retryAfter}, resendIn ${resendIn}`));
    assert.equal((await readCodes(userId)).length, 1);
    assert.equal((await readMessages(userId)).length, 1);
  });

  test('sends a new code at once once the live one is confirmed or used up by wrong codes: neither holds the cooldown', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);
    await confirm({ userId, address, code: (await readLastCode(userId)).code });
    await send(userId, address);

    const { code } = await readLastCode(userId);

    await mapSeries(Array.from({ length: MAX_ATTEMPTS }), () => refusalOf(confirm({ userId, address, code: toWrongCode(code) }), CODE_INVALID));
    await send(userId, address);

    const codes = await readCodes(userId);

    assert.deepEqual(codes.map((row) => [row.attempts, row.used_at !== null]), [[0, true], [MAX_ATTEMPTS, true], [0, false]]);
  });

  test('sends a new code once the live one is older than the cooldown, and retires the old one: typed then, the old code counts as a wrong one', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);

    const retired = await readLastCode(userId);

    await ageLiveCode(userId);
    await send(userId, address);

    const live = await readLastCode(userId);
    const codes = await readCodes(userId);

    assert.deepEqual(codes.map((row) => [row.id, row.used_at !== null]), [[retired.id, true], [live.id, false]]);

    const error = await refusalOf(confirm({ userId, address, code: retired.code }), CODE_INVALID);

    assert.deepEqual(error.data, { attemptsLeft: MAX_ATTEMPTS - 1 });
    assert.equal(await confirm({ userId, address, code: live.code }), CONFIRMED);
  });

  test('sends the next code to a client that has waited as long as resendIn told: the check of the cooldown allows for the clock of the database stepping back', async () => {
    const userId = await insertUser();
    const address = createAddress();
    const { resendIn } = await send(userId, address);

    await ageLiveCode(userId, resendIn);
    await send(userId, address);

    assert.equal((await readCodes(userId)).length, 2);
  });

  test('refuses a code past dailyLimit codes of the user within dailyWindow, of every contact type together and none older counted, with a Retry-After until the oldest leaves the window, as resendIn of the last code of the day told', async () => {
    const userId = await insertUser();
    const capWait = DAY_S - HOURS_AGO.EARLIER * HOUR_S;

    await insertPastCodes({ userId, count: DAILY_LIMIT, hours: HOURS_AGO.OUT_OF_WINDOW });
    await insertPastCodes({ userId, count: DAILY_LIMIT - 2, hours: HOURS_AGO.EARLIER });
    await insertPastCodes({
      userId,
      count: 1,
      hours: HOURS_AGO.RECENT,
      contactType: PHONE,
    });

    const { resendIn } = await send(userId, createAddress());

    assertAbout(resendIn, capWait, 'resendIn of the last code of the day');

    await ageLiveCode(userId);

    const written = (await readCodes(userId)).length;

    assertAbout((await readState(userId)).resendIn, capWait, 'resendIn of the live code');
    assertAbout(await readRetryAfter(userId, createAddress()), capWait, 'Retry-After');
    assert.equal((await readCodes(userId)).length, written);
  });

  test('refuses a code to a mailbox that other users were sent addressDailyLimit codes within dailyWindow, under a tag too, with a Retry-After until the oldest of theirs leaves the window; codes of the user itself never count', async () => {
    const mailbox = createAddress();
    const [first, second, userId] = await mapSeries(Array.from({ length: 3 }), () => insertUser());

    await insertPastCodes({
      userId: first,
      count: DAILY_LIMIT,
      hours: HOURS_AGO.EARLIER,
      mailbox,
    });
    await insertPastCodes({
      userId: second,
      count: ADDRESS_DAILY_LIMIT - DAILY_LIMIT - 1,
      hours: HOURS_AGO.RECENT,
      mailbox,
    });
    await insertPastCodes({
      userId,
      count: DAILY_LIMIT - 2,
      hours: HOURS_AGO.RECENT,
      mailbox,
    });
    await send(userId, mailbox);
    await insertPastCodes({
      userId: second,
      count: 1,
      hours: HOURS_AGO.RECENT,
      mailbox,
    });
    await ageLiveCode(userId);

    const written = (await readCodes(userId)).length;
    const retryAfters = await mapSeries([mailbox, withTag(mailbox)], (address) => readRetryAfter(userId, address));

    retryAfters.forEach((retryAfter) => assertAbout(retryAfter, DAY_S - HOURS_AGO.EARLIER * HOUR_S, 'Retry-After'));
    assert.equal((await readCodes(userId)).length, written);

    await send(userId, createAddress());

    assert.equal((await readCodes(userId)).length, written + 1);
  });

  test('counts for its mailbox the codes of users deleted since: an account deleted and made again does not start the count of the mailbox anew', async () => {
    const mailbox = createAddress();
    const [first, second, userId] = await mapSeries(Array.from({ length: 3 }), () => insertUser());

    await insertPastCodes({
      userId: first,
      count: DAILY_LIMIT,
      hours: HOURS_AGO.EARLIER,
      mailbox,
    });
    await insertPastCodes({
      userId: second,
      count: ADDRESS_DAILY_LIMIT - DAILY_LIMIT,
      hours: HOURS_AGO.RECENT,
      mailbox,
    });
    await testDb.readRows(DELETE_USERS_SQL, { ids: [first, second] });

    assertAbout(await readRetryAfter(userId, mailbox), DAY_S - HOURS_AGO.EARLIER * HOUR_S, 'Retry-After');
    assert.deepEqual(await readCodes(userId), []);
  });

  test('refuses with the longest of the waits that apply: right after the last code of the day the Retry-After is the wait of the daily cap, not the shorter one of the cooldown', async () => {
    const userId = await insertUser();
    const capWait = DAY_S - HOURS_AGO.EARLIER * HOUR_S;

    await insertPastCodes({ userId, count: DAILY_LIMIT - 1, hours: HOURS_AGO.EARLIER });

    const { resendIn } = await send(userId, createAddress());

    assertAbout(resendIn, capWait, 'resendIn');
    assertAbout(await readRetryAfter(userId, createAddress()), capWait, 'Retry-After');
  });

  test('writes one code of a phone and its SMS in the transaction of its caller: the number, typed with spaces, brackets and hyphens, kept in E.164, the code hashed with its user and that number, the number hashed as the mailbox the caps count, the plain code only in the secret of the SMS, whose dedup key is that of the code and the sms channel, and no provider recorded before a send; no email goes', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();
    const number = createNumber();
    const answer = await sendPhone(pool, userId, toTypedNumber(number));
    const codes = await readCodes(userId);
    const messages = await readMessages(userId);

    assert.equal(codes.length, 1);
    assert.equal(messages.length, 1);

    const [row] = codes;
    const [message] = messages;
    const { code } = message.payload.secret;

    assert.match(code, CODE_REGEXP);
    assert.deepEqual(pick(row, ['contact_type', 'address_hash', 'code_hash', 'attempts', 'used_at']), {
      contact_type: PHONE,
      address_hash: sha256(number),
      code_hash: sha256(`${userId}:${number}:${code}`),
      attempts: 0,
      used_at: null,
    });
    assert.equal(row.expires_at - row.created_at, TTL_MS);
    assert.deepEqual(pick(message, ['channel', 'type', 'status', 'dedup_key', 'payload', 'provider', 'provider_message_id', 'delivered_at', 'undelivered_at']), {
      channel: SMS,
      type: NOTIFICATION_TYPE.USER_VERIFY_PHONE,
      status: OUTBOX_STATUS.PENDING,
      dedup_key: toCodeKey(row.id, SMS),
      payload: {
        secret: { code, recipient: number },
        ttlMinutes: TTL_MINUTES,
        expiresAt: row.expires_at.toISOString(),
      },
      provider: null,
      provider_message_id: null,
      delivered_at: null,
      undelivered_at: null,
    });
    assert.deepEqual(Object.keys(answer).toSorted(), ['expiresIn', 'resendIn']);
    assertAbout(answer.expiresIn, TTL_S, 'expiresIn');
    assertAbout(answer.resendIn, COOLDOWN_S, 'resendIn');
  });

  test('refuses with a TypeError, and writes nothing, a phone that is no international number: one written the national way, one without its "+", one whose country code would start with 0, an email and null', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();
    const number = createNumber();
    const subscriber = number.slice(COUNTRY_CODE.length);
    const typed = [
      `${TRUNK_PREFIX}${subscriber}`,
      number.slice(INTERNATIONAL_PREFIX.length),
      `${INTERNATIONAL_PREFIX}${TRUNK_PREFIX}${subscriber}`,
      createAddress(),
      null,
    ];

    await mapSeries(typed, (address) => assert.rejects(sendPhone(pool, userId, address), (error) => assertTypeError(error, ADDRESS_REFUSAL)));
    assert.deepEqual(await readCodes(userId), []);
    assert.deepEqual(await readMessages(userId), []);
  });

  test('refuses a number the SMS channel would not text, as an email while that channel is off, and leaves neither a code nor a message, so no cooldown: any number while the channel is off, and one of a country config.notification.sms.callingCodes leaves out while it is on', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();

    await mapSeries([[app, createNumber()], [pool, FOREIGN_NUMBER]], ([sender, number]) => assert.rejects(
      sendPhone(sender, userId, number),
      { name: 'Error', message: UNTEXTABLE_MESSAGE },
    ));
    assert.deepEqual(await readCodes(userId), []);
    assert.deepEqual(await readMessages(userId), []);

    await sendPhone(pool, userId, createNumber());

    assert.equal((await readCodes(userId)).length, 1);
  });

  test('counts the codes of a phone into the daily cap of the user together with those of the email: past dailyLimit of both, a code of either type is refused with a Retry-After until the oldest leaves the window, as resendIn of the last phone code of the day told, and nothing is written', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();
    const capWait = DAY_S - HOURS_AGO.EARLIER * HOUR_S;

    await insertPastCodes({ userId, count: DAILY_LIMIT - 1, hours: HOURS_AGO.EARLIER });

    const { resendIn } = await sendPhone(pool, userId, createNumber());

    assertAbout(resendIn, capWait, 'resendIn of the last phone code of the day');

    await ageLiveCode(userId);

    const written = (await readCodes(userId)).length;
    const sendings = [() => sendPhone(pool, userId, createNumber()), () => send(userId, createAddress(), pool)];
    const retryAfters = await mapSeries(sendings, (sending) => readRetryAfterOf(sending()));

    retryAfters.forEach((retryAfter) => assertAbout(retryAfter, capWait, 'Retry-After'));
    assert.equal((await readCodes(userId)).length, written);
  });

  test('keeps the cooldown and the live code of each contact type apart: a phone code goes at once after an email code, and each confirms its own address', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();
    const address = createAddress();
    const number = createNumber();

    await send(userId, address, pool);

    const mailed = await readLastCode(userId);

    await sendPhone(pool, userId, number);

    const texted = await readLastCode(userId);

    assert.deepEqual((await readCodes(userId)).map((row) => [row.contact_type, row.used_at]), [[EMAIL, null], [PHONE, null]]);
    assert.equal(await confirm({ userId, address, code: mailed.code }), CONFIRMED);
    assert.equal(await confirm({
      userId,
      address: number,
      code: texted.code,
      contactType: PHONE,
    }), CONFIRMED);
  });

  test('refuses a code to a number that other users were sent addressDailyLimit codes within dailyWindow, the number typed in any form, with a Retry-After until the oldest of theirs leaves the window; a code to another number goes', async (t) => {
    const pool = await openPhonePool(t);
    const number = createNumber();
    const [other, userId] = await mapSeries(Array.from({ length: 2 }), () => insertUser());

    await insertPastCodes({
      userId: other,
      count: ADDRESS_DAILY_LIMIT,
      hours: HOURS_AGO.EARLIER,
      mailbox: number,
      contactType: PHONE,
    });

    const retryAfters = await mapSeries([number, toTypedNumber(number)], (typed) => readRetryAfterOf(sendPhone(pool, userId, typed)));

    retryAfters.forEach((retryAfter) => assertAbout(retryAfter, DAY_S - HOURS_AGO.EARLIER * HOUR_S, 'Retry-After'));
    assert.deepEqual(await readCodes(userId), []);

    await sendPhone(pool, userId, createNumber());

    assert.equal((await readCodes(userId)).length, 1);
  });

  test('refuses a phone code once all users together were sent typeDailyLimits.phone of them within dailyWindow, neither older ones nor codes of the email counted: RATE_LIMIT_ERROR with a Retry-After until the oldest leaves the window and nothing written, its cause the cap of the type, which alertVerificationCap() tells after the transaction by one failure alert it does not wait for; an email code of the same user goes', async (t) => {
    const alerts = await createAlertReceiver(t, holdAlert);
    const pool = await openPhonePool(t, {
      env: alerts.env.webhook,
      verification: { typeDailyLimits: { [PHONE]: TYPE_LIMIT } },
      alert: { ...alerts.config.alert, throttleWindow: NO_THROTTLE, sendTimeout: HELD_ALERT_TIMEOUT },
    });
    const [other, last, refused] = await mapSeries(Array.from({ length: 3 }), () => insertUser());

    await insertPastCodes({
      userId: other,
      count: TYPE_LIMIT - 1,
      hours: HOURS_AGO.EARLIER,
      contactType: PHONE,
    });
    await insertPastCodes({
      userId: other,
      count: TYPE_LIMIT,
      hours: HOURS_AGO.OUT_OF_WINDOW,
      contactType: PHONE,
    });
    await insertPastCodes({ userId: other, count: TYPE_LIMIT, hours: HOURS_AGO.RECENT });
    await sendPhone(pool, last, createNumber());

    const refusal = await rejectionOf(sendPhone(pool, refused, createNumber()));

    assertAbout(await readRetryAfterOf(Promise.reject(refusal)), DAY_S - HOURS_AGO.EARLIER * HOUR_S, 'Retry-After');
    assert.ok(refusal.cause instanceof VerificationCapError);
    assert.deepEqual({ contactType: refusal.cause.contactType, limit: refusal.cause.limit }, { contactType: PHONE, limit: TYPE_LIMIT });
    assert.deepEqual(await readCodes(refused), []);
    assert.deepEqual(await readMessages(refused), []);
    assert.deepEqual(alerts.requests, []);

    const startedAt = performance.now();

    assert.equal(await pool.run(() => alertVerificationCap(refusal)), true);
    assert.ok(performance.now() - startedAt < HELD_ALERT_RETURN_MS, 'alertVerificationCap() waits for no channel');
    assert.equal(await pool.run(() => alertVerificationCap(new Error('another failure'))), false);

    await waitFor(() => alerts.requests.length > 0, 'the alert of the cap of the type');

    assert.deepEqual(alerts.requests.map(({ body }) => ({
      title: body.title,
      throttleClass: body.throttleClass,
      error: pick(readBlock(body, 'Error'), ['contactType', 'limit']),
    })), [{ title: CAP_ALERT_TITLE, throttleClass: THROTTLE_CLASS.FAILURE, error: { contactType: PHONE, limit: TYPE_LIMIT } }]);

    await send(refused, createAddress(), pool);

    assert.equal((await readCodes(refused)).length, 1);
  });

  test('cancels the message of the code a new one replaces while it waits for a worker, the SMS of a phone code as the email of an email code: cancelled for the reason replaced and without its secret; a message a worker holds goes its way with what it holds, marked with the reason for its next attempt, one sent stays as it is, and its code is retired all the same', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();
    const number = createNumber();
    const address = createAddress();

    await sendPhone(pool, userId, number);

    const waiting = await readLastCode(userId);

    await send(userId, address, pool);

    const mailed = await readLastCode(userId);

    await ageLiveCode(userId);
    await sendPhone(pool, userId, number);

    const held = await readLastCode(userId);

    await send(userId, address, pool);
    await testDb.readRows(DELIVERY_SQL, { status: OUTBOX_STATUS.PROCESSING, dedupKey: toCodeKey(held.id, SMS) });
    await ageLiveCode(userId);
    await sendPhone(pool, userId, number);

    const sent = await readLastCode(userId);

    await testDb.readRows(DELIVERY_SQL, { status: OUTBOX_STATUS.SENT, dedupKey: toCodeKey(sent.id, SMS) });
    await ageLiveCode(userId);
    await sendPhone(pool, userId, number);

    const live = await readLastCode(userId);
    const messages = [[waiting, SMS], [mailed, NOTIFICATION_CHANNEL.EMAIL], [held, SMS], [sent, SMS], [live, SMS]];
    const isUsed = Object.fromEntries((await readCodes(userId)).map((row) => [row.id, row.used_at !== null]));
    const replaced = {
      status: OUTBOX_STATUS.CANCELLED,
      lastError: NOTIFICATION_CANCEL_REASON.REPLACED,
      hasSecret: false,
      cancelReason: null,
    };

    assert.deepEqual(await mapSeries(messages, ([code, channel]) => readMessageState(code.id, channel)), [
      replaced,
      replaced,
      {
        status: OUTBOX_STATUS.PROCESSING,
        lastError: null,
        hasSecret: true,
        cancelReason: NOTIFICATION_CANCEL_REASON.REPLACED,
      },
      {
        status: OUTBOX_STATUS.SENT,
        lastError: null,
        hasSecret: true,
        cancelReason: null,
      },
      {
        status: OUTBOX_STATUS.PENDING,
        lastError: null,
        hasSecret: true,
        cancelReason: null,
      },
    ]);
    assert.deepEqual(messages.map(([code]) => isUsed[code.id]), [true, true, true, true, false]);
  });

  test('marks the SMS a worker holds when a new code replaces its code, and leaves that attempt its row: once the attempt fails, the next one cancels the SMS as replaced and erases its code and number without asking a provider, and the SMS of the new code waits for its own', async (t) => {
    const receiver = await createSmsReceiver(t);
    const pool = await openPhonePool(t, { receiver, worker: { batchSize: 1 } });
    const userId = await insertUser();
    const number = createNumber();

    await sendPhone(pool, userId, number);

    const replacedCode = await readLastCode(userId);
    const dedupKey = toCodeKey(replacedCode.id, SMS);

    await testDb.readRows(DUE_FIRST_SQL, { dedupKey, seconds: DAY_S });

    const { rows: [held] } = await pool.run(() => claimRows(OUTBOX_QUEUE.NOTIFICATIONS, { filter: PHONE_FILTER, limit: 1 }));

    await ageLiveCode(userId);
    await sendPhone(pool, userId, number);

    const marked = await readMessageState(replacedCode.id, SMS);

    await pool.run(() => retryRow(OUTBOX_QUEUE.NOTIFICATIONS, held, { error: new Error('provider timeout'), delayMs: 0 }));
    await testDb.readRows(DUE_FIRST_SQL, { dedupKey, seconds: DAY_S });

    const { processedCount } = await pool.run(() => createNotificationDrain().drain());
    const liveCode = await readLastCode(userId);

    assert.equal(held.dedupKey, dedupKey);
    assert.deepEqual(marked, {
      status: OUTBOX_STATUS.PROCESSING,
      lastError: null,
      hasSecret: true,
      cancelReason: NOTIFICATION_CANCEL_REASON.REPLACED,
    });
    assert.equal(processedCount, 1);
    assert.deepEqual(await mapSeries([replacedCode, liveCode], (code) => readMessageState(code.id, SMS)), [
      {
        status: OUTBOX_STATUS.CANCELLED,
        lastError: NOTIFICATION_CANCEL_REASON.REPLACED,
        hasSecret: false,
        cancelReason: NOTIFICATION_CANCEL_REASON.REPLACED,
      },
      {
        status: OUTBOX_STATUS.PENDING,
        lastError: null,
        hasSecret: true,
        cancelReason: null,
      },
    ]);
    assert.deepEqual(receiver.requests, []);
  });
});

describe('readVerificationCode', { skip: testDb.skip }, () => {
  test('gives null while no code may be typed: none was sent, or the one sent has expired', async () => {
    const userId = await insertUser();

    assert.equal(await readState(userId), null);

    await send(userId, createAddress());

    assert.notEqual(await readState(userId), null);

    await testDb.readRows(EXPIRE_SQL, { userId });

    assert.equal(await readState(userId), null);
  });

  test('tells how long the live code may be typed, when the next may go and the attempts it has left, and never the code', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);

    const fresh = await readState(userId);

    await refusalOf(confirm({ userId, address, code: toWrongCode((await readLastCode(userId)).code) }), CODE_INVALID);
    await ageLiveCode(userId);

    const aged = await readState(userId);

    assert.deepEqual(Object.keys(fresh).toSorted(), ['attemptsLeft', 'delivery', 'expiresIn', 'resendIn']);
    assertAbout(fresh.expiresIn, TTL_S, 'expiresIn');
    assertAbout(fresh.resendIn, COOLDOWN_S, 'resendIn');
    assert.equal(fresh.attemptsLeft, MAX_ATTEMPTS);
    assertAbout(aged.expiresIn, TTL_S, 'expiresIn of the aged code');
    assert.deepEqual(pick(aged, ['resendIn', 'attemptsLeft']), { resendIn: 0, attemptsLeft: MAX_ATTEMPTS - 1 });
  });

  test('tells the delivery by the status of the email of the code: pending or processing as pending, sent as sent, failed or cancelled as undeliverable, and an email that is gone as undeliverable', async () => {
    const userId = await insertUser();

    await send(userId, createAddress());

    const dedupKey = toCodeKey((await readLastCode(userId)).id);
    const told = await mapSeries(DELIVERIES, async ([status]) => {
      await testDb.readRows(DELIVERY_SQL, { status, dedupKey });

      return [status, (await readState(userId)).delivery];
    });

    assert.deepEqual(told, DELIVERIES);

    await testDb.readRows(DROP_MESSAGE_SQL, { dedupKey });

    assert.equal((await readState(userId)).delivery, DELIVERY_STATE.UNDELIVERABLE);
  });

  test('tells the delivery of a phone code by the report of the provider before the status of its SMS: delivered once delivered_at is set and undeliverable once undelivered_at is, a report that came before the drain recorded the send too, and by the status as before while no report came', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();

    await sendPhone(pool, userId, createNumber());

    const dedupKey = toCodeKey((await readLastCode(userId)).id, SMS);
    const told = await mapSeries(PHONE_DELIVERIES, async ([report]) => {
      await testDb.readRows(REPORT_SQL, { ...report, dedupKey });

      return [report, (await readState(userId, PHONE)).delivery];
    });

    assert.deepEqual(told, PHONE_DELIVERIES);
  });

  test('refuses with a TypeError a user that is not a UUID and a contact type outside CONTACT_TYPE', async () => {
    await assert.rejects(app.run(() => readVerificationCode()), (error) => assertTypeError(error, USER_REFUSAL));
    await assert.rejects(app.run(() => readVerificationCode({ userId: 'nobody', contactType: EMAIL })), (error) => assertTypeError(error, USER_REFUSAL));
    await assert.rejects(
      app.run(() => readVerificationCode({ userId: uuidv7(), contactType: UNKNOWN_CONTACT_TYPE })),
      (error) => assertTypeError(error, CONTACT_TYPE_REFUSAL),
    );
  });
});

describe('confirmVerificationCode', { skip: testDb.skip }, () => {
  test('runs onConfirmed with the locked row of the user in the transaction that uses the code, gives what it gives, and takes the code no more', async () => {
    const email = createAddress();
    const userId = await insertUser({ email });
    const address = createAddress();

    await send(userId, address);

    const { id, code } = await readLastCode(userId);
    const seen = [];

    async function onConfirmed(user) {
      const { rows: [inside] } = await getDb().query(USED_SQL, { id });
      const [outside] = await testDb.readRows(USED_SQL, { id });

      seen.push({
        user: pick(user, ['id', 'email', 'emailUndeliverableAt']),
        isInTransaction: isInTransaction(),
        isUsedInside: inside.used_at !== null,
        isUsedOutside: outside.used_at !== null,
      });

      return CONFIRMED;
    }

    assert.equal(await confirm({
      userId,
      address,
      code,
      onConfirmed,
    }), CONFIRMED);
    assert.deepEqual(seen, [{
      user: { id: userId, email, emailUndeliverableAt: null },
      isInTransaction: true,
      isUsedInside: true,
      isUsedOutside: false,
    }]);
    assert.deepEqual((await readCodes(userId)).map((row) => [row.attempts, row.used_at !== null]), [[0, true]]);
    assert.equal(await readState(userId), null);
    await refusalOf(confirm({ userId, address, code }), CODE_EXPIRED);
  });

  test('counts a wrong code in the row, committed though the call fails, and answers CODE_INVALID with the attempts left; the attempt that reaches maxAttempts uses the code up, and then the right code is CODE_EXPIRED', async () => {
    const userId = await insertUser();
    const address = createAddress();
    const calls = [];

    function onConfirmed(user) {
      calls.push(user.id);

      return CONFIRMED;
    }

    await send(userId, address);

    const { code } = await readLastCode(userId);
    const steps = await mapSeries(Array.from({ length: MAX_ATTEMPTS }), async () => {
      const error = await refusalOf(confirm({
        userId,
        address,
        code: toWrongCode(code),
        onConfirmed,
      }), CODE_INVALID);
      const [row] = await readCodes(userId);

      return { data: error.data, attempts: row.attempts, isUsed: row.used_at !== null };
    });

    assert.deepEqual(steps, Array.from({ length: MAX_ATTEMPTS }, (_, index) => ({
      data: { attemptsLeft: MAX_ATTEMPTS - index - 1 },
      attempts: index + 1,
      isUsed: index + 1 === MAX_ATTEMPTS,
    })));

    await refusalOf(confirm({
      userId,
      address,
      code,
      onConfirmed,
    }), CODE_EXPIRED);

    assert.deepEqual(calls, []);
    assert.equal(await readState(userId), null);
    assert.deepEqual((await readCodes(userId)).map((row) => row.attempts), [MAX_ATTEMPTS]);
  });

  test('rolls the use of the code back, the writes of onConfirmed with it, when onConfirmed throws: the code stays live with its attempts as they were, the error comes out as thrown, and the right code confirms later', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);

    const { code } = await readLastCode(userId);
    const thrown = new Error(FAILURE_MESSAGE);

    async function onConfirmed(user) {
      await getDb().query(NAME_SQL, { id: user.id, firstName: FIRST_NAME });

      throw thrown;
    }

    await refusalOf(confirm({ userId, address, code: toWrongCode(code) }), CODE_INVALID);

    assert.equal(await rejectionOf(confirm({
      userId,
      address,
      code,
      onConfirmed,
    })), thrown);
    assert.deepEqual(await readAttempts(userId), [{ attempts: 1, used_at: null }]);
    assert.deepEqual(await testDb.readRows(FIRST_NAME_SQL, { id: userId }), [{ first_name: null }]);
    assert.equal((await readState(userId)).attemptsLeft, MAX_ATTEMPTS - 1);
    assert.equal(await confirm({ userId, address, code }), CONFIRMED);
  });

  test('takes the right code typed with another address of the user, the same mailbox under a tag too, as a wrong code: a code confirms only the address it went to', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);

    const { code } = await readLastCode(userId);
    const attemptsLeft = await mapSeries([createAddress(), withTag(address)], async (other) => {
      const error = await refusalOf(confirm({ userId, address: other, code }), CODE_INVALID);

      return error.data.attemptsLeft;
    });

    assert.deepEqual(attemptsLeft, [MAX_ATTEMPTS - 1, MAX_ATTEMPTS - 2]);
    assert.equal(await confirm({ userId, address: address.toUpperCase(), code }), CONFIRMED);
  });

  test('confirms a phone by its code typed with the number in another form, and takes the right code typed with another number as a wrong one: a code confirms only the number it went to', async (t) => {
    const pool = await openPhonePool(t);
    const userId = await insertUser();
    const number = createNumber();

    await sendPhone(pool, userId, number);

    const { code } = await readLastCode(userId);
    const error = await refusalOf(confirm({
      userId,
      address: createNumber(),
      code,
      contactType: PHONE,
    }), CODE_INVALID);

    assert.deepEqual(error.data, { attemptsLeft: MAX_ATTEMPTS - 1 });
    assert.equal(await confirm({
      userId,
      address: toTypedNumber(number),
      code,
      contactType: PHONE,
    }), CONFIRMED);
    assert.equal(await readState(userId, PHONE), null);
  });

  test('answers CODE_EXPIRED and runs no onConfirmed while no code may be typed: none was sent, or the one sent has expired, which then counts no attempt', async () => {
    const userId = await insertUser();
    const address = createAddress();
    const calls = [];

    function onConfirmed(user) {
      calls.push(user.id);

      return CONFIRMED;
    }

    await refusalOf(confirm({
      userId,
      address,
      code: '0'.repeat(VERIFICATION_CODE_LENGTH),
      onConfirmed,
    }), CODE_EXPIRED);
    await send(userId, address);

    const { code } = await readLastCode(userId);

    await testDb.readRows(EXPIRE_SQL, { userId });
    await refusalOf(confirm({
      userId,
      address,
      code,
      onConfirmed,
    }), CODE_EXPIRED);

    assert.deepEqual(calls, []);
    assert.deepEqual(await readAttempts(userId), [{ attempts: 0, used_at: null }]);
  });

  test('confirms a code once when two confirmations of it run at once: the second waits for the row of the user, then finds the code used', async (t) => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);

    const { code } = await readLastCode(userId);
    const release = Promise.withResolvers();
    const calls = [];

    function onConfirmed(user) {
      calls.push(user.id);

      return release.promise;
    }

    const first = confirm({
      userId,
      address,
      code,
      onConfirmed,
    });

    t.after(() => {
      release.resolve();

      return Promise.allSettled([first]);
    });
    await waitFor(() => calls.length > 0, 'the first confirmation to reach onConfirmed');

    const second = confirm({
      userId,
      address,
      code,
      onConfirmed,
    });

    t.after(() => Promise.allSettled([second]));

    const waiting = await Promise.race([findSessionId(app, LOCK_USERS_MARK), second]);

    assert.ok(Number.isInteger(waiting), 'The second confirmation ended before it waited for the row of its user');

    release.resolve(CONFIRMED);

    const [won, lost] = await Promise.allSettled([first, second]);

    assert.equal(won.value, CONFIRMED, inspect(won.reason));
    assertAppError(lost.reason, CODE_EXPIRED);
    assert.deepEqual(calls, [userId]);
    assert.deepEqual((await readCodes(userId)).map((row) => [row.attempts, row.used_at !== null]), [[0, true]]);
  });

  test('refuses to run inside a transaction of its caller, whose rollback would undo the count of a wrong code, and leaves the code as it was', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);

    const { code } = await readLastCode(userId);
    const error = await rejectionOf(app.run(() => withTransaction(() => confirmVerificationCode({
      userId,
      contactType: EMAIL,
      address,
      code: toWrongCode(code),
      onConfirmed: () => CONFIRMED,
    }), SESSION_TRANSACTION)));

    assert.equal(error instanceof TypeError, false);
    assert.match(error.message, INSIDE_MESSAGE);
    assert.deepEqual(await readAttempts(userId), [{ attempts: 0, used_at: null }]);
  });

  test('refuses with a TypeError, before any statement and so counting no attempt, a code that is not six digits, an onConfirmed that is not a function, a user that is not a UUID and an address that is no email', async () => {
    const userId = await insertUser();
    const address = createAddress();

    await send(userId, address);

    const { code } = await readLastCode(userId);
    const typed = [
      code.slice(1),
      `${code}0`,
      Number(code),
      `${code.slice(1)}a`,
      ` ${code.slice(1)}`,
      '٠١٢٣٤٥',
      null,
    ];
    const refusals = [
      ...typed.map((other) => [{ userId, address, code: other }, CODE_REFUSAL]),
      [{
        userId,
        address,
        code,
        onConfirmed: null,
      }, CODE_REFUSAL],
      [{
        userId,
        address,
        code,
        onConfirmed: CONFIRMED,
      }, CODE_REFUSAL],
      [{ userId: 'nobody', address, code }, USER_REFUSAL],
      [{ userId, address: 'anna', code }, ADDRESS_REFUSAL],
    ];

    await mapSeries(refusals, ([options, message]) => assert.rejects(confirm(options), (error) => assertTypeError(error, message)));
    assert.deepEqual(await readAttempts(userId), [{ attempts: 0, used_at: null }]);
  });
});

describe('deleteOldVerificationCodes', { skip: testDb.skip }, () => {
  test('deletes the codes sent longer than keepFor ago, whatever became of them, the oldest first and at most limit a call, and keeps the younger ones', async () => {
    const userId = await insertUser();

    await mapSeries(OLD_CODE_HOURS, (hours) => insertPastCodes({ userId, count: 1, hours }));
    await insertPastCodes({ userId, count: 1, hours: HOURS_AGO.KEPT });
    await send(userId, createAddress());

    const [, usedUp, last, ...young] = await readCodeIds(userId);

    await testDb.readRows(USE_UP_SQL, { id: usedUp, attempts: MAX_ATTEMPTS });

    const steps = await mapSeries([SMALL_LIMIT, SMALL_LIMIT, SMALL_LIMIT], async (limit) => ({
      count: await cleanUp(limit),
      left: await readCodeIds(userId),
    }));

    assert.deepEqual(steps, [
      { count: SMALL_LIMIT, left: [last, ...young] },
      { count: 1, left: young },
      { count: 0, left: young },
    ]);
  });

  test('refuses a keepFor that is not a positive duration and a limit that is not a positive integer, and deletes nothing', async () => {
    const userId = await insertUser();

    await insertPastCodes({ userId, count: 1, hours: HOURS_AGO.OUT_OF_WINDOW });

    const calls = [
      ...[undefined, null, '', '1', 1, '0s', '-1d', '1x', ['1d']].map((keepFor) => ({ keepFor, limit: LIMIT })),
      ...[undefined, null, 0, -1, 1.5, '2', Number.NaN, Infinity].map((limit) => ({ keepFor: KEEP_FOR, limit })),
    ];

    await Promise.all(calls.map((call) => assert.rejects(
      app.run(() => deleteOldVerificationCodes(call)),
      { name: 'TypeError', message: CLEANUP_REFUSAL },
    )));
    await assert.rejects(app.run(() => deleteOldVerificationCodes()), { name: 'TypeError', message: CLEANUP_REFUSAL });
    assert.equal((await readCodes(userId)).length, 1);
  });

  test('passes over an old code another transaction holds, without waiting for it: the rest go, and the held one goes once it is let go', async (t) => {
    const hurried = testDb.open({ db: HURRIED_DB }, t);
    const userId = await insertUser();

    await insertPastCodes({ userId, count: OLD_CODES, hours: HOURS_AGO.OUT_OF_WINDOW });

    const [held] = await readCodeIds(userId);
    const keeper = await testDb.openKeeper(t);

    await keeper.holdRow(TABLE.VERIFICATION_CODES, held);

    const [outcome] = await Promise.allSettled([cleanUp(LIMIT, hurried)]);

    assert.equal(outcome.value, OLD_CODES - 1, inspect(outcome.reason));
    assert.deepEqual(await readCodeIds(userId), [held]);

    await keeper.release();

    assert.equal(await cleanUp(LIMIT, hurried), 1);
    assert.deepEqual(await readCodes(userId), []);
  });

  test('lets a send go on while a cleanup holds old codes of the same user: the cleanup may hold the live code it read past its range until its batch commits, the send waits for that and never crosses it, and both commit', async (t) => {
    const userId = await insertUser();
    const address = createAddress();

    await insertPastCodes({ userId, count: OLD_CODES, hours: HOURS_AGO.OUT_OF_WINDOW });
    await send(userId, address);
    await ageLiveCode(userId);

    const retired = await readLastCode(userId);
    const taken = Promise.withResolvers();
    const release = Promise.withResolvers();
    const cleanup = app.run(() => withTransaction(async () => {
      taken.resolve(await deleteOldVerificationCodes({ keepFor: KEEP_FOR, limit: LIMIT }));
      await release.promise;
    }, SESSION_TRANSACTION));

    t.after(() => {
      release.resolve();

      return Promise.allSettled([cleanup]);
    });

    assert.equal(await Promise.race([taken.promise, cleanup]), OLD_CODES);

    const sending = Promise.allSettled([send(userId, address)]);

    await sleep(CLEANUP_HOLD_MS);
    release.resolve();
    await cleanup;

    const [sent] = await sending;

    assert.equal(sent.status, 'fulfilled', inspect(sent.reason));
    assert.deepEqual((await readCodes(userId)).map((row) => [row.id === retired.id, row.used_at !== null]), [[true, true], [false, false]]);
  });
});
