import { VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { NOTIFICATION_CANCEL_REASON } from '#core/notification/drain.js';
import { toChannelDedupKey } from '#core/notification/index.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { DELIVERY_STATE } from '#enums/delivery-state.js';
import { ERROR_CATALOG, ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { SCOPE } from '#enums/scope.js';
import { TABLE } from '#enums/table.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import { createAlertReceiver, NO_THROTTLE, readBlock } from '#root/tests/helper/alert.js';
import { errorBody, successBody } from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import {
  answerSiteverify,
  CAPTCHA_TEST_ENV,
  CAPTCHA_TEST_TOKEN,
  createSiteverifyReceiver,
} from '#root/tests/helper/captcha.js';
import { createTestDb } from '#root/tests/helper/db.js';
import {
  DEV_ENV,
  listOperations,
  NO_STORE,
  readDocumentedOperations,
  readSpec,
} from '#root/tests/helper/guard.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertChallenged,
  assertError,
  assertForbidden,
  assertNoChanges,
  assertNoContent,
  assertNotFound,
  assertOk,
  assertRevoked,
  blockByHand,
  blockRequest,
  describeAudit,
  getMeRequest,
  ME_URL,
  migrateAndSeed,
  openLoggedRouteApp,
  openRouteApp,
  readAnsweredConflicts,
  readDocumentedConflicts,
  readFailures,
  readStatuses,
  send,
  signInAs,
} from '#root/tests/helper/route.js';
import {
  buildDownApp,
  readAppRows,
  readAudit,
  TEST_CLIENT,
  toBearer,
} from '#root/tests/helper/session.js';
import { createSmsReceiver, KYIVSTAR_TEST_ENV, readSmsSection } from '#root/tests/helper/sms.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs, convertStringToSeconds, nowUtc } from '#utils/date.js';
import { pick } from '#utils/object.js';
import { ALPHABET, randomString } from '#utils/random.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();

const SKIP = testRedis.skip || testDb.skip;

const PHONE_URL = `${ME_URL}/phone`;
const CODE_URL = `${PHONE_URL}/code`;
const PHONE_OPERATIONS = Object.freeze([`DELETE ${PHONE_URL}`, `GET ${CODE_URL}`, `POST ${CODE_URL}`, `PUT ${PHONE_URL}`]);

// The dedup key sendVerificationCode() of src/core/verification/index.js gives the message of a code: this, then its id.
const CODE_KEY_PREFIX = 'verification-code:';

const CODE_REGEXP = new RegExp(`^[0-9]{${VERIFICATION_CODE_LENGTH}}$`);
const DIGITS = 10;

// A code of the right form for a request that never reaches a live code.
const ANY_CODE = '012345';

// inject() comes from loopback, an internal request no limiter counts: the client is named in X-Forwarded-For.
const CLIENT_HEADERS = Object.freeze({ [HEADER.X_FORWARDED_FOR]: TEST_CLIENT.ip });

// The clock of the database steps back and differs from that of this process: the seconds an answer counts by it are
// compared within this.
const CLOCK_TOLERANCE_SECONDS = 5;

const MINUTE_MS = convertStringToMs('1m');

// Far past the cooldown and far within the day the caps count.
const AGE_SECONDS = convertStringToSeconds('1h');

// A mobile number of the country of config.notification.sms.callingCodes, of its own for each test, and one of the
// United States, a country the list leaves out unless a test names it.
const INTERNATIONAL_PREFIX = '+';
const TRUNK_PREFIX = '0';
const COUNTRY_CODE = '380';
const MOBILE_PREFIX = `${INTERNATIONAL_PREFIX}${COUNTRY_CODE}67`;
const SUBSCRIBER_DIGITS = 7;
const FOREIGN_CALLING_CODE = '1';
const FOREIGN_NUMBER = '+12025550123';
const TYPED_FOREIGN_NUMBER = '+1 (202) 555-0123';

// How people write a number: " +380 (67) 123-45-67 ".
const NUMBER_PARTS_REGEXP = /^(\+\d{3})(\d{2})(\d{3})(\d{2})(\d{2})$/;
const TYPED_NUMBER = ' $1 ($2) $3-$4-$5 ';

const PHONE_FIELD = 'phone';
const CALLING_CODE_OPERATOR = 'callingCode';

const ISSUED_FIELDS = Object.freeze(['expiresIn', 'resendIn']);
const STATE_FIELDS = Object.freeze(['attemptsLeft', 'delivery', 'expiresIn', 'resendIn']);
const PHONE_FIELDS = Object.freeze(['phone', 'phoneVerifiedAt']);
const NO_PHONE = Object.freeze({ phone: null, phoneVerifiedAt: null });

// What the SMS of a code may have become, the reports of its provider among it, and what GET tells of it.
const DELIVERIES = Object.freeze([
  [{ status: OUTBOX_STATUS.PENDING, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.PENDING],
  [{ status: OUTBOX_STATUS.PROCESSING, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.PENDING],
  [{ status: OUTBOX_STATUS.SENT, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.SENT],
  [{ status: OUTBOX_STATUS.SENT, isDelivered: true, isUndelivered: false }, DELIVERY_STATE.DELIVERED],
  [{ status: OUTBOX_STATUS.SENT, isDelivered: false, isUndelivered: true }, DELIVERY_STATE.UNDELIVERABLE],
  [{ status: OUTBOX_STATUS.FAILED, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.UNDELIVERABLE],
  [{ status: OUTBOX_STATUS.CANCELLED, isDelivered: false, isUndelivered: false }, DELIVERY_STATE.UNDELIVERABLE],
]);

const LIVE_CODE_SQL = `
  SELECT id, expires_at
  FROM verification_codes
  WHERE user_id = :userId AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
`;
const CODES_SQL = 'SELECT used_at FROM verification_codes WHERE user_id = :userId ORDER BY created_at, id';

// The codes the other tests of this file have sent count toward the cap of all users: a test sets it one above them.
const PHONE_CODES_COUNT_SQL = 'SELECT COUNT(*) AS count FROM verification_codes WHERE contact_type = :contactType';

const DAY_SECONDS = convertStringToSeconds('1d');
const CAP_ALERT_TITLE = 'Verification codes reached their daily cap';
const MESSAGE_SQL = 'SELECT status, last_error, payload FROM notifications WHERE dedup_key = :dedupKey';
const MESSAGES_SQL = 'SELECT channel, type, status, payload FROM notifications WHERE user_id = :userId ORDER BY id';
const REPORT_SQL = `
  UPDATE notifications
  SET status = :status, delivered_at = IF(:isDelivered, CURRENT_TIMESTAMP(3), NULL),
    undelivered_at = IF(:isUndelivered, CURRENT_TIMESTAMP(3), NULL)
  WHERE dedup_key = :dedupKey
`;
const STORE_PHONE_SQL = 'UPDATE users SET phone = :phone, phone_verified_at = CURRENT_TIMESTAMP(3) WHERE id = :id';
const HOLDERS_SQL = 'SELECT id FROM users WHERE phone = :phone ORDER BY id';
const AGE_CODES_SQL = 'UPDATE verification_codes SET created_at = created_at - INTERVAL :ageSeconds SECOND WHERE user_id = :userId';
const EXPIRE_CODES_SQL = 'UPDATE verification_codes SET expires_at = CURRENT_TIMESTAMP(3) - INTERVAL :ageSeconds SECOND WHERE user_id = :userId';

// The rows the routes write: a refused request leaves each of them as it was.
const STATE_SQL = Object.freeze([
  'SELECT * FROM users ORDER BY id',
  'SELECT * FROM audit_logs ORDER BY id',
  'SELECT * FROM notifications ORDER BY id',
  'SELECT * FROM verification_codes ORDER BY id',
]);

// The SMS channel on, its providers at a receiver of the test: no worker runs here, so a code stays in its row.
async function openPhoneApp(t, { sms, ...sections } = {}) {
  const receiver = await createSmsReceiver(t);

  return openRouteApp(t, testDb, { ...sections, notification: { sms: readSmsSection(receiver, sms) } });
}

function createNumber() {
  return `${MOBILE_PREFIX}${randomString(SUBSCRIBER_DIGITS, ALPHABET.DIGITS)}`;
}

function toTypedNumber(number) {
  return number.replace(NUMBER_PARTS_REGEXP, TYPED_NUMBER);
}

function toDigits(number) {
  return number.slice(INTERNATIONAL_PREFIX.length);
}

function getCodeRequest() {
  return { method: 'GET', url: CODE_URL };
}

function postCodeRequest(phone) {
  return { method: 'POST', url: CODE_URL, payload: { phone } };
}

function putPhoneRequest(phone, code) {
  return { method: 'PUT', url: PHONE_URL, payload: { phone, code } };
}

function deletePhoneRequest() {
  return { method: 'DELETE', url: PHONE_URL };
}

function fromClient(request) {
  return { ...request, headers: { ...CLIENT_HEADERS, ...request.headers } };
}

function readPhoneState(fastify) {
  return mapSeries(STATE_SQL, (sql) => readAppRows(fastify, sql));
}

function toMessageKey(codeId) {
  return toChannelDedupKey(`${CODE_KEY_PREFIX}${codeId}`, NOTIFICATION_CHANNEL.SMS);
}

async function readLiveCode(fastify, userId) {
  const [live = null] = await readAppRows(fastify, LIVE_CODE_SQL, { userId });

  assert.ok(live !== null, 'The user has no code that may be typed');

  return live;
}

async function readMessageState(fastify, codeId) {
  const [row] = await readAppRows(fastify, MESSAGE_SQL, { dedupKey: toMessageKey(codeId) });

  return { status: row.status, lastError: row.last_error, hasSecret: Object.hasOwn(row.payload, 'secret') };
}

// No answer carries the code: it is read from its SMS, which no worker has sent.
async function readSentCode(fastify, userId) {
  const live = await readLiveCode(fastify, userId);
  const [message] = await readAppRows(fastify, MESSAGE_SQL, { dedupKey: toMessageKey(live.id) });

  return message.payload.secret.code;
}

async function sendCode(fastify, device, phone) {
  const response = await send(fastify, device, postCodeRequest(phone));

  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  return { response, code: await readSentCode(fastify, device.userId) };
}

// A code of the right form that is not the one sent: its last digit moved by one.
function toWrongCode(code) {
  return `${code.slice(0, -1)}${(Number(code.at(-1)) + 1) % DIGITS}`;
}

function readMessages(fastify, userId) {
  return readAppRows(fastify, MESSAGES_SQL, { userId });
}

async function readRecords(fastify, userId) {
  return (await readAudit(fastify, userId)).map((row) => [row.action, row.actor_id, row.meta]);
}

function confirmationOf(userId) {
  return [AUDIT_ACTION.USER_CONTACT_CONFIRM, userId, { contactType: CONTACT_TYPE.PHONE, isChanged: true }];
}

function removalOf(userId) {
  return [AUDIT_ACTION.USER_CONTACT_REMOVE, userId, { contactType: CONTACT_TYPE.PHONE }];
}

function readData(response) {
  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  const body = response.json();

  assert.deepEqual(body, successBody(response, body.data));
  assert.equal(response.headers[HEADER.CACHE_CONTROL], NO_STORE);

  return body.data;
}

async function readPhoneFields(fastify, device) {
  return pick(readData(await send(fastify, device, getMeRequest())), PHONE_FIELDS);
}

function assertAbout(actual, expected, name) {
  assert.ok(Number.isInteger(actual) && Math.abs(actual - expected) <= CLOCK_TOLERANCE_SECONDS, `${name} is ${actual}, not about ${expected}`);
}

function assertSeconds(data, { verification }) {
  assertAbout(data.expiresIn, convertStringToSeconds(verification.ttl), 'expiresIn');
  assertAbout(data.resendIn, convertStringToSeconds(verification.cooldown), 'resendIn');
}

function assertIssued(response, config) {
  const data = readData(response);

  assert.deepEqual(Object.keys(data).toSorted(), ISSUED_FIELDS);
  assertSeconds(data, config);

  return data;
}

// Of a code sent a moment ago: one sent earlier has less of its cooldown and of its life left.
function assertCodeState(response, config, { attemptsLeft = config.verification.maxAttempts, delivery = DELIVERY_STATE.PENDING } = {}) {
  const data = readData(response);

  assert.deepEqual(Object.keys(data).toSorted(), STATE_FIELDS);
  assert.deepEqual(pick(data, ['attemptsLeft', 'delivery']), { attemptsLeft, delivery });
  assertSeconds(data, config);
}

function assertWrongCode(response, attemptsLeft) {
  const { statusCode, message } = ERROR_CATALOG[ERROR_CODE.CODE_INVALID];

  assert.equal(response.statusCode, statusCode, response.body);
  assert.deepEqual(response.json(), errorBody(response, ERROR_CODE.CODE_INVALID, message, { attemptsLeft }));
}

function assertExpired(response) {
  assertError(response, ERROR_CODE.CODE_EXPIRED);
}

function assertLimited(response, maxSeconds) {
  assertError(response, ERROR_CODE.RATE_LIMIT_ERROR);

  const retryAfter = Number(response.headers[HEADER.RETRY_AFTER]);

  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= maxSeconds, `Retry-After is ${response.headers[HEADER.RETRY_AFTER]}`);

  return retryAfter;
}

function assertUntextable(response, phone, callingCodes) {
  const { statusCode, message } = ERROR_CATALOG[ERROR_CODE.VALIDATION_ERROR];

  assert.equal(response.statusCode, statusCode, response.body);
  assert.deepEqual(response.json(), {
    ...errorBody(response, ERROR_CODE.VALIDATION_ERROR, message),
    validation: [{
      column: PHONE_FIELD,
      columnValue: phone,
      operator: CALLING_CODE_OPERATOR,
      operatorValue: callingCodes,
    }],
  });
}

function assertInvalid(responses, bodies) {
  assert.deepEqual(
    responses.map((response) => [response.statusCode, response.json().code, readFailures(response)]),
    bodies.map(([, failures]) => [HTTP_STATUS.UNPROCESSABLE_ENTITY, ERROR_CODE.VALIDATION_ERROR, failures]),
  );
}

async function confirmNumber(fastify, device, number = createNumber()) {
  const { code } = await sendCode(fastify, device, number);

  return readData(await send(fastify, device, putPhoneRequest(number, code)));
}

describe('the guard of the routes of the phone', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('answers 401 with the Bearer challenge to a request without a token, with one that is none or with a refresh token, on each route of the phone, and writes nothing', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const number = createNumber();
    const strangers = [null, { bearer: toBearer('not-a-token') }, { bearer: toBearer(device.issued.refreshToken) }];
    const requests = [getCodeRequest(), postCodeRequest(number), putPhoneRequest(number, ANY_CODE), deletePhoneRequest()];
    const pairs = strangers.flatMap((stranger) => requests.map((request) => [stranger, request]));
    const stateBefore = await readPhoneState(fastify);
    const responses = await mapSeries(pairs, ([stranger, request]) => send(fastify, stranger, request));

    responses.forEach((response) => assertChallenged(response));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
  });
});

describe('POST /api/v1/users/me/phone/code', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('sends a code of 6 digits in one SMS row to the number typed with spaces, brackets and hyphens, kept in E.164, with the minutes it lasts and the moment it ends, and answers 200 with the seconds it lasts and those until another may be sent, never the code: no row of another channel is written, the user stays as they were and nothing is recorded', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const number = createNumber();
    const { response, code } = await sendCode(fastify, device, toTypedNumber(number));
    const live = await readLiveCode(fastify, device.userId);

    assertIssued(response, fastify.config);
    assert.match(code, CODE_REGEXP);
    assert.equal(response.body.includes(code), false);
    assert.deepEqual(await readMessages(fastify, device.userId), [{
      channel: NOTIFICATION_CHANNEL.SMS,
      type: NOTIFICATION_TYPE.USER_VERIFY_PHONE,
      status: OUTBOX_STATUS.PENDING,
      payload: {
        secret: { code, recipient: number },
        ttlMinutes: convertStringToMs(fastify.config.verification.ttl) / MINUTE_MS,
        expiresAt: live.expires_at.toISOString(),
      },
    }]);
    assert.deepEqual(await readPhoneFields(fastify, device), NO_PHONE);
    assert.deepEqual(await readAudit(fastify, device.userId), []);
  });

  test('answers 409 NO_CHANGES to a code for one\'s own confirmed number, typed in another form, and writes nothing; a code to another number goes', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const { phone } = await confirmNumber(fastify, device);
    const stateBefore = await readPhoneState(fastify);

    assertNoChanges(await send(fastify, device, postCodeRequest(toTypedNumber(phone))));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
    assertIssued(await send(fastify, device, postCodeRequest(createNumber())), fastify.config);
  });

  test('answers 422 on phone, with the operator callingCode and the calling codes the server texts, to a number of a country config.notification.sms.callingCodes leaves out and to a number of a country it names that no provider that is on reaches, and writes nothing', async (t) => {
    const fastify = await openPhoneApp(t, { sms: { callingCodes: [COUNTRY_CODE] } });
    const kyivstarOnly = await openPhoneApp(t, { sms: { env: KYIVSTAR_TEST_ENV, callingCodes: [COUNTRY_CODE, FOREIGN_CALLING_CODE] } });
    const device = await signInAs(fastify);
    const other = await signInAs(kyivstarOnly);
    const stateBefore = await readPhoneState(fastify);

    assertUntextable(await send(fastify, device, postCodeRequest(TYPED_FOREIGN_NUMBER)), FOREIGN_NUMBER, [COUNTRY_CODE]);
    assertUntextable(await send(kyivstarOnly, other, postCodeRequest(TYPED_FOREIGN_NUMBER)), FOREIGN_NUMBER, [COUNTRY_CODE, FOREIGN_CALLING_CODE]);
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
    assertIssued(await send(kyivstarOnly, other, postCodeRequest(createNumber())), kyivstarOnly.config);
  });

  test('answers 422 to a body without a phone, to a null phone and to one that is no international number: written the national way, without its "+" or with letters, and writes nothing', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const number = createNumber();
    const bodies = [
      [{}, [[PHONE_FIELD, 'required']]],
      [{ phone: null }, [[PHONE_FIELD, 'type']]],
      [{ phone: `${TRUNK_PREFIX}${toDigits(number).slice(COUNTRY_CODE.length)}` }, [[PHONE_FIELD, 'format']]],
      [{ phone: toDigits(number) }, [[PHONE_FIELD, 'format']]],
      [{ phone: `${MOBILE_PREFIX} CALL ME` }, [[PHONE_FIELD, 'format']]],
    ];
    const stateBefore = await readPhoneState(fastify);
    const responses = await mapSeries(bodies, ([payload]) => send(fastify, device, { method: 'POST', url: CODE_URL, payload }));

    assertInvalid(responses, bodies);
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
  });

  test('answers 429 RATE_LIMIT_ERROR to another code within the cooldown, to any number, with a Retry-After never above the resendIn of the code before, and writes nothing; past the cooldown a new code goes and ends the one before it, which then counts as a wrong code, and its SMS, which no worker had taken, is cancelled without its code', async (t) => {
    const fastify = await openPhoneApp(t);
    const { maxAttempts } = fastify.config.verification;
    const device = await signInAs(fastify);
    const number = createNumber();
    const { response, code: first } = await sendCode(fastify, device, number);
    const replaced = await readLiveCode(fastify, device.userId);
    const { resendIn } = assertIssued(response, fastify.config);
    const stateBefore = await readPhoneState(fastify);

    assertLimited(await send(fastify, device, postCodeRequest(createNumber())), resendIn);
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
    assertCodeState(await send(fastify, device, getCodeRequest()), fastify.config);

    await readAppRows(fastify, AGE_CODES_SQL, { userId: device.userId, ageSeconds: AGE_SECONDS });

    const { code: second } = await sendCode(fastify, device, number);
    const codes = await readAppRows(fastify, CODES_SQL, { userId: device.userId });

    assert.deepEqual(codes.map((row) => row.used_at !== null), [true, false]);
    assert.deepEqual(await readMessageState(fastify, replaced.id), {
      status: OUTBOX_STATUS.CANCELLED,
      lastError: NOTIFICATION_CANCEL_REASON.REPLACED,
      hasSecret: false,
    });
    assertWrongCode(await send(fastify, device, putPhoneRequest(number, first)), maxAttempts - 1);
    assert.equal(readData(await send(fastify, device, putPhoneRequest(number, second))).phone, number);
  });

  test('answers 429 RATE_LIMIT_ERROR with a Retry-After of up to a day once all users together were sent typeDailyLimits.phone codes within the day, writes nothing, and tells the admins by one failure alert once the refused transaction is over', async (t) => {
    const alerts = await createAlertReceiver(t);
    const [{ count }] = await testDb.readRows(PHONE_CODES_COUNT_SQL, { contactType: CONTACT_TYPE.PHONE });
    const fastify = await openPhoneApp(t, {
      env: alerts.env.webhook,
      verification: { typeDailyLimits: { [CONTACT_TYPE.PHONE]: Number(count) + 1 } },
      alert: { ...alerts.config.alert, throttleWindow: NO_THROTTLE },
    });
    const [first, second] = await mapSeries(Array.from({ length: 2 }), () => signInAs(fastify));

    assertIssued((await sendCode(fastify, first, createNumber())).response, fastify.config);
    assertLimited(await send(fastify, second, postCodeRequest(createNumber())), DAY_SECONDS);
    assert.deepEqual(await readAppRows(fastify, CODES_SQL, { userId: second.userId }), []);

    await waitFor(() => alerts.requests.length > 0, 'the alert of the cap of SMS codes');

    assert.deepEqual(alerts.requests.map(({ body }) => ({
      title: body.title,
      throttleClass: body.throttleClass,
      contactType: readBlock(body, 'Error').contactType,
    })), [{ title: CAP_ALERT_TITLE, throttleClass: THROTTLE_CLASS.FAILURE, contactType: CONTACT_TYPE.PHONE }]);
  });

  test('takes 3 requests a minute from a user whatever their answers: past them a code for a free number is refused with 429 RATE_LIMIT_ERROR and Retry-After before the database is asked, while GET, PUT and another user go on', async (t) => {
    const fastify = await openPhoneApp(t);
    const { max, window } = fastify.config.rateLimit.routes.contactCode;
    const device = await signInAs(fastify);
    const other = await signInAs(fastify);
    const { phone } = await confirmNumber(fastify, device);
    const refused = await mapSeries(Array.from({ length: max }, () => postCodeRequest(phone)), (request) => send(fastify, device, fromClient(request)));

    refused.forEach((response) => assertNoChanges(response));

    const stateBefore = await readPhoneState(fastify);

    assertLimited(await send(fastify, device, fromClient(postCodeRequest(createNumber()))), convertStringToSeconds(window));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
    assertExpired(await send(fastify, device, fromClient(getCodeRequest())));
    assertExpired(await send(fastify, device, fromClient(putPhoneRequest(createNumber(), ANY_CODE))));
    assertIssued(await send(fastify, other, fromClient(postCodeRequest(createNumber()))), fastify.config);
  });
});

describe('GET /api/v1/users/me/phone/code', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('answers 409 CODE_EXPIRED to a user who was never sent a code, and gives the one that may be typed once it is sent: the seconds it lasts, those until another may be sent, the wrong codes it takes and what became of its SMS, never the code', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);

    assertExpired(await send(fastify, device, getCodeRequest()));

    const { code } = await sendCode(fastify, device, createNumber());
    const response = await send(fastify, device, getCodeRequest());

    assertCodeState(response, fastify.config);
    assert.equal(response.body.includes(code), false);
  });

  test('tells what became of the SMS of the code: pending while it waits or is being sent, sent once a provider took it, delivered once the provider reported it reached the phone, and undeliverable once it failed, was cancelled or was reported undelivered', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);

    await sendCode(fastify, device, createNumber());

    const dedupKey = toMessageKey((await readLiveCode(fastify, device.userId)).id);
    const deliveries = await mapSeries(DELIVERIES, async ([report]) => {
      await readAppRows(fastify, REPORT_SQL, { ...report, dedupKey });

      return readData(await send(fastify, device, getCodeRequest())).delivery;
    });

    assert.deepEqual(deliveries, DELIVERIES.map(([, delivery]) => delivery));
  });
});

describe('PUT /api/v1/users/me/phone', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('confirms the number by its code, typed in another form: 200 with the user, whose phone is the number in E.164, confirmed at the moment of the confirmation, as GET /me then shows; one record of user.contact_confirm names the change and not the number, and the code is used, while a new one may be sent at once', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);
    const startedAt = nowUtc().toISOString();
    const response = await send(fastify, device, putPhoneRequest(toTypedNumber(number), code));
    const endedAt = nowUtc().toISOString();
    const user = readData(await send(fastify, device, getMeRequest()));

    assertOk(response, user);
    assert.deepEqual(pick(user, ['id', 'phone']), { id: device.userId, phone: number });
    assert.ok(startedAt <= user.phoneVerifiedAt && user.phoneVerifiedAt <= endedAt, `${user.phoneVerifiedAt} is not between ${startedAt} and ${endedAt}`);
    assert.deepEqual(await readAudit(fastify, device.userId), [describeAudit(response, device.userId, {
      action: AUDIT_ACTION.USER_CONTACT_CONFIRM,
      entityType: TABLE.USERS,
      entityId: device.userId,
      meta: { contactType: CONTACT_TYPE.PHONE, isChanged: true },
    })]);
    assertExpired(await send(fastify, device, getCodeRequest()));
    assertIssued(await send(fastify, device, postCodeRequest(createNumber())), fastify.config);
  });

  test('counts each wrong code, the right one for another number among them: 409 CODE_INVALID with the attempts left, 2, 1 and 0, which GET shows too; the code used up, the right code and GET answer 409 CODE_EXPIRED and the user stays as they were, until a new code, which may be sent at once, confirms the number', async (t) => {
    const fastify = await openPhoneApp(t);
    const { maxAttempts } = fastify.config.verification;
    const device = await signInAs(fastify);
    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);
    const wrongRequests = Array.from({ length: maxAttempts }, (item, index) => (index === 1
      ? putPhoneRequest(createNumber(), code)
      : putPhoneRequest(number, toWrongCode(code))));
    const answers = await mapSeries(wrongRequests, async (request) => [
      await send(fastify, device, request),
      await send(fastify, device, getCodeRequest()),
    ]);

    answers.forEach(([response], index) => assertWrongCode(response, maxAttempts - index - 1));
    answers.slice(0, -1).forEach(([, state], index) => assertCodeState(state, fastify.config, { attemptsLeft: maxAttempts - index - 1 }));
    assertExpired(answers.at(-1)[1]);
    assertExpired(await send(fastify, device, putPhoneRequest(number, code)));
    assert.deepEqual(await readPhoneFields(fastify, device), NO_PHONE);

    const { code: next } = await sendCode(fastify, device, number);

    assert.equal(readData(await send(fastify, device, putPhoneRequest(number, next))).phone, number);
  });

  test('answers 409 CODE_EXPIRED to a user who was never sent a code and to a code past its end, the right one too; a new code may then be sent at once and confirms the number', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const number = createNumber();

    assertExpired(await send(fastify, device, putPhoneRequest(number, ANY_CODE)));

    const { code: late } = await sendCode(fastify, device, number);

    await readAppRows(fastify, EXPIRE_CODES_SQL, { userId: device.userId, ageSeconds: AGE_SECONDS });
    assertExpired(await send(fastify, device, getCodeRequest()));
    assertExpired(await send(fastify, device, putPhoneRequest(number, late)));

    const { code } = await sendCode(fastify, device, number);

    assert.equal(readData(await send(fastify, device, putPhoneRequest(number, code))).phone, number);
  });

  test('answers a confirmation repeated after its answer with the user as the first one did and writes nothing more, while the number stays the confirmed phone of the user: another number answers 409 CODE_EXPIRED, and so does the same one once the phone is removed', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);
    const user = readData(await send(fastify, device, putPhoneRequest(number, code)));
    const stateBefore = await readPhoneState(fastify);

    assertOk(await send(fastify, device, putPhoneRequest(toTypedNumber(number), code)), user);
    assertExpired(await send(fastify, device, putPhoneRequest(createNumber(), code)));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
    assertNoContent(await send(fastify, device, deletePhoneRequest()));
    assertExpired(await send(fastify, device, putPhoneRequest(number, code)));
  });

  test('lets two accounts hold the same number: a code goes to a number another account has confirmed, as to any other, and confirms it, 200, while the other account keeps it', async (t) => {
    const fastify = await openPhoneApp(t);
    const holder = await signInAs(fastify);
    const device = await signInAs(fastify);
    const { phone } = await confirmNumber(fastify, holder);
    const user = await confirmNumber(fastify, device, phone);
    const holders = await readAppRows(fastify, HOLDERS_SQL, { phone });

    assert.equal(user.phone, phone);
    assert.deepEqual(holders.map((row) => row.id), [holder.userId, device.userId].toSorted());
    assert.equal((await readPhoneFields(fastify, holder)).phone, phone);
  });

  test('answers two confirmations sent at once with the same user, 200 to each, as the lock of the user orders them: the later one finds the code used and the number confirmed, and the change is recorded once', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);
    const requests = [putPhoneRequest(number, code), putPhoneRequest(number, code)];
    const [first, second] = await Promise.all(requests.map((request) => send(fastify, device, request)));
    const user = readData(first);

    assertOk(second, user);
    assert.equal(user.phone, number);
    assert.deepEqual(await readRecords(fastify, device.userId), [confirmationOf(device.userId)]);
  });

  test('answers 422 to a body without a code, to a code that is not 6 digits, to a number and to a null phone, and counts no attempt; past 5 a minute the right code too is refused with 429 RATE_LIMIT_ERROR and Retry-After before the database is asked, and the code stays as it was', async (t) => {
    const fastify = await openPhoneApp(t);
    const { max, window } = fastify.config.rateLimit.routes.contactCheck;
    const device = await signInAs(fastify);
    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);
    const invalid = [
      [{ phone: number }, [['code', 'required']]],
      [{ phone: number, code: code.slice(1) }, [['code', 'pattern'], ['code', 'minLength']]],
      [{ phone: number, code: `${code.slice(1)}x` }, [['code', 'pattern']]],
      [{ phone: number, code: Number(code) }, [['code', 'type']]],
      [{ phone: null, code }, [[PHONE_FIELD, 'type']]],
    ];
    const bodies = Array.from({ length: max }, (item, index) => invalid[index % invalid.length]);
    const stateBefore = await readPhoneState(fastify);
    const responses = await mapSeries(bodies, ([payload]) => send(fastify, device, fromClient({ method: 'PUT', url: PHONE_URL, payload })));

    assertInvalid(responses, bodies);
    assertLimited(await send(fastify, device, fromClient(putPhoneRequest(number, code))), convertStringToSeconds(window));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
    assertCodeState(await send(fastify, device, getCodeRequest()), fastify.config);
  });
});

describe('DELETE /api/v1/users/me/phone', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('removes the confirmed phone: 204 without a body, the user without a phone and its confirmation, as GET /me then shows, and one record of user.contact_remove that names the contact type alone; repeated, and for a user who never had a phone, it answers 204 and writes nothing, and the number removed takes a code again', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);
    const stranger = await signInAs(fastify);
    const { phone } = await confirmNumber(fastify, device);
    const response = await send(fastify, device, deletePhoneRequest());

    assertNoContent(response);
    assert.deepEqual(await readPhoneFields(fastify, device), NO_PHONE);

    const [confirmation, removal] = await readAudit(fastify, device.userId);

    assert.equal(confirmation.action, AUDIT_ACTION.USER_CONTACT_CONFIRM);
    assert.deepEqual(removal, describeAudit(response, device.userId, {
      action: AUDIT_ACTION.USER_CONTACT_REMOVE,
      entityType: TABLE.USERS,
      entityId: device.userId,
      meta: { contactType: CONTACT_TYPE.PHONE },
    }));

    const stateBefore = await readPhoneState(fastify);
    const repeated = await mapSeries([device, stranger], (actor) => send(fastify, actor, deletePhoneRequest()));

    repeated.forEach((answer) => assertNoContent(answer));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
    assertIssued(await send(fastify, device, postCodeRequest(phone)), fastify.config);
  });
});

describe('the number of a phone in the audit and the log', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('is in neither: a code sent to it, a wrong code and the right one, a refused number and the removal of the phone leave no record and no line that holds a number', async (t) => {
    const receiver = await createSmsReceiver(t);
    const { fastify, sink } = await openLoggedRouteApp(t, testDb, { notification: { sms: readSmsSection(receiver) } });
    const device = await signInAs(fastify);
    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);
    const steps = [
      putPhoneRequest(number, toWrongCode(code)),
      putPhoneRequest(number, code),
      postCodeRequest(TYPED_FOREIGN_NUMBER),
      deletePhoneRequest(),
    ];
    const statuses = readStatuses(await mapSeries(steps, (request) => send(fastify, device, request)));
    const texts = [JSON.stringify(sink.lines), JSON.stringify(await readAudit(fastify, device.userId))];
    const digits = [number, FOREIGN_NUMBER].map((phone) => toDigits(phone));

    assert.deepEqual(statuses, [HTTP_STATUS.CONFLICT, HTTP_STATUS.OK, HTTP_STATUS.UNPROCESSABLE_ENTITY, HTTP_STATUS.NO_CONTENT]);
    assert.deepEqual(await readRecords(fastify, device.userId), [confirmationOf(device.userId), removalOf(device.userId)]);
    assert.ok(sink.lines.some((line) => line.validation?.some((entry) => entry.operator === CALLING_CODE_OPERATOR)), 'The refused number is logged');
    texts.forEach((text) => digits.forEach((digit) => assert.equal(text.includes(digit), false, `${digit} in ${text}`)));
  });
});

describe('a blocked user and the routes of the phone', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('is refused with 403 by POST, by PUT, the right code and a wrong one alike, and by DELETE, while blocked outside the API with a token still alive, and nothing is written: the code and the phone stay as they were', async (t) => {
    const fastify = await openPhoneApp(t);
    const device = await signInAs(fastify);

    await confirmNumber(fastify, device);

    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);

    await blockByHand(fastify, device.userId);

    const stateBefore = await readPhoneState(fastify);
    const responses = await mapSeries([
      postCodeRequest(createNumber()),
      putPhoneRequest(number, code),
      putPhoneRequest(number, toWrongCode(code)),
      deletePhoneRequest(),
    ], (request) => send(fastify, device, request));

    responses.forEach((response) => assertForbidden(response));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);
  });

  test('is refused with 401 SESSION_REVOKED by the four routes once a manager has blocked them, which ended their sessions', async (t) => {
    const fastify = await openPhoneApp(t);
    const manager = await signInAs(fastify, [SCOPE.USERS_MANAGE]);
    const device = await signInAs(fastify);
    const number = createNumber();
    const { code } = await sendCode(fastify, device, number);

    assert.equal((await send(fastify, manager, blockRequest(device.userId))).statusCode, HTTP_STATUS.OK);

    const responses = await mapSeries([
      getCodeRequest(),
      postCodeRequest(number),
      putPhoneRequest(number, code),
      deletePhoneRequest(),
    ], (request) => send(fastify, device, request));

    responses.forEach((response) => assertRevoked(response));
  });
});

describe('the captcha of POST /api/v1/users/me/phone/code', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('with APP_RECAPTCHA_SECRET answers 400 CAPTCHA_ERROR to a request without a token and to a token of another action, and writes nothing; a token of phone_code sends the code, and Google is asked only for the requests that carry a token', async (t) => {
    const answers = [answerSiteverify({ action: 'login' }), answerSiteverify()];
    const siteverify = await createSiteverifyReceiver(t, () => answers.shift());
    const fastify = await openPhoneApp(t, { env: CAPTCHA_TEST_ENV, ...siteverify.config });
    const device = await signInAs(fastify);
    const number = createNumber();
    const stateBefore = await readPhoneState(fastify);
    const withToken = { ...postCodeRequest(number), headers: { [HEADER.X_CAPTCHA_TOKEN]: CAPTCHA_TEST_TOKEN } };
    const refused = await mapSeries([postCodeRequest(number), withToken], (request) => send(fastify, device, request));

    refused.forEach((response) => assertError(response, ERROR_CODE.CAPTCHA_ERROR));
    assert.deepEqual(await readPhoneState(fastify), stateBefore);

    const passed = await send(fastify, device, withToken);

    assertIssued(passed, fastify.config);
    assert.match(await readSentCode(fastify, device.userId), CODE_REGEXP);
    assert.deepEqual(siteverify.findChecks().map((check) => check.body), [
      { secret: CAPTCHA_TEST_ENV.APP_RECAPTCHA_SECRET, response: CAPTCHA_TEST_TOKEN },
      { secret: CAPTCHA_TEST_ENV.APP_RECAPTCHA_SECRET, response: CAPTCHA_TEST_TOKEN },
    ]);
  });
});

describe('the routes of the phone without the settings of SMS', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('are not there but the removal: 404 to a signed-in user on the code and the confirmation, while DELETE removes a phone stored before and records it, and the docs name the removal alone, where those of an app with the settings name the four', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const device = await signInAs(fastify);
    const number = createNumber();

    await readAppRows(fastify, STORE_PHONE_SQL, { id: device.userId, phone: number });

    const responses = await mapSeries([getCodeRequest(), postCodeRequest(number), putPhoneRequest(number, ANY_CODE)], (request) => send(fastify, device, request));
    const removal = await send(fastify, device, deletePhoneRequest());
    const receiver = await createSmsReceiver(t);
    const texting = await readSpec(await buildDownApp(t, { env: DEV_ENV, notification: { sms: readSmsSection(receiver) } }));

    responses.forEach((response) => assertNotFound(response));
    assertNoContent(removal);
    assert.deepEqual(await readPhoneFields(fastify, device), NO_PHONE);
    assert.deepEqual(await readRecords(fastify, device.userId), [removalOf(device.userId)]);
    assert.deepEqual((await readDocumentedOperations(t, PHONE_URL)).map(([name]) => name), [`DELETE ${PHONE_URL}`]);
    assert.equal(texting.statusCode, HTTP_STATUS.OK);
    assert.deepEqual(listOperations(texting.json().paths, PHONE_URL).map(([name]) => name).toSorted(), PHONE_OPERATIONS);
  });
});

describe('the conflicts of the routes of the phone', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('are the ones the docs name for each route: CODE_EXPIRED to GET, NO_CHANGES to POST, CODE_INVALID and CODE_EXPIRED to PUT, whose docs give the attempts a wrong code leaves in data, and none to DELETE', async (t) => {
    const fastify = await openPhoneApp(t, { env: DEV_ENV });
    const owner = await signInAs(fastify);
    const device = await signInAs(fastify);
    const { phone } = await confirmNumber(fastify, owner);
    const number = createNumber();
    const steps = [
      [`GET ${CODE_URL}`, device, () => getCodeRequest(), HTTP_STATUS.CONFLICT],
      [`POST ${CODE_URL}`, owner, () => postCodeRequest(phone), HTTP_STATUS.CONFLICT],
      [`POST ${CODE_URL}`, device, () => postCodeRequest(number), HTTP_STATUS.OK],
      [`GET ${CODE_URL}`, device, () => getCodeRequest(), HTTP_STATUS.OK],
      [`PUT ${PHONE_URL}`, device, () => putPhoneRequest(createNumber(), ANY_CODE), HTTP_STATUS.CONFLICT],
      [`PUT ${PHONE_URL}`, owner, () => putPhoneRequest(createNumber(), ANY_CODE), HTTP_STATUS.CONFLICT],
      [`PUT ${PHONE_URL}`, device, async () => putPhoneRequest(number, await readSentCode(fastify, device.userId)), HTTP_STATUS.OK],
      [`DELETE ${PHONE_URL}`, device, () => deletePhoneRequest(), HTTP_STATUS.NO_CONTENT],
    ];
    const responses = await mapSeries(steps, async ([, actor, toRequest]) => send(fastify, actor, await toRequest()));
    const spec = await readSpec(fastify);
    const conflict = spec.json().paths[PHONE_URL].put.responses[HTTP_STATUS.CONFLICT];

    assert.equal(spec.statusCode, HTTP_STATUS.OK);
    assert.deepEqual(readStatuses(responses), steps.map(([, , , statusCode]) => statusCode));
    assert.deepEqual(readAnsweredConflicts(steps, responses), readDocumentedConflicts(spec.json().paths, PHONE_URL));
    assert.deepEqual(Object.keys(conflict.content[MEDIA_TYPE.JSON].schema.properties.data.properties), ['attemptsLeft']);
  });
});
