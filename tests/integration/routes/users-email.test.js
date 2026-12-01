import { VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { invalidateCacheTables } from '#core/cache/index.js';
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
import { errorBody, successBody } from '#root/tests/helper/app.js';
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
  assertNotFound,
  assertOk,
  assertRevoked,
  assertTaken,
  blockByHand,
  blockRequest,
  describeAudit,
  getMeRequest,
  LOOPBACK,
  ME_URL,
  migrateAndSeed,
  openRouteApp,
  patchUserRequest,
  readAnsweredConflicts,
  readDocumentedConflicts,
  readFailures,
  readStatuses,
  send,
  signInAs,
} from '#root/tests/helper/route.js';
import {
  buildDownApp,
  insertIdentity,
  insertUser,
  readAppRows,
  readAudit,
  runInApp,
  signIn,
  TEST_CLIENT,
  toBearer,
} from '#root/tests/helper/session.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import {
  convertStringToMs,
  convertStringToSeconds,
  nowUtc,
  toDate,
} from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { compact, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();

const SKIP = testRedis.skip || testDb.skip;

const EMAIL_URL = `${ME_URL}/email`;
const CODE_URL = `${EMAIL_URL}/code`;
const EMAIL_OPERATIONS = Object.freeze([`GET ${CODE_URL}`, `POST ${CODE_URL}`, `PUT ${EMAIL_URL}`]);

// No worker runs in these tests: a message stays in its row, and nothing listens on this port, nor has to.
const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: '127.0.0.1',
  APP_SMTP_PORT: '2525',
  APP_SMTP_FROM: 'noreply@app.test',
});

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

// What the hashes of a code sent before the test hold: no code is typed against it.
const PAST_HASH = sha256('a code of the past');

const VERIFIED_AT = '2026-02-01T00:00:00.000Z';
const MARKED_AT = '2026-03-01T00:00:00.000Z';

const DOMAIN = 'example.com';
const LISTED_DOMAIN = 'admin.test';
const PROVIDER_ID = 'google';

const ISSUED_FIELDS = Object.freeze(['expiresIn', 'resendIn']);
const STATE_FIELDS = Object.freeze(['attemptsLeft', 'delivery', 'expiresIn', 'resendIn']);

// The fields of a user that a change of the email writes, in the order a record of the change names them.
const EMAIL_FIELDS = Object.freeze(['email', 'emailVerifiedAt', 'emailUndeliverableAt']);

// What the email of a code may have become, and what GET tells of it.
const DELIVERIES = Object.freeze([
  [OUTBOX_STATUS.PENDING, DELIVERY_STATE.PENDING],
  [OUTBOX_STATUS.PROCESSING, DELIVERY_STATE.PENDING],
  [OUTBOX_STATUS.SENT, DELIVERY_STATE.SENT],
  [OUTBOX_STATUS.FAILED, DELIVERY_STATE.UNDELIVERABLE],
  [OUTBOX_STATUS.CANCELLED, DELIVERY_STATE.UNDELIVERABLE],
]);

// The address a change leaves, and whether its holder is told of the change by email.
const PREVIOUS_ADDRESSES = Object.freeze([
  [{ verifiedAt: VERIFIED_AT }, true],
  [{}, false],
  [{ verifiedAt: VERIFIED_AT, markedAt: MARKED_AT }, false],
  [{ email: null }, false],
]);

const LIVE_CODE_SQL = `
  SELECT id, expires_at
  FROM verification_codes
  WHERE user_id = :userId AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
`;
const CODES_SQL = 'SELECT used_at FROM verification_codes WHERE user_id = :userId ORDER BY created_at, id';
const MESSAGE_SQL = 'SELECT payload FROM notifications WHERE dedup_key = :dedupKey';
const MESSAGES_SQL = 'SELECT channel, status, payload FROM notifications WHERE user_id = :userId AND type = :type ORDER BY channel';
const DELIVERY_SQL = 'UPDATE notifications SET status = :status WHERE dedup_key = :dedupKey';
const MARK_SQL = 'UPDATE users SET email_undeliverable_at = :markedAt WHERE id = :id';
const LINK_CHAT_SQL = `
  UPDATE users
  SET telegram_chat_id = :chatId, telegram_linked_at = CURRENT_TIMESTAMP(3), telegram_undeliverable_at = :markedAt,
    is_telegram_muted = :isMuted
  WHERE id = :id
`;
const FREE_EMAIL_SQL = 'UPDATE users SET email = NULL, email_verified_at = NULL WHERE id = :id';
const AGE_CODES_SQL = 'UPDATE verification_codes SET created_at = created_at - INTERVAL :ageSeconds SECOND WHERE user_id = :userId';
const PAST_CODE_SQL = `
  INSERT INTO verification_codes (user_id, contact_type, address_hash, code_hash, expires_at, used_at, created_at)
  VALUES (:userId, :contactType, :hash, :hash, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3) - INTERVAL :ageSeconds SECOND)
`;
const EXPIRE_CODES_SQL = 'UPDATE verification_codes SET expires_at = CURRENT_TIMESTAMP(3) - INTERVAL :ageSeconds SECOND WHERE user_id = :userId';

// The rows the routes write: a refused request leaves each of them as it was.
const STATE_SQL = Object.freeze([
  'SELECT * FROM users ORDER BY id',
  'SELECT * FROM audit_logs ORDER BY id',
  'SELECT * FROM notifications ORDER BY id',
  'SELECT * FROM verification_codes ORDER BY id',
]);

function openEmailApp(t, { env, ...sections } = {}) {
  return openRouteApp(t, testDb, { ...sections, env: { ...SMTP_ENV, ...env } });
}

function toAddress(name, domain = DOMAIN) {
  return `${name}-${uuidv7()}@${domain}`;
}

function getCodeRequest() {
  return { method: 'GET', url: CODE_URL };
}

function postCodeRequest(email) {
  return { method: 'POST', url: CODE_URL, payload: { email } };
}

function putEmailRequest(email, code) {
  return { method: 'PUT', url: EMAIL_URL, payload: { email, code } };
}

function fromClient(request) {
  return { ...request, headers: { ...CLIENT_HEADERS, ...request.headers } };
}

function markUndeliverable(fastify, userId, markedAt = MARKED_AT) {
  return readAppRows(fastify, MARK_SQL, { id: userId, markedAt: toDate(markedAt) });
}

function linkChat(fastify, userId, { chatId, markedAt = null, isMuted = false }) {
  return readAppRows(fastify, LINK_CHAT_SQL, {
    id: userId,
    chatId,
    markedAt: toDate(markedAt),
    isMuted,
  });
}

async function insertPerson(fastify, {
  email = toAddress('person'),
  verifiedAt = null,
  markedAt = null,
  chat = null,
} = {}) {
  const userId = await insertUser(fastify, { email, emailVerifiedAt: toDate(verifiedAt) });

  if (markedAt !== null) {
    await markUndeliverable(fastify, userId, markedAt);
  }

  if (chat !== null) {
    await linkChat(fastify, userId, chat);
  }

  return { userId, email };
}

async function signInPerson(fastify, fields) {
  const { userId, email } = await insertPerson(fastify, fields);

  return { ...(await signIn(fastify, { userId })), email };
}

function readEmailState(fastify) {
  return mapSeries(STATE_SQL, (sql) => readAppRows(fastify, sql));
}

function toMessageKey(codeId) {
  return toChannelDedupKey(`${CODE_KEY_PREFIX}${codeId}`, NOTIFICATION_CHANNEL.EMAIL);
}

async function readLiveCode(fastify, userId) {
  const [live = null] = await readAppRows(fastify, LIVE_CODE_SQL, { userId });

  assert.ok(live !== null, 'The user has no code that may be typed');

  return live;
}

// No answer carries the code: it is read from its message, which no worker has sent.
async function readSentCode(fastify, userId) {
  const live = await readLiveCode(fastify, userId);
  const [message] = await readAppRows(fastify, MESSAGE_SQL, { dedupKey: toMessageKey(live.id) });

  return message.payload.secret.code;
}

async function sendCode(fastify, device, email) {
  const response = await send(fastify, device, postCodeRequest(email));

  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  return { response, code: await readSentCode(fastify, device.userId) };
}

// A code of the right form that is not the one sent: its last digit moved by one.
function toWrongCode(code) {
  return `${code.slice(0, -1)}${(Number(code.at(-1)) + 1) % DIGITS}`;
}

function readMessages(fastify, userId, type) {
  return readAppRows(fastify, MESSAGES_SQL, { userId, type });
}

async function readRecords(fastify, userId) {
  return (await readAudit(fastify, userId)).map((row) => [row.action, row.actor_id, row.meta]);
}

function confirmationOf(userId, isChanged) {
  return [AUDIT_ACTION.USER_CONTACT_CONFIRM, userId, { contactType: CONTACT_TYPE.EMAIL, isChanged }];
}

function readData(response) {
  assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);

  const body = response.json();

  assert.deepEqual(body, successBody(response, body.data));
  assert.equal(response.headers[HEADER.CACHE_CONTROL], NO_STORE);

  return body.data;
}

async function readEmailFields(fastify, device) {
  return pick(readData(await send(fastify, device, getMeRequest())), EMAIL_FIELDS);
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

async function confirmAddress(fastify, device, address = toAddress('new')) {
  const { code } = await sendCode(fastify, device, address);

  return readData(await send(fastify, device, putEmailRequest(address, code)));
}

// In the order of the channels, as readMessages() gives them.
function describeChangeMessages(user, previous, isToldByEmail, isToldInChat = false) {
  const change = { email: user.email, ip: LOOPBACK, changedAt: user.emailVerifiedAt };
  const email = { channel: NOTIFICATION_CHANNEL.EMAIL, status: OUTBOX_STATUS.PENDING, payload: { ...change, secret: { recipient: previous } } };
  const chat = { channel: NOTIFICATION_CHANNEL.TELEGRAM, status: OUTBOX_STATUS.PENDING, payload: change };
  const web = { channel: NOTIFICATION_CHANNEL.WEB, status: OUTBOX_STATUS.SENT, payload: change };

  return compact([
    isToldByEmail
      ? email
      : null,
    isToldInChat
      ? chat
      : null,
    web,
  ]);
}

async function changeUser(fastify, manager, id, fields) {
  return readData(await send(fastify, manager, patchUserRequest(id, fields)));
}

async function readChangedFields(fastify, userId) {
  return (await readAudit(fastify, userId)).map((row) => row.meta.fields);
}

describe('the guard of the routes of the email', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('answers 401 with the Bearer challenge to a request without a token, with one that is none or with a refresh token, and writes nothing', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const address = toAddress('guest');
    const strangers = [null, { bearer: toBearer('not-a-token') }, { bearer: toBearer(device.issued.refreshToken) }];
    const requests = [getCodeRequest(), postCodeRequest(address), putEmailRequest(address, ANY_CODE)];
    const pairs = strangers.flatMap((stranger) => requests.map((request) => [stranger, request]));
    const stateBefore = await readEmailState(fastify);
    const responses = await mapSeries(pairs, ([stranger, request]) => send(fastify, stranger, request));

    responses.forEach((response) => assertChallenged(response));
    assert.deepEqual(await readEmailState(fastify), stateBefore);
  });
});

describe('POST /api/v1/users/me/email/code', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('sends a code of 6 digits in one email row to the address, in lower case, with the minutes it lasts and the moment it ends, and answers 200 with the seconds it lasts and those until another may be sent, never the code: no web row is written, the user stays as they were and nothing is recorded', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const address = toAddress('anna');
    const { response, code } = await sendCode(fastify, device, ` ${address.toUpperCase()} `);
    const live = await readLiveCode(fastify, device.userId);

    assertIssued(response, fastify.config);
    assert.match(code, CODE_REGEXP);
    assert.equal(response.body.includes(code), false);
    assert.deepEqual(await readMessages(fastify, device.userId, NOTIFICATION_TYPE.USER_VERIFY_EMAIL), [{
      channel: NOTIFICATION_CHANNEL.EMAIL,
      status: OUTBOX_STATUS.PENDING,
      payload: {
        secret: { code, recipient: address },
        ttlMinutes: convertStringToMs(fastify.config.verification.ttl) / MINUTE_MS,
        expiresAt: live.expires_at.toISOString(),
      },
    }]);
    assert.deepEqual(await readEmailFields(fastify, device), { email: null, emailVerifiedAt: null, emailUndeliverableAt: null });
    assert.deepEqual(await readAudit(fastify, device.userId), []);
  });

  test('answers 409 NO_CHANGES to a code for one\'s own confirmed address, in capitals and with spaces around it, and writes nothing; once the address carries the undeliverable mark a code goes to it, whose confirmation clears the mark and brings the 409 back', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInPerson(fastify, { verifiedAt: VERIFIED_AT });
    const stateBefore = await readEmailState(fastify);

    assertNoChanges(await send(fastify, device, postCodeRequest(` ${device.email.toUpperCase()} `)));
    assert.deepEqual(await readEmailState(fastify), stateBefore);

    await markUndeliverable(fastify, device.userId);

    const user = await confirmAddress(fastify, device, device.email);

    assert.deepEqual(pick(user, ['email', 'emailUndeliverableAt']), { email: device.email, emailUndeliverableAt: null });
    assert.ok(user.emailVerifiedAt > VERIFIED_AT, user.emailVerifiedAt);
    assertNoChanges(await send(fastify, device, postCodeRequest(device.email)));
  });

  test('answers 429 RATE_LIMIT_ERROR to another code within the cooldown, to any address, with a Retry-After never above the resendIn of the code before, and writes nothing; past the cooldown a new code goes and ends the one before it, which then counts as a wrong code', async (t) => {
    const fastify = await openEmailApp(t);
    const { maxAttempts } = fastify.config.verification;
    const device = await signInAs(fastify);
    const address = toAddress('first');
    const { response, code: first } = await sendCode(fastify, device, address);
    const { resendIn } = assertIssued(response, fastify.config);
    const stateBefore = await readEmailState(fastify);

    assertLimited(await send(fastify, device, postCodeRequest(toAddress('second'))), resendIn);
    assert.deepEqual(await readEmailState(fastify), stateBefore);
    assertCodeState(await send(fastify, device, getCodeRequest()), fastify.config);

    await readAppRows(fastify, AGE_CODES_SQL, { userId: device.userId, ageSeconds: AGE_SECONDS });

    const { code: second } = await sendCode(fastify, device, address);
    const codes = await readAppRows(fastify, CODES_SQL, { userId: device.userId });

    assert.deepEqual(codes.map((row) => row.used_at !== null), [true, false]);
    assertWrongCode(await send(fastify, device, putEmailRequest(address, first)), maxAttempts - 1);
    assert.equal(readData(await send(fastify, device, putEmailRequest(address, second))).email, address);
  });

  test('lets one of two codes asked at once go and refuses the other with 429 RATE_LIMIT_ERROR, as the lock of the user orders them: one code and one message are written', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const requests = [postCodeRequest(toAddress('left')), postCodeRequest(toAddress('right'))];
    const responses = await Promise.all(requests.map((request) => send(fastify, device, request)));
    const [issued, refused] = responses.toSorted((left, right) => left.statusCode - right.statusCode);
    const { resendIn } = assertIssued(issued, fastify.config);

    assertLimited(refused, resendIn);
    assert.equal((await readAppRows(fastify, CODES_SQL, { userId: device.userId })).length, 1);
    assert.equal((await readMessages(fastify, device.userId, NOTIFICATION_TYPE.USER_VERIFY_EMAIL)).length, 1);
  });

  test('takes 10 codes a day from a user: the last answers with a resendIn that waits for the first to leave the day, and another past the cooldown is refused with 429 RATE_LIMIT_ERROR and a Retry-After of that wait, which GET tells too, and writes nothing', async (t) => {
    const fastify = await openEmailApp(t);
    const { dailyLimit, dailyWindow } = fastify.config.verification;
    const windowSeconds = convertStringToSeconds(dailyWindow);
    const device = await signInAs(fastify);
    const past = {
      userId: device.userId,
      contactType: CONTACT_TYPE.EMAIL,
      hash: PAST_HASH,
      ageSeconds: AGE_SECONDS,
    };

    await mapSeries(Array.from({ length: dailyLimit - 1 }), () => readAppRows(fastify, PAST_CODE_SQL, past));

    const { response } = await sendCode(fastify, device, toAddress('last'));
    const { resendIn } = readData(response);

    assertAbout(resendIn, windowSeconds - AGE_SECONDS, 'resendIn');

    await readAppRows(fastify, AGE_CODES_SQL, { userId: device.userId, ageSeconds: AGE_SECONDS });

    const stateBefore = await readEmailState(fastify);
    const retryAfter = assertLimited(await send(fastify, device, postCodeRequest(toAddress('one-more'))), resendIn);

    assertAbout(retryAfter, windowSeconds - 2 * AGE_SECONDS, 'Retry-After');
    assert.deepEqual(await readEmailState(fastify), stateBefore);
    assertAbout(readData(await send(fastify, device, getCodeRequest())).resendIn, retryAfter, 'resendIn');
  });

  test('takes 3 requests a minute from a user whatever their answers: past them a code for a free address is refused with 429 RATE_LIMIT_ERROR and Retry-After before the database is asked, while GET, PUT and another user go on', async (t) => {
    const fastify = await openEmailApp(t);
    const { max, window } = fastify.config.rateLimit.routes.contactCode;
    const device = await signInPerson(fastify, { verifiedAt: VERIFIED_AT });
    const other = await signInAs(fastify);
    const refused = await mapSeries(Array.from({ length: max }, () => postCodeRequest(device.email)), (request) => send(fastify, device, fromClient(request)));

    refused.forEach((response) => assertNoChanges(response));

    const stateBefore = await readEmailState(fastify);

    assertLimited(await send(fastify, device, fromClient(postCodeRequest(toAddress('free')))), convertStringToSeconds(window));
    assert.deepEqual(await readEmailState(fastify), stateBefore);
    assertExpired(await send(fastify, device, fromClient(getCodeRequest())));
    assertExpired(await send(fastify, device, fromClient(putEmailRequest(toAddress('free'), ANY_CODE))));
    assertIssued(await send(fastify, other, fromClient(postCodeRequest(toAddress('other')))), fastify.config);
  });

  test('answers 422 to a body without an email, to a null email and to one that is no email, and writes nothing', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const bodies = [
      [{}, [['email', 'required']]],
      [{ email: null }, [['email', 'type']]],
      [{ email: 'anna.example.com' }, [['email', 'format']]],
    ];
    const stateBefore = await readEmailState(fastify);
    const responses = await mapSeries(bodies, ([payload]) => send(fastify, device, { method: 'POST', url: CODE_URL, payload }));

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json().code, readFailures(response)]),
      bodies.map(([, failures]) => [HTTP_STATUS.UNPROCESSABLE_ENTITY, ERROR_CODE.VALIDATION_ERROR, failures]),
    );
    assert.deepEqual(await readEmailState(fastify), stateBefore);
  });
});

describe('GET /api/v1/users/me/email/code', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('answers 409 CODE_EXPIRED to a user who was never sent a code, and gives the one that may be typed once it is sent: the seconds it lasts, those until another may be sent, the wrong codes it takes and what became of its email, never the code', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);

    assertExpired(await send(fastify, device, getCodeRequest()));

    const { code } = await sendCode(fastify, device, toAddress('watched'));
    const response = await send(fastify, device, getCodeRequest());

    assertCodeState(response, fastify.config);
    assert.equal(response.body.includes(code), false);
  });

  test('tells what became of the email of the code: pending while it waits or is being sent, sent once the mail server took it, and undeliverable once it failed or was cancelled', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);

    await sendCode(fastify, device, toAddress('delivered'));

    const dedupKey = toMessageKey((await readLiveCode(fastify, device.userId)).id);
    const deliveries = await mapSeries(DELIVERIES, async ([status]) => {
      await readAppRows(fastify, DELIVERY_SQL, { status, dedupKey });

      return readData(await send(fastify, device, getCodeRequest())).delivery;
    });

    assert.deepEqual(deliveries, DELIVERIES.map(([, delivery]) => delivery));
  });
});

describe('PUT /api/v1/users/me/email', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('confirms the address by its code, in capitals and with spaces around it too: 200 with the user, whose email is the address in lower case, confirmed at the moment of the confirmation and without the undeliverable mark, as GET /me then shows; one record of user.contact_confirm names the change, and the code is used, while a new one may be sent at once', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const address = toAddress('anna');
    const { code } = await sendCode(fastify, device, address);
    const startedAt = nowUtc().toISOString();
    const response = await send(fastify, device, putEmailRequest(` ${address.toUpperCase()} `, code));
    const endedAt = nowUtc().toISOString();
    const user = readData(await send(fastify, device, getMeRequest()));

    assertOk(response, user);
    assert.deepEqual(pick(user, ['id', 'email', 'emailUndeliverableAt']), { id: device.userId, email: address, emailUndeliverableAt: null });
    assert.ok(startedAt <= user.emailVerifiedAt && user.emailVerifiedAt <= endedAt, `${user.emailVerifiedAt} is not between ${startedAt} and ${endedAt}`);
    assert.deepEqual(await readAudit(fastify, device.userId), [describeAudit(response, device.userId, {
      action: AUDIT_ACTION.USER_CONTACT_CONFIRM,
      entityType: TABLE.USERS,
      entityId: device.userId,
      meta: { contactType: CONTACT_TYPE.EMAIL, isChanged: true },
    })]);
    assertExpired(await send(fastify, device, getCodeRequest()));
    assertIssued(await send(fastify, device, postCodeRequest(toAddress('next'))), fastify.config);
  });

  test('counts each wrong code, the right one for another address among them: 409 CODE_INVALID with the attempts left, 2, 1 and 0, which GET shows too; the code used up, the right code and GET answer 409 CODE_EXPIRED and the user stays as they were, until a new code, which may be sent at once, confirms the address', async (t) => {
    const fastify = await openEmailApp(t);
    const { maxAttempts } = fastify.config.verification;
    const device = await signInAs(fastify);
    const address = toAddress('typo');
    const { code } = await sendCode(fastify, device, address);
    const wrongRequests = Array.from({ length: maxAttempts }, (item, index) => (index === 1
      ? putEmailRequest(toAddress('elsewhere'), code)
      : putEmailRequest(address, toWrongCode(code))));
    const answers = await mapSeries(wrongRequests, async (request) => [
      await send(fastify, device, request),
      await send(fastify, device, getCodeRequest()),
    ]);

    answers.forEach(([response], index) => assertWrongCode(response, maxAttempts - index - 1));
    answers.slice(0, -1).forEach(([, state], index) => assertCodeState(state, fastify.config, { attemptsLeft: maxAttempts - index - 1 }));
    assertExpired(answers.at(-1)[1]);
    assertExpired(await send(fastify, device, putEmailRequest(address, code)));
    assert.deepEqual(await readEmailFields(fastify, device), { email: null, emailVerifiedAt: null, emailUndeliverableAt: null });

    const { code: next } = await sendCode(fastify, device, address);

    assert.equal(readData(await send(fastify, device, putEmailRequest(address, next))).email, address);
  });

  test('answers 409 CODE_EXPIRED to a user who was never sent a code and to a code past its end, the right one too; a new code may then be sent at once and confirms the address', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const address = toAddress('late');

    assertExpired(await send(fastify, device, putEmailRequest(address, ANY_CODE)));

    const { code: late } = await sendCode(fastify, device, address);

    await readAppRows(fastify, EXPIRE_CODES_SQL, { userId: device.userId, ageSeconds: AGE_SECONDS });
    assertExpired(await send(fastify, device, getCodeRequest()));
    assertExpired(await send(fastify, device, putEmailRequest(address, late)));

    const { code } = await sendCode(fastify, device, address);

    assert.equal(readData(await send(fastify, device, putEmailRequest(address, code))).email, address);
  });

  test('sends a code to an address another account holds as to any other, and answers its confirmation 422 on email with the address as it was sent and the unique operator: nothing is written and the code stays live, so that it confirms the address once the other account has let go of it', async (t) => {
    const fastify = await openEmailApp(t);
    const holder = await insertPerson(fastify, { verifiedAt: VERIFIED_AT });
    const device = await signInAs(fastify);
    const { response, code } = await sendCode(fastify, device, holder.email);

    assertIssued(response, fastify.config);
    assert.deepEqual((await readMessages(fastify, device.userId, NOTIFICATION_TYPE.USER_VERIFY_EMAIL)).map((row) => row.payload.secret), [{ code, recipient: holder.email }]);

    const stateBefore = await readEmailState(fastify);

    assertTaken(await send(fastify, device, putEmailRequest(holder.email, code)), 'email', holder.email);
    assert.deepEqual(await readEmailState(fastify), stateBefore);
    assertCodeState(await send(fastify, device, getCodeRequest()), fastify.config);

    await readAppRows(fastify, FREE_EMAIL_SQL, { id: holder.userId });

    assert.equal(readData(await send(fastify, device, putEmailRequest(holder.email, code))).email, holder.email);
  });

  test('answers 409 CONTACT_TAKEN to the confirmation of an address of APP_ADMIN_EMAILS that no provider identity of the user confirms, an unconfirmed identity of it too, and writes nothing, the code staying live; once a confirmed identity of the user holds the address, the same code confirms it', async (t) => {
    const listed = toAddress('admin', LISTED_DOMAIN);
    const fastify = await openEmailApp(t, { env: { APP_ADMIN_EMAILS: listed } });
    const device = await signInAs(fastify);
    const { code } = await sendCode(fastify, device, listed);
    const stateBefore = await readEmailState(fastify);

    assertError(await send(fastify, device, putEmailRequest(listed, code)), ERROR_CODE.CONTACT_TAKEN);
    await insertIdentity(fastify, { userId: device.userId, provider: PROVIDER_ID, email: listed });
    assertError(await send(fastify, device, putEmailRequest(listed, code)), ERROR_CODE.CONTACT_TAKEN);
    assert.deepEqual(await readEmailState(fastify), stateBefore);
    assertCodeState(await send(fastify, device, getCodeRequest()), fastify.config);

    await insertIdentity(fastify, {
      userId: device.userId,
      provider: PROVIDER_ID,
      email: listed,
      isEmailVerified: true,
    });

    assert.equal(readData(await send(fastify, device, putEmailRequest(listed, code))).email, listed);
  });

  test('answers a confirmation repeated after its answer with the user as the first one did and writes nothing more, while the address stays the confirmed email of the user: another address, and the same one once it carries the undeliverable mark, answer 409 CODE_EXPIRED', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const address = toAddress('again');
    const { code } = await sendCode(fastify, device, address);
    const user = readData(await send(fastify, device, putEmailRequest(address, code)));
    const stateBefore = await readEmailState(fastify);

    assertOk(await send(fastify, device, putEmailRequest(address, code)), user);
    assertExpired(await send(fastify, device, putEmailRequest(toAddress('other'), code)));
    assert.deepEqual(await readEmailState(fastify), stateBefore);

    // A write of the test goes past the cache of the users, which the app bumps on its own writes alone.
    await markUndeliverable(fastify, device.userId);
    await runInApp(fastify, () => invalidateCacheTables([TABLE.USERS]));

    assertExpired(await send(fastify, device, putEmailRequest(address, code)));
  });

  test('answers two confirmations sent at once with the same user, 200 to each, as the lock of the user orders them: the later one finds the code used and the address confirmed, and the change is recorded and told once', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const address = toAddress('twice');
    const { code } = await sendCode(fastify, device, address);
    const requests = [putEmailRequest(address, code), putEmailRequest(address, code)];
    const [first, second] = await Promise.all(requests.map((request) => send(fastify, device, request)));
    const user = readData(first);

    assertOk(second, user);
    assert.equal(user.email, address);
    assert.deepEqual(await readRecords(fastify, device.userId), [confirmationOf(device.userId, true)]);
    assert.equal((await readMessages(fastify, device.userId, NOTIFICATION_TYPE.USER_EMAIL_CHANGED)).length, 1);
  });

  test('tells of a changed address in the inbox, and by email at the address it leaves while that one was confirmed and took mail: the email names the new address, the IP and the moment of the change, and goes to the old address alone; an unconfirmed address, a marked one and none are told in the inbox alone', async (t) => {
    const fastify = await openEmailApp(t);
    const devices = await mapSeries(PREVIOUS_ADDRESSES, ([fields]) => signInPerson(fastify, fields));
    const users = await mapSeries(devices, (device) => confirmAddress(fastify, device));
    const messages = await mapSeries(devices, (device) => readMessages(fastify, device.userId, NOTIFICATION_TYPE.USER_EMAIL_CHANGED));

    assert.deepEqual(messages, PREVIOUS_ADDRESSES.map(([, isToldByEmail], index) => describeChangeMessages(users[index], devices[index].email, isToldByEmail)));
    assert.deepEqual(await mapSeries(devices, (device) => readRecords(fastify, device.userId)), devices.map((device) => [confirmationOf(device.userId, true)]));
  });

  test('tells of a changed address in the chat the user has linked too, beside the inbox and the email at the address it leaves: a muted chat as well, as no switch silences a security notice, and no chat the bot is blocked in', async (t) => {
    const fastify = await openEmailApp(t, { env: TELEGRAM_BOT_ENV });
    const cases = [
      [{ verifiedAt: VERIFIED_AT, chat: { chatId: 7200000001 } }, true, true],
      [{ chat: { chatId: 7200000002, isMuted: true } }, false, true],
      [{ verifiedAt: VERIFIED_AT, chat: { chatId: 7200000003, markedAt: MARKED_AT } }, true, false],
    ];
    const devices = await mapSeries(cases, ([fields]) => signInPerson(fastify, fields));
    const users = await mapSeries(devices, (device) => confirmAddress(fastify, device));
    const messages = await mapSeries(devices, (device) => readMessages(fastify, device.userId, NOTIFICATION_TYPE.USER_EMAIL_CHANGED));

    assert.deepEqual(messages, cases.map(([, isToldByEmail, isToldInChat], index) => describeChangeMessages(users[index], devices[index].email, isToldByEmail, isToldInChat)));
  });

  test('confirms one\'s own address anew, unconfirmed or carrying the undeliverable mark: 200 with the address kept, confirmed at the moment of the confirmation and without the mark, a record of user.contact_confirm that names no change, and no message of a change', async (t) => {
    const fastify = await openEmailApp(t);
    const devices = await mapSeries([{}, { verifiedAt: VERIFIED_AT, markedAt: MARKED_AT }], (fields) => signInPerson(fastify, fields));
    const startedAt = nowUtc().toISOString();
    const users = await mapSeries(devices, (device) => confirmAddress(fastify, device, device.email));
    const endedAt = nowUtc().toISOString();

    assert.deepEqual(
      users.map((user) => pick(user, ['id', 'email', 'emailUndeliverableAt'])),
      devices.map((device) => ({ id: device.userId, email: device.email, emailUndeliverableAt: null })),
    );
    users.forEach((user) => assert.ok(startedAt <= user.emailVerifiedAt && user.emailVerifiedAt <= endedAt, user.emailVerifiedAt));
    assert.deepEqual(await mapSeries(devices, (device) => readRecords(fastify, device.userId)), devices.map((device) => [confirmationOf(device.userId, false)]));
    assert.deepEqual(await mapSeries(devices, (device) => readMessages(fastify, device.userId, NOTIFICATION_TYPE.USER_EMAIL_CHANGED)), devices.map(() => []));
  });

  test('answers 422 to a body without a code, to a code that is not 6 digits, to a number and to a null email, and counts no attempt; past 5 a minute the right code too is refused with 429 RATE_LIMIT_ERROR and Retry-After before the database is asked, and the code stays as it was', async (t) => {
    const fastify = await openEmailApp(t);
    const { max, window } = fastify.config.rateLimit.routes.contactCheck;
    const device = await signInAs(fastify);
    const address = toAddress('form');
    const { code } = await sendCode(fastify, device, address);
    const invalid = [
      [{ email: address }, [['code', 'required']]],
      [{ email: address, code: code.slice(1) }, [['code', 'pattern'], ['code', 'minLength']]],
      [{ email: address, code: `${code.slice(1)}x` }, [['code', 'pattern']]],
      [{ email: address, code: Number(code) }, [['code', 'type']]],
      [{ email: null, code }, [['email', 'type']]],
    ];
    const bodies = Array.from({ length: max }, (item, index) => invalid[index % invalid.length]);
    const stateBefore = await readEmailState(fastify);
    const responses = await mapSeries(bodies, ([payload]) => send(fastify, device, fromClient({ method: 'PUT', url: EMAIL_URL, payload })));

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json().code, readFailures(response)]),
      bodies.map(([, failures]) => [HTTP_STATUS.UNPROCESSABLE_ENTITY, ERROR_CODE.VALIDATION_ERROR, failures]),
    );
    assertLimited(await send(fastify, device, fromClient(putEmailRequest(address, code))), convertStringToSeconds(window));
    assert.deepEqual(await readEmailState(fastify), stateBefore);
    assertCodeState(await send(fastify, device, getCodeRequest()), fastify.config);
  });
});

describe('a blocked user and the routes of the email', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('is refused with 403 by POST and by PUT, the right code and a wrong one alike, while blocked outside the API with a token still alive, and nothing is written: the code stays as it was', async (t) => {
    const fastify = await openEmailApp(t);
    const device = await signInAs(fastify);
    const address = toAddress('blocked');
    const { code } = await sendCode(fastify, device, address);

    await blockByHand(fastify, device.userId);

    const stateBefore = await readEmailState(fastify);
    const responses = await mapSeries([
      postCodeRequest(toAddress('other')),
      putEmailRequest(address, code),
      putEmailRequest(address, toWrongCode(code)),
    ], (request) => send(fastify, device, request));

    responses.forEach((response) => assertForbidden(response));
    assert.deepEqual(await readEmailState(fastify), stateBefore);
  });

  test('is refused with 401 SESSION_REVOKED by the three routes once a manager has blocked them, which ended their sessions', async (t) => {
    const fastify = await openEmailApp(t);
    const manager = await signInAs(fastify, [SCOPE.USERS_MANAGE]);
    const device = await signInAs(fastify);
    const address = toAddress('revoked');
    const { code } = await sendCode(fastify, device, address);

    assert.equal((await send(fastify, manager, blockRequest(device.userId))).statusCode, HTTP_STATUS.OK);

    const responses = await mapSeries([getCodeRequest(), postCodeRequest(address), putEmailRequest(address, code)], (request) => send(fastify, device, request));

    responses.forEach((response) => assertRevoked(response));
  });
});

describe('the routes of the email without the settings of SMTP', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('are not there: 404 to a signed-in user on each of them while the profile answers as before, and the docs name none of them, which those of an app with the settings name', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const device = await signInAs(fastify);
    const address = toAddress('nowhere');
    const responses = await mapSeries([getCodeRequest(), postCodeRequest(address), putEmailRequest(address, ANY_CODE)], (request) => send(fastify, device, request));
    const mailing = await readSpec(await buildDownApp(t, { env: { ...DEV_ENV, ...SMTP_ENV } }));

    responses.forEach((response) => assertNotFound(response));
    assert.equal((await send(fastify, device, getMeRequest())).statusCode, HTTP_STATUS.OK);
    assert.deepEqual(await readDocumentedOperations(t, EMAIL_URL), []);
    assert.equal(mailing.statusCode, HTTP_STATUS.OK);
    assert.deepEqual(listOperations(mailing.json().paths, EMAIL_URL).map(([name]) => name).toSorted(), EMAIL_OPERATIONS);
  });
});

describe('the conflicts of the routes of the email', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('are the ones the docs name for each route: CODE_EXPIRED to GET, NO_CHANGES to POST, and CODE_INVALID, CODE_EXPIRED and CONTACT_TAKEN to PUT, whose docs give the attempts a wrong code leaves in data', async (t) => {
    const listed = toAddress('root', LISTED_DOMAIN);
    const fastify = await openEmailApp(t, { env: { ...DEV_ENV, APP_ADMIN_EMAILS: listed } });
    const owner = await signInPerson(fastify, { verifiedAt: VERIFIED_AT });
    const device = await signInAs(fastify);
    const claimer = await signInAs(fastify);
    const address = toAddress('docs');
    const steps = [
      [`GET ${CODE_URL}`, device, () => getCodeRequest(), HTTP_STATUS.CONFLICT],
      [`POST ${CODE_URL}`, owner, () => postCodeRequest(owner.email), HTTP_STATUS.CONFLICT],
      [`POST ${CODE_URL}`, device, () => postCodeRequest(address), HTTP_STATUS.OK],
      [`GET ${CODE_URL}`, device, () => getCodeRequest(), HTTP_STATUS.OK],
      [`PUT ${EMAIL_URL}`, device, () => putEmailRequest(toAddress('elsewhere'), ANY_CODE), HTTP_STATUS.CONFLICT],
      [`PUT ${EMAIL_URL}`, owner, () => putEmailRequest(toAddress('none'), ANY_CODE), HTTP_STATUS.CONFLICT],
      [`POST ${CODE_URL}`, claimer, () => postCodeRequest(listed), HTTP_STATUS.OK],
      [`PUT ${EMAIL_URL}`, claimer, async () => putEmailRequest(listed, await readSentCode(fastify, claimer.userId)), HTTP_STATUS.CONFLICT],
      [`PUT ${EMAIL_URL}`, device, async () => putEmailRequest(address, await readSentCode(fastify, device.userId)), HTTP_STATUS.OK],
    ];
    const responses = await mapSeries(steps, async ([, actor, toRequest]) => send(fastify, actor, await toRequest()));
    const spec = await readSpec(fastify);
    const conflict = spec.json().paths[EMAIL_URL].put.responses[HTTP_STATUS.CONFLICT];

    assert.equal(spec.statusCode, HTTP_STATUS.OK);
    assert.deepEqual(readStatuses(responses), steps.map(([, , , statusCode]) => statusCode));
    assert.deepEqual(readAnsweredConflicts(steps, responses), readDocumentedConflicts(spec.json().paths, EMAIL_URL));
    assert.deepEqual(Object.keys(conflict.content[MEDIA_TYPE.JSON].schema.properties.data.properties), ['attemptsLeft']);
  });
});

describe('the undeliverable mark under PATCH /api/v1/users/:id', { skip: SKIP }, () => {
  before(() => migrateAndSeed(testDb));

  test('is cleared by a change of the email, to another address or to null, which names it among the changed fields, and kept by a change of a name and by the same address in capitals', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const manager = await signInAs(fastify, [SCOPE.USERS_MANAGE]);
    const marked = { verifiedAt: VERIFIED_AT, markedAt: MARKED_AT };
    const [moved, unmailed] = await mapSeries([marked, marked], (fields) => insertPerson(fastify, fields));
    const address = toAddress('moved');
    const renamed = await changeUser(fastify, manager, moved.userId, { firstName: 'Iryna' });
    const same = await changeUser(fastify, manager, moved.userId, { email: moved.email.toUpperCase() });
    const changed = await changeUser(fastify, manager, moved.userId, { email: address });
    const cleared = await changeUser(fastify, manager, unmailed.userId, { email: null });

    assert.deepEqual(pick(renamed, EMAIL_FIELDS), { email: moved.email, emailVerifiedAt: VERIFIED_AT, emailUndeliverableAt: MARKED_AT });
    assert.deepEqual(same, renamed);
    assert.deepEqual(pick(changed, ['email', 'emailUndeliverableAt']), { email: address, emailUndeliverableAt: null });
    assert.ok(changed.emailVerifiedAt > VERIFIED_AT, changed.emailVerifiedAt);
    assert.deepEqual(pick(cleared, EMAIL_FIELDS), { email: null, emailVerifiedAt: null, emailUndeliverableAt: null });
    assert.deepEqual(await mapSeries([moved, unmailed], (person) => readChangedFields(fastify, person.userId)), [
      [['firstName'], EMAIL_FIELDS],
      [EMAIL_FIELDS],
    ]);
  });
});
