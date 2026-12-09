import {
  setFlowCookies,
  setPostedNameCookie,
  takeFlowCookies,
  toCallbackLocation,
  toFailureLocation,
  toFormFailureLocation,
  toSuccessLocation,
} from '#core/auth/oauth/flow.js';
import {
  assertOauthConfig,
  createAuthorization,
  exchangeCode,
  readFormName,
  readProviderProfile,
} from '#core/auth/oauth/provider.js';
import { AppError } from '#core/error/index.js';
import { useFormParser } from '#core/schema/form.js';
import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { HTTP_METHOD } from '#enums/http-method.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import { readFormCallbackSchema } from '#root/src/routes/v1/auth/controller.js';
import { buildTestApp } from '#root/tests/helper/app.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import {
  APPLE_SERVICES_ID,
  APPLE_SIGNING,
  createAppleMockProvider,
  createMockProvider,
  REFUSAL_DESCRIPTION,
  signInThroughProvider,
  withProvider,
} from '#root/tests/helper/oauth.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import { readClaims } from '#root/tests/helper/session.js';
import {
  addToDate,
  convertStringToSeconds,
  nowUtc,
  toUnixSeconds,
} from '#utils/date.js';
import { encodeFormValue } from '#utils/encoding.js';
import { sha256, timingSafeEqual } from '#utils/hash.js';
import { decodeSigningKey, JWT_ALGORITHM, signJwt } from '#utils/jwt.js';
import { compact, freezeDeep, pick } from '#utils/object.js';
import { randomToken, TOKEN_REGEXP } from '#utils/random.js';
import { isNonEmptyString } from '#utils/type.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';

const REDIRECT_URI = 'https://app.test/api/v1/auth/mock/callback';
const VERIFIER = randomToken();
const CHALLENGE = sha256(VERIFIER, 'base64url');
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';
const SHORT_TIMEOUT_MS = 200;

const AUTH_PATH = '/api/v1/auth';
const CALLBACK_SEGMENT = '/callback';
const CALLBACK_PATH = `${AUTH_PATH}/mock${CALLBACK_SEGMENT}`;
const APPLE_CALLBACK_PATH = `${AUTH_PATH}/apple${CALLBACK_SEGMENT}`;
const APPLE_CALLBACK_URL = `https://app.test${APPLE_CALLBACK_PATH}`;
const FAILURE_LOCATION = 'https://app.test/auth/login?authError=AUTHENTICATION_ERROR';
const REDIRECT_SCHEMA = Object.freeze({ response: { [HTTP_STATUS.FOUND]: { type: 'null', description: 'Found' } } });

const BASIC_CLIENT = Object.freeze({ clientId: 'corp:client id+1', clientSecret: 'secret/=%&~' });

const REPOSITORY_PROVIDERS = createTestConfig().oauth.providers;

const BUNDLE_ID = 'com.example.app';
const OTHER_BUNDLE_ID = 'com.example.other';

const SIGNING_KEY = decodeSigningKey(APPLE_SIGNING.privateKey, JWT_ALGORITHM.ES256);
const OTHER_KEY_ID = 'KEY0000002';

const EXPIRED_SIGNING = '-2h';

const REVOKED_ANSWER = Object.freeze({ status: 200, body: '' });
const FOREIGN_ORIGIN = 'https://evil.example.com';

function refusalOf(status, error) {
  return { status, body: { error, error_description: REFUSAL_DESCRIPTION } };
}

function issue(mock, grant = {}) {
  return mock.issueCode({ challenge: CHALLENGE, redirectUri: REDIRECT_URI, ...grant });
}

// Apple takes no PKCE.
function issueSiteCode(mock, grant = {}) {
  return issue(mock, { challenge: null, ...grant });
}

function issueAppCode(mock, claims = {}) {
  return mock.issueAppCode({ clientId: BUNDLE_ID, claims });
}

function toForm(mock, code, overrides = {}) {
  return compact({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: VERIFIER,
    client_id: mock.record.clientId,
    client_secret: mock.record.clientSecret,
    ...overrides,
  });
}

function toBasic({ clientId, clientSecret }) {
  return `Basic ${Buffer.from(`${encodeFormValue(clientId)}:${encodeFormValue(clientSecret)}`).toString('base64')}`;
}

function signSecret(mock, {
  clientId = mock.record.clientId,
  issuedAt = nowUtc(),
  keyId = APPLE_SIGNING.keyId,
  key = SIGNING_KEY,
} = {}) {
  const { audience, ttl } = mock.record.clientSecretJwt;
  const iat = toUnixSeconds(issuedAt);

  return signJwt({
    iss: APPLE_SIGNING.teamId,
    iat,
    exp: iat + convertStringToSeconds(ttl),
    aud: audience,
    sub: clientId,
  }, { algorithm: JWT_ALGORITHM.ES256, key, keyId });
}

function toAppleForm(mock, code, { clientId = mock.record.clientId, ...overrides } = {}) {
  return toForm(mock, code, {
    code_verifier: undefined,
    client_id: clientId,
    client_secret: signSecret(mock, { clientId }),
    ...overrides,
  });
}

function toAppForm(mock, code, clientId = BUNDLE_ID) {
  return toAppleForm(mock, code, { clientId, redirect_uri: undefined });
}

function toRevokeForm(mock, token, { clientId = mock.record.clientId, ...overrides } = {}) {
  return compact({
    token,
    token_type_hint: 'refresh_token',
    client_id: clientId,
    client_secret: signSecret(mock, { clientId }),
    ...overrides,
  });
}

async function readAnswer(response) {
  const text = await response.text();

  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

async function postForm(url, form, { headers = {}, signal } = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': FORM_CONTENT_TYPE, ...headers },
    body: new URLSearchParams(form).toString(),
    signal,
  });

  return readAnswer(response);
}

function postToken(mock, form, options) {
  return postForm(mock.record.tokenUrl, form, options);
}

function postRevoke(mock, form, options) {
  return postForm(mock.record.revocationUrl, form, options);
}

async function startSignIn(request, reply, {
  mock,
  seen,
  callbackPath,
  redirectUri,
}) {
  seen.cookies.push(request.headers.cookie ?? null);
  seen.agents.push(request.headers['user-agent']);
  seen.queries.push({ ...request.query });

  if (request.query.link !== undefined) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  const { url, state, verifier } = createAuthorization(mock.record, { redirectUri });

  setFlowCookies(reply, {
    path: callbackPath,
    state,
    verifier,
    target: request.query.redirect ?? null,
  });

  return reply.redirect(url, HTTP_STATUS.FOUND);
}

async function finishSignIn(request, reply, {
  mock,
  seen,
  callbackPath,
  redirectUri,
}) {
  const { code, state, error } = request.query;
  const flow = takeFlowCookies(request, reply, { path: callbackPath });

  seen.cookies.push(request.headers.cookie ?? null);
  seen.agents.push(request.headers['user-agent']);

  if (flow === null || error !== undefined || !isNonEmptyString(code) || !timingSafeEqual(flow.state, state)) {
    throw new AppError(ERROR_CODE.AUTHENTICATION_ERROR);
  }

  const { claims, grant } = await exchangeCode(mock.record, { code, verifier: flow.verifier, redirectUri });

  seen.profiles.push(readProviderProfile(mock.record, claims, flow.postedName ?? {}));
  seen.grants.push(grant);

  return reply.redirect(toSuccessLocation(request.server.config, { target: flow.target }), HTTP_STATUS.FOUND);
}

async function takeFormAnswer(request, reply, { mock, seen, callbackPath }) {
  const { code, state, error } = request.body;

  seen.posts.push({ origin: request.headers.origin ?? null, cookie: request.headers.cookie ?? null, form: { ...request.body } });
  setPostedNameCookie(reply, { path: callbackPath, state, name: readFormName(mock.record, request.body) });

  return reply.redirect(toCallbackLocation(request.server.config, callbackPath, { code, state, error }), HTTP_STATUS.SEE_OTHER);
}

async function useFormCallback(fastify, walk) {
  const { record } = walk.mock;

  useFormParser(fastify);
  fastify.post(walk.callbackPath, {
    schema: readFormCallbackSchema(record),
    security: { auth: false, crossSiteOrigins: [new URL(record.authorizationUrl).origin] },
    config: { failureLocation: toFormFailureLocation },
  }, (request, reply) => takeFormAnswer(request, reply, walk));
}

async function buildSignInApp(t, mock) {
  const fastify = await buildTestApp({ env: { ...REDIS_DOWN_ENV, ...(await createDownEnv()) } });
  const startPath = `${AUTH_PATH}/${mock.record.id}`;
  const callbackPath = `${startPath}${CALLBACK_SEGMENT}`;
  const walk = {
    mock,
    callbackPath,
    redirectUri: `${fastify.config.app.url}${callbackPath}`,
    seen: {
      cookies: [],
      agents: [],
      queries: [],
      posts: [],
      profiles: [],
      grants: [],
    },
  };
  const routeOptions = {
    schema: REDIRECT_SCHEMA,
    security: { auth: false },
    exposeHeadRoute: false,
    config: { failureLocation: toFailureLocation },
  };

  t.after(() => fastify.close());

  fastify.get(startPath, routeOptions, (request, reply) => startSignIn(request, reply, walk));
  fastify.get(callbackPath, routeOptions, (request, reply) => finishSignIn(request, reply, walk));

  if (mock.record.responseMode === RESPONSE_MODE.FORM_POST) {
    fastify.register(useFormCallback, walk);
  }

  return { fastify, seen: walk.seen };
}

describe('createMockProvider: the token endpoint', () => {
  test('answers a code it issued with an id_token of its claims over the defaults, a token type and an access token', async (t) => {
    const mock = await createMockProvider(t);
    const code = issue(mock, { claims: { sub: 'subject-1', email: 'anna@example.com', iat: undefined } });
    const answer = await postToken(mock, toForm(mock, code));
    const claims = readClaims(answer.body.id_token);

    assert.equal(answer.status, 200);
    assert.deepEqual(Object.keys(answer.body).sort(), ['access_token', 'expires_in', 'id_token', 'token_type']);
    assert.equal(answer.body.token_type, 'Bearer');
    assert.equal(answer.body.id_token.split('.').length, 3);
    assert.deepEqual(pick(claims, ['iss', 'aud', 'sub', 'email']), {
      iss: mock.url,
      aud: 'mock-client',
      sub: 'subject-1',
      email: 'anna@example.com',
    });
    assert.equal(Object.hasOwn(claims, 'iat'), false);
    assert.deepEqual(mock.requests.map(({ method, path, form }) => ({ method, path, form })), [{ method: 'POST', path: '/token', form: toForm(mock, code) }]);
  });

  test('gives an id_token a random subject and ten minutes of life when the code names neither', async (t) => {
    const mock = await createMockProvider(t);
    const [first, second] = await Promise.all([issue(mock), issue(mock)].map((code) => postToken(mock, toForm(mock, code))));
    const [firstClaims, secondClaims] = [first, second].map((answer) => readClaims(answer.body.id_token));

    assert.ok(isNonEmptyString(firstClaims.sub));
    assert.notEqual(firstClaims.sub, secondClaims.sub);
    assert.equal(firstClaims.exp - firstClaims.iat, 600);
  });

  test('checks PKCE S256: a verifier whose hash is not the challenge of its code, one of another form than RFC 7636 and none are invalid_grant', async (t) => {
    const mock = await createMockProvider(t);
    const short = 'a'.repeat(42);
    const answers = await Promise.all([
      postToken(mock, toForm(mock, issue(mock), { code_verifier: randomToken() })),
      postToken(mock, toForm(mock, issue(mock, { challenge: sha256(short, 'base64url') }), { code_verifier: short })),
      postToken(mock, toForm(mock, issue(mock), { code_verifier: undefined })),
    ]);

    assert.deepEqual(answers, answers.map(() => refusalOf(400, 'invalid_grant')));
    assert.equal((await postToken(mock, toForm(mock, issue(mock)))).status, 200);
  });

  test('takes client_secret_post credentials in the body alone: a wrong secret, none, or a Basic header beside them is invalid_client', async (t) => {
    const mock = await createMockProvider(t);
    const answers = await Promise.all([
      postToken(mock, toForm(mock, issue(mock), { client_secret: 'another-secret' })),
      postToken(mock, toForm(mock, issue(mock), { client_secret: undefined })),
      postToken(mock, toForm(mock, issue(mock)), { headers: { authorization: toBasic(mock.record) } }),
    ]);

    assert.deepEqual(answers, answers.map(() => refusalOf(401, 'invalid_client')));
  });

  test('takes client_secret_basic credentials in a Basic header, form-encoded per RFC 6749 §2.3.1, and refuses them otherwise or with a secret in the body', async (t) => {
    const mock = await createMockProvider(t, { clientAuthentication: CLIENT_AUTHENTICATION.BASIC, ...BASIC_CLIENT });
    const raw = `Basic ${Buffer.from(`${BASIC_CLIENT.clientId}:${BASIC_CLIENT.clientSecret}`).toString('base64')}`;
    const withoutSecret = { client_secret: undefined };
    const [taken, ...refused] = await Promise.all([
      postToken(mock, toForm(mock, issue(mock), withoutSecret), { headers: { authorization: toBasic(BASIC_CLIENT) } }),
      postToken(mock, toForm(mock, issue(mock), withoutSecret), { headers: { authorization: raw } }),
      postToken(mock, toForm(mock, issue(mock)), { headers: { authorization: toBasic(BASIC_CLIENT) } }),
      postToken(mock, toForm(mock, issue(mock))),
    ]);

    assert.equal(taken.status, 200);
    assert.deepEqual(refused, refused.map(() => refusalOf(401, 'invalid_client')));
  });

  test('refuses a code used twice, one it never issued and one sent with another redirect_uri with invalid_grant', async (t) => {
    const mock = await createMockProvider(t);
    const code = issue(mock);
    const first = await postToken(mock, toForm(mock, code));
    const answers = await Promise.all([
      postToken(mock, toForm(mock, code)),
      postToken(mock, toForm(mock, 'never-issued')),
      postToken(mock, toForm(mock, issue(mock), { redirect_uri: 'https://evil.example.com/callback' })),
    ]);

    assert.equal(first.status, 200);
    assert.deepEqual(answers, answers.map(() => refusalOf(400, 'invalid_grant')));
  });

  test('refuses another grant type, and a body that is not a form', async (t) => {
    const mock = await createMockProvider(t);
    const answers = await Promise.all([
      postToken(mock, toForm(mock, issue(mock), { grant_type: 'refresh_token' })),
      postToken(mock, toForm(mock, issue(mock)), { headers: { 'content-type': 'application/json' } }),
    ]);

    assert.deepEqual(answers, [refusalOf(400, 'unsupported_grant_type'), refusalOf(400, 'invalid_request')]);
  });

  test('answers with the override of a code once its request passes the checks, and not at all for one that hangs', async (t) => {
    const mock = await createMockProvider(t);
    const override = { status: 503, body: 'Service Unavailable' };
    const answers = await Promise.all([
      postToken(mock, toForm(mock, issue(mock, { answer: override }))),
      postToken(mock, toForm(mock, issue(mock, { answer: override }), { client_secret: 'another-secret' })),
      postToken(mock, toForm(mock, issue(mock, { answer: { body: { error: 'invalid_grant' } } }))),
    ]);

    assert.deepEqual(answers, [override, refusalOf(401, 'invalid_client'), { status: 200, body: { error: 'invalid_grant' } }]);
    await assert.rejects(postToken(mock, toForm(mock, issue(mock, { answer: { isHanging: true } })), { signal: AbortSignal.timeout(SHORT_TIMEOUT_MS) }), { name: 'TimeoutError' });
  });
});

describe('createMockProvider: the record and the consent', () => {
  test('gives a record with credentials that assertOauthConfig() takes beside the providers of the config, with the fields a test names', async (t) => {
    const mock = await createMockProvider(t);
    const corp = await createMockProvider(t, { id: 'corp', clientAuthentication: CLIENT_AUTHENTICATION.BASIC, authorizationParams: { prompt: 'login' } });
    const { oauth } = createTestConfig({ oauth: { providers: [...createTestConfig().oauth.providers, mock.record, corp.record] } });

    assert.equal(assertOauthConfig(oauth), true);
    assert.ok(Object.isFrozen(mock.record));
    assert.deepEqual(mock.record, {
      id: 'mock',
      name: 'Mock',
      issuers: [mock.url],
      authorizationUrl: `${mock.url}/authorize`,
      tokenUrl: `${mock.url}/token`,
      scope: 'openid email profile',
      authorizationParams: {},
      clientAuthentication: 'client_secret_post',
      claims: {
        subject: 'sub',
        email: 'email',
        isEmailVerified: 'email_verified',
        firstName: ['given_name', 'name'],
        lastName: 'family_name',
      },
      clientId: 'mock-client',
      clientSecret: 'mock-secret',
    });
    assert.deepEqual(pick(corp.record, ['id', 'clientAuthentication', 'authorizationParams']), {
      id: 'corp',
      clientAuthentication: 'client_secret_basic',
      authorizationParams: { prompt: 'login' },
    });
  });

  test('authorize() sends the browser back to the callback with a code bound to the challenge and the redirect_uri, and the state', async (t) => {
    const mock = await createMockProvider(t);
    const redirectUri = `${REDIRECT_URI}?from=test`;
    const { url, state, verifier } = createAuthorization(mock.record, { redirectUri });
    const consent = mock.authorize(url, { claims: { sub: 'subject-2' } });
    const back = new URL(consent.location);
    const answer = await postToken(mock, toForm(mock, consent.code, { code_verifier: verifier, redirect_uri: redirectUri }));

    assert.equal(`${back.origin}${back.pathname}`, REDIRECT_URI);
    assert.deepEqual(Object.fromEntries(back.searchParams), { from: 'test', code: consent.code, state });
    assert.equal(consent.state, state);
    assert.equal(readClaims(answer.body.id_token).sub, 'subject-2');
  });

  test('authorize() sends the browser back with the error of a sign-in the user did not finish, and no code', async (t) => {
    const mock = await createMockProvider(t);
    const { url, state } = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });
    const consent = mock.authorize(url, { error: 'access_denied' });

    assert.equal(consent.code, null);
    assert.deepEqual(Object.fromEntries(new URL(consent.location).searchParams), { error: 'access_denied', state });
  });

  test('authorize() refuses a request a provider would not take, naming what it lacks', async (t) => {
    const mock = await createMockProvider(t);
    const corp = await createMockProvider(t, { id: 'corp', authorizationParams: { prompt: 'login' } });
    const { url } = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });
    const changes = [
      [(params) => params.set('response_type', 'token'), /response_type=code/],
      [(params) => params.set('client_id', 'another-client'), /the client_id of the record/],
      [(params) => params.delete('redirect_uri'), /a redirect_uri/],
      [(params) => params.set('scope', 'email profile'), /a scope with openid/],
      [(params) => params.delete('state'), /a state/],
      [(params) => params.set('response_mode', RESPONSE_MODE.FORM_POST), /response_mode=none/],
      [(params) => params.delete('code_challenge'), /a code_challenge/],
      [(params) => params.set('code_challenge_method', 'plain'), /code_challenge_method=S256/],
    ];

    changes.forEach(([change, message]) => {
      const changed = new URL(url);

      change(changed.searchParams);
      assert.throws(() => mock.authorize(changed.href), { message }, String(message));
    });
    assert.throws(() => mock.authorize(url.replace(mock.url, 'https://evil.example.com')), /the address of the authorization endpoint/);
    assert.throws(() => corp.authorize(url.replace(mock.url, corp.url)), /prompt=login/);
  });
});

describe('createAppleMockProvider: the token endpoint', () => {
  test('takes as client secret an ES256 JWT of the key of APPLE_SIGNING for the client of the form, and refuses one for another client, an expired one, one of another kid and one of another key with 400 invalid_client', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { privateKey: otherKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const refusedSecrets = [
      signSecret(mock, { clientId: BUNDLE_ID }),
      signSecret(mock, { issuedAt: addToDate(nowUtc(), EXPIRED_SIGNING) }),
      signSecret(mock, { keyId: OTHER_KEY_ID }),
      signSecret(mock, { key: otherKey }),
    ];
    const [taken, ...refused] = await Promise.all([
      postToken(mock, toAppleForm(mock, issueSiteCode(mock))),
      ...refusedSecrets.map((secret) => postToken(mock, toAppleForm(mock, issueSiteCode(mock), { client_secret: secret }))),
    ]);

    assert.equal(taken.status, 200);
    assert.deepEqual(refused, refused.map(() => refusalOf(400, 'invalid_client')));
  });

  test('gives back in the id_token the nonce a code is bound to, and no nonce for a code bound to none', async (t) => {
    const mock = await createAppleMockProvider(t);
    const nonce = randomToken();
    const [bound, unbound] = await Promise.all([issueSiteCode(mock, { nonce }), issueSiteCode(mock)].map((code) => postToken(mock, toAppleForm(mock, code))));

    assert.equal(readClaims(bound.body.id_token).nonce, nonce);
    assert.equal(Object.hasOwn(readClaims(unbound.body.id_token), 'nonce'), false);
  });

  test('takes the code of an app from the bundle id it was issued to, without redirect_uri, with an id_token for that app; from another client or with a redirect_uri it is invalid_grant', async (t) => {
    const mock = await createAppleMockProvider(t);
    const [taken, ...refused] = await Promise.all([
      postToken(mock, toAppForm(mock, issueAppCode(mock, { sub: 'subject-4' }))),
      postToken(mock, toAppForm(mock, issueAppCode(mock), OTHER_BUNDLE_ID)),
      postToken(mock, toAppForm(mock, issueAppCode(mock), APPLE_SERVICES_ID)),
      postToken(mock, toAppleForm(mock, issueAppCode(mock), { clientId: BUNDLE_ID })),
    ]);

    assert.equal(taken.status, 200);
    assert.deepEqual(pick(readClaims(taken.body.id_token), ['aud', 'sub']), { aud: BUNDLE_ID, sub: 'subject-4' });
    assert.deepEqual(refused, refused.map(() => refusalOf(400, 'invalid_grant')));
  });

  test('answers each code of a record with a revocationUrl with a refresh token of its own, for the client of that code, and a code of a record without one with none', async (t) => {
    const mock = await createAppleMockProvider(t);
    const unrevocable = await createAppleMockProvider(t, { revocationUrl: undefined });
    const [site, app, none] = await Promise.all([
      postToken(mock, toAppleForm(mock, issueSiteCode(mock))),
      postToken(mock, toAppForm(mock, issueAppCode(mock))),
      postToken(unrevocable, toAppleForm(unrevocable, issueSiteCode(unrevocable))),
    ]);
    const bySite = await postRevoke(mock, toRevokeForm(mock, app.body.refresh_token));
    const byApp = await postRevoke(mock, toRevokeForm(mock, app.body.refresh_token, { clientId: BUNDLE_ID }));

    assert.deepEqual(Object.keys(site.body).sort(), ['access_token', 'expires_in', 'id_token', 'refresh_token', 'token_type']);
    assert.match(site.body.refresh_token, TOKEN_REGEXP);
    assert.match(app.body.refresh_token, TOKEN_REGEXP);
    assert.notEqual(site.body.refresh_token, app.body.refresh_token);
    assert.deepEqual([bySite, byApp], [refusalOf(400, 'invalid_grant'), REVOKED_ANSWER]);
    assert.equal(none.status, 200);
    assert.equal(Object.hasOwn(none.body, 'refresh_token'), false);
  });
});

describe('createAppleMockProvider: the revocation endpoint', () => {
  test('answers 200 with no body for a token of the client and for one it never issued, keeps each in revoked, and refuses a token of another client with invalid_grant', async (t) => {
    const mock = await createAppleMockProvider(t);
    const siteToken = mock.issueRefreshToken();
    const appToken = mock.issueRefreshToken(BUNDLE_ID);
    const unknownToken = randomToken();
    const revoked = await postRevoke(mock, toRevokeForm(mock, siteToken));
    const unknown = await postRevoke(mock, toRevokeForm(mock, unknownToken));
    const foreign = await postRevoke(mock, toRevokeForm(mock, appToken));

    assert.deepEqual([revoked, unknown, foreign], [REVOKED_ANSWER, REVOKED_ANSWER, refusalOf(400, 'invalid_grant')]);
    assert.deepEqual(mock.revoked, [{ token: siteToken, clientId: APPLE_SERVICES_ID }, { token: unknownToken, clientId: APPLE_SERVICES_ID }]);
  });

  test('refuses a revocation without a token or in a body that is not a form with invalid_request, and one whose secret is signed for another client with 400 invalid_client, and revokes nothing', async (t) => {
    const mock = await createAppleMockProvider(t);
    const token = mock.issueRefreshToken();
    const answers = await Promise.all([
      postRevoke(mock, toRevokeForm(mock, undefined)),
      postRevoke(mock, toRevokeForm(mock, token), { headers: { 'content-type': 'application/json' } }),
      postRevoke(mock, toRevokeForm(mock, token, { client_secret: signSecret(mock, { clientId: BUNDLE_ID }) })),
    ]);

    assert.deepEqual(answers, [refusalOf(400, 'invalid_request'), refusalOf(400, 'invalid_request'), refusalOf(400, 'invalid_client')]);
    assert.deepEqual(mock.revoked, []);
  });

  test('answers with what setRevokeAnswer() sets once a revocation passes the checks, and as before once it is set back to null', async (t) => {
    const mock = await createAppleMockProvider(t);
    const failure = { status: 503, body: 'Service Unavailable' };

    mock.setRevokeAnswer(failure);

    const [set, foreign] = await Promise.all([
      postRevoke(mock, toRevokeForm(mock, mock.issueRefreshToken())),
      postRevoke(mock, toRevokeForm(mock, mock.issueRefreshToken(BUNDLE_ID))),
    ]);

    mock.setRevokeAnswer(null);

    const reset = await postRevoke(mock, toRevokeForm(mock, mock.issueRefreshToken()));

    assert.deepEqual([set, foreign, reset], [failure, refusalOf(400, 'invalid_grant'), REVOKED_ANSWER]);
  });
});

describe('createAppleMockProvider: the record and the consent', () => {
  test('gives the record of Apple on the mock with the key of APPLE_SIGNING, which assertOauthConfig() takes in place of the record of the config, apps of appleNative included, and not beside it', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { oauth } = createTestConfig({
      oauth: {
        providers: withProvider(REPOSITORY_PROVIDERS, mock.record),
        appleNative: { providerId: 'apple', bundleIds: [BUNDLE_ID] },
      },
    });

    assert.equal(assertOauthConfig(oauth), true);
    assert.throws(() => assertOauthConfig({ ...oauth, providers: [...REPOSITORY_PROVIDERS, mock.record] }), /two providers of the id "apple"/);
    assert.ok(Object.isFrozen(mock.record));
    assert.deepEqual(mock.record, {
      id: 'apple',
      name: 'Apple',
      issuers: [mock.url],
      authorizationUrl: `${mock.url}/authorize`,
      tokenUrl: `${mock.url}/token`,
      scope: 'name email',
      isOpenidOmitted: true,
      authorizationParams: {},
      responseMode: 'form_post',
      isPkceSupported: false,
      clientAuthentication: 'client_secret_post',
      clientSecretJwt: { audience: mock.url, ttl: '1h' },
      claims: { subject: 'sub', email: 'email', isEmailVerified: 'email_verified' },
      formName: { field: 'user', firstName: 'name.firstName', lastName: 'name.lastName' },
      revocationUrl: `${mock.url}/revoke`,
      clientId: 'com.example.web',
      clientSecret: null,
      teamId: 'TEAM000001',
      keyId: 'KEY0000001',
      privateKey: APPLE_SIGNING.privateKey,
    });
  });

  test('authorize() gives the form the page of the provider posts to the callback: the code bound to the nonce, the state, and the user as JSON when the consent names one, or the error and the state', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { url, state, verifier } = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });
    const user = { name: { firstName: 'Anna', lastName: 'Kovalenko' }, email: 'anna@example.com' };
    const first = mock.authorize(url, { claims: { sub: 'subject-5' }, user });
    const later = mock.authorize(url);
    const cancelled = mock.authorize(url, { error: 'user_cancelled_authorize' });
    const answer = await postToken(mock, toAppleForm(mock, first.code));

    assert.deepEqual(first, {
      code: first.code,
      state,
      location: REDIRECT_URI,
      form: { code: first.code, state, user: JSON.stringify(user) },
    });
    assert.deepEqual(later.form, { code: later.code, state });
    assert.deepEqual(cancelled, {
      code: null,
      state,
      location: REDIRECT_URI,
      form: { error: 'user_cancelled_authorize', state },
    });
    assert.deepEqual(pick(readClaims(answer.body.id_token), ['sub', 'nonce']), { sub: 'subject-5', nonce: sha256(verifier, 'base64url') });
  });

  test('authorize() refuses a request Apple would not take, naming what it lacks', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { url } = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });
    const changes = [
      [(params) => params.set('scope', 'openid name email'), /a scope with openid, or without it for a record that omits it/],
      [(params) => params.delete('response_mode'), /response_mode=form_post/],
      [(params) => params.delete('nonce'), /a nonce/],
      [(params) => params.set('code_challenge', CHALLENGE), /no code_challenge/],
    ];

    changes.forEach(([change, message]) => {
      const changed = new URL(url);

      change(changed.searchParams);
      assert.throws(() => mock.authorize(changed.href), { message }, String(message));
    });
  });
});

describe('withProvider', () => {
  test('puts a record in the place of the provider of its id and keeps the others, or appends one of an id the list does not hold, and changes nothing it is given', () => {
    const providers = freezeDeep([{ id: 'google' }, { id: 'apple', name: 'Apple' }, { id: 'telegram' }]);
    const apple = { id: 'apple', name: 'Apple of the test' };
    const corp = { id: 'corp', name: 'Corp' };

    assert.deepEqual(withProvider(providers, apple), [{ id: 'google' }, apple, { id: 'telegram' }]);
    assert.deepEqual(withProvider(providers, corp), [...providers, corp]);
  });
});

describe('signInThroughProvider', () => {
  test('walks the start, the consent and the callback as a browser: the flow cookies ride to the callback alone, and the sign-in ends on its target', async (t) => {
    const mock = await createMockProvider(t);
    const { fastify, seen } = await buildSignInApp(t, mock);
    const claims = {
      sub: 'subject-3',
      email: 'Anna@Example.com',
      email_verified: true,
      given_name: 'Anna Maria',
    };
    const result = await signInThroughProvider(fastify, mock, { claims, redirect: '/profile' });

    assert.equal(result.start.statusCode, 302);
    assert.equal(mock.isAuthorizationUrl(result.start.headers.location), true);
    assert.deepEqual(result.start.cookies.map(({ name, path }) => [name, path]), [['oauthState', CALLBACK_PATH], ['oauthRedirect', CALLBACK_PATH]]);
    assert.equal(result.authorization.state, new URL(result.start.headers.location).searchParams.get('state'));
    assert.equal(result.post, null);
    assert.deepEqual([result.callback.statusCode, result.location], [302, 'https://app.test/profile']);
    assert.deepEqual(result.callback.cookies.map(({ name, maxAge }) => [name, maxAge]), [['oauthState', 0], ['oauthRedirect', 0]]);
    assert.deepEqual(pick(seen.profiles[0], ['subject', 'email', 'isEmailVerified', 'firstName']), {
      subject: 'subject-3',
      email: 'anna@example.com',
      isEmailVerified: true,
      firstName: 'Anna',
    });
    assert.deepEqual(seen.queries, [{ redirect: '/profile' }]);
    assert.equal(seen.cookies[0], null);
    assert.match(seen.cookies[1], /^oauthState=[\w-]+\.[\w-]+\.login; oauthRedirect=[\w-]+$/);
    assert.equal(mock.requests.length, 1);
  });

  test('sends the cookies and the headers it is given to the start and to the callback, and the cookies given for the callback in their place there', async (t) => {
    const mock = await createMockProvider(t);
    const { fastify, seen } = await buildSignInApp(t, mock);
    const headers = { 'user-agent': 'walk-agent' };

    await signInThroughProvider(fastify, mock, { cookies: { marker: 'browser' }, headers });
    await signInThroughProvider(fastify, mock, { cookies: { marker: 'browser' }, callbackCookies: { marker: 'other-browser' } });

    assert.equal(seen.cookies[0], 'marker=browser');
    assert.match(seen.cookies[1], /^marker=browser; oauthState=/);
    assert.equal(seen.cookies[2], 'marker=browser');
    assert.match(seen.cookies[3], /^marker=other-browser; oauthState=/);
    assert.deepEqual(seen.agents.slice(0, 2), ['walk-agent', 'walk-agent']);
    assert.notEqual(seen.agents[2], 'walk-agent');
    assert.equal(seen.profiles.length, 2);
  });

  test('changes the query of the callback as it is told: a forged state or no code ends the sign-in without a call of the token endpoint', async (t) => {
    const mock = await createMockProvider(t);
    const { fastify } = await buildSignInApp(t, mock);
    const results = await Promise.all([{ state: 'forged-state' }, { code: null }].map((callbackQuery) => signInThroughProvider(fastify, mock, { callbackQuery })));

    assert.deepEqual(results.map((result) => result.location), [FAILURE_LOCATION, FAILURE_LOCATION]);
    assert.equal(new URL(results[1].callback.raw.req.url, 'https://app.test').searchParams.has('code'), false);
    assert.deepEqual(mock.requests, []);
  });

  test('carries the error of the consent and the answer of the code to the provider', async (t) => {
    const mock = await createMockProvider(t);
    const { fastify, seen } = await buildSignInApp(t, mock);
    const denied = await signInThroughProvider(fastify, mock, { error: 'access_denied' });
    const refused = await signInThroughProvider(fastify, mock, { answer: { status: 400, body: { error: 'invalid_grant' } } });

    assert.equal(denied.authorization.code, null);
    assert.deepEqual([denied.location, refused.location], [FAILURE_LOCATION, FAILURE_LOCATION]);
    assert.equal(mock.requests.length, 1);
    assert.deepEqual(seen.profiles, []);
  });

  test('ends the walk at a start that does not send the browser to the provider, with the location it gave', async (t) => {
    const mock = await createMockProvider(t);
    const { fastify, seen } = await buildSignInApp(t, mock);
    const result = await signInThroughProvider(fastify, mock, { link: true, redirect: '/settings' });

    assert.deepEqual(pick(result, ['authorization', 'post', 'callback', 'location']), {
      authorization: null,
      post: null,
      callback: null,
      location: FAILURE_LOCATION,
    });
    assert.equal(result.start.statusCode, 302);
    assert.deepEqual(seen.queries, [{ redirect: '/settings', link: 'true' }]);
    assert.deepEqual(mock.requests, []);
  });
});

describe('signInThroughProvider: a record that posts its answer', () => {
  test('posts the form of the consent from the origin of the page of the provider, without the cookies of the app, and follows the 303 to the GET of the callback with the cookies of the start and of the POST', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { fastify, seen } = await buildSignInApp(t, mock);
    const user = { name: { firstName: 'Anna Maria', lastName: 'Kovalenko' }, email: 'anna@example.com' };
    const result = await signInThroughProvider(fastify, mock, { claims: { sub: 'subject-6' }, user, redirect: '/profile' });
    const { code, state } = result.authorization;
    const search = `?code=${code}&state=${state}`;

    assert.deepEqual(seen.posts, [{ origin: mock.url, cookie: null, form: { code, state, user: JSON.stringify(user) } }]);
    assert.deepEqual([result.post.statusCode, result.post.headers.location], [303, `${APPLE_CALLBACK_URL}${search}`]);
    assert.deepEqual(result.post.cookies.map(({ name, path }) => [name, path]), [['oauthUser', APPLE_CALLBACK_PATH]]);
    assert.equal(result.callback.raw.req.url, `${APPLE_CALLBACK_PATH}${search}`);
    assert.match(seen.cookies[1], /^oauthState=[\w-]+\.[\w-]+\.login; oauthRedirect=[\w-]+; oauthUser=[\w-]+\.[\w-]+$/);
    assert.deepEqual([result.callback.statusCode, result.location], [302, 'https://app.test/profile']);
    assert.deepEqual(result.callback.cookies.map(({ name, maxAge }) => [name, maxAge]), [['oauthState', 0], ['oauthRedirect', 0], ['oauthUser', 0]]);
    assert.deepEqual(pick(seen.profiles[0], ['subject', 'firstName', 'lastName']), { subject: 'subject-6', firstName: 'Anna', lastName: 'Kovalenko' });
    assert.deepEqual(seen.grants.map((grant) => grant.clientId), [APPLE_SERVICES_ID]);
  });

  test('refuses a 303 of the POST that keeps the path of the callback but leaves its origin, naming both, and sends no GET', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { fastify } = await buildSignInApp(t, mock);
    const callbackOrigin = new URL(APPLE_CALLBACK_URL).origin;
    const methods = [];
    let bounce = null;
    const moved = {
      config: fastify.config,
      async inject(request) {
        const response = await fastify.inject(request);

        methods.push(request.method);

        if (request.method === HTTP_METHOD.POST) {
          bounce = response.headers.location.replace(callbackOrigin, FOREIGN_ORIGIN);
          response.headers.location = bounce;
        }

        return response;
      },
    };
    const error = await rejectionOf(signInThroughProvider(moved, mock));

    assert.equal(error.message, `The POST of the callback sends the browser to ${bounce}, off the origin of its redirect_uri ${APPLE_CALLBACK_URL}`);
    assert.equal(new URL(bounce).origin, FOREIGN_ORIGIN);
    assert.deepEqual(methods, [HTTP_METHOD.GET, HTTP_METHOD.POST]);
  });

  test('changes the POST as it is told: callbackForm replaces a field of the form or takes it away with null, and an Origin of postHeaders the callback refuses goes on to the GET as its error; none of them reaches the token endpoint', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { fastify, seen } = await buildSignInApp(t, mock);
    const forged = await signInThroughProvider(fastify, mock, { callbackForm: { state: 'forged-state' } });
    const codeless = await signInThroughProvider(fastify, mock, { callbackForm: { code: null } });
    const foreign = await signInThroughProvider(fastify, mock, { postHeaders: { origin: FOREIGN_ORIGIN } });

    assert.deepEqual(seen.posts.map(({ form }) => form), [
      { code: forged.authorization.code, state: 'forged-state' },
      { state: codeless.authorization.state },
    ]);
    assert.deepEqual([foreign.post.statusCode, foreign.post.headers.location], [302, `${APPLE_CALLBACK_URL}?error=ORIGIN_ERROR`]);
    assert.deepEqual([forged, codeless, foreign].map((result) => result.location), [FAILURE_LOCATION, FAILURE_LOCATION, FAILURE_LOCATION]);
    assert.deepEqual(mock.requests, []);
  });
});
