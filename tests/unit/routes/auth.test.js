import { createRateLimitConfig } from '#config/rate-limit.js';
import { SCHEMA_LIMITS } from '#config/schema.js';
import { toFormFailureLocation } from '#core/auth/oauth/flow.js';
import {
  CODE_VERIFIER_MAX_LENGTH,
  CODE_VERIFIER_MIN_LENGTH,
  findProvider,
  RESERVED_ROUTE_NAMES,
} from '#core/auth/oauth/provider.js';
import { issueTokens } from '#core/auth/token.js';
import { readBodyRefreshLimitKey, readRefreshLimitKey } from '#core/rate-limit/index.js';
import { assertRouteContract } from '#core/schema/route.js';
import { COOKIE } from '#enums/cookie.js';
import { HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { TOKEN_TYPE } from '#enums/token-type.js';
import {
  getMeSchema,
  getProvidersSchema,
  getSignInCallbackSchema,
  getSignInSchema,
  postLoginDevSchema,
  postLogoutSchema,
  postRefreshSchema,
  postTokenRefreshSchema,
  postTokenSchema,
  readAppleNativeSchema,
  readFormCallbackSchema,
} from '#root/src/routes/v1/auth/controller.js';
import useAuthRoutes from '#root/src/routes/v1/auth/index.js';
import { deleteSessionSchema, deleteSessionsSchema, getSessionsSchema } from '#root/src/routes/v1/sessions/controller.js';
import useSessionRoutes from '#root/src/routes/v1/sessions/index.js';
import { accept, createAlertReceiver, readTitles } from '#root/tests/helper/alert.js';
import {
  buildTestApp,
  describeAnswer,
  errorBody,
  successBody,
} from '#root/tests/helper/app.js';
import { waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { APPLE_SIGNING, createAppleMockProvider, withProvider } from '#root/tests/helper/oauth.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import {
  buildDownApp,
  connectAppRedis,
  createMarkedRedisEnv,
  runInApp,
  toBearer,
} from '#root/tests/helper/session.js';
import { example as sessionExample } from '#schemas/entity/session.js';
import { unique } from '#utils/array.js';
import { mapSeries } from '#utils/async.js';
import { nowUtc } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { omit } from '#utils/object.js';
import { PERSON_NAME_RAW_MAX_LENGTH } from '#utils/person.js';
import { randomToken } from '#utils/random.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const REFRESH_URL = '/api/v1/auth/refresh';
const TOKEN_URL = '/api/v1/auth/token';
const TOKEN_REFRESH_URL = '/api/v1/auth/token/refresh';
const APPLE_NATIVE_URL = '/api/v1/auth/apple/native';
const PUBLIC = Object.freeze({ auth: false });
const GUARDED = Object.freeze({ auth: true });

// A sign-in and a refresh count apart, the refresh by the person of its cookie and the address, or of its body.
function readSignInSecurity(fastify) {
  const { auth } = fastify.config.rateLimit.routes;

  return {
    signIn: { auth: false, rateLimit: auth },
    refresh: { auth: false, rateLimit: { ...auth, key: readRefreshLimitKey } },
    bodyRefresh: { auth: false, rateLimit: { ...auth, bodyKey: readBodyRefreshLimitKey } },
  };
}
const SCOPES = Object.freeze(['users:read']);

// Google with both credentials, Telegram without, in dev mode.
const GOOGLE_DEV_ENV = Object.freeze({
  APP_MODE: 'dev',
  APP_OAUTH_GOOGLE_CLIENT_ID: 'google-client-id',
  APP_OAUTH_GOOGLE_CLIENT_SECRET: 'google-client-secret',
});

// A native app with a deep link of a reverse-domain scheme.
const NATIVE_ENV = Object.freeze({ APP_NATIVE_REDIRECT_URIS: 'com.example.app:/oauth' });
const NATIVE_ORIGIN_MESSAGE = 'config.oauth.native names a deep link of https://www.app.test, an origin of config.cors.allowedOrigins: the pages of the site would read the code of a sign-in there';
const TOKEN_KEYS = Object.freeze(['id', 'scopes', 'accessToken', 'refreshToken', 'accessExpiresIn', 'refreshExpiresIn']);

// The apps of Apple, signed in by the key that signs their client secret.
const BUNDLE_ID = 'com.example.app';
const OTHER_BUNDLE_ID = 'com.example.other';
const APPLE_KEY_ENV = Object.freeze({
  APP_OAUTH_APPLE_TEAM_ID: APPLE_SIGNING.teamId,
  APP_OAUTH_APPLE_KEY_ID: APPLE_SIGNING.keyId,
  APP_OAUTH_APPLE_PRIVATE_KEY: APPLE_SIGNING.privateKey,
});
const APPLE_APPS_ENV = Object.freeze({ ...APPLE_KEY_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_ID });
const APPLE_KEYLESS_MESSAGE = 'config.oauth.appleNative lists bundle ids without the key that signs the client secret of an app: set APP_OAUTH_APPLE_TEAM_ID, APP_OAUTH_APPLE_KEY_ID and APP_OAUTH_APPLE_PRIVATE_KEY';
const APPLE_NATIVE_KEYS = Object.freeze(['bundleId', 'authorizationCode', 'firstName', 'lastName']);

// The record of Apple as the repository writes it: what the schemas of its routes are made of.
const APPLE_RECORD = findProvider(createTestConfig().oauth, 'apple');
const CALLBACK_FORM_KEYS = Object.freeze(['code', 'state', 'error']);
const CALLBACK_RESPONSE_CODES = Object.freeze(['302', '303']);

const TTL_SECONDS = 600;
const EXPIRED_TTL_SECONDS = -60;
const RETRY_AFTER_SECONDS = '60';
const NO_STORE = 'no-store';
const BEARER = 'Bearer';

const DATABASE_CONNECTION_TITLE = 'Database connection failed';

const STATE_KEYS = Object.freeze(['id', 'scopes']);
const SESSION_KEYS = Object.freeze(['id', 'userAgent', 'ip', 'isDev', 'startedAt', 'rotatedAt', 'expiresAt', 'isCurrent']);
const SECRET_NAME_REGEXP = /token|hash|secret|jti/i;

const AUTH_LIMIT = Object.freeze({ max: 2, window: '1m' });
const ADDRESS = '203.0.113.10';
const OTHER_ADDRESS = '203.0.113.20';
const DEV_PROXY_ADDRESS = '127.0.0.1';
const PROVIDERS_URL = '/api/v1/auth/providers';
const GOOGLE_START_URL = '/api/v1/auth/google';
const LOGIN_DEV_URL = '/api/v1/auth/login-dev';

// APP_HOST of the tests is "app.test", over https.
const SIGN_IN_PAGE_URL = 'https://app.test/auth/login';

function issueFor(fastify) {
  const { issued } = runInApp(fastify, () => issueTokens({
    userId: uuidv7(),
    sid: uuidv7(),
    scopes: SCOPES,
    startedAt: nowUtc(),
  }));

  return issued;
}

function postRefresh(fastify, request) {
  return fastify.inject({ method: 'POST', url: REFRESH_URL, ...request });
}

function toRefreshCookie(refreshToken) {
  return { cookies: { [COOKIE.REFRESH_TOKEN]: refreshToken } };
}

function signRefresh(fastify, { algorithm = 'HS256', expiresIn = TTL_SECONDS, ...claims } = {}) {
  return fastify.jwt.refresh.sign({
    tokenType: TOKEN_TYPE.REFRESH,
    sub: uuidv7(),
    sid: uuidv7(),
    jti: uuidv7(),
    ...claims,
  }, { algorithm, expiresIn });
}

function withoutAlgorithm(token) {
  const [, payload, signature] = token.split('.');
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');

  return { unsigned: `${header}.${payload}.`, signed: `${header}.${payload}.${signature}` };
}

function listUnusableTokens(fastify) {
  const genuine = signRefresh(fastify);
  const { unsigned, signed } = withoutAlgorithm(genuine);

  return {
    'an empty cookie': '',
    garbage: 'garbage',
    'three empty parts': '..',
    'alg none, no signature': unsigned,
    'alg none, a signature': signed,
    HS512: signRefresh(fastify, { algorithm: 'HS512' }),
    HS384: signRefresh(fastify, { algorithm: 'HS384' }),
    'a cut signature': genuine.slice(0, -1),
    'no signature': genuine.slice(0, genuine.lastIndexOf('.')),
    expired: signRefresh(fastify, { expiresIn: EXPIRED_TTL_SECONDS }),
    'an access token': issueFor(fastify).accessToken,
    'an access token under the key of refresh tokens': signRefresh(fastify, { tokenType: TOKEN_TYPE.ACCESS }),
    'a session that is no UUID': signRefresh(fastify, { sid: 'a-session' }),
    'a user that is no UUID': signRefresh(fastify, { sub: 'a-user' }),
    'no id of its own': signRefresh(fastify, { jti: undefined }),
  };
}

function describeUnauthenticated(response, challenge) {
  return {
    statusCode: 401,
    body: errorBody(response, 'AUTHENTICATION_ERROR', 'Authentication error'),
    retryAfter: undefined,
    challenge,
    cacheControl: NO_STORE,
    cookies: undefined,
  };
}

function describeUnavailable(response) {
  return {
    statusCode: 503,
    body: errorBody(response, 'SERVICE_UNAVAILABLE_ERROR', 'Service unavailable'),
    retryAfter: RETRY_AFTER_SECONDS,
    challenge: undefined,
    cacheControl: NO_STORE,
    cookies: undefined,
  };
}

function assertUnauthenticated(responses, names, challenge) {
  assert.deepEqual(
    responses.map((response, index) => [names[index], describeAnswer(response)]),
    responses.map((response, index) => [names[index], describeUnauthenticated(response, challenge)]),
  );
}

function readKeys(schema) {
  return Object.keys(schema.properties);
}

function listNames(schema) {
  if (schema === null || typeof schema !== 'object') {
    return [];
  }

  const own = schema.properties
    ? Object.keys(schema.properties)
    : [];

  return [...own, ...Object.values(schema).flatMap((value) => listNames(value))];
}

function createAuthLimits(tiers = {}) {
  const defaults = createRateLimitConfig();

  return { tiers: { ...defaults.tiers, ...tiers }, routes: { ...defaults.routes, auth: AUTH_LIMIT } };
}

// inject() comes from loopback, an internal request the limiter never counts: a proxy that names a client makes it count.
function from(address) {
  return { [HEADER.X_FORWARDED_FOR]: address };
}

function repeat(count, value) {
  return Array.from({ length: count }, () => value);
}

function describeRedirect(response) {
  return {
    statusCode: response.statusCode,
    location: response.headers[HEADER.LOCATION],
    cacheControl: response.headers[HEADER.CACHE_CONTROL],
    retryAfter: response.headers[HEADER.RETRY_AFTER],
    body: response.payload,
  };
}

function redirectTo(location) {
  return {
    statusCode: 302,
    location,
    cacheControl: NO_STORE,
    retryAfter: undefined,
    body: '',
  };
}

function isLimited(response) {
  return response.statusCode === 429 && response.json().code === 'RATE_LIMIT_ERROR';
}

// The providers of the config of env, with the record of Apple on the mock in place of the one of the repository.
function withAppleMock(mock, env = {}) {
  return { providers: withProvider(createTestConfig({ env }).oauth.providers, mock.record) };
}

function readFormBody(schema) {
  return schema.body.content[MEDIA_TYPE.FORM_URLENCODED].schema;
}

describe('POST /api/v1/auth/refresh with the database down', () => {
  test('answers 401 AUTHENTICATION_ERROR that names no scheme and sets no cookie for a token nobody can use, which it never asks the database about, and 503 for a genuine one', async (t) => {
    const receiver = await createAlertReceiver(t, accept);
    const fastify = await buildDownApp(t, { env: receiver.env.webhook, alert: receiver.config.alert });
    const tokens = Object.entries(listUnusableTokens(fastify));
    const requests = [['no cookie', {}], ...tokens.map(([name, token]) => [name, toRefreshCookie(token)])];
    const responses = await Promise.all(requests.map(([, request]) => postRefresh(fastify, request)));
    const genuine = await postRefresh(fastify, toRefreshCookie(signRefresh(fastify)));

    await waitFor(() => receiver.requests.length > 0, 'the alert of the database');

    assertUnauthenticated(responses, requests.map(([name]) => name));
    assert.deepEqual(describeAnswer(genuine), describeUnavailable(genuine));
    // The first of them all to raise an alert is the genuine one.
    assert.deepEqual(readTitles(receiver), [DATABASE_CONNECTION_TITLE]);
  });

  test('takes a refresh token from its cookie alone: the same token in a header, a body, a query or another cookie is not there', async (t) => {
    const fastify = await buildDownApp(t);
    const { refreshToken, accessToken } = issueFor(fastify);
    const requests = Object.entries({
      'the Authorization header': { headers: toBearer(refreshToken) },
      'the Authorization header beside an empty cookie': { headers: toBearer(refreshToken), cookies: { [COOKIE.REFRESH_TOKEN]: '' } },
      'a header of its name': { headers: { [COOKIE.REFRESH_TOKEN]: refreshToken } },
      'the body': { payload: { refreshToken } },
      'the query': { query: { refreshToken } },
      'a cookie of another name': { cookies: { [COOKIE.ACCESS_TOKEN]: refreshToken, token: refreshToken } },
      'nowhere, an access token in both places instead': { headers: toBearer(accessToken), cookies: { [COOKIE.ACCESS_TOKEN]: accessToken } },
    });
    const responses = await Promise.all(requests.map(([, request]) => postRefresh(fastify, request)));
    const inCookie = await postRefresh(fastify, toRefreshCookie(refreshToken));

    assertUnauthenticated(responses, requests.map(([name]) => name));
    assert.deepEqual(describeAnswer(inCookie), describeUnavailable(inCookie));
  });

  test('is public: no token of access is asked of it, and one nobody can use is no reason to refuse it', async (t) => {
    const fastify = await buildDownApp(t);
    const { cookies } = toRefreshCookie(issueFor(fastify).refreshToken);
    const responses = await Promise.all([
      postRefresh(fastify, { cookies }),
      postRefresh(fastify, { cookies, headers: { [HEADER.AUTHORIZATION]: 'Bearer garbage' } }),
      postRefresh(fastify, { cookies: { ...cookies, [COOKIE.ACCESS_TOKEN]: 'garbage' } }),
    ]);

    assert.deepEqual(responses.map((response) => describeAnswer(response)), responses.map((response) => describeUnavailable(response)));
  });
});

// The routes a registration of the auth and the session routes declares, under prefixes of their own.
async function listDeclaredRoutes(fastify) {
  const routes = [];

  // A copy: Fastify writes the second spelling of the root of a prefix into the same options.
  fastify.addHook('onRoute', (routeOptions) => routes.push({ ...routeOptions }));
  await fastify.register(useAuthRoutes, { prefix: '/api/v2/auth' });
  await fastify.register(useSessionRoutes, { prefix: '/api/v2/sessions' });

  return routes;
}

async function listDeclaredRoutesUnder(fastify, paths) {
  const routes = await listDeclaredRoutes(fastify);

  return routes.filter(({ url }) => paths.some((path) => url.startsWith(path)));
}

describe('routes of auth and sessions: who may call them', () => {
  test('each has the method, the path and the security of its contract: only the refresh and the list of providers are public, and a provider without credentials has no routes', async (t) => {
    const fastify = await buildDownApp(t);
    const { refresh } = readSignInSecurity(fastify);
    const routes = await listDeclaredRoutes(fastify);

    assert.deepEqual(routes.filter(({ method }) => method !== 'HEAD').map(({ method, url, security }) => [method, url, security]), [
      ['GET', '/api/v2/auth/me', GUARDED],
      ['GET', '/api/v2/auth/providers', PUBLIC],
      ['POST', '/api/v2/auth/refresh', refresh],
      ['POST', '/api/v2/auth/logout', GUARDED],
      ['GET', '/api/v2/sessions', GUARDED],
      ['DELETE', '/api/v2/sessions', GUARDED],
      ['DELETE', '/api/v2/sessions/:id', GUARDED],
    ]);
    routes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('a provider with both credentials gets a public start and a public callback without a HEAD twin, and dev mode the public dev sign-in', async (t) => {
    const fastify = await buildDownApp(t, { env: GOOGLE_DEV_ENV });
    const { signIn, refresh } = readSignInSecurity(fastify);
    const routes = await listDeclaredRoutes(fastify);
    const authRoutes = routes.filter(({ url }) => url.startsWith('/api/v2/auth/'));

    assert.deepEqual(authRoutes.map(({ method, url, security }) => [method, url, security]), [
      ['GET', '/api/v2/auth/me', GUARDED],
      ['HEAD', '/api/v2/auth/me', GUARDED],
      ['GET', '/api/v2/auth/providers', PUBLIC],
      ['HEAD', '/api/v2/auth/providers', PUBLIC],
      ['POST', '/api/v2/auth/refresh', refresh],
      ['POST', '/api/v2/auth/logout', GUARDED],
      ['GET', '/api/v2/auth/google', signIn],
      ['GET', '/api/v2/auth/google/callback', signIn],
      ['POST', '/api/v2/auth/login-dev', signIn],
    ]);
    authRoutes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('a provider that posts its answer gets a public POST of its callback beside its start and its GET, counted as a sign-in, open to the origin of its authorization page, failing to the GET with its error and taking a form alone; one that answers in the query gets none', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildDownApp(t, { env: GOOGLE_DEV_ENV, oauth: withAppleMock(mock, GOOGLE_DEV_ENV) });
    const { signIn } = readSignInSecurity(fastify);
    const providerRoutes = await listDeclaredRoutesUnder(fastify, ['/api/v2/auth/google', '/api/v2/auth/apple']);
    const post = providerRoutes.find(({ method }) => method === 'POST');

    assert.deepEqual(providerRoutes.map(({ method, url, security }) => [method, url, security]), [
      ['GET', '/api/v2/auth/google', signIn],
      ['GET', '/api/v2/auth/google/callback', signIn],
      ['GET', '/api/v2/auth/apple', signIn],
      ['GET', '/api/v2/auth/apple/callback', signIn],
      ['POST', '/api/v2/auth/apple/callback', { ...signIn, crossSiteOrigins: [new URL(mock.record.authorizationUrl).origin] }],
    ]);
    assert.equal(post.config.failureLocation, toFormFailureLocation);
    assert.deepEqual(Object.keys(post.schema.body.content), [MEDIA_TYPE.FORM_URLENCODED]);
    providerRoutes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('a deep link in config.oauth.native gets the routes of a native app, both public: the exchange counted as a sign-in, the refresh by the person of the token in its body', async (t) => {
    const fastify = await buildDownApp(t, { env: NATIVE_ENV });
    const { signIn, bodyRefresh } = readSignInSecurity(fastify);
    const routes = await listDeclaredRoutes(fastify);
    const nativeRoutes = routes.filter(({ url }) => url.startsWith('/api/v2/auth/token'));

    assert.deepEqual(nativeRoutes.map(({ method, url, security }) => [method, url, security]), [
      ['POST', '/api/v2/auth/token', signIn],
      ['POST', '/api/v2/auth/token/refresh', bodyRefresh],
    ]);
    nativeRoutes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('the apps of Apple listed beside the key that signs their client secret get their sign-in under the provider and the refresh of the body, both public, and no exchange of the code of a deep link; the key without an app gets neither', async (t) => {
    const [withApps, keyAlone] = await Promise.all([APPLE_APPS_ENV, APPLE_KEY_ENV].map((env) => buildDownApp(t, { env })));
    const { signIn, bodyRefresh } = readSignInSecurity(withApps);
    const [appRoutes, keyRoutes] = await Promise.all([withApps, keyAlone].map((fastify) => listDeclaredRoutesUnder(fastify, ['/api/v2/auth/apple', '/api/v2/auth/token'])));

    assert.deepEqual(appRoutes.map(({ method, url, security }) => [method, url, security]), [
      ['POST', '/api/v2/auth/apple/native', signIn],
      ['POST', '/api/v2/auth/token/refresh', bodyRefresh],
    ]);
    assert.deepEqual(keyRoutes, []);
    appRoutes.forEach((route) => {
      assert.doesNotThrow(() => assertRouteContract(route));
    });
  });

  test('an app whose app link of a native app is on an origin of the site does not start: the pages there would read the code; one on another host and one of a reverse-domain scheme do', async () => {
    const env = { ...REDIS_DOWN_ENV, ...(await createDownEnv()), APP_CORS_ORIGINS: 'https://www.app.test' };
    const started = await buildTestApp({ env: { ...env, APP_NATIVE_REDIRECT_URIS: 'https://link.app.test/native, app.test.mobile:/oauth' } });

    await started.close();
    await assert.rejects(
      buildTestApp({ env: { ...env, APP_NATIVE_REDIRECT_URIS: 'app.test.mobile:/oauth, https://www.app.test/native' } }),
      { name: 'TypeError', message: NATIVE_ORIGIN_MESSAGE },
    );
  });

  test('an app that lists the apps of Apple without the key that signs their client secret does not start: Apple would refuse each of their sign-ins', async () => {
    const env = { ...REDIS_DOWN_ENV, ...(await createDownEnv()), APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_ID };

    await assert.rejects(buildTestApp({ env }), { name: 'TypeError', message: APPLE_KEYLESS_MESSAGE });
  });

  test('every route of the folder but those under a provider, the POST of its callback and the sign-in of the apps of Apple among them, is named in RESERVED_ROUTE_NAMES: a provider of such an id would take its place', async (t) => {
    const mock = await createAppleMockProvider(t);
    const env = { ...GOOGLE_DEV_ENV, ...NATIVE_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_ID };
    const routes = await listDeclaredRoutes(await buildDownApp(t, { env, oauth: withAppleMock(mock, env) }));
    const segments = routes
      .filter(({ url }) => url.startsWith('/api/v2/auth/'))
      .map(({ url }) => url.slice('/api/v2/auth/'.length).split('/')[0])
      .filter((segment) => !['google', 'apple'].includes(segment));

    assert.deepEqual(unique(segments).toSorted(), [...RESERVED_ROUTE_NAMES].toSorted());
  });

  test('a guest gets 401 that names the Bearer scheme from every guarded one, before a wrong id, a wrong query or a body too large is looked at', async (t) => {
    const fastify = await buildDownApp(t);
    const requests = [
      { url: '/api/v1/auth/me' },
      { method: 'POST', url: '/api/v1/auth/logout' },
      { method: 'POST', url: '/api/v1/auth/logout', payload: { text: 'x'.repeat(fastify.config.app.bodyLimit) } },
      { url: '/api/v1/sessions' },
      { url: '/api/v1/sessions/' },
      { method: 'DELETE', url: '/api/v1/sessions?scope=all' },
      { method: 'DELETE', url: '/api/v1/sessions' },
      { method: 'DELETE', url: '/api/v1/sessions?scope=nothing' },
      { method: 'DELETE', url: `/api/v1/sessions/${uuidv7()}` },
      { method: 'DELETE', url: '/api/v1/sessions/not-a-uuid' },
    ];
    const responses = await Promise.all(requests.map((request) => fastify.inject(request)));

    assertUnauthenticated(responses, requests.map(({ method, url }) => [method, url]), BEARER);
  });

  test('none answers another method: a link or an image of another site cannot log anyone out', async (t) => {
    const fastify = await buildDownApp(t);
    const { cookies } = toRefreshCookie(issueFor(fastify).refreshToken);
    const responses = await Promise.all([
      fastify.inject({ url: REFRESH_URL, cookies }),
      fastify.inject({ url: '/api/v1/auth/logout', cookies }),
      fastify.inject({ method: 'POST', url: '/api/v1/auth/me', cookies }),
      fastify.inject({ method: 'POST', url: '/api/v1/sessions', cookies }),
      fastify.inject({ url: `/api/v1/sessions/${uuidv7()}`, cookies }),
    ]);

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json(), response.headers[HEADER.SET_COOKIE]]),
      responses.map((response) => [404, errorBody(response, 'NOT_FOUND_ERROR', 'Not found'), undefined]),
    );
  });
});

describe('routes of auth and sessions with the database down', () => {
  test('what could not be ended is not over for the browser either: the answer is the 500 of the outage and clears no cookie', async (t) => {
    const fastify = await buildDownApp(t, { env: await createMarkedRedisEnv(t) });

    await connectAppRedis(fastify);

    const { sid, accessToken } = issueFor(fastify);
    const cookies = { [COOKIE.ACCESS_TOKEN]: accessToken };
    const requests = [
      { method: 'POST', url: '/api/v1/auth/logout' },
      { method: 'DELETE', url: `/api/v1/sessions/${sid}` },
      { method: 'DELETE', url: '/api/v1/sessions?scope=all' },
      { method: 'DELETE', url: '/api/v1/sessions?except=current' },
      { method: 'GET', url: '/api/v1/sessions' },
    ];
    const me = await fastify.inject({ url: '/api/v1/auth/me', cookies });
    const responses = await Promise.all(requests.map((request) => fastify.inject({ ...request, cookies })));

    assert.equal(me.statusCode, 200);
    assert.deepEqual(
      responses.map((response, index) => [requests[index].url, describeAnswer(response)]),
      responses.map((response, index) => [requests[index].url, {
        statusCode: 500,
        body: errorBody(response, 'SERVER_ERROR', 'Server error'),
        retryAfter: undefined,
        challenge: undefined,
        cacheControl: NO_STORE,
        cookies: undefined,
      }]),
    );
  });
});

describe('routes of auth and sessions: what they say', () => {
  test('the schema of the state of the sign-in names the id and the scopes alone, that of a session its eight fields, and no schema names a secret', () => {
    const schemas = [getMeSchema, postRefreshSchema, postLogoutSchema, getSessionsSchema, deleteSessionSchema, deleteSessionsSchema];

    assert.deepEqual(readKeys(getMeSchema.response[200].properties.data), STATE_KEYS);
    assert.deepEqual(readKeys(postRefreshSchema.response[200].properties.data), STATE_KEYS);
    assert.deepEqual(readKeys(getSessionsSchema.response[200].properties.data.items), SESSION_KEYS);
    assert.deepEqual(
      [postLogoutSchema, deleteSessionSchema, deleteSessionsSchema].map(({ response }) => omit(response[204], ['description'])),
      [{ type: 'null' }, { type: 'null' }, { type: 'null' }],
    );
    assert.deepEqual(schemas.flatMap(({ response }) => listNames(response)).filter((name) => SECRET_NAME_REGEXP.test(name)), []);
  });

  test('the routes of a native app answer the pair and the whole seconds each token lives, and take the code and the verifier, or the refresh token, from the body', () => {
    assert.deepEqual([postTokenSchema, postTokenRefreshSchema].map(({ response }) => readKeys(response[200].properties.data)), [TOKEN_KEYS, TOKEN_KEYS]);
    assert.deepEqual([postTokenSchema, postTokenRefreshSchema].map(({ body }) => [readKeys(body), body.required]), [
      [['code', 'codeVerifier'], ['code', 'codeVerifier']],
      [['refreshToken'], ['refreshToken']],
    ]);
    assert.deepEqual(['accessExpiresIn', 'refreshExpiresIn'].map((key) => postTokenSchema.response[200].properties.data.properties[key].type), ['integer', 'integer']);
  });

  test('the exchange of a native app answers a body its core would refuse with 422 and never with 500: a code no encoder writes, a verifier RFC 7636 does not take, one of the wrong length, a missing one, a code that is no text', async (t) => {
    const fastify = await buildDownApp(t, { env: NATIVE_ENV });
    const code = randomToken();
    const verifier = randomToken();
    const longVerifier = verifier.repeat(Math.ceil((CODE_VERIFIER_MAX_LENGTH + 1) / verifier.length));
    const bodies = [
      ['code', 'a code whose last character no encoder writes', { code: `${code.slice(0, -1)}B`, codeVerifier: verifier }],
      ['codeVerifier', 'a verifier with "+"', { code, codeVerifier: `${verifier.slice(0, -1)}+` }],
      ['codeVerifier', 'a verifier too short', { code, codeVerifier: verifier.slice(0, CODE_VERIFIER_MIN_LENGTH - 1) }],
      ['codeVerifier', 'a verifier too long', { code, codeVerifier: longVerifier.slice(0, CODE_VERIFIER_MAX_LENGTH + 1) }],
      ['codeVerifier', 'no verifier', { code }],
      ['code', 'a code as a number', { code: verifier.length, codeVerifier: verifier }],
    ];
    const responses = await Promise.all(bodies.map(([, , payload]) => fastify.inject({
      method: 'POST', url: TOKEN_URL, payload, headers: from(ADDRESS),
    })));

    assert.deepEqual(
      responses.map((response, index) => [bodies[index][1], response.statusCode, response.json().code, response.headers[HEADER.SET_COOKIE]]),
      bodies.map(([, name]) => [name, 422, 'VALIDATION_ERROR', undefined]),
    );
    assert.deepEqual(
      responses.map((response) => unique(response.json().validation.map((entry) => entry.column))),
      bodies.map(([field]) => [field]),
    );
  });

  test('the POST of a callback takes the form of its provider under the media type of a form alone: code, state, error and the field of the posted name, each optional, and answers the 303 to the GET or the 302 of a failure; a provider that posts no name has no field of it', () => {
    const [named, unnamed] = [APPLE_RECORD, omit(APPLE_RECORD, ['formName'])].map((record) => readFormCallbackSchema(record));

    assert.deepEqual([named, unnamed].map(({ body }) => Object.keys(body.content)), [[MEDIA_TYPE.FORM_URLENCODED], [MEDIA_TYPE.FORM_URLENCODED]]);
    assert.deepEqual([named, unnamed].map((schema) => [readKeys(readFormBody(schema)), readFormBody(schema).required]), [
      [[...CALLBACK_FORM_KEYS, APPLE_RECORD.formName.field], undefined],
      [CALLBACK_FORM_KEYS, undefined],
    ]);
    assert.equal(readFormBody(named).properties[APPLE_RECORD.formName.field].maxLength, SCHEMA_LIMITS.formNameMaxLength);
    assert.deepEqual([named, unnamed].map(({ response }) => Object.keys(response)), [CALLBACK_RESPONSE_CODES, CALLBACK_RESPONSE_CODES]);
  });

  test('the sign-in of an app of Apple takes the bundle id of an app the config lists, the code of its sheet and the name it gave, answers the pair of a native app, and documents a taken email and a failure of Apple', () => {
    const bundleIds = [BUNDLE_ID, OTHER_BUNDLE_ID];
    const { body, response } = readAppleNativeSchema({ provider: APPLE_RECORD, bundleIds });

    assert.deepEqual([readKeys(body), body.required, body.properties.bundleId.enum], [APPLE_NATIVE_KEYS, ['bundleId', 'authorizationCode'], bundleIds]);
    assert.deepEqual(readKeys(response[200].properties.data), TOKEN_KEYS);
    assert.deepEqual([response[409].description, response[502].description], ['Conflict: CONTACT_TAKEN', 'Bad Gateway: UPSTREAM_ERROR']);
  });

  test('the sign-in of an app of Apple answers a body its schema refuses with 422 before any call to Apple: a bundle id the config does not list, the listed one in upper case, none, no code, an empty one, one that is no text, a name longer than its field; a body it takes goes on to Apple', async (t) => {
    const mock = await createAppleMockProvider(t);
    const env = { APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_ID };
    const fastify = await buildDownApp(t, { env, oauth: withAppleMock(mock, env) });
    const code = randomToken();
    const bodies = [
      ['bundleId', 'a bundle id the config does not list', { bundleId: OTHER_BUNDLE_ID, authorizationCode: code }],
      ['bundleId', 'the listed one in upper case', { bundleId: BUNDLE_ID.toUpperCase(), authorizationCode: code }],
      ['bundleId', 'no bundle id', { authorizationCode: code }],
      ['authorizationCode', 'no code', { bundleId: BUNDLE_ID }],
      ['authorizationCode', 'an empty code', { bundleId: BUNDLE_ID, authorizationCode: '' }],
      ['authorizationCode', 'a code as a number', { bundleId: BUNDLE_ID, authorizationCode: code.length }],
      ['firstName', 'a given name longer than its field', { bundleId: BUNDLE_ID, authorizationCode: code, firstName: 'x'.repeat(PERSON_NAME_RAW_MAX_LENGTH + 1) }],
    ];
    const responses = await Promise.all(bodies.map(([, , payload]) => fastify.inject({ method: 'POST', url: APPLE_NATIVE_URL, payload })));
    const taken = await fastify.inject({ method: 'POST', url: APPLE_NATIVE_URL, payload: { bundleId: BUNDLE_ID, authorizationCode: code } });

    assert.deepEqual(
      responses.map((response, index) => [bodies[index][1], response.statusCode, response.json().code, response.headers[HEADER.SET_COOKIE]]),
      bodies.map(([, name]) => [name, 422, 'VALIDATION_ERROR', undefined]),
    );
    assert.deepEqual(
      responses.map((response) => unique(response.json().validation.map((entry) => entry.column))),
      bodies.map(([field]) => [field]),
    );
    // The mock knows no such code: Apple has been asked, as that app.
    assert.deepEqual([taken.statusCode, taken.json()], [401, errorBody(taken, 'AUTHENTICATION_ERROR', 'Authentication error')]);
    assert.deepEqual(mock.requests.map(({ form }) => form.client_id), [BUNDLE_ID]);
  });

  test('the pair of a native app goes out with its fields alone: the session, the hash or the end a handler would hand out by mistake never reach the body', async (t) => {
    const fastify = await buildDownApp(t);
    const issued = issueFor(fastify);
    const pair = {
      id: issued.userId,
      scopes: SCOPES,
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      accessExpiresIn: issued.accessTtl,
      refreshExpiresIn: issued.refreshTtl,
    };

    fastify.post('/api/v1/leaks/token', { schema: postTokenRefreshSchema, security: PUBLIC }, (request, reply) => reply.ok({
      ...issued,
      ...pair,
      refreshTokenHash: issued.refreshToken,
      expiresAt: nowUtc(),
    }));

    const response = await fastify.inject({ method: 'POST', url: '/api/v1/leaks/token', payload: { refreshToken: issued.refreshToken } });

    assert.deepEqual(response.json(), successBody(response, pair));
  });

  test('of the routes of signing in through a browser only the dev sign-in names a token, the access token it hands out for the header; a provider is its id and its name, and its start and its callback answer with a redirect alone', () => {
    const schemas = [getProvidersSchema, getSignInSchema, getSignInCallbackSchema];

    assert.deepEqual(readKeys(getProvidersSchema.response[200].properties.data.items), ['id', 'name']);
    assert.deepEqual(readKeys(postLoginDevSchema.response[200].properties.data), [...STATE_KEYS, 'accessToken']);
    assert.deepEqual([postLoginDevSchema.body.required, postLoginDevSchema.body.properties.email.type], [['email'], 'string']);
    assert.deepEqual(
      [getSignInSchema, getSignInCallbackSchema].map(({ response }) => Object.keys(response)),
      [['302'], ['302']],
    );
    assert.deepEqual(schemas.flatMap(({ response }) => listNames(response)).filter((name) => SECRET_NAME_REGEXP.test(name)), []);
  });

  test('a token and a hash a handler would hand out by mistake never reach the body', async (t) => {
    const fastify = await buildDownApp(t);
    const issued = issueFor(fastify);
    const state = { id: issued.userId, scopes: SCOPES };

    fastify.get('/api/v1/leaks/me', { schema: getMeSchema, security: PUBLIC }, (request, reply) => reply.ok({ ...issued, ...state }));
    fastify.post('/api/v1/leaks/refresh', { schema: postRefreshSchema, security: PUBLIC }, (request, reply) => reply.ok({ ...issued, ...state }));
    fastify.get('/api/v1/leaks/sessions', { schema: getSessionsSchema, security: PUBLIC }, (request, reply) => reply.list({
      data: [{ ...sessionExample, ...issued, refreshTokenHash: issued.refreshToken }],
    }));

    const [me, refresh, sessions] = await Promise.all([
      fastify.inject('/api/v1/leaks/me'),
      fastify.inject({ method: 'POST', url: '/api/v1/leaks/refresh' }),
      fastify.inject('/api/v1/leaks/sessions'),
    ]);

    assert.deepEqual(me.json(), successBody(me, state));
    assert.deepEqual(refresh.json(), successBody(refresh, state));
    assert.deepEqual(sessions.json(), successBody(sessions, [sessionExample]));
  });
});

describe('routes of signing in: their quota', () => {
  test('POST /api/v1/auth/refresh counts by the person of the refresh cookie and the address: two people behind one address do not share, one person from two addresses does not either, and a request without a usable cookie counts by the address', async (t) => {
    const fastify = await buildDownApp(t, { rateLimit: createAuthLimits() });
    const anna = toRefreshCookie(issueFor(fastify).refreshToken);
    const olha = toRefreshCookie(issueFor(fastify).refreshToken);
    const count = AUTH_LIMIT.max + 1;
    const requests = [
      ...repeat(count, ['Anna behind an address', { ...anna, headers: from(ADDRESS) }]),
      ...repeat(count, ['Olha behind the same address', { ...olha, headers: from(ADDRESS) }]),
      ...repeat(count, ['Anna from another address', { ...anna, headers: from(OTHER_ADDRESS) }]),
      ['no cookie behind the address', { headers: from(ADDRESS) }],
      ['a cookie nobody can use behind the address', { ...toRefreshCookie('garbage'), headers: from(ADDRESS) }],
      ['no cookie behind the address', { headers: from(ADDRESS) }],
    ];
    const responses = await mapSeries(requests, ([, request]) => postRefresh(fastify, request));
    const limited = responses[AUTH_LIMIT.max];

    assert.deepEqual(responses.map((response, index) => [requests[index][0], response.statusCode]), [
      ['Anna behind an address', 503],
      ['Anna behind an address', 503],
      ['Anna behind an address', 429],
      ['Olha behind the same address', 503],
      ['Olha behind the same address', 503],
      ['Olha behind the same address', 429],
      ['Anna from another address', 503],
      ['Anna from another address', 503],
      ['Anna from another address', 429],
      ['no cookie behind the address', 401],
      ['a cookie nobody can use behind the address', 401],
      ['no cookie behind the address', 429],
    ]);
    assert.deepEqual(limited.json(), errorBody(limited, 'RATE_LIMIT_ERROR', 'Rate limit exceeded'));
    assert.deepEqual([limited.headers[HEADER.CACHE_CONTROL], limited.headers[HEADER.SET_COOKIE]], [NO_STORE, undefined]);
  });

  test('POST /api/v1/auth/token/refresh counts by the person of the refresh token in its body and the address, and a body without a usable one, refused by its schema too, by the address', async (t) => {
    const fastify = await buildDownApp(t, { env: NATIVE_ENV, rateLimit: createAuthLimits() });
    const anna = { payload: { refreshToken: issueFor(fastify).refreshToken } };
    const olha = { payload: { refreshToken: issueFor(fastify).refreshToken } };
    const count = AUTH_LIMIT.max + 1;
    const requests = [
      ...repeat(count, ['Anna behind an address', { ...anna, headers: from(ADDRESS) }]),
      ...repeat(count, ['Olha behind the same address', { ...olha, headers: from(ADDRESS) }]),
      ['garbage behind the address', { payload: { refreshToken: 'garbage' }, headers: from(ADDRESS) }],
      ['no token behind the address', { payload: {}, headers: from(ADDRESS) }],
      ['a token of no text behind the address', { payload: { refreshToken: 42 }, headers: from(ADDRESS) }],
      ['a refresh cookie behind the address', { ...toRefreshCookie(issueFor(fastify).refreshToken), payload: {}, headers: from(ADDRESS) }],
    ];
    const responses = await mapSeries(requests, ([, request]) => fastify.inject({ method: 'POST', url: TOKEN_REFRESH_URL, ...request }));

    assert.deepEqual(responses.map((response, index) => [requests[index][0], response.statusCode]), [
      ['Anna behind an address', 503],
      ['Anna behind an address', 503],
      ['Anna behind an address', 429],
      ['Olha behind the same address', 503],
      ['Olha behind the same address', 503],
      ['Olha behind the same address', 429],
      ['garbage behind the address', 401],
      ['no token behind the address', 422],
      ['a token of no text behind the address', 429],
      ['a refresh cookie behind the address', 429],
    ]);
    assert.deepEqual(responses.map((response) => response.headers[HEADER.SET_COOKIE]), responses.map(() => undefined));
  });

  test('the quota of the refresh is its own: it is not the global quota of the client, and the refresh takes none of that', async (t) => {
    const fastify = await buildDownApp(t, { rateLimit: createAuthLimits({ guest: { max: 1, window: '1m' } }) });
    const requests = [
      ['refresh', { method: 'POST', url: REFRESH_URL }],
      ['providers', { url: PROVIDERS_URL }],
      ['providers', { url: PROVIDERS_URL }],
      ['refresh', { method: 'POST', url: REFRESH_URL }],
      ['refresh', { method: 'POST', url: REFRESH_URL }],
    ];
    const responses = await mapSeries(requests, ([, request]) => fastify.inject({ ...request, headers: from(ADDRESS) }));

    assert.deepEqual(responses.map((response, index) => [requests[index][0], response.statusCode]), [
      ['refresh', 401],
      ['providers', 200],
      ['providers', 429],
      ['refresh', 401],
      ['refresh', 429],
    ]);
  });

  test('a provider start counts by the address, 10 a minute by default, and answers its 429 with the redirect of every failure of the route, to the sign-in page with authError=RATE_LIMIT_ERROR; another address and the callback count apart', async (t) => {
    const fastify = await buildDownApp(t, { env: GOOGLE_DEV_ENV });
    const { auth } = fastify.config.rateLimit.routes;
    const { authorizationUrl } = fastify.config.oauth.providers.find(({ id }) => id === 'google');
    const starts = await mapSeries(repeat(auth.max + 1, from(ADDRESS)), (headers) => fastify.inject({ url: GOOGLE_START_URL, headers }));
    const elsewhere = await fastify.inject({ url: GOOGLE_START_URL, headers: from(OTHER_ADDRESS) });
    const callback = await fastify.inject({ url: `${GOOGLE_START_URL}/callback`, headers: from(ADDRESS) });

    assert.deepEqual(auth, { max: 10, window: '1m' });
    assert.deepEqual(
      [...starts.slice(0, -1), elsewhere].map((response) => [response.statusCode, response.headers[HEADER.LOCATION].startsWith(`${authorizationUrl}?`)]),
      repeat(auth.max + 1, [302, true]),
    );
    assert.deepEqual(describeRedirect(starts.at(-1)), redirectTo(`${SIGN_IN_PAGE_URL}?authError=RATE_LIMIT_ERROR`));
    assert.deepEqual(describeRedirect(callback), redirectTo(`${SIGN_IN_PAGE_URL}?authError=AUTHENTICATION_ERROR`));
  });

  test('the dev sign-in counts with rateLimit.routes.auth by the address its dev proxy names, apart from the refresh', async (t) => {
    const fastify = await buildDownApp(t, { env: GOOGLE_DEV_ENV, rateLimit: createAuthLimits() });
    const signIns = await mapSeries(repeat(AUTH_LIMIT.max + 1, from(DEV_PROXY_ADDRESS)), (headers) => fastify.inject({
      method: 'POST',
      url: LOGIN_DEV_URL,
      payload: { email: 'anna@example.com' },
      headers,
    }));
    const refresh = await postRefresh(fastify, { headers: from(DEV_PROXY_ADDRESS) });

    assert.deepEqual(signIns.map((response) => isLimited(response)), [false, false, true]);
    assert.equal(refresh.statusCode, 401);
  });
});
