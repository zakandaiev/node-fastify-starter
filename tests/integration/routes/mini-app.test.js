import { COOKIE } from '#enums/cookie.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HEADER } from '#enums/header.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TABLE } from '#enums/table.js';
import { TASK_TYPE } from '#enums/task-type.js';
import { USER_STATUS } from '#enums/user-status.js';
import { createTestConfig, TEST_ENV } from '#root/tests/helper/config.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { findLogLines } from '#root/tests/helper/log.js';
import { createMockProvider, signInThroughProvider } from '#root/tests/helper/oauth.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertError,
  assertForbidden,
  assertOk,
  assertUnauthenticated,
  LOOPBACK,
  migrateAndSeed,
  openLoggedRouteApp,
  readStatuses,
} from '#root/tests/helper/route.js';
import {
  AUTH_COOKIES,
  insertIdentity,
  insertUser,
  readAppRows,
  readAuthCookies,
  readClaims,
  readState,
} from '#root/tests/helper/session.js';
import {
  createBotApiReceiver,
  readTelegramSection,
  signInitData,
  TELEGRAM_BOT_ENV,
} from '#root/tests/helper/telegram.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToSeconds, nowUtc, toUnixSeconds } from '#utils/date.js';
import { omit, pick } from '#utils/object.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();

const { miniApp: MINI_APP, providers: REPOSITORY_PROVIDERS } = createTestConfig().oauth;
const PROVIDER_ID = MINI_APP.providerId;
const TELEGRAM_RECORD = REPOSITORY_PROVIDERS.find((provider) => provider.id === PROVIDER_ID);
const OTHER_PROVIDERS = REPOSITORY_PROVIDERS.filter((provider) => provider.id !== PROVIDER_ID);

// What the mock provider puts in place of those of the record: its endpoints, its issuer and the credentials that turn
// the sign-in through OIDC on.
const MOCK_KEYS = Object.freeze(['issuers', 'authorizationUrl', 'tokenUrl', 'clientId', 'clientSecret']);

const MINI_APP_URL = `/api/v1/auth/${PROVIDER_ID}/mini-app`;
const ME_URL = '/api/v1/auth/me';
const APP_URL = `https://${TEST_ENV.APP_HOST}`;

// The webview of Telegram on Android: the device list shows it for a session of the Mini App.
const WEBVIEW_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Telegram-Android/11.5.3';

// What Telegram signs beside the user when the Mini App is opened from the chat with its bot, the signature for third
// parties among them.
const LAUNCH_FIELDS = Object.freeze({
  chat_instance: '-4180236151208731842',
  chat_type: 'sender',
  signature: 'Vn3qK8xT2bL9mR4wY7cE1hJ6uP0sD5aF8gZ3nQ2vX9kM4tB7yW1rC6eH0jL5pS8dG2fA9uN3xV7zK4mT1qR6w',
});
const HASH_FIELD = 'hash';
const AUTH_DATE_FIELD = 'auth_date';

const PHOTO_URL = 'https://t.me/i/userpic/320/anna.jpg';

// A bot of another server: what it signs proves nobody here.
const OTHER_BOT_TOKEN = '123456789:another-token_of-another-bot';

// The email channel on beside the chat of the bot: a welcome goes to a confirmed address too. No worker runs here, and
// nothing listens on this port.
const SMTP_ENV = Object.freeze({ APP_SMTP_HOST: '127.0.0.1', APP_SMTP_PORT: '2525', APP_SMTP_FROM: 'noreply@app.test' });

// A limit of the sign-ins that a test reaches in a few requests.
const AUTH_LIMIT = Object.freeze({ max: 2, window: '1m' });
const ROUTE_LIMITS = createTestConfig().rateLimit.routes;

// inject() comes from loopback, an internal request the limiter never counts: the client is named in X-Forwarded-For.
const CLIENT_IP = '203.0.113.40';
const ADDRESS_BUCKET = `ip:${CLIENT_IP}`;
const EXCEEDED_MESSAGE = 'Rate limit exceeded';

// Twice the oldest auth_date the config takes.
const STALE_AGE_SECONDS = 2 * convertStringToSeconds(MINI_APP.maxAge);

const USER_SQL = 'SELECT id, email, email_verified_at, first_name, last_name, status FROM users WHERE id = :id';
const IDENTITIES_SQL = 'SELECT * FROM user_identities WHERE user_id = :userId ORDER BY created_at, id';
const SESSIONS_SQL = 'SELECT id, user_agent, ip, is_dev FROM sessions WHERE user_id = :userId ORDER BY id';
const NOTIFICATIONS_SQL = 'SELECT channel, type, payload, dedup_key, status FROM notifications WHERE user_id = :userId ORDER BY channel, id';
const TASKS_SQL = 'SELECT type, payload, dedup_key, status, attempts FROM tasks WHERE user_id = :userId ORDER BY created_at, id';
const COUNT_SQL = `
  SELECT
    (SELECT COUNT(*) FROM users) AS users,
    (SELECT COUNT(*) FROM user_identities) AS identities,
    (SELECT COUNT(*) FROM sessions) AS sessions,
    (SELECT COUNT(*) FROM notifications) AS notifications,
    (SELECT COUNT(*) FROM tasks) AS tasks
`;

const IDENTITY_FIELDS = Object.freeze(['user_id', 'provider', 'provider_user_id', 'email', 'is_email_verified']);

// What a refused sign-in leaves as it was.
const STATE_TABLES = Object.freeze([TABLE.USERS, TABLE.USER_IDENTITIES, TABLE.AUDIT_LOGS, TABLE.SESSIONS]);

// Users of Telegram, each of its own: the id of one is that of its chat with the bot.
const counters = { telegramId: 7300000000 };

// The tables belong to the file, not to its first suite: a test that is run alone by its name needs them too.
if (!testDb.skip) {
  before(() => migrateAndSeed(testDb));
}

function nextTelegramId() {
  counters.telegramId += 1;

  return counters.telegramId;
}

// The user of initData as Telegram writes it, with what the route does not read beside what it does.
function telegramUserOf(firstName, fields = {}) {
  return {
    id: nextTelegramId(),
    first_name: firstName,
    language_code: 'uk',
    allows_write_to_pm: true,
    ...fields,
  };
}

// The bot of the Telegram channel at a receiver of the test, so that nothing reaches Telegram: its token signs initData.
async function openMiniApp(t, { env = {}, ...sections } = {}) {
  const receiver = await createBotApiReceiver(t);

  return openLoggedRouteApp(t, testDb, {
    ...sections,
    env: { ...TELEGRAM_BOT_ENV, ...env },
    notification: { telegram: readTelegramSection(receiver) },
  });
}

function postMiniApp(fastify, initData, headers = {}) {
  return fastify.inject({
    method: 'POST',
    url: MINI_APP_URL,
    headers: { [HEADER.USER_AGENT]: WEBVIEW_AGENT, ...headers },
    payload: { initData },
  });
}

function postFromClient(fastify, initData) {
  return postMiniApp(fastify, initData, { [HEADER.X_FORWARDED_FOR]: CLIENT_IP });
}

function readInitDataField(initData, name) {
  return new URLSearchParams(initData).get(name);
}

function readSignedIn(response) {
  const { sub, sid } = readClaims(readAuthCookies(response)[COOKIE.ACCESS_TOKEN].value);

  return { userId: sub, sid };
}

function readCookieNames(response) {
  return response.cookies.map((cookie) => cookie.name).toSorted();
}

function getMe(fastify, response) {
  return fastify.inject({ url: ME_URL, cookies: { [COOKIE.ACCESS_TOKEN]: readAuthCookies(response)[COOKIE.ACCESS_TOKEN].value } });
}

async function readUser(fastify, id) {
  const [user = null] = await readAppRows(fastify, USER_SQL, { id });

  return user;
}

function readIdentitiesOf(fastify, userId) {
  return readAppRows(fastify, IDENTITIES_SQL, { userId });
}

function readSessions(fastify, userId) {
  return readAppRows(fastify, SESSIONS_SQL, { userId });
}

function readNotifications(fastify, userId) {
  return readAppRows(fastify, NOTIFICATIONS_SQL, { userId });
}

function readTasks(fastify, userId) {
  return readAppRows(fastify, TASKS_SQL, { userId });
}

async function countRows(fastify) {
  const [counts] = await readAppRows(fastify, COUNT_SQL);

  return counts;
}

function countAdded(counted, now) {
  return Object.fromEntries(Object.entries(now).map(([table, total]) => [table, total - counted[table]]));
}

// The welcome of a user that has no email and no chat with the bot: a row of the inbox alone, written sent.
function welcomeRowOf(userId, firstName) {
  return {
    channel: NOTIFICATION_CHANNEL.WEB,
    type: NOTIFICATION_TYPE.USER_WELCOME,
    payload: { firstName },
    dedup_key: `welcome:${userId}:${NOTIFICATION_CHANNEL.WEB}`,
    status: OUTBOX_STATUS.SENT,
  };
}

// The bucket of a Telegram user at an address, as the limiter names it: the HMAC of the id by the token of the bot, never
// the id, which is that of the chat of the user with the bot.
function toUserBucket(user, address) {
  const mark = createHmac('sha256', TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN).update(String(user.id)).digest('base64url');

  return `${PROVIDER_ID}:${mark}:${address}`;
}

function assertLimited(response) {
  const retryAfter = Number(response.headers[HEADER.RETRY_AFTER]);

  assertError(response, ERROR_CODE.RATE_LIMIT_ERROR);
  assert.ok(retryAfter > 0 && retryAfter <= convertStringToSeconds(AUTH_LIMIT.window), `Retry-After: ${retryAfter}`);
}

describe('POST /api/v1/auth/telegram/mini-app', { skip: testRedis.skip || testDb.skip }, () => {
  test('a first sign-in makes the user of the Telegram user of initData, its identity of telegram whose profile is that user alone, a session of the webview and its welcome in the inbox alone, queues the copy of its photo_url, and answers 200 with the id and the scopes, the four cookies and no-store; neither the row nor the log holds initData, its hash, its signature or the Telegram id', async (t) => {
    const { fastify, sink } = await openMiniApp(t, { env: SMTP_ENV });
    const user = telegramUserOf('Anna', { last_name: 'Kovalenko', username: 'anna_k', photo_url: PHOTO_URL });
    const initData = signInitData({ user, ...LAUNCH_FIELDS });
    const response = await postMiniApp(fastify, initData);
    const { userId, sid } = readSignedIn(response);
    const [identity, ...others] = await readIdentitiesOf(fastify, userId);
    const me = await getMe(fastify, response);
    const signed = [initData, readInitDataField(initData, HASH_FIELD), LAUNCH_FIELDS.signature];
    const rowText = JSON.stringify(identity);
    const logText = JSON.stringify(sink.lines);

    assertOk(response, { id: userId, scopes: [] });
    assert.deepEqual(readCookieNames(response), AUTH_COOKIES.toSorted());
    assert.deepEqual(await readUser(fastify, userId), {
      id: userId,
      email: null,
      email_verified_at: null,
      first_name: 'Anna',
      last_name: 'Kovalenko',
      status: USER_STATUS.ACTIVE,
    });
    assert.deepEqual([pick(identity, IDENTITY_FIELDS), others], [{
      user_id: userId,
      provider: PROVIDER_ID,
      provider_user_id: String(user.id),
      email: null,
      is_email_verified: false,
    }, []]);
    assert.deepEqual(identity.profile, user);
    assert.deepEqual([...signed, readInitDataField(initData, AUTH_DATE_FIELD)].filter((text) => rowText.includes(text)), []);
    assert.deepEqual(await readSessions(fastify, userId), [{
      id: sid,
      user_agent: WEBVIEW_AGENT,
      ip: LOOPBACK,
      is_dev: false,
    }]);
    assert.deepEqual(await readNotifications(fastify, userId), [welcomeRowOf(userId, 'Anna')]);
    assert.deepEqual(await readTasks(fastify, userId), [{
      type: TASK_TYPE.USER_PROVIDER_PICTURE,
      payload: { userId, providerId: PROVIDER_ID, pictureUrl: PHOTO_URL },
      dedup_key: `picture:${identity.id}`,
      status: OUTBOX_STATUS.PENDING,
      attempts: 0,
    }]);
    assertOk(me, { id: userId, scopes: [] });
    // The time of a line, in milliseconds, starts with the auth_date of now: the log is searched for the rest alone.
    assert.deepEqual([...signed, String(user.id)].filter((text) => logText.includes(text)), []);
  });

  test('a second sign-in by a new initData of the same Telegram user signs in to that user: one more session, the identity keeps the user of the newer initData, the names fill only what is empty, and no second welcome or copy of the photo', async (t) => {
    const { fastify } = await openMiniApp(t);
    const user = telegramUserOf('Anna', { photo_url: PHOTO_URL });
    const first = await postMiniApp(fastify, signInitData({ user }));
    const { userId, sid } = readSignedIn(first);
    const counted = await countRows(fastify);
    const renamed = { ...user, first_name: 'Olena', last_name: 'Kovalenko' };
    const second = await postMiniApp(fastify, signInitData({ user: renamed, ...LAUNCH_FIELDS }));
    const [identity, ...others] = await readIdentitiesOf(fastify, userId);

    assertOk(second, { id: userId, scopes: [] });
    assert.deepEqual(readCookieNames(second), AUTH_COOKIES.toSorted());
    assert.notEqual(readSignedIn(second).sid, sid);
    assert.deepEqual(countAdded(counted, await countRows(fastify)), {
      users: 0,
      identities: 0,
      sessions: 1,
      notifications: 0,
      tasks: 0,
    });
    assert.deepEqual(pick(await readUser(fastify, userId), ['first_name', 'last_name']), { first_name: 'Anna', last_name: 'Kovalenko' });
    assert.deepEqual([identity.profile, others], [renamed, []]);
    assert.deepEqual(await readNotifications(fastify, userId), [welcomeRowOf(userId, 'Anna')]);
  });

  test('signs in to the user of an identity the sign-in through Telegram has made, whose record reads the same Telegram id: only a session is added, no user, identity, welcome or copy of the photo', async (t) => {
    const mock = await createMockProvider(t, omit(TELEGRAM_RECORD, MOCK_KEYS));
    const { fastify } = await openMiniApp(t, { oauth: { providers: [...OTHER_PROVIDERS, mock.record] } });
    const user = telegramUserOf('Anna', { photo_url: PHOTO_URL });
    const walk = await signInThroughProvider(fastify, mock, { claims: { id: user.id, given_name: user.first_name } });
    const { userId } = readSignedIn(walk.callback);
    const made = (await readIdentitiesOf(fastify, userId)).map((identity) => pick(identity, IDENTITY_FIELDS));
    const counted = await countRows(fastify);
    const response = await postMiniApp(fastify, signInitData({ user }));

    assert.equal(walk.location, `${APP_URL}/`);
    assert.deepEqual(made, [{
      user_id: userId,
      provider: PROVIDER_ID,
      provider_user_id: String(user.id),
      email: null,
      is_email_verified: false,
    }]);
    assertOk(response, { id: userId, scopes: [] });
    assert.deepEqual(countAdded(counted, await countRows(fastify)), {
      users: 0,
      identities: 0,
      sessions: 1,
      notifications: 0,
      tasks: 0,
    });
  });

  test('refuses the blocked user of the identity with 403 AUTHORIZATION_ERROR before any write: no session, no cookie, the rows as they were', async (t) => {
    const { fastify } = await openMiniApp(t);
    const user = telegramUserOf('Anna');
    const userId = await insertUser(fastify, { status: USER_STATUS.BLOCKED });

    await insertIdentity(fastify, { userId, provider: PROVIDER_ID, subject: String(user.id) });

    const stateBefore = await readState(fastify, STATE_TABLES);
    const response = await postMiniApp(fastify, signInitData({ user }));

    assertForbidden(response);
    assert.equal(response.headers[HEADER.SET_COOKIE], undefined);
    assert.deepEqual(await readState(fastify, STATE_TABLES), stateBefore);
    assert.deepEqual(await readSessions(fastify, userId), []);
  });

  test('counts each Telegram user at an address apart, and initData that proves nobody, forged or stale, in the bucket of the address: past config.rateLimit.routes.auth a spent user and the spent address get 429 RATE_LIMIT_ERROR with Retry-After, while a user of a fresh bucket is let in; the buckets the log names hold no Telegram id', async (t) => {
    const { fastify, sink } = await openMiniApp(t, { rateLimit: { routes: { ...ROUTE_LIMITS, auth: AUTH_LIMIT } } });
    const [anna, borys, olha] = ['Anna', 'Borys', 'Olha'].map((firstName) => telegramUserOf(firstName));
    const staleAuthDate = String(toUnixSeconds(nowUtc()) - STALE_AGE_SECONDS);
    const responses = await mapSeries([
      signInitData({ user: anna }),
      signInitData({ user: borys }),
      signInitData({ user: anna }),
      signInitData({ user: borys }),
      signInitData({ user: anna }),
      signInitData({ user: anna }, OTHER_BOT_TOKEN),
      signInitData({ user: borys, [AUTH_DATE_FIELD]: staleAuthDate }),
      signInitData({ user: olha }, OTHER_BOT_TOKEN),
      signInitData({ user: olha }),
    ], (initData) => postFromClient(fastify, initData));
    const [annaIn, borysIn, annaAgain, borysAgain, annaOver, forged, stale, addressOver, olhaIn] = responses;
    const logText = JSON.stringify(sink.lines);

    assert.deepEqual(readStatuses(responses), [200, 200, 200, 200, 429, 401, 401, 429, 200]);
    assert.deepEqual([annaAgain, borysAgain].map((response) => readSignedIn(response).userId), [annaIn, borysIn].map((response) => readSignedIn(response).userId));
    [annaOver, addressOver].forEach((response) => assertLimited(response));
    [forged, stale].forEach((response) => assertUnauthenticated(response));
    assertOk(olhaIn, { id: readSignedIn(olhaIn).userId, scopes: [] });
    assert.deepEqual(findLogLines(sink, EXCEEDED_MESSAGE).map((line) => line.rateLimit.bucket), [toUserBucket(anna, CLIENT_IP), ADDRESS_BUCKET]);
    assert.deepEqual([anna, borys, olha].map((user) => String(user.id)).filter((id) => logText.includes(id)), []);
  });
});
