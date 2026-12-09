import { settleAlerts } from '#core/alert/index.js';
import { COOKIE } from '#enums/cookie.js';
import { HEADER } from '#enums/header.js';
import { MIGRATION_TYPE } from '#enums/migration-type.js';
import { accept, createAlertReceiver, readTitles } from '#root/tests/helper/alert.js';
import { errorBody, successBody } from '#root/tests/helper/app.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { createTestDb, SMALL_POOL } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import {
  APPLE_SERVICES_ID,
  createAppleMockProvider,
  signInThroughProvider,
  withProvider,
} from '#root/tests/helper/oauth.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  connectAppRedis,
  openLoggedApp,
  readAuthCookies,
  readClaims,
  signIn,
} from '#root/tests/helper/session.js';
import { decodeBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import { randomToken, TOKEN_REGEXP } from '#utils/random.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const PROVIDER_ID = 'apple';
const CALLBACK_PATH = `/api/v1/auth/${PROVIDER_ID}/callback`;
const NATIVE_URL = `/api/v1/auth/${PROVIDER_ID}/native`;
const TOKEN_REFRESH_URL = '/api/v1/auth/token/refresh';

const APP_URL = 'https://app.test';

const SITE_URL = 'https://www.app.test';

const BUNDLE_ID = 'com.example.app';
const OTHER_BUNDLE_ID = 'com.example.other';
const SCHEME_LINK = 'com.example.app:/oauth';
const APP_AGENT = 'apple-test-app';
const NO_STORE = 'no-store';
const FOREIGN_ORIGIN = 'https://evil.test';

const TOKEN_KEYS = Object.freeze(['id', 'scopes', 'accessToken', 'refreshToken', 'accessExpiresIn', 'refreshExpiresIn']);
const FLOW_NAMES = Object.freeze([COOKIE.OAUTH_REDIRECT, COOKIE.OAUTH_STATE]);
const UPSTREAM_TITLE = 'Upstream service failed';

const USER_SQL = 'SELECT id, email, first_name, last_name FROM users WHERE id = :id';
const IDENTITIES_SQL = 'SELECT user_id, provider, provider_user_id, email, is_email_verified FROM user_identities WHERE provider = :provider AND provider_user_id = :subject';
const TOKENS_SQL = `
  SELECT t.client_id, t.refresh_token
  FROM provider_tokens t
  JOIN user_identities i ON i.id = t.identity_id
  WHERE i.provider = :provider AND i.provider_user_id = :subject
  ORDER BY t.client_id
`;

const { providers: REPOSITORY_PROVIDERS } = createTestConfig().oauth;

if (!testDb.skip) {
  before(async () => {
    await up();
    await up({ type: MIGRATION_TYPE.SEED });
  });
}

async function openApp(t, {
  receiver, env, bundleIds = [BUNDLE_ID], native = { redirectUris: [], codeTtl: '1m' },
} = {}) {
  const mock = await createAppleMockProvider(t);
  const { fastify, sink } = await openLoggedApp(t, testDb, {
    receiver,
    env,
    db: SMALL_POOL,
    oauth: {
      providers: withProvider(REPOSITORY_PROVIDERS, mock.record),
      native,
      appleNative: { providerId: PROVIDER_ID, bundleIds },
    },
  });

  await connectAppRedis(fastify);

  return { fastify, sink, mock };
}

function claimsOf(subject, email = `${subject}@privaterelay.appleid.com`) {
  return {
    sub: subject, email, email_verified: 'true', is_private_email: 'true',
  };
}

async function readUser(id) {
  const [user = null] = await testDb.readRows(USER_SQL, { id });

  return user;
}

function readIdentities(subject) {
  return testDb.readRows(IDENTITIES_SQL, { provider: PROVIDER_ID, subject });
}

function readTokens(subject) {
  return testDb.readRows(TOKENS_SQL, { provider: PROVIDER_ID, subject });
}

function readSignedIn(response) {
  return readClaims(readAuthCookies(response)[COOKIE.ACCESS_TOKEN].value).sub;
}

function describeRedirect(response) {
  return {
    statusCode: response.statusCode,
    location: response.headers[HEADER.LOCATION],
    cacheControl: response.headers[HEADER.CACHE_CONTROL],
  };
}

function redirectTo(location, statusCode = 302) {
  return { statusCode, location, cacheControl: NO_STORE };
}

function failureOf(code, siteUrl = APP_URL) {
  return `${siteUrl}/auth/login?authError=${code}`;
}

function readCookieValues(response) {
  return Object.fromEntries(response.cookies
    .map((cookie) => [cookie.name, cookie.maxAge === 0 ? null : cookie.value])
    .toSorted(([left], [right]) => left.localeCompare(right)));
}

function readVerifier(walk) {
  return readCookieValues(walk.start)[COOKIE.OAUTH_STATE].split('.')[1];
}

function readNameCookie(response) {
  const [state, encoded] = readCookieValues(response)[COOKIE.OAUTH_USER].split('.');

  return { state, name: JSON.parse(decodeBase64Url(encoded).toString('utf8')) };
}

function signInNatively(fastify, {
  bundleId = BUNDLE_ID, code, firstName, lastName,
}) {
  return fastify.inject({
    method: 'POST',
    url: NATIVE_URL,
    payload: {
      bundleId,
      authorizationCode: code,
      firstName,
      lastName,
    },
    headers: { [HEADER.USER_AGENT]: APP_AGENT },
  });
}

describe('sign-in through Apple on the web over HTTP', { skip: testRedis.skip || testDb.skip }, () => {
  test('asks for name and email without openid, by form_post, with the nonce of the verifier and no PKCE; the POST sends the browser on to the GET with code and state alone and keeps the posted name in a cookie bound to the state; the GET makes the user of that name and the email, keeps the refresh token of the site and signs the browser in', async (t) => {
    const { fastify, mock } = await openApp(t);
    const subject = uuidv7();
    const walk = await signInThroughProvider(fastify, mock, {
      claims: claimsOf(subject),
      user: { name: { firstName: 'Anna Maria', lastName: 'Kovalenko' }, email: `${subject}@privaterelay.appleid.com` },
      redirect: '/profile',
    });
    const authorization = new URL(walk.start.headers[HEADER.LOCATION]);
    const userId = readSignedIn(walk.callback);
    const bounce = new URL(walk.post.headers[HEADER.LOCATION]);

    assert.match(authorization.search, /[?&]scope=name%20email(?:&|$)/);
    assert.deepEqual(Object.fromEntries(['response_mode', 'nonce', 'code_challenge'].map((name) => [name, authorization.searchParams.get(name)])), {
      response_mode: 'form_post',
      nonce: sha256(readVerifier(walk), 'base64url'),
      code_challenge: null,
    });
    assert.deepEqual(describeRedirect(walk.post), redirectTo(walk.post.headers[HEADER.LOCATION], 303));
    assert.equal(`${bounce.origin}${bounce.pathname}`, `${APP_URL}${CALLBACK_PATH}`);
    assert.deepEqual([...bounce.searchParams.keys()].toSorted(), ['code', 'state']);
    assert.deepEqual(readNameCookie(walk.post), { state: walk.authorization.state, name: { firstName: 'Anna', lastName: 'Kovalenko' } });
    assert.deepEqual(describeRedirect(walk.callback), redirectTo(`${APP_URL}/profile`));
    assert.equal(readCookieValues(walk.callback)[COOKIE.OAUTH_USER], null);
    assert.deepEqual(await readUser(userId), {
      id: userId,
      email: `${subject}@privaterelay.appleid.com`,
      first_name: 'Anna',
      last_name: 'Kovalenko',
    });
    assert.deepEqual(await readIdentities(subject), [{
      user_id: userId,
      provider: PROVIDER_ID,
      provider_user_id: subject,
      email: `${subject}@privaterelay.appleid.com`,
      is_email_verified: true,
    }]);

    const [token] = await readTokens(subject);

    assert.equal(token.client_id, APPLE_SERVICES_ID);
    assert.match(token.refresh_token, TOKEN_REGEXP);
  });

  test('under APP_SITE_HOST the POST sends the browser on to the GET on the API, where the cookies of the flow are, and the GET ends on the target on the site', async (t) => {
    const { fastify, mock } = await openApp(t, { env: SITE_TEST_ENV });
    const walk = await signInThroughProvider(fastify, mock, { claims: claimsOf(uuidv7()), redirect: '/profile' });
    const bounce = new URL(walk.post.headers[HEADER.LOCATION]);

    assert.deepEqual([walk.post.statusCode, `${bounce.origin}${bounce.pathname}`], [303, `${APP_URL}${CALLBACK_PATH}`]);
    assert.deepEqual(describeRedirect(walk.callback), redirectTo(`${SITE_URL}/profile`));
  });

  test('a later sign-in posts no user: the name stays, and the token of the site is replaced in its one row', async (t) => {
    const { fastify, mock } = await openApp(t);
    const subject = uuidv7();
    const first = await signInThroughProvider(fastify, mock, { claims: claimsOf(subject), user: { name: { firstName: 'Borys' } } });
    const [kept] = await readTokens(subject);
    const second = await signInThroughProvider(fastify, mock, { claims: claimsOf(subject) });
    const tokens = await readTokens(subject);

    assert.equal(readSignedIn(second.callback), readSignedIn(first.callback));
    assert.equal(readCookieValues(second.post)[COOKIE.OAUTH_USER], undefined);
    assert.equal((await readUser(readSignedIn(second.callback))).first_name, 'Borys');
    assert.equal(tokens.length, 1);
    assert.notEqual(tokens[0].refresh_token, kept.refresh_token);
  });

  test('a cancel at Apple posts its error and the state: the GET ends on the failure page and clears the cookies of the flow', async (t) => {
    const { fastify, mock } = await openApp(t);
    const walk = await signInThroughProvider(fastify, mock, { error: 'user_cancelled_authorize' });
    const bounce = new URL(walk.post.headers[HEADER.LOCATION]);

    assert.deepEqual([...bounce.searchParams.keys()].toSorted(), ['error', 'state']);
    assert.deepEqual(describeRedirect(walk.callback), redirectTo(failureOf('AUTHENTICATION_ERROR')));
    assert.deepEqual(Object.fromEntries(FLOW_NAMES.map((name) => [name, readCookieValues(walk.callback)[name]])), {
      [COOKIE.OAUTH_REDIRECT]: null,
      [COOKIE.OAUTH_STATE]: null,
    });
  });

  test('an id_token whose nonce is not that of the flow, or carries none, ends on the failure page with AUTHENTICATION_ERROR and no alert, and signs nobody in', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const { fastify, mock } = await openApp(t, { receiver });
    const subject = uuidv7();
    const other = await signInThroughProvider(fastify, mock, { claims: { ...claimsOf(subject), nonce: randomToken() } });
    const none = await signInThroughProvider(fastify, mock, { claims: { ...claimsOf(subject), nonce: undefined } });

    await settleAlerts(fastify.redis);

    assert.deepEqual([other, none].map((walk) => describeRedirect(walk.callback)), [
      redirectTo(failureOf('AUTHENTICATION_ERROR')),
      redirectTo(failureOf('AUTHENTICATION_ERROR')),
    ]);
    assert.deepEqual(await readIdentities(subject), []);
    assert.deepEqual(readTitles(receiver).filter((title) => title === UPSTREAM_TITLE), []);
  });

  test('a POST from another origin goes on to the GET as its error, which ends where the flow ends and clears its cookies', async (t) => {
    const { fastify, mock } = await openApp(t);
    const walk = await signInThroughProvider(fastify, mock, { claims: claimsOf(uuidv7()), postHeaders: { origin: FOREIGN_ORIGIN } });

    assert.deepEqual(describeRedirect(walk.post), redirectTo(`${APP_URL}${CALLBACK_PATH}?error=ORIGIN_ERROR`));
    assert.deepEqual(describeRedirect(walk.callback), redirectTo(failureOf('AUTHENTICATION_ERROR')));
    assert.deepEqual(Object.fromEntries(FLOW_NAMES.map((name) => [name, readCookieValues(walk.callback)[name]])), {
      [COOKIE.OAUTH_REDIRECT]: null,
      [COOKIE.OAUTH_STATE]: null,
    });
  });

  test('under APP_SITE_HOST a POST from another origin goes on to the GET on the API as its error, which ends on the sign-in page of the site', async (t) => {
    const { fastify, mock } = await openApp(t, { env: SITE_TEST_ENV });
    const walk = await signInThroughProvider(fastify, mock, { claims: claimsOf(uuidv7()), postHeaders: { origin: FOREIGN_ORIGIN } });

    assert.deepEqual(describeRedirect(walk.post), redirectTo(`${APP_URL}${CALLBACK_PATH}?error=ORIGIN_ERROR`));
    assert.deepEqual(describeRedirect(walk.callback), redirectTo(failureOf('AUTHENTICATION_ERROR', SITE_URL)));
  });

  test('a name posted with the state of another flow is not taken', async (t) => {
    const { fastify, mock } = await openApp(t);
    const subject = uuidv7();
    const forged = await fastify.inject({
      method: 'POST',
      url: CALLBACK_PATH,
      headers: { [HEADER.CONTENT_TYPE]: 'application/x-www-form-urlencoded', origin: new URL(mock.record.authorizationUrl).origin },
      payload: new URLSearchParams({ state: randomToken(), user: JSON.stringify({ name: { firstName: 'Mallory' } }) }).toString(),
    });
    const forgedCookie = forged.cookies.find((cookie) => cookie.name === COOKIE.OAUTH_USER);
    const walk = await signInThroughProvider(fastify, mock, {
      claims: claimsOf(subject),
      cookies: [{ name: COOKIE.OAUTH_USER, value: forgedCookie.value, path: CALLBACK_PATH }],
    });

    assert.equal((await readUser(readSignedIn(walk.callback))).first_name, null);
  });

  test('a native sign-in in the system browser ends at its deep link with the code of the exchange, and keeps the token of the site', async (t) => {
    const { fastify, mock } = await openApp(t, { native: { redirectUris: [SCHEME_LINK], codeTtl: '1m' } });
    const verifier = randomToken();
    const subject = uuidv7();
    const walk = await signInThroughProvider(fastify, mock, {
      claims: claimsOf(subject),
      startQuery: { codeChallenge: sha256(verifier, 'base64url'), redirectUri: SCHEME_LINK },
    });
    const location = walk.callback.headers[HEADER.LOCATION];

    assert.equal(walk.post.statusCode, 303);
    assert.match(location, new RegExp(`^${SCHEME_LINK}\\?code=`));
    assert.deepEqual((await readTokens(subject)).map((token) => token.client_id), [APPLE_SERVICES_ID]);
  });

  test('a link under a live session: the GET the POST sends the browser on to carries the session, and the identity joins that user with the token of the site', async (t) => {
    const { fastify, mock } = await openApp(t);
    const session = await signIn(fastify);
    const subject = uuidv7();
    const walk = await signInThroughProvider(fastify, mock, {
      claims: claimsOf(subject),
      link: true,
      redirect: '/settings',
      cookies: session.accessCookie,
    });

    assert.deepEqual(describeRedirect(walk.callback), redirectTo(`${APP_URL}/settings?linked=${PROVIDER_ID}`));
    assert.deepEqual((await readIdentities(subject)).map((identity) => identity.user_id), [session.userId]);
    assert.deepEqual((await readTokens(subject)).map((token) => token.client_id), [APPLE_SERVICES_ID]);
  });
});

describe('sign-in through the sheet of Sign in with Apple of an app over HTTP', { skip: testRedis.skip || testDb.skip }, () => {
  test('exchanges the code as the app, answers the pair of a native app without a cookie, reaches the identity the site reaches, and keeps a token of the app beside the one of the site', async (t) => {
    const { fastify, mock } = await openApp(t);
    const subject = uuidv7();
    const web = await signInThroughProvider(fastify, mock, { claims: claimsOf(subject) });
    const code = mock.issueAppCode({ clientId: BUNDLE_ID, claims: { ...claimsOf(subject), aud: BUNDLE_ID } });
    const response = await signInNatively(fastify, { code, firstName: 'Olena', lastName: '' });
    const exchange = mock.requests.at(-1);

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers[HEADER.CACHE_CONTROL], NO_STORE);
    assert.equal(response.headers[HEADER.SET_COOKIE], undefined);
    assert.deepEqual(Object.keys(response.json().data), TOKEN_KEYS);
    assert.equal(response.json().data.id, readSignedIn(web.callback));
    assert.deepEqual([exchange.form.client_id, exchange.form.redirect_uri, exchange.form.code_verifier], [BUNDLE_ID, undefined, undefined]);
    assert.deepEqual((await readTokens(subject)).map((token) => token.client_id), [BUNDLE_ID, APPLE_SERVICES_ID].toSorted());
  });

  test('a new person of the sheet is a new user with the name the app hands over', async (t) => {
    const { fastify, mock } = await openApp(t);
    const subject = uuidv7();
    const code = mock.issueAppCode({ clientId: BUNDLE_ID, claims: claimsOf(subject) });
    const response = await signInNatively(fastify, { code, firstName: 'Olena', lastName: 'Shevchenko' });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(await readUser(response.json().data.id), {
      id: response.json().data.id,
      email: `${subject}@privaterelay.appleid.com`,
      first_name: 'Olena',
      last_name: 'Shevchenko',
    });
  });

  test('refuses a bundle id the config does not list with 422 before any call to Apple, and a spent code with 401', async (t) => {
    const { fastify, mock } = await openApp(t);
    const code = mock.issueAppCode({ clientId: BUNDLE_ID, claims: claimsOf(uuidv7()) });
    const unlisted = await signInNatively(fastify, { bundleId: OTHER_BUNDLE_ID, code });
    const first = await signInNatively(fastify, { code });
    const spent = await signInNatively(fastify, { code });

    assert.equal(unlisted.statusCode, 422);
    assert.equal(first.statusCode, 200);
    assert.deepEqual([spent.statusCode, spent.json()], [401, errorBody(spent, 'AUTHENTICATION_ERROR', 'Authentication error')]);
    assert.equal(mock.requests.length, 2);
  });

  test('the refresh of the body is there with the apps of Apple alone, and rotates their pair', async (t) => {
    const { fastify, mock } = await openApp(t);
    const code = mock.issueAppCode({ clientId: BUNDLE_ID, claims: claimsOf(uuidv7()) });
    const signedIn = await signInNatively(fastify, { code });
    const refreshed = await fastify.inject({
      method: 'POST',
      url: TOKEN_REFRESH_URL,
      payload: { refreshToken: signedIn.json().data.refreshToken },
    });

    assert.equal(refreshed.statusCode, 200);
    assert.deepEqual(refreshed.json(), successBody(refreshed, refreshed.json().data));
    assert.deepEqual(Object.keys(refreshed.json().data), TOKEN_KEYS);
    assert.equal(refreshed.json().data.id, signedIn.json().data.id);
    assert.notEqual(refreshed.json().data.refreshToken, signedIn.json().data.refreshToken);
  });

  test('without bundle ids the route of an app and the refresh of the body are the 404 of an unknown path', async (t) => {
    const { fastify } = await openApp(t, { bundleIds: [] });
    const responses = await Promise.all([NATIVE_URL, TOKEN_REFRESH_URL].map((url) => fastify.inject({ method: 'POST', url, payload: {} })));

    assert.deepEqual(responses.map((response) => response.statusCode), [404, 404]);
  });
});
