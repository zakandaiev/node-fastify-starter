import { SCHEMA_LIMITS } from '#config/schema.js';
import { CLIENT_ADDRESS_HEADERS } from '#core/auth/client.js';
import { COOKIE } from '#enums/cookie.js';
import { HEADER } from '#enums/header.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { getProvidersSchema } from '#root/src/routes/v1/auth/controller.js';
import { buildTestApp, errorBody, successBody } from '#root/tests/helper/app.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { DEV_ENV } from '#root/tests/helper/guard.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import {
  APPLE_SERVICES_ID,
  APPLE_SIGNING,
  createAppleMockProvider,
  createMockProvider,
  signInThroughProvider,
  withProvider,
} from '#root/tests/helper/oauth.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import { buildDownApp } from '#root/tests/helper/session.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { compact } from '#utils/object.js';
import { randomToken } from '#utils/random.js';
import { REDIRECT_PATH_MAX_LENGTH } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const PROVIDERS_URL = '/api/v1/auth/providers';
const REFRESH_URL = '/api/v1/auth/refresh';
const LOGIN_DEV_URL = '/api/v1/auth/login-dev';
const TOKEN_URL = '/api/v1/auth/token';
const START_URL = '/api/v1/auth/mock';
const CALLBACK_URL = `${START_URL}/callback`;
const GOOGLE_CALLBACK_URL = '/api/v1/auth/google/callback';
const APPLE_START_URL = '/api/v1/auth/apple';
const APPLE_CALLBACK_URL = `${APPLE_START_URL}/callback`;
const APPLE_NATIVE_URL = `${APPLE_START_URL}/native`;

const APP_URL = 'https://app.test';
const HTTP_APP_URL = 'http://app.test';
const FAILURE_LOCATION = `${APP_URL}/auth/login?authError=AUTHENTICATION_ERROR`;
const SITE_URL = 'https://www.app.test';

const BUNDLE_ID = 'com.example.app';

const HTTP_ENV = Object.freeze({ APP_PROTOCOL: 'http' });
const GOOGLE_ENV = Object.freeze({ APP_OAUTH_GOOGLE_CLIENT_ID: 'google-client-id', APP_OAUTH_GOOGLE_CLIENT_SECRET: 'google-client-secret' });
const NATIVE_ENV = Object.freeze({ APP_NATIVE_REDIRECT_URIS: 'com.example.app:/oauth' });

const APPLE_KEY_ENV = Object.freeze({
  APP_OAUTH_APPLE_TEAM_ID: APPLE_SIGNING.teamId,
  APP_OAUTH_APPLE_KEY_ID: APPLE_SIGNING.keyId,
  APP_OAUTH_APPLE_PRIVATE_KEY: APPLE_SIGNING.privateKey,
});
const APPLE_ENV = Object.freeze({ ...APPLE_KEY_ENV, APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID });
const APPLE_APPS_ENV = Object.freeze({ ...APPLE_KEY_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_ID });

const NO_STORE = 'no-store';
const STATE_TTL_SECONDS = 600;
const TOKEN_LENGTH = 43;
const EMAIL = 'anna@example.com';
const LOOPBACK = '127.0.0.1';
const FOREIGN_IP = '203.0.113.7';
const FOREIGN_ORIGIN = 'https://evil.test';
const PLAIN_TEXT = 'text/plain';

// What Apple posts for a sign-in the user cancelled.
const CANCELLED = 'user_cancelled_authorize';
const NAME = Object.freeze({ firstName: 'Anna', lastName: 'Kovalenko' });

const SIGN_IN_MESSAGE = 'Sign-in is set up';
const NOBODY_MESSAGE = 'Nobody can sign in: no provider has its credentials (APP_OAUTH_<ID>_CLIENT_ID with APP_OAUTH_<ID>_CLIENT_SECRET, or with the key that signs the secret of Apple), the Mini App has no bot (APP_TELEGRAM_BOT_TOKEN, APP_TELEGRAM_BOT_USERNAME) or is off in config.oauth.miniApp, no Apple app is listed (APP_OAUTH_APPLE_BUNDLE_IDS), and the dev sign-in is there in dev mode alone';

const PROXY_HEADERS = Object.freeze(CLIENT_ADDRESS_HEADERS.filter((name) => name !== HEADER.X_FORWARDED_FOR));

const FLOW_ATTRIBUTES = Object.freeze({
  path: CALLBACK_URL,
  httpOnly: true,
  sameSite: 'Lax',
  secure: true,
});
const SET = Object.freeze({ ...FLOW_ATTRIBUTES, maxAge: STATE_TTL_SECONDS });
const CLEARED = Object.freeze({
  ...FLOW_ATTRIBUTES,
  value: '',
  maxAge: 0,
  expires: new Date(0),
});
const APPLE_SET = Object.freeze({ ...SET, path: APPLE_CALLBACK_URL });
const APPLE_CLEARED = Object.freeze({ ...CLEARED, path: APPLE_CALLBACK_URL });

async function buildApp(t, { mock = null, env = {}, ...sections } = {}) {
  const { providers } = createTestConfig({ env }).oauth;

  return buildDownApp(t, {
    ...sections,
    env,
    oauth: {
      providers: mock === null
        ? providers
        : withProvider(providers, mock.record),
    },
  });
}

function readCookies(response) {
  return response.cookies.map((cookie) => ({ ...cookie }));
}

function findCookie(response, name) {
  return readCookies(response).find((cookie) => cookie.name === name);
}

function describeRedirect(response) {
  return {
    statusCode: response.statusCode,
    location: response.headers[HEADER.LOCATION],
    cacheControl: response.headers[HEADER.CACHE_CONTROL],
    challenge: response.headers[HEADER.WWW_AUTHENTICATE],
    body: response.payload,
  };
}

function redirectTo(location, statusCode = 302) {
  return {
    statusCode,
    location,
    cacheControl: NO_STORE,
    challenge: undefined,
    body: '',
  };
}

function clearedFlowCookies() {
  return [{ name: COOKIE.OAUTH_STATE, ...CLEARED }, { name: COOKIE.OAUTH_REDIRECT, ...CLEARED }];
}

function clearedAppleCookies(names) {
  return names.map((name) => ({ name, ...APPLE_CLEARED }));
}

function toForm(params) {
  return new URLSearchParams(params).toString();
}

function readProviderOrigin(mock) {
  return new URL(mock.record.authorizationUrl).origin;
}

function postCallback(fastify, mock, {
  payload,
  contentType = MEDIA_TYPE.FORM_URLENCODED,
  origin = readProviderOrigin(mock),
} = {}) {
  return fastify.inject({
    method: 'POST',
    url: APPLE_CALLBACK_URL,
    headers: compact({ [HEADER.CONTENT_TYPE]: contentType, origin }),
    payload,
  });
}

function toNameCookie(state, name) {
  return { name: COOKIE.OAUTH_USER, value: `${state}.${encodeBase64Url(JSON.stringify(name))}`, ...APPLE_SET };
}

function readStateCookie(response) {
  const [state, verifier, mode] = findCookie(response, COOKIE.OAUTH_STATE).value.split('.');

  return { state, verifier, mode };
}

function describeSignIn(fields) {
  return [[LOG_LEVEL.INFO, {
    providers: [],
    isMiniAppOn: false,
    isNativeOn: false,
    isAppleNativeOn: false,
    isDevSignInOn: false,
    ...fields,
  }]];
}

function postLoginDev(fastify, request = {}) {
  return fastify.inject({
    method: 'POST',
    url: LOGIN_DEV_URL,
    payload: { email: EMAIL },
    ...request,
  });
}

describe('GET /api/v1/auth/providers', () => {
  test('lists the providers that have both credentials, in the order of the config, by id and name alone: the mock is one record of the config', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock, env: GOOGLE_ENV });
    const response = await fastify.inject(PROVIDERS_URL);
    const secrets = [...Object.values(GOOGLE_ENV), mock.record.clientId, mock.record.clientSecret];

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), successBody(response, [{ id: 'google', name: 'Google' }, { id: 'mock', name: 'Mock' }]));
    assert.deepEqual(secrets.filter((secret) => response.payload.includes(secret)), []);
  });

  test('is an empty list while no provider has its credentials, and is public: a token nobody can use is no reason to refuse it', async (t) => {
    const fastify = await buildApp(t);
    const responses = await Promise.all([
      fastify.inject(PROVIDERS_URL),
      fastify.inject({ url: PROVIDERS_URL, headers: { [HEADER.AUTHORIZATION]: 'Bearer garbage' } }),
    ]);

    assert.deepEqual(responses.map((response) => [response.statusCode, response.json()]), responses.map((response) => [200, successBody(response, [])]));
  });

  test('lists Apple once env gives its client id beside the key that signs its secret, and not for the key alone, which serves its apps: neither the client id nor the key reaches the body', async (t) => {
    const [keyAlone, signedIn] = await Promise.all([APPLE_KEY_ENV, { ...GOOGLE_ENV, ...APPLE_ENV }].map(async (env) => {
      const fastify = await buildApp(t, { env });

      return fastify.inject(PROVIDERS_URL);
    }));
    const secrets = [APPLE_SERVICES_ID, ...Object.values(APPLE_SIGNING)];

    assert.deepEqual(keyAlone.json(), successBody(keyAlone, []));
    assert.deepEqual(signedIn.json(), successBody(signedIn, [{ id: 'google', name: 'Google' }, { id: 'apple', name: 'Apple' }]));
    assert.deepEqual(secrets.filter((secret) => signedIn.payload.includes(secret)), []);
  });

  test('lets out the id and the name alone of a record a handler would hand out whole', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });

    fastify.get('/api/v1/leaks/providers', { schema: getProvidersSchema, security: { auth: false } }, (request, reply) => reply.list({ data: [mock.record] }));

    const response = await fastify.inject('/api/v1/leaks/providers');

    assert.deepEqual(response.json(), successBody(response, [{ id: 'mock', name: 'Mock' }]));
  });
});

describe('routes of a provider', () => {
  test('a provider without its credentials has none: its start and its callback are the 404 of an unknown path; and those of a provider with them have no HEAD twin', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const disabled = await Promise.all([
      '/api/v1/auth/google',
      '/api/v1/auth/google/callback?code=a-code&state=a-state',
      '/api/v1/auth/telegram',
      '/api/v1/auth/telegram/callback',
    ].map((url) => fastify.inject(url)));
    const heads = await Promise.all([START_URL, CALLBACK_URL].map((url) => fastify.inject({ method: 'HEAD', url })));
    const responses = [...disabled, ...heads];

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json(), response.headers[HEADER.SET_COOKIE]]),
      responses.map((response) => [404, errorBody(response, 'NOT_FOUND_ERROR', 'Not found'), undefined]),
    );
    assert.deepEqual(mock.requests, []);
  });

  test('a provider that posts its answer, Apple, gets a POST of its callback beside the GET; one that answers in the query, Google, gets none: a form posted there is the 404 of an unknown path', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock, env: GOOGLE_ENV });
    const response = await fastify.inject({
      method: 'POST',
      url: GOOGLE_CALLBACK_URL,
      headers: { [HEADER.CONTENT_TYPE]: MEDIA_TYPE.FORM_URLENCODED },
      payload: toForm({ code: randomToken(), state: randomToken() }),
    });

    assert.deepEqual(
      [APPLE_CALLBACK_URL, GOOGLE_CALLBACK_URL].map((url) => ['GET', 'POST'].map((method) => fastify.hasRoute({ method, url }))),
      [[true, true], [true, false]],
    );
    assert.deepEqual([response.statusCode, response.json()], [404, errorBody(response, 'NOT_FOUND_ERROR', 'Not found')]);
  });

  test('an app whose record of a provider is wrong does not start: this one would take the place of a route of auth', async () => {
    const { providers } = createTestConfig().oauth;
    const env = { ...REDIS_DOWN_ENV, ...(await createDownEnv()) };

    await assert.rejects(
      buildTestApp({ env, oauth: { providers: [...providers, { ...providers[0], id: 'providers' }] } }),
      (error) => error instanceof TypeError && /not the name of an auth route/.test(error.message),
    );
  });
});

describe('GET /api/v1/auth/<id>: the start of a sign-in', () => {
  test('sends the browser to the provider with the parameters of the flow, and sets the two flow cookies on the path of the callback: httpOnly, Lax, Secure over https, for ten minutes', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const response = await fastify.inject(`${START_URL}?redirect=/profile`);
    const location = new URL(response.headers[HEADER.LOCATION]);
    const { state, verifier, mode } = readStateCookie(response);

    assert.deepEqual(describeRedirect(response), redirectTo(location.href));
    assert.equal(`${location.origin}${location.pathname}`, mock.record.authorizationUrl);
    assert.deepEqual(Object.fromEntries(location.searchParams), {
      response_type: 'code',
      client_id: mock.record.clientId,
      redirect_uri: `${APP_URL}${CALLBACK_URL}`,
      scope: 'openid email profile',
      state,
      code_challenge: sha256(verifier, 'base64url'),
      code_challenge_method: 'S256',
    });
    assert.deepEqual([state.length, verifier.length, mode], [TOKEN_LENGTH, TOKEN_LENGTH, 'login']);
    assert.deepEqual(readCookies(response), [
      { name: COOKIE.OAUTH_STATE, value: `${state}.${verifier}.login`, ...SET },
      { name: COOKIE.OAUTH_REDIRECT, value: encodeBase64Url('/profile'), ...SET },
    ]);
    assert.doesNotThrow(() => mock.authorize(location.href));
    assert.deepEqual(mock.requests, []);
  });

  test('over http sets the flow cookies without Secure and names a callback of http', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock, env: HTTP_ENV });
    const response = await fastify.inject(START_URL);
    const location = new URL(response.headers[HEADER.LOCATION]);

    assert.equal(location.searchParams.get('redirect_uri'), `${HTTP_APP_URL}${CALLBACK_URL}`);
    assert.deepEqual(readCookies(response).map(({ name, secure }) => [name, secure]), [[COOKIE.OAUTH_STATE, undefined], [COOKIE.OAUTH_REDIRECT, undefined]]);
  });

  test('starts each sign-in with a state and a verifier of its own', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const [first, second] = await Promise.all([fastify.inject(START_URL), fastify.inject(START_URL)]);

    assert.notDeepEqual(readStateCookie(first), readStateCookie(second));
  });

  test('takes no target off the site or inside the pages of signing in: it clears the redirect cookie, so that one of an earlier attempt does not outlive it', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const targets = ['/.//evil.com', '/auth/logout', '/auth', '//evil.com', 'https://evil.com/profile'];
    const responses = await Promise.all(targets.map((target) => fastify.inject({ url: START_URL, query: { redirect: target } })));

    assert.deepEqual(
      responses.map((response, index) => [targets[index], response.statusCode, findCookie(response, COOKIE.OAUTH_REDIRECT)]),
      responses.map((response, index) => [targets[index], 302, { name: COOKIE.OAUTH_REDIRECT, ...CLEARED }]),
    );
    assert.deepEqual(responses.map((response) => readStateCookie(response).mode), targets.map(() => 'login'));
  });

  test('a link asked for without a usable access token fails to the page it was asked from, with no flow cookie and no call of the provider', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const responses = await Promise.all([
      fastify.inject(`${START_URL}?link=true&redirect=/settings`),
      fastify.inject({ url: `${START_URL}?link=true&redirect=/settings`, headers: { [HEADER.AUTHORIZATION]: 'Bearer garbage' } }),
      fastify.inject({ url: `${START_URL}?link=true&redirect=/settings`, cookies: { [COOKIE.ACCESS_TOKEN]: 'garbage' } }),
      fastify.inject(`${START_URL}?link=true&redirect=/auth/login`),
    ]);

    assert.deepEqual(responses.map((response) => describeRedirect(response)), [
      redirectTo(`${APP_URL}/settings?authError=AUTHENTICATION_ERROR`),
      redirectTo(`${APP_URL}/settings?authError=AUTHENTICATION_ERROR`),
      redirectTo(`${APP_URL}/settings?authError=AUTHENTICATION_ERROR`),
      redirectTo(`${APP_URL}/?authError=AUTHENTICATION_ERROR`),
    ]);
    assert.deepEqual(responses.map((response) => response.headers[HEADER.SET_COOKIE]), responses.map(() => undefined));
    assert.deepEqual(mock.requests, []);
  });

  test('beside the frontend of APP_SITE_HOST names a callback on the host of the API, and sets the flow cookies for that host alone: the provider sends the browser back there', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock, env: SITE_TEST_ENV });
    const response = await fastify.inject(`${START_URL}?redirect=/profile`);
    const { state, verifier } = readStateCookie(response);

    assert.equal(new URL(response.headers[HEADER.LOCATION]).searchParams.get('redirect_uri'), `${APP_URL}${CALLBACK_URL}`);
    assert.deepEqual(readCookies(response), [
      { name: COOKIE.OAUTH_STATE, value: `${state}.${verifier}.login`, ...SET },
      { name: COOKIE.OAUTH_REDIRECT, value: encodeBase64Url('/profile'), ...SET },
    ]);
  });

  test('beside the frontend of APP_SITE_HOST fails a link asked for without a usable access token, and a query its schema refuses, to the pages of that frontend', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock, env: SITE_TEST_ENV });
    const responses = await Promise.all([
      fastify.inject(`${START_URL}?link=true&redirect=/settings`),
      fastify.inject({ url: START_URL, query: { link: 'perhaps' } }),
    ]);

    assert.deepEqual(responses.map((response) => describeRedirect(response)), [
      redirectTo(`${SITE_URL}/settings?authError=AUTHENTICATION_ERROR`),
      redirectTo(`${SITE_URL}/auth/login?authError=VALIDATION_ERROR`),
    ]);
    assert.deepEqual(mock.requests, []);
  });

  test('answers a query its schema refuses with a redirect too, never with JSON', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const responses = await Promise.all([
      fastify.inject({ url: START_URL, query: { redirect: `/${'x'.repeat(REDIRECT_PATH_MAX_LENGTH)}` } }),
      fastify.inject({ url: START_URL, query: { link: 'perhaps' } }),
    ]);

    assert.deepEqual(responses.map((response) => describeRedirect(response)), responses.map(() => redirectTo(`${APP_URL}/auth/login?authError=VALIDATION_ERROR`)));
  });
});

describe('GET /api/v1/auth/<id>/callback: what it refuses before the token endpoint', () => {
  test('a state that is not the one of its cookie, none, an error of the provider and no code end on the sign-in page with AUTHENTICATION_ERROR, and clear both flow cookies', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const walks = await Promise.all([
      signInThroughProvider(fastify, mock, { redirect: '/profile', callbackQuery: { state: 'forged-state' } }),
      signInThroughProvider(fastify, mock, { callbackQuery: { state: null } }),
      signInThroughProvider(fastify, mock, { error: 'access_denied' }),
      signInThroughProvider(fastify, mock, { callbackQuery: { code: null } }),
    ]);

    assert.deepEqual(walks.map(({ callback }) => describeRedirect(callback)), walks.map(() => redirectTo(FAILURE_LOCATION)));
    assert.deepEqual(walks.map(({ callback }) => readCookies(callback)), walks.map(() => clearedFlowCookies()));
    assert.deepEqual(mock.requests, []);
  });

  test('a callback without the cookies of a flow, or with the cookies of another, signs nobody in: the callback URL of an attacker opened in the browser of a victim', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const [attacker, victim] = await Promise.all([fastify.inject(START_URL), fastify.inject(START_URL)]);
    const callback = new URL(mock.authorize(attacker.headers[HEADER.LOCATION]).location);
    const url = `${callback.pathname}${callback.search}`;
    const responses = await Promise.all([
      fastify.inject(url),
      fastify.inject({ url, cookies: { [COOKIE.OAUTH_STATE]: findCookie(victim, COOKIE.OAUTH_STATE).value } }),
      fastify.inject({ url, cookies: { [COOKIE.OAUTH_STATE]: 'garbage' } }),
    ]);

    assert.deepEqual(responses.map((response) => describeRedirect(response)), responses.map(() => redirectTo(FAILURE_LOCATION)));
    assert.deepEqual(responses.map((response) => readCookies(response)), responses.map(() => clearedFlowCookies()));
    assert.deepEqual(mock.requests, []);
  });
});

describe('POST /api/v1/auth/<id>/callback: the answer a provider posts', () => {
  test('sends the browser on to the GET of the callback with 303 and no-store, with the code and the state of the form alone, or its error beside the state: a field the form does not declare is dropped, and nothing is asked of the provider', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const [code, state] = [randomToken(), randomToken()];
    const responses = await Promise.all([
      postCallback(fastify, mock, { payload: toForm({ code, state, id_token: randomToken() }) }),
      postCallback(fastify, mock, { payload: toForm({ error: CANCELLED, state }) }),
    ]);

    assert.deepEqual(responses.map((response) => describeRedirect(response)), [
      redirectTo(`${APP_URL}${APPLE_CALLBACK_URL}?code=${code}&state=${state}`, 303),
      redirectTo(`${APP_URL}${APPLE_CALLBACK_URL}?state=${state}&error=${CANCELLED}`, 303),
    ]);
    assert.deepEqual(responses.map((response) => response.headers[HEADER.SET_COOKIE]), [undefined, undefined]);
    assert.deepEqual(mock.requests, []);
  });

  test('beside the frontend of APP_SITE_HOST sends the browser on to the GET on the host of the API, where the flow cookies ride, with 303 for a form it takes and 302 for one from another origin; that GET ends a cancelled sign-in on the sign-in page of the frontend', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock, env: SITE_TEST_ENV });
    const [walk, foreign] = await Promise.all([
      signInThroughProvider(fastify, mock, { error: CANCELLED }),
      postCallback(fastify, mock, { payload: toForm({ code: randomToken(), state: randomToken() }), origin: FOREIGN_ORIGIN }),
    ]);
    const { state } = readStateCookie(walk.start);

    assert.equal(walk.authorization.location, `${APP_URL}${APPLE_CALLBACK_URL}`);
    assert.deepEqual(describeRedirect(walk.post), redirectTo(`${APP_URL}${APPLE_CALLBACK_URL}?state=${state}&error=${CANCELLED}`, 303));
    assert.deepEqual(describeRedirect(foreign), redirectTo(`${APP_URL}${APPLE_CALLBACK_URL}?error=ORIGIN_ERROR`));
    assert.deepEqual(describeRedirect(walk.callback), redirectTo(`${SITE_URL}/auth/login?authError=AUTHENTICATION_ERROR`));
    assert.deepEqual(readCookies(walk.callback), clearedAppleCookies([COOKIE.OAUTH_STATE, COOKIE.OAUTH_REDIRECT]));
    assert.deepEqual(mock.requests, []);
  });

  test('keeps the name of a posted user, without its other fields, in a cookie bound to the state of the form: httpOnly, Lax, Secure, on the path of the callback, for the life of the state', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const state = randomToken();
    const response = await postCallback(fastify, mock, { payload: toForm({ code: randomToken(), state, user: JSON.stringify({ name: NAME, email: EMAIL }) }) });

    assert.equal(response.statusCode, 303);
    assert.deepEqual(readCookies(response), [toNameCookie(state, NAME)]);
  });

  test('sets no cookie for a form without a user, with a user that is no JSON object, or without a state in base64url to bind the name to', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const [code, state] = [randomToken(), randomToken()];
    const user = JSON.stringify({ name: NAME });
    const forms = [
      ['no user', { code, state }],
      ['a user that is no JSON', { code, state, user: NAME.firstName }],
      ['a user that is a JSON list', { code, state, user: JSON.stringify([{ name: NAME }]) }],
      ['no state', { code, user }],
      ['a state no encoder writes', { code, state: 'a state', user }],
    ];
    const responses = await Promise.all(forms.map(([, form]) => postCallback(fastify, mock, { payload: toForm(form) })));

    assert.deepEqual(
      responses.map((response, index) => [forms[index][0], response.statusCode, response.headers[HEADER.SET_COOKIE]]),
      forms.map(([name]) => [name, 303, undefined]),
    );
  });

  test('the GET it sends the browser on to clears the cookie of the name with those of the flow whatever comes next, a cancel at the provider and the state of another flow among it; a flow that posted no name clears those of the flow alone', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const flowNames = [COOKIE.OAUTH_STATE, COOKIE.OAUTH_REDIRECT];
    const walks = await Promise.all([
      signInThroughProvider(fastify, mock, { error: CANCELLED, callbackForm: { user: JSON.stringify({ name: NAME }) } }),
      signInThroughProvider(fastify, mock, { user: { name: NAME }, callbackForm: { state: randomToken() } }),
      signInThroughProvider(fastify, mock, { error: CANCELLED }),
    ]);

    assert.deepEqual(walks.map(({ post }) => findCookie(post, COOKIE.OAUTH_USER)?.name), [COOKIE.OAUTH_USER, COOKIE.OAUTH_USER, undefined]);
    assert.deepEqual(walks.map(({ callback }) => describeRedirect(callback)), walks.map(() => redirectTo(FAILURE_LOCATION)));
    assert.deepEqual(walks.map(({ callback }) => readCookies(callback)), [
      clearedAppleCookies([...flowNames, COOKIE.OAUTH_USER]),
      clearedAppleCookies([...flowNames, COOKIE.OAUTH_USER]),
      clearedAppleCookies(flowNames),
    ]);
    assert.deepEqual(mock.requests, []);
  });

  test('a POST from another origin goes on to the GET as ORIGIN_ERROR with 302 and keeps no name, while one from the origin of the authorization page of the provider passes; that origin opens no other route', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const payload = toForm({ code: randomToken(), state: randomToken(), user: JSON.stringify({ name: NAME }) });
    const [foreign, provider] = await Promise.all([FOREIGN_ORIGIN, readProviderOrigin(mock)].map((origin) => postCallback(fastify, mock, { payload, origin })));
    const elsewhere = await fastify.inject({ method: 'POST', url: REFRESH_URL, headers: { origin: readProviderOrigin(mock) } });

    assert.deepEqual(describeRedirect(foreign), redirectTo(`${APP_URL}${APPLE_CALLBACK_URL}?error=ORIGIN_ERROR`));
    assert.equal(foreign.headers[HEADER.SET_COOKIE], undefined);
    assert.deepEqual([provider.statusCode, readCookies(provider).map(({ name }) => name)], [303, [COOKIE.OAUTH_USER]]);
    assert.deepEqual([elsewhere.statusCode, elsewhere.json()], [403, errorBody(elsewhere, 'ORIGIN_ERROR', 'Origin is not allowed')]);
  });

  test('takes a form alone and never answers with JSON: a body of JSON, of plain text or none goes on to the GET as UNSUPPORTED_MEDIA_TYPE_ERROR, and a form its schema refuses as VALIDATION_ERROR, with 302 and no cookie', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock });
    const form = { code: randomToken(), state: randomToken(), user: JSON.stringify({ name: NAME }) };
    const requests = [
      ['JSON', { contentType: MEDIA_TYPE.JSON, payload: JSON.stringify(form) }, 'UNSUPPORTED_MEDIA_TYPE_ERROR'],
      ['plain text', { contentType: PLAIN_TEXT, payload: toForm(form) }, 'UNSUPPORTED_MEDIA_TYPE_ERROR'],
      ['no body', { contentType: null }, 'UNSUPPORTED_MEDIA_TYPE_ERROR'],
      ['a code longer than its field', { payload: toForm({ ...form, code: 'x'.repeat(SCHEMA_LIMITS.authorizationCodeMaxLength + 1) }) }, 'VALIDATION_ERROR'],
      ['a user longer than its field', { payload: toForm({ ...form, user: 'x'.repeat(SCHEMA_LIMITS.formNameMaxLength + 1) }) }, 'VALIDATION_ERROR'],
      ['two codes', { payload: `${toForm(form)}&${toForm({ code: randomToken() })}` }, 'VALIDATION_ERROR'],
    ];
    const responses = await Promise.all(requests.map(([, request]) => postCallback(fastify, mock, request)));

    assert.deepEqual(
      responses.map((response, index) => [requests[index][0], describeRedirect(response), response.headers[HEADER.SET_COOKIE]]),
      requests.map(([name, , code]) => [name, redirectTo(`${APP_URL}${APPLE_CALLBACK_URL}?error=${code}`), undefined]),
    );
    assert.deepEqual(mock.requests, []);
  });
});

describe('POST /api/v1/auth/login-dev without a database', () => {
  test('is not there outside dev mode: a request of this machine gets the 404 of an unknown path', async (t) => {
    const fastify = await buildApp(t);
    const response = await postLoginDev(fastify);

    assert.equal(fastify.hasRoute({ method: 'POST', url: LOGIN_DEV_URL }), false);
    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json(), errorBody(response, 'NOT_FOUND_ERROR', 'Not found'));
  });

  test('answers a client that is not on this machine with the 404 of an unknown path, before it reads the body: {}, a text body, one above the limit and a valid one alike', async (t) => {
    const fastify = await buildApp(t, { env: DEV_ENV });
    const bodies = [
      ['{}', { payload: {} }],
      ['a text body', { headers: { [HEADER.CONTENT_TYPE]: 'text/plain' }, payload: EMAIL }],
      ['a body above the limit', { payload: { email: EMAIL, padding: 'x'.repeat(fastify.config.app.bodyLimit) } }],
      ['a valid body', { payload: { email: EMAIL } }],
    ];
    const sources = [
      ['a socket of another address', { remoteAddress: FOREIGN_IP }],
      ['a foreign hop in X-Forwarded-For', { headers: { [HEADER.X_FORWARDED_FOR]: `${FOREIGN_IP}, ${LOOPBACK}` } }],
      ...PROXY_HEADERS.map((name) => [`the header ${name}`, { headers: { [name]: LOOPBACK } }]),
      ['a Host of another machine', { headers: { [HEADER.HOST]: 'evil.example.com' } }],
    ];
    const cases = sources.flatMap(([source, from]) => bodies.map(([body, sent]) => [`${source}, ${body}`, {
      ...from,
      ...sent,
      headers: { ...from.headers, ...sent.headers },
    }]));
    const responses = await Promise.all(cases.map(([, request]) => postLoginDev(fastify, request)));

    assert.deepEqual(
      responses.map((response, index) => [cases[index][0], response.statusCode, response.json(), response.headers[HEADER.SET_COOKIE]]),
      responses.map((response, index) => [cases[index][0], 404, errorBody(response, 'NOT_FOUND_ERROR', `Route POST ${LOGIN_DEV_URL} not found`), undefined]),
    );
  });

  test('lets a request of this machine through to its body and its handler, one through a local proxy that names a loopback client too', async (t) => {
    const fastify = await buildApp(t, { env: DEV_ENV });
    const [empty, tooLarge, proxied, direct] = await Promise.all([
      postLoginDev(fastify, { payload: {} }),
      postLoginDev(fastify, { payload: { email: EMAIL, padding: 'x'.repeat(fastify.config.app.bodyLimit) } }),
      postLoginDev(fastify, { headers: { [HEADER.X_FORWARDED_FOR]: `${LOOPBACK}, ::1` } }),
      postLoginDev(fastify),
    ]);

    assert.deepEqual([empty.statusCode, empty.json().code], [422, 'VALIDATION_ERROR']);
    assert.deepEqual(empty.json().validation.map(({ column, operator }) => [column, operator]), [['email', 'required']]);
    assert.deepEqual([tooLarge.statusCode, tooLarge.json().code], [413, 'PAYLOAD_TOO_LARGE_ERROR']);
    assert.deepEqual([proxied, direct].map((response) => [response.statusCode, response.json().code]), [[500, 'SERVER_ERROR'], [500, 'SERVER_ERROR']]);
  });
});

describe('routes of signing in at the start and in the docs', () => {
  test('say in one info line which providers sign in and whether the Mini App, the sign-in of a native app, that of the apps of Apple and the dev sign-in are on, and warn in prod when nobody can sign in, a native app or the key of Apple without a provider among them, but not while the apps of Apple can', async (t) => {
    const mock = await createMockProvider(t);
    const runs = [
      ['prod, no provider', {}],
      ['dev, no provider', { env: DEV_ENV }],
      ['prod, google and the mock', { mock, env: GOOGLE_ENV }],
      ['prod, the bot of the Mini App alone', { env: TELEGRAM_BOT_ENV }],
      ['prod, google and a native app', { env: { ...GOOGLE_ENV, ...NATIVE_ENV } }],
      ['prod, a native app alone', { env: NATIVE_ENV }],
      ['prod, the apps of Apple alone', { env: APPLE_APPS_ENV }],
      ['prod, the key of Apple without a client id or an app', { env: APPLE_KEY_ENV }],
    ];
    const sinks = await Promise.all(runs.map(async ([, options]) => {
      const sink = createLogSink();

      await buildApp(t, { ...options, logger: { level: 'info', stream: sink.stream } });

      return sink;
    }));

    assert.deepEqual(sinks.map((sink) => findLogLines(sink, SIGN_IN_MESSAGE).map((line) => [line.level, line.signIn])), [
      describeSignIn({}),
      describeSignIn({ isDevSignInOn: true }),
      describeSignIn({ providers: ['google', 'mock'] }),
      describeSignIn({ isMiniAppOn: true }),
      describeSignIn({ providers: ['google'], isNativeOn: true }),
      describeSignIn({ isNativeOn: true }),
      describeSignIn({ isAppleNativeOn: true }),
      describeSignIn({}),
    ]);
    assert.deepEqual(sinks.map((sink) => findLogLines(sink, NOBODY_MESSAGE).map((line) => line.level)), [[LOG_LEVEL.WARN], [], [], [], [], [LOG_LEVEL.WARN], [], [LOG_LEVEL.WARN]]);
  });

  test('are in the docs of dev mode: the start and the callback of a provider with credentials by their query and one redirect, without HEAD, and the dev sign-in by its body', async (t) => {
    const mock = await createMockProvider(t);
    const fastify = await buildApp(t, { mock, env: DEV_ENV });
    const response = await fastify.inject('/docs/json');
    const { paths } = response.json();
    const [start, callback] = [paths[START_URL], paths[CALLBACK_URL]];

    assert.equal(response.statusCode, 200);
    assert.deepEqual(Object.keys(paths).filter((path) => path.startsWith('/api/v1/auth/')), [
      '/api/v1/auth/me',
      PROVIDERS_URL,
      '/api/v1/auth/refresh',
      '/api/v1/auth/logout',
      START_URL,
      CALLBACK_URL,
      LOGIN_DEV_URL,
    ]);
    assert.deepEqual([start, callback].map((path) => Object.keys(path)), [['get'], ['get']]);
    assert.deepEqual([start.get, callback.get].map(({ responses }) => Object.keys(responses)), [['302'], ['302']]);
    assert.deepEqual([start.get, callback.get].map(({ parameters }) => parameters.map(({ name, in: part }) => [name, part])), [
      [['redirect', 'query'], ['link', 'query'], ['codeChallenge', 'query'], ['redirectUri', 'query']],
      [['code', 'query'], ['state', 'query'], ['error', 'query']],
    ]);
    assert.deepEqual(Object.keys(paths[LOGIN_DEV_URL].post.requestBody.content['application/json'].schema.properties), ['email']);
  });

  test('are in the docs of dev mode while config.oauth.native lists a deep link: the exchange of a native app and its refresh by their bodies, without HEAD', async (t) => {
    const fastify = await buildApp(t, { env: { ...DEV_ENV, ...NATIVE_ENV } });
    const { paths } = (await fastify.inject('/docs/json')).json();
    const urls = [TOKEN_URL, `${TOKEN_URL}/refresh`];

    assert.deepEqual(urls.map((url) => Object.keys(paths[url])), [['post'], ['post']]);
    assert.deepEqual(urls.map((url) => Object.keys(paths[url].post.requestBody.content['application/json'].schema.properties)), [
      ['code', 'codeVerifier'],
      ['refreshToken'],
    ]);
  });

  test('are in the docs of dev mode with a provider that posts its answer and the apps of Apple: the POST of the callback beside its GET by its form under the media type of a form, 303 and the 302 of a failure, and the sign-in of an app by its body beside the refresh of the body, without the exchange of a deep link', async (t) => {
    const mock = await createAppleMockProvider(t);
    const fastify = await buildApp(t, { mock, env: { ...DEV_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_ID } });
    const { paths } = (await fastify.inject('/docs/json')).json();
    const { post } = paths[APPLE_CALLBACK_URL];
    const form = post.requestBody.content[MEDIA_TYPE.FORM_URLENCODED].schema;

    assert.deepEqual(Object.keys(paths[APPLE_CALLBACK_URL]), ['get', 'post']);
    assert.deepEqual(Object.keys(post.requestBody.content), [MEDIA_TYPE.FORM_URLENCODED]);
    assert.deepEqual([Object.keys(form.properties), form.required], [['code', 'state', 'error', 'user'], undefined]);
    assert.deepEqual(Object.keys(post.responses), ['302', '303']);
    assert.deepEqual([APPLE_NATIVE_URL, TOKEN_URL, `${TOKEN_URL}/refresh`].map((url) => Object.keys(paths[url] ?? {})), [['post'], [], ['post']]);
    assert.deepEqual(Object.keys(paths[APPLE_NATIVE_URL].post.requestBody.content['application/json'].schema.properties), [
      'bundleId',
      'authorizationCode',
      'firstName',
      'lastName',
    ]);
  });
});
