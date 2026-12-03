import { deleteExpiredSignInCodes, exchangeSignInCode } from '#core/auth/sign-in-code.js';
import { AUDIT_ACTION } from '#enums/audit-action.js';
import { COOKIE } from '#enums/cookie.js';
import { HEADER } from '#enums/header.js';
import { TABLE } from '#enums/table.js';
import { USER_STATUS } from '#enums/user-status.js';
import { errorBody, readRequestId, successBody } from '#root/tests/helper/app.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createTestDb, SMALL_POOL, waitForBlockedSessions } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createMockProvider, signInThroughProvider } from '#root/tests/helper/oauth.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  connectAppRedis,
  createUser,
  insertIdentity,
  openLoggedApp,
  readAudit,
  readClaims,
  runInApp,
  TEST_CLIENT,
  toBearer,
} from '#root/tests/helper/session.js';
import { convertStringToMicroseconds, convertStringToSeconds } from '#utils/date.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { randomToken, TOKEN_REGEXP } from '#utils/random.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { inspect } from 'node:util';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const ME_URL = '/api/v1/auth/me';
const TOKEN_URL = '/api/v1/auth/token';
const TOKEN_REFRESH_URL = '/api/v1/auth/token/refresh';
const PROVIDER_ID = 'mock';
const START_URL = `/api/v1/auth/${PROVIDER_ID}`;

// APP_HOST of the tests is "app.test" over https.
const APP_URL = 'https://app.test';

const SCHEME_LINK = 'com.example.app:/oauth';
const APP_LINK = 'https://link.example.com/native';
const NATIVE = Object.freeze({ redirectUris: [SCHEME_LINK, APP_LINK], codeTtl: '1m' });
const NATIVE_OFF = Object.freeze({ redirectUris: [], codeTtl: '1m' });
const CODE_TTL_MICROSECONDS = convertStringToMicroseconds(NATIVE.codeTtl);

// The browser of the sign-in and the app of the exchange: the session is of the app.
const BROWSER_AGENT = 'native-test-system-browser';
const APP_AGENT = 'native-test-app';
const LOOPBACK = '127.0.0.1';
const NO_STORE = 'no-store';

const TOKEN_KEYS = Object.freeze(['id', 'scopes', 'accessToken', 'refreshToken', 'accessExpiresIn', 'refreshExpiresIn']);
const FULL_LIFE = Object.freeze({ accessExpiresIn: convertStringToSeconds('10m'), refreshExpiresIn: convertStringToSeconds('30d') });
const FLOW_NAMES = Object.freeze([COOKIE.OAUTH_REDIRECT, COOKIE.OAUTH_STATE]);

const CODES_OF_USER_SQL = 'SELECT * FROM sign_in_codes WHERE user_id = :userId';
const CODE_SQL = 'SELECT * FROM sign_in_codes WHERE code_hash = :codeHash';
const SESSIONS_SQL = 'SELECT id, user_agent, ip, is_dev FROM sessions WHERE user_id = :userId ORDER BY id';
const EXPIRE_SQL = 'UPDATE sign_in_codes SET expires_at = CURRENT_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE code_hash = :codeHash';
const BLOCK_SQL = 'UPDATE users SET status = :status WHERE id = :userId';
const LOCK_USERS_MARK = 'FROM users WHERE id IN';
const INSERT_CODE_SQL = `
  INSERT INTO sign_in_codes (user_id, code_hash, code_challenge, expires_at)
  VALUES (:userId, SHA2(:code, 256), :codeChallenge, CURRENT_TIMESTAMP(3) + INTERVAL :seconds SECOND)
`;

// A cleanup that waited for a held row would fail on this instead of passing over it.
const HURRIED_DB = Object.freeze({ lockWaitTimeout: '1s' });
const OLD_CODES = Object.freeze(['old-1', 'old-2', 'old-3']);

const DAY_SECONDS = convertStringToSeconds('1d');
const HOUR_SECONDS = convertStringToSeconds('1h');
const MINUTE_SECONDS = convertStringToSeconds('1m');

// The providers of the repository, without credentials here: the mock is a third record beside them.
const { providers: REPOSITORY_PROVIDERS } = createTestConfig().oauth;

// The tables belong to the file, not to its first suite: a test that is run alone by its name needs them too.
if (!testDb.skip) {
  before(() => up());
}

async function openApp(t, { native = NATIVE } = {}) {
  const mock = await createMockProvider(t);
  const { fastify } = await openLoggedApp(t, testDb, {
    db: SMALL_POOL,
    oauth: { providers: [...REPOSITORY_PROVIDERS, mock.record], native },
  });

  await connectAppRedis(fastify);

  return { fastify, mock };
}

// The half of PKCE the app keeps: the verifier stays on the device, the challenge goes to the start.
function createPkce() {
  const verifier = randomToken();

  return { verifier, challenge: sha256(verifier, 'base64url') };
}

// The sign-in in the system browser: the start with the parameters of the app, the consent and the callback.
function signInNatively(fastify, mock, {
  pkce = createPkce(),
  redirectUri = SCHEME_LINK,
  claims,
  error,
  callbackQuery,
} = {}) {
  return signInThroughProvider(fastify, mock, {
    claims,
    error,
    callbackQuery,
    startQuery: { codeChallenge: pkce.challenge, redirectUri },
    headers: { [HEADER.USER_AGENT]: BROWSER_AGENT },
  });
}

// The code the callback hands to the deep link, which carries it as its whole query.
function readCode(walk, redirectUri = SCHEME_LINK) {
  const location = walk.callback.headers[HEADER.LOCATION];
  const code = new URL(location).searchParams.get('code');

  assert.equal(location, `${redirectUri}?code=${code}`);

  return code;
}

function exchange(fastify, { code, verifier }) {
  return fastify.inject({
    method: 'POST',
    url: TOKEN_URL,
    payload: { code, codeVerifier: verifier },
    headers: { [HEADER.USER_AGENT]: APP_AGENT },
  });
}

function refresh(fastify, refreshToken) {
  return fastify.inject({
    method: 'POST',
    url: TOKEN_REFRESH_URL,
    payload: { refreshToken },
    headers: { [HEADER.USER_AGENT]: APP_AGENT },
  });
}

function readCodeRows(code) {
  return testDb.readRows(CODE_SQL, { codeHash: sha256(code) });
}

function readSessions(userId) {
  return testDb.readRows(SESSIONS_SQL, { userId });
}

async function readCodeOwner(code) {
  const [{ user_id: userId }] = await readCodeRows(code);

  return userId;
}

function describeRedirect(response) {
  return {
    statusCode: response.statusCode,
    location: response.headers[HEADER.LOCATION],
    cacheControl: response.headers[HEADER.CACHE_CONTROL],
    body: response.payload,
  };
}

function redirectTo(location) {
  return {
    statusCode: 302,
    location,
    cacheControl: NO_STORE,
    body: '',
  };
}

function failureOf(code) {
  return `${APP_URL}/auth/login?authError=${code}`;
}

// Each cookie an answer sets or clears, by name: a value, or null for one it clears.
function readCookieValues(response) {
  return Object.fromEntries(response.cookies
    .map((cookie) => [cookie.name, cookie.maxAge === 0 ? null : cookie.value])
    .toSorted(([left], [right]) => left.localeCompare(right)));
}

function clearedFlowOnly() {
  return Object.fromEntries(FLOW_NAMES.map((name) => [name, null]));
}

function describeRefusal(response) {
  return {
    statusCode: response.statusCode,
    body: response.json(),
    cookies: response.headers[HEADER.SET_COOKIE],
  };
}

function refusalOf(response, statusCode, code, message) {
  return {
    statusCode,
    body: errorBody(response, code, message),
    cookies: undefined,
  };
}

function unauthenticatedOf(response) {
  return refusalOf(response, 401, 'AUTHENTICATION_ERROR', 'Authentication error');
}

// Both exchanges pass the read of the code and wait for the row of its user, which the keeper holds; "change" runs while
// they wait. The keeper is opened before the app: an app does not close while a statement of it waits.
async function exchangeTwiceAtTheLock(t, change = null) {
  const keeper = await testDb.openKeeper(t);
  const { fastify, mock } = await openApp(t);
  const pkce = createPkce();
  const code = readCode(await signInNatively(fastify, mock, { pkce }));
  const userId = await readCodeOwner(code);

  await keeper.holdRow(TABLE.USERS, userId);

  const running = Promise.all([exchange(fastify, { code, verifier: pkce.verifier }), exchange(fastify, { code, verifier: pkce.verifier })]);

  t.after(() => Promise.allSettled([running]));

  const waiting = await Promise.race([waitForBlockedSessions(testDb, LOCK_USERS_MARK, 2), running]);

  assert.ok(waiting.every((id) => Number.isInteger(id)), 'The exchanges did not both pass the read and wait for the row of the user');
  await change?.(code);
  await keeper.release();

  return { responses: await running, code, userId };
}

describe('the sign-in of a native app over HTTP', { skip: testRedis.skip || testDb.skip }, () => {
  test('ends at the deep link with a one-time code, a redirect nobody may store, and no cookie of a session; the row keeps the hash of the code and the challenge of the app, for a minute by the clock of the database', async (t) => {
    const { fastify, mock } = await openApp(t);
    const pkce = createPkce();
    const walk = await signInNatively(fastify, mock, { pkce, claims: { given_name: 'Anna' } });
    const code = readCode(walk);
    const [row] = await readCodeRows(code);
    const [{ ttl }] = await testDb.readRows('SELECT TIMESTAMPDIFF(MICROSECOND, created_at, expires_at) AS ttl FROM sign_in_codes WHERE id = :id', { id: row.id });

    assert.equal(readCookieValues(walk.start)[COOKIE.OAUTH_STATE].endsWith(`.native.${pkce.challenge}`), true);
    assert.equal(readCookieValues(walk.start)[COOKIE.OAUTH_REDIRECT], encodeBase64Url(SCHEME_LINK));
    assert.deepEqual(describeRedirect(walk.callback), redirectTo(`${SCHEME_LINK}?code=${code}`));
    assert.match(code, TOKEN_REGEXP);
    assert.deepEqual(readCookieValues(walk.callback), clearedFlowOnly());
    assert.deepEqual([row.code_hash, row.code_challenge, ttl], [sha256(code), pkce.challenge, CODE_TTL_MICROSECONDS]);
    assert.deepEqual(Object.values(row).filter((value) => String(value).includes(code)), []);
    assert.deepEqual(await readSessions(row.user_id), []);
    assert.equal(mock.requests.length, 1);
  });

  test('ends at an https app link the same way, each deep link getting back exactly what it named', async (t) => {
    const { fastify, mock } = await openApp(t);
    const walk = await signInNatively(fastify, mock, { redirectUri: APP_LINK });

    assert.match(readCode(walk, APP_LINK), TOKEN_REGEXP);
  });

  test('exchanges the code for the pair in the body and no cookie, nobody may store it, and makes the session of the app; the access token signs in by Bearer', async (t) => {
    const { fastify, mock } = await openApp(t);
    const pkce = createPkce();
    const code = readCode(await signInNatively(fastify, mock, { pkce }));
    const response = await exchange(fastify, { code, verifier: pkce.verifier });
    const pair = response.json().data;
    const { sub: userId, sid } = readClaims(pair.accessToken);
    const me = await fastify.inject({ url: ME_URL, headers: toBearer(pair.accessToken) });

    assert.deepEqual(response.json(), successBody(response, {
      id: userId,
      scopes: [],
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      ...FULL_LIFE,
    }));
    assert.deepEqual([response.headers[HEADER.SET_COOKIE], response.headers[HEADER.CACHE_CONTROL]], [undefined, NO_STORE]);
    assert.deepEqual(readClaims(pair.refreshToken).sid, sid);
    assert.deepEqual(await readSessions(userId), [{
      id: sid,
      user_agent: APP_AGENT,
      ip: LOOPBACK,
      is_dev: false,
    }]);
    assert.deepEqual(await readCodeRows(code), []);
    assert.deepEqual(me.json(), successBody(me, { id: userId, scopes: [] }));
  });

  test('rotates the pair by the refresh token of the body, with no cookie, and ends the session when the token it replaced comes again: the theft branch, with its record of the audit', async (t) => {
    const { fastify, mock } = await openApp(t);
    const pkce = createPkce();
    const code = readCode(await signInNatively(fastify, mock, { pkce }));
    const pair = (await exchange(fastify, { code, verifier: pkce.verifier })).json().data;
    const rotated = await refresh(fastify, pair.refreshToken);
    const next = rotated.json().data;
    const { sid } = readClaims(next.accessToken);
    const me = await fastify.inject({ url: ME_URL, headers: toBearer(next.accessToken) });
    const replayed = await refresh(fastify, pair.refreshToken);
    const afterReplay = await refresh(fastify, next.refreshToken);

    assert.deepEqual([rotated.statusCode, rotated.headers[HEADER.SET_COOKIE], rotated.headers[HEADER.CACHE_CONTROL]], [200, undefined, NO_STORE]);
    assert.deepEqual(Object.keys(next), TOKEN_KEYS);
    assert.deepEqual([next.id, next.scopes, readClaims(pair.accessToken).sid], [pair.id, [], sid]);
    assert.notEqual(next.refreshToken, pair.refreshToken);
    assert.deepEqual(me.json(), successBody(me, { id: pair.id, scopes: [] }));
    assert.deepEqual(describeRefusal(replayed), refusalOf(replayed, 401, 'SESSION_REVOKED', 'Session revoked'));
    assert.deepEqual(describeRefusal(afterReplay), refusalOf(afterReplay, 401, 'SESSION_REVOKED', 'Session revoked'));
    assert.deepEqual(await readAudit(fastify, sid), [{
      actor_id: null,
      action: AUDIT_ACTION.SESSION_REFRESH_REPLAY,
      entity_type: TABLE.SESSIONS,
      entity_id: sid,
      meta: { userId: pair.id },
      ip: LOOPBACK,
      request_id: readRequestId(replayed),
    }]);
  });

  test('refuses a verifier that is not the one of the challenge with 401 and leaves the code live, which the right one then exchanges once: a spent code and an unknown one are the same 401', async (t) => {
    const { fastify, mock } = await openApp(t);
    const pkce = createPkce();
    const code = readCode(await signInNatively(fastify, mock, { pkce }));
    const wrong = await exchange(fastify, { code, verifier: createPkce().verifier });
    const left = await readCodeRows(code);
    const right = await exchange(fastify, { code, verifier: pkce.verifier });
    const spent = await exchange(fastify, { code, verifier: pkce.verifier });
    const unknown = await exchange(fastify, { code: randomToken(), verifier: pkce.verifier });

    assert.equal(left.length, 1);
    assert.equal(right.statusCode, 200);
    [wrong, spent, unknown].forEach((response) => assert.deepEqual(describeRefusal(response), unauthenticatedOf(response)));
    assert.equal((await readSessions(right.json().data.id)).length, 1);
  });

  test('gives one of two exchanges of one code at once the pair and the other a 401: the second waits for the row of the user, then finds the code spent, and one session is made', async (t) => {
    const { responses, code, userId } = await exchangeTwiceAtTheLock(t);
    const loser = responses.find((response) => response.statusCode !== 200);

    assert.deepEqual(responses.map((response) => response.statusCode).toSorted(), [200, 401]);
    assert.deepEqual(describeRefusal(loser), unauthenticatedOf(loser));
    assert.equal((await readSessions(userId)).length, 1);
    assert.deepEqual(await readCodeRows(code), []);
  });

  test('refuses a code that ends while its exchanges wait for the row of the user with the same 401: no session, and the code left to the cleanup', async (t) => {
    const { responses, code, userId } = await exchangeTwiceAtTheLock(t, (spent) => testDb.readRows(EXPIRE_SQL, { codeHash: sha256(spent) }));

    responses.forEach((response) => assert.deepEqual(describeRefusal(response), unauthenticatedOf(response)));
    assert.equal((await readCodeRows(code)).length, 1);
    assert.deepEqual(await readSessions(userId), []);
  });

  test('refuses a code past its end with the same 401, and leaves it to the cleanup', async (t) => {
    const { fastify, mock } = await openApp(t);
    const pkce = createPkce();
    const code = readCode(await signInNatively(fastify, mock, { pkce }));

    await testDb.readRows(EXPIRE_SQL, { codeHash: sha256(code) });

    const response = await exchange(fastify, { code, verifier: pkce.verifier });

    assert.deepEqual(describeRefusal(response), unauthenticatedOf(response));
    assert.equal((await readCodeRows(code)).length, 1);
    assert.deepEqual(await readSessions(await readCodeOwner(code)), []);
  });

  test('refuses a user blocked since the sign-in with 403: nothing of the exchange is written, and the code stays', async (t) => {
    const { fastify, mock } = await openApp(t);
    const pkce = createPkce();
    const code = readCode(await signInNatively(fastify, mock, { pkce }));
    const userId = await readCodeOwner(code);

    await testDb.readRows(BLOCK_SQL, { status: USER_STATUS.BLOCKED, userId });

    const response = await exchange(fastify, { code, verifier: pkce.verifier });

    assert.deepEqual(describeRefusal(response), refusalOf(response, 403, 'AUTHORIZATION_ERROR', 'Authorization error'));
    assert.equal((await readCodeRows(code)).length, 1);
    assert.deepEqual(await readSessions(userId), []);
  });

  test('leaves the code to the retry of an app that has gone before its answer: the exchange is rolled back with 503, and the retry gets the pair', async (t) => {
    const { fastify, mock } = await openApp(t);
    const pkce = createPkce();
    const code = readCode(await signInNatively(fastify, mock, { pkce }));
    const userId = await readCodeOwner(code);

    function exchangeInApp(isAbandoned) {
      return runInApp(fastify, () => exchangeSignInCode({
        code,
        verifier: pkce.verifier,
        client: TEST_CLIENT,
        isAbandoned,
      }));
    }

    await assert.rejects(exchangeInApp(() => true), { code: 'SERVICE_UNAVAILABLE_ERROR' });
    assert.equal((await readCodeRows(code)).length, 1);
    assert.deepEqual(await readSessions(userId), []);

    const issued = await exchangeInApp(() => false);

    assert.deepEqual(await readSessions(userId), [{
      id: issued.sid,
      user_agent: TEST_CLIENT.userAgent,
      ip: TEST_CLIENT.ip,
      is_dev: false,
    }]);
  });
});

describe('the start and the callback of a native sign-in: what they refuse', { skip: testRedis.skip || testDb.skip }, () => {
  test('a start refuses one native parameter without the other, link or redirect beside them, a deep link the config does not list and a challenge no encoder writes, before the provider: at the deep link while the query names a listed one, on the sign-in page otherwise', async (t) => {
    const { fastify } = await openApp(t);
    const { challenge } = createPkce();

    // The last character of a challenge has its two low bits zero: "B" never has.
    const odd = `${challenge.slice(0, -1)}B`;
    const cases = [
      [{ codeChallenge: challenge }, failureOf('VALIDATION_ERROR')],
      [{ redirectUri: SCHEME_LINK }, `${SCHEME_LINK}?authError=VALIDATION_ERROR`],
      [{ codeChallenge: challenge, redirectUri: SCHEME_LINK, link: 'true' }, `${SCHEME_LINK}?authError=VALIDATION_ERROR`],
      [{ codeChallenge: challenge, redirectUri: APP_LINK, redirect: '/profile' }, `${APP_LINK}?authError=VALIDATION_ERROR`],
      [{ codeChallenge: challenge, redirectUri: 'com.example.app:/other' }, failureOf('VALIDATION_ERROR')],
      [{ codeChallenge: challenge, redirectUri: 'https://evil.example.com/native' }, failureOf('VALIDATION_ERROR')],
      [{ codeChallenge: odd, redirectUri: SCHEME_LINK }, `${SCHEME_LINK}?authError=VALIDATION_ERROR`],
      [{ codeChallenge: challenge.slice(1), redirectUri: APP_LINK }, `${APP_LINK}?authError=VALIDATION_ERROR`],
    ];
    const responses = await Promise.all(cases.map(([query]) => fastify.inject({ url: START_URL, query })));

    assert.deepEqual(responses.map((response) => describeRedirect(response)), cases.map(([, location]) => redirectTo(location)));
    assert.deepEqual(responses.map((response) => response.headers[HEADER.SET_COOKIE]), cases.map(() => undefined));
  });

  test('a sign-in the provider fails ends at its deep link with authError, clears the flow cookies and writes no code: an error of the provider, a code it refuses, a user who is blocked', async (t) => {
    const { fastify, mock } = await openApp(t);
    const blockedId = await createUser(fastify, { status: USER_STATUS.BLOCKED });
    const subject = await insertIdentity(fastify, { userId: blockedId, provider: PROVIDER_ID });
    const walks = [
      await signInNatively(fastify, mock, { error: 'access_denied' }),
      await signInNatively(fastify, mock, { redirectUri: APP_LINK, callbackQuery: { code: 'a-code-never-issued' } }),
      await signInNatively(fastify, mock, { claims: { sub: subject } }),
    ];

    assert.deepEqual(walks.map(({ callback }) => describeRedirect(callback)), [
      redirectTo(`${SCHEME_LINK}?authError=AUTHENTICATION_ERROR`),
      redirectTo(`${APP_LINK}?authError=AUTHENTICATION_ERROR`),
      redirectTo(`${SCHEME_LINK}?authError=AUTHORIZATION_ERROR`),
    ]);
    assert.deepEqual(walks.map(({ callback }) => readCookieValues(callback)), walks.map(() => clearedFlowOnly()));
    assert.deepEqual(await testDb.readRows(CODES_OF_USER_SQL, { userId: blockedId }), []);
  });

  test('a callback of a native flow whose deep link is gone from its cookies, or is not listed, signs nobody in and asks no token endpoint: the sign-in page tells of it', async (t) => {
    const { fastify, mock } = await openApp(t);
    const { challenge } = createPkce();
    const start = await fastify.inject({ url: START_URL, query: { codeChallenge: challenge, redirectUri: SCHEME_LINK } });
    const state = readCookieValues(start)[COOKIE.OAUTH_STATE];
    const callback = new URL(mock.authorize(start.headers[HEADER.LOCATION]).location);
    const url = `${callback.pathname}${callback.search}`;
    const responses = await Promise.all([
      fastify.inject({ url, cookies: { [COOKIE.OAUTH_STATE]: state } }),
      fastify.inject({ url, cookies: { [COOKIE.OAUTH_STATE]: state, [COOKIE.OAUTH_REDIRECT]: encodeBase64Url('https://evil.example.com/native') } }),
      fastify.inject({ url, cookies: { [COOKIE.OAUTH_STATE]: state, [COOKIE.OAUTH_REDIRECT]: encodeBase64Url('/profile') } }),
    ]);

    assert.deepEqual(responses.map((response) => describeRedirect(response)), responses.map(() => redirectTo(failureOf('AUTHENTICATION_ERROR'))));
    assert.deepEqual(responses.map((response) => readCookieValues(response)), responses.map(() => clearedFlowOnly()));
    assert.deepEqual(mock.requests, []);
  });

  test('without a deep link in config.oauth.native the routes of a native app are the 404 of an unknown path, and a native start fails on the sign-in page', async (t) => {
    const { fastify } = await openApp(t, { native: NATIVE_OFF });
    const { challenge, verifier } = createPkce();
    const [token, tokenRefresh] = await Promise.all([
      fastify.inject({ method: 'POST', url: TOKEN_URL, payload: { code: randomToken(), codeVerifier: verifier } }),
      fastify.inject({ method: 'POST', url: TOKEN_REFRESH_URL, payload: { refreshToken: 'a-refresh-token' } }),
    ]);
    const start = await fastify.inject({ url: START_URL, query: { codeChallenge: challenge, redirectUri: SCHEME_LINK } });

    [token, tokenRefresh].forEach((response) => assert.deepEqual(describeRefusal(response), refusalOf(response, 404, 'NOT_FOUND_ERROR', 'Not found')));
    assert.deepEqual(describeRedirect(start), redirectTo(failureOf('VALIDATION_ERROR')));
    assert.equal(start.headers[HEADER.SET_COOKIE], undefined);
  });
});

describe('deleteExpiredSignInCodes', { skip: testDb.skip }, () => {
  test('deletes the codes that expired longer than keepFor ago, by the clock of the database, and keeps one that expired lately and a live one', async () => {
    const userId = uuidv7();

    await testDb.readRows('INSERT INTO users (id) VALUES (:id)', { id: userId });

    const [old, lately, live] = [-2 * DAY_SECONDS, -HOUR_SECONDS, MINUTE_SECONDS];

    await Promise.all([old, lately, live].map((seconds) => testDb.readRows(INSERT_CODE_SQL, {
      userId,
      code: String(seconds),
      codeChallenge: createPkce().challenge,
      seconds,
    })));

    const deleted = await testDb.run(() => deleteExpiredSignInCodes({ keepFor: '1d', limit: 1000 }));
    const left = await testDb.readRows(CODES_OF_USER_SQL, { userId });

    assert.equal(deleted, 1);
    assert.deepEqual(left.map((row) => row.code_hash).toSorted(), [lately, live].map((seconds) => sha256(String(seconds))).toSorted());
    assert.equal(await testDb.run(() => deleteExpiredSignInCodes({ keepFor: '1d', limit: 1000 })), 0);
  });

  test('passes over an old code another transaction holds, without waiting for it: the rest go, and the held one goes once it is let go', async (t) => {
    const hurried = testDb.open({ db: HURRIED_DB }, t);
    const userId = uuidv7();

    await testDb.readRows('INSERT INTO users (id) VALUES (:id)', { id: userId });
    await Promise.all(OLD_CODES.map((code) => testDb.readRows(INSERT_CODE_SQL, {
      userId,
      code,
      codeChallenge: createPkce().challenge,
      seconds: -2 * DAY_SECONDS,
    })));

    const [held] = (await testDb.readRows(CODES_OF_USER_SQL, { userId })).map((row) => row.id);
    const keeper = await testDb.openKeeper(t);

    await keeper.holdRow(TABLE.SIGN_IN_CODES, held);

    const [outcome] = await Promise.allSettled([hurried.run(() => deleteExpiredSignInCodes({ keepFor: '1d', limit: 1000 }))]);

    assert.equal(outcome.value, OLD_CODES.length - 1, inspect(outcome.reason));
    assert.deepEqual((await testDb.readRows(CODES_OF_USER_SQL, { userId })).map((row) => row.id), [held]);

    await keeper.release();

    assert.equal(await hurried.run(() => deleteExpiredSignInCodes({ keepFor: '1d', limit: 1000 })), 1);
    assert.deepEqual(await testDb.readRows(CODES_OF_USER_SQL, { userId }), []);
  });
});
