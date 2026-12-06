import { createOauthConfig } from '#config/oauth.js';
import {
  assertOauthConfig,
  CODE_VERIFIER_MAX_LENGTH,
  CODE_VERIFIER_MIN_LENGTH,
  CODE_VERIFIER_REGEXP,
  createAuthorization,
  exchangeAppCode,
  exchangeCode,
  findEnabledProvider,
  findProvider,
  hasClientSecret,
  hasSigningKey,
  listEnabledProviders,
  listPictureUrls,
  readFormName,
  readProviderProfile,
  RESERVED_ROUTE_NAMES,
  revokeGrant,
  toCodeChallenge,
  toValidPictureUrl,
} from '#core/auth/oauth/provider.js';
import { createContext, runInContext } from '#core/context/index.js';
import { AppError } from '#core/error/index.js';
import { UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { ERROR_CATALOG } from '#enums/error-code.js';
import { RESPONSE_MODE } from '#enums/response-mode.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
  readTitles,
  readUrls,
} from '#root/tests/helper/alert.js';
import { buildTestApp } from '#root/tests/helper/app.js';
import { rejectionOf, timeIt, waitFor } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createDownEnv } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines, LOG_LEVEL } from '#root/tests/helper/log.js';
import {
  APPLE_SERVICES_ID,
  APPLE_SIGNING,
  createAppleMockProvider,
  createMockProvider,
  REFUSAL_DESCRIPTION,
} from '#root/tests/helper/oauth.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import { convertStringToSeconds, toTimestamp, toUnixSeconds } from '#utils/date.js';
import { decodeBase64Url, encodeBase64Url, isBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { freezeDeep, pick } from '#utils/object.js';
import { randomToken, TOKEN_REGEXP } from '#utils/random.js';
import { URL_MAX_LENGTH } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';

const REDIRECT_URI = 'https://app.test/api/v1/auth/mock/callback';
const REQUEST_MESSAGE = 'Upstream request';
const UPSTREAM_ERROR_TITLE = 'Upstream service failed';

// RFC 7636: a verifier of 32 random bytes is 43 characters of base64url.
const VERIFIER_LENGTH = 43;

const SHORT_TIMEOUT = '0.2s';
const QUICK_MS = 2000;

// A whole second: an exp of it is not above now.
const NOW = toTimestamp('2026-11-26T10:00:00.000Z');
const NOW_SECONDS = toUnixSeconds(NOW);

const NUMERIC_CLIENT_ID = '1234567890';
const FLOW_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'response_mode',
  'nonce',
];

// A provider of no service, for the checks that need no answer of one.
const RECORD = freezeDeep({
  id: 'corp',
  name: 'Corp',
  issuers: ['https://sso.corp.example.com'],
  authorizationUrl: 'https://sso.corp.example.com/authorize',
  tokenUrl: 'https://sso.corp.example.com/token',
  scope: 'openid email',
  authorizationParams: { prompt: 'login' },
  clientAuthentication: CLIENT_AUTHENTICATION.POST,
  claims: { subject: 'sub', email: 'email' },
  clientId: null,
  clientSecret: null,
});

const ENABLED_RECORD = freezeDeep({ ...RECORD, clientId: 'corp-client', clientSecret: 'corp-secret' });

const PICTURE_HOSTS = Object.freeze(['cdn.corp.example.com']);
const PICTURE_CLAIMS = Object.freeze({ subject: 'sub', picture: 'picture' });
const SIZE_RULE = Object.freeze({ pattern: 'size-\\d+', replacement: 'size-{size}' });

const MINI_APP = Object.freeze({ providerId: 'telegram', maxAge: '1h', clockSkew: '1m' });
const MINI_APP_FORM_MESSAGE = 'config.oauth requires miniApp to be null or { providerId, maxAge, clockSkew }';
const MINI_APP_DURATIONS_MESSAGE = 'config.oauth.miniApp requires maxAge, clockSkew to be above zero';

const NATIVE_LINKS = Object.freeze(['com.example.app:/oauth', 'https://link.example.com/native']);
const NATIVE = Object.freeze({ redirectUris: NATIVE_LINKS, codeTtl: '1m' });
const NATIVE_FORM_MESSAGE = 'config.oauth requires native to be { redirectUris, codeTtl }';
const NATIVE_LINKS_MESSAGE = 'config.oauth.native requires redirectUris to be a list of distinct deep links that isNativeRedirectUri() takes';

// RFC 7636, Appendix B: a verifier and its S256 challenge.
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VERIFIER_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

// What makes a record sign its client secret and take its answer by a form, as the record of Apple does.
const SIGNING_FIELDS = freezeDeep({
  scope: 'name email',
  isOpenidOmitted: true,
  responseMode: RESPONSE_MODE.FORM_POST,
  isPkceSupported: false,
  clientSecretJwt: { audience: 'https://sso.corp.example.com', ttl: '1h' },
  formName: { field: 'user', firstName: 'name.firstName', lastName: 'name.lastName' },
  revocationUrl: 'https://sso.corp.example.com/revoke',
});

const SIGNING_RECORD = freezeDeep({ ...RECORD, ...SIGNING_FIELDS });
const SIGNING_ENABLED_RECORD = freezeDeep({ ...SIGNING_RECORD, clientId: APPLE_SERVICES_ID, ...APPLE_SIGNING });
const SIGNING_CREDENTIALS = Object.freeze(['teamId', 'keyId', 'privateKey']);

// The key of the tests for the record of Apple of the config, as env gives it.
const APPLE_KEY_ENV = Object.freeze({
  APP_OAUTH_APPLE_TEAM_ID: APPLE_SIGNING.teamId,
  APP_OAUTH_APPLE_KEY_ID: APPLE_SIGNING.keyId,
  APP_OAUTH_APPLE_PRIVATE_KEY: APPLE_SIGNING.privateKey,
});

const CORP_KEY_NAMES = 'APP_OAUTH_CORP_TEAM_ID, APP_OAUTH_CORP_KEY_ID and APP_OAUTH_CORP_PRIVATE_KEY';
const KEY_PART_MESSAGE = `config.oauth provider "corp" has part of the key that signs its client secret: set ${CORP_KEY_NAMES} together, or none`;
const KEY_FORM_MESSAGE = 'config.oauth provider "corp" requires APP_OAUTH_CORP_TEAM_ID and APP_OAUTH_CORP_KEY_ID of ten upper-case letters and digits, and APP_OAUTH_CORP_PRIVATE_KEY to be the .p8 key of P-256 in base64url of its text: "npm run keygen -- --apple=<.p8 file>" prints it';

const PEM_KEYS = Object.freeze({
  privateKeyEncoding: Object.freeze({ type: 'pkcs8', format: 'pem' }),
  publicKeyEncoding: Object.freeze({ type: 'spki', format: 'pem' }),
});

// Another key that signs ES256, and keys that sign none: one of another curve and one of another type.
const P256_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256', ...PEM_KEYS });
const P384_KEY = generateKeyPairSync('ec', { namedCurve: 'P-384', ...PEM_KEYS });
const ED25519_KEY = generateKeyPairSync('ed25519', PEM_KEYS);

const BUNDLE_ID = 'com.example.app';
const OTHER_BUNDLE_ID = 'com.example.other';
const APPLE_NATIVE_FORM_MESSAGE = 'config.oauth requires appleNative to be { providerId, bundleIds }';
const BUNDLE_IDS_MESSAGE = 'config.oauth.appleNative requires bundleIds to be a list of distinct bundle ids, such as com.example.app: letters, digits and "-" in parts parted by dots';

// The lengths of provider_tokens.client_id, which a bundle id fits as well, and of provider_tokens.refresh_token.
const CLIENT_ID_MAX_LENGTH = 255;
const REFRESH_TOKEN_MAX_LENGTH = 1024;

function withProviders(...providers) {
  return { ...createTestConfig().oauth, miniApp: null, providers };
}

function withMiniApp(miniApp, oauthConfig = createTestConfig().oauth) {
  return { ...oauthConfig, miniApp };
}

function noRecordMessage(id) {
  return `config.oauth.miniApp requires providerId to name a provider of config.oauth, got "${id}"`;
}

function emailRecordMessage(id) {
  return `config.oauth.miniApp names the provider "${id}", whose claims read an email: a sign-in through the Mini App carries none, and would clear the email of the identity both share`;
}

function withRecord(overrides) {
  return withProviders({ ...RECORD, ...overrides });
}

function withSigningRecord(overrides) {
  return withProviders({ ...SIGNING_RECORD, ...overrides });
}

// Over the record of Apple of the config with the key of the tests, by default.
function withAppleNative(appleNative, oauthConfig = createTestConfig({ env: APPLE_KEY_ENV }).oauth) {
  return { ...oauthConfig, appleNative };
}

// Over the native section of the config, or in its place whole.
function withNative(native, { isWhole = false } = {}) {
  return {
    ...createTestConfig().oauth,
    native: isWhole
      ? native
      : { ...NATIVE, ...native },
  };
}

function withPictureSize(pictureSize) {
  return withRecord({ claims: PICTURE_CLAIMS, pictureHosts: PICTURE_HOSTS, pictureSize });
}

function assertRefused(cases, message) {
  cases.forEach((oauthConfig) => {
    assert.throws(() => assertOauthConfig(oauthConfig), { name: 'TypeError', message }, JSON.stringify(oauthConfig.providers));
  });
}

function assertTaken(cases) {
  cases.forEach((oauthConfig) => assert.equal(assertOauthConfig(oauthConfig), true, JSON.stringify(oauthConfig.providers)));
}

function openContext(sections = {}) {
  const sink = createLogSink();
  const config = createTestConfig({ ...sections, logger: { level: 'info', stream: sink.stream } });
  const context = createContext({ config, log: createLogger(config.logger) });

  function run(fn) {
    return runInContext(context, fn);
  }

  return { config, sink, run };
}

// The authorization the app makes, the consent at the mock and the code it gives, ready to be exchanged.
function prepareExchange(mock, consent = {}) {
  const { url, verifier } = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });
  const { code } = mock.authorize(url, consent);

  return { code, verifier, redirectUri: REDIRECT_URI };
}

function exchangeThrough(mock, run, { consent, record = mock.record } = {}) {
  const exchange = prepareExchange(mock, consent);

  return run(() => exchangeCode(record, exchange));
}

// A flow whose code the token endpoint answers with the fields given, beside an id_token with the nonce of that flow.
function prepareAnswered(mock, fields) {
  const { url, verifier } = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });
  const idToken = mock.createIdToken({}, { nonce: toCodeChallenge(verifier) });
  const { code } = mock.authorize(url, { answer: { body: { id_token: idToken, ...fields } } });

  return { code, verifier, redirectUri: REDIRECT_URI };
}

// The code the sheet of Sign in with Apple gave an app, and its exchange: "issuedTo" names another app the code is for.
function exchangeAppThrough(mock, run, { claims, clientId = BUNDLE_ID, issuedTo = clientId } = {}) {
  const code = mock.issueAppCode({ clientId: issuedTo, claims });

  return run(() => exchangeAppCode(mock.record, { code, clientId }));
}

function readIdTokenParts(mock, claims) {
  return mock.createIdToken(claims).split('.');
}

function readJwt(token) {
  const [header, claims] = token.split('.').slice(0, 2).map((part) => JSON.parse(decodeBase64Url(part).toString('utf8')));

  return { header, claims };
}

// What the record of the mock of Apple signs for a client while the timers of the test stand at NOW.
function toSecretClaims(mock, clientId) {
  return {
    iss: APPLE_SIGNING.teamId,
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + convertStringToSeconds(mock.record.clientSecretJwt.ttl),
    aud: mock.url,
    sub: clientId,
  };
}

function assertUpstreamFailure(error, reason, label = reason) {
  assert.ok(error instanceof AppError, `${label}: ${error}`);
  assert.equal(error.code, 'UPSTREAM_ERROR', label);
  assert.ok(error.cause instanceof UpstreamError, label);
  assert.equal(error.cause.reason, reason, label);

  return error.cause;
}

function assertInvalidAnswer(error, check, label = check) {
  const cause = assertUpstreamFailure(error, 'invalid-answer', label);

  assert.equal(cause.check, check, label);

  return cause;
}

// The error a call throws, for a test that looks at more of it than assert.throws() compares.
function errorOf(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }

  return assert.fail('The call was expected to throw');
}

function pickNames({ firstName, lastName }) {
  return { firstName, lastName };
}

async function buildAlertApp(t) {
  const receiver = await createAlertReceiver(t, accept);
  const fastify = await buildTestApp({
    env: { ...REDIS_DOWN_ENV, ...(await createDownEnv()), ...receiver.env.webhook },
    alert: { ...receiver.config.alert, throttleWindow: NO_THROTTLE },
  });

  t.after(() => fastify.close());

  return { fastify, receiver };
}

describe('assertOauthConfig: what it takes', () => {
  test('takes the config of the app, with and without credentials, and the mock provider of the tests as one more record', async (t) => {
    const mock = await createMockProvider(t);
    const env = {
      APP_OAUTH_GOOGLE_CLIENT_ID: 'google-client.apps.example.com',
      APP_OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      APP_OAUTH_TELEGRAM_CLIENT_ID: NUMERIC_CLIENT_ID,
      APP_OAUTH_TELEGRAM_CLIENT_SECRET: 'telegram-secret',
    };
    const { oauth } = createTestConfig({ env });

    assertTaken([
      createTestConfig().oauth,
      oauth,
      { ...oauth, providers: [...oauth.providers, mock.record] },
      withProviders(RECORD, { ...ENABLED_RECORD, id: 'corp-2' }),
      withProviders(),
    ]);
  });

  test('takes an id of lower-case letters, digits and "-" from a letter, up to the 32 characters of its column', () => {
    assertTaken(['a', 'corp-sso-2', 'x'.repeat(32), 'a-'].map((id) => withRecord({ id })));
  });
});

describe('assertOauthConfig: the record of a provider', () => {
  test('refuses any other id', () => {
    const ids = ['', 'Google', '1corp', '-corp', 'corp_sso', 'corp sso', 'corp.sso', 'x'.repeat(33), 'gооgle', 42, null, undefined];

    assertRefused(ids.map((id) => withRecord({ id })), /requires an id of lower-case letters, digits and "-" that starts with a letter, up to 32 characters$/);
  });

  test('refuses an id that is the name of an auth route, and two providers of one id', () => {
    assert.deepEqual(RESERVED_ROUTE_NAMES, ['me', 'providers', 'refresh', 'logout', 'login-dev', 'token']);
    assertRefused(RESERVED_ROUTE_NAMES.map((id) => withRecord({ id })), /requires an id that is not the name of an auth route: me, providers, refresh, logout, login-dev, token$/);
    assertRefused([withProviders(RECORD, ENABLED_RECORD)], /^config\.oauth holds two providers of the id "corp"$/);
  });

  test('refuses a provider without a name to show, or without issuers its id_token may name', () => {
    assertRefused(['', 42, undefined].map((name) => withRecord({ name })), /requires a name, which the sign-in button shows$/);
    assertRefused([[], [''], [42], 'https://sso.corp.example.com', undefined].map((issuers) => withRecord({ issuers })), /requires issuers/);
    assertRefused([withProviders('corp'), withProviders(null)], /^config\.oauth provider #0 requires a record$/);
  });

  test('takes an authorization and a token endpoint over https, and over http only on a loopback host', () => {
    const endpoints = ['https://sso.example.com/token', 'http://127.0.0.1:8080/token', 'http://127.4.5.6/token', 'http://localhost:8080/token', 'http://[::1]:8080/token'];

    assertTaken(endpoints.flatMap((url) => [withRecord({ tokenUrl: url }), withRecord({ authorizationUrl: url })]));
  });

  test('refuses an endpoint over http elsewhere, another scheme, credentials and what is not a URL', () => {
    const endpoints = [
      'http://sso.example.com/token',
      'http://10.0.0.5/token',
      'http://localhost.example.com/token',
      'ftp://sso.example.com/token',
      'https://anna:secret@sso.example.com/token',
      'sso.example.com/token',
      '',
      undefined,
    ];

    assertRefused(endpoints.map((tokenUrl) => withRecord({ tokenUrl })), /requires tokenUrl to be an https URL without credentials, http only on a loopback host$/);
    assertRefused(endpoints.map((authorizationUrl) => withRecord({ authorizationUrl })), /requires authorizationUrl to be an https URL/);
  });

  test('refuses a scope without openid, and a way of client authentication it does not know', () => {
    assertTaken(['openid', 'email openid profile'].map((scope) => withRecord({ scope })));
    assertRefused(['email profile', 'openidx email', 'OPENID', '', 42].map((scope) => withRecord({ scope })), /requires a scope that holds "openid": without it there is no id_token$/);
    assertRefused(['client_secret_jwt', 'basic', undefined].map((clientAuthentication) => withRecord({ clientAuthentication })), /requires clientAuthentication to be one of: client_secret_post, client_secret_basic$/);
  });

  test('takes claims of one name for subject, email, isEmailVerified and picture, and a name or a list of names for the names', () => {
    const claims = [
      { subject: 'sub' },
      { subject: 'id', firstName: 'given_name' },
      {
        subject: 'sub',
        email: 'email',
        isEmailVerified: 'email_verified',
        firstName: ['given_name', 'name'],
        lastName: ['family_name'],
        picture: 'picture',
      },
    ];

    assertTaken(claims.map((value) => withRecord({ claims: value, ...(value.picture && { pictureHosts: PICTURE_HOSTS }) })));
  });

  test('refuses any other claims, a key of another name included: its claim would go unread without a word', () => {
    const claims = [
      undefined,
      {},
      { subject: '' },
      { subject: ['sub'] },
      { subject: 'sub', email: ['email'] },
      { subject: 'sub', isEmailVerified: '' },
      { subject: 'sub', picture: ['picture'] },
      { subject: 'sub', picture: '' },
      { subject: 'sub', firstName: [] },
      { subject: 'sub', firstName: ['given_name', ''] },
      { subject: 'sub', lastName: 42 },
      { subject: 'sub', emailVerified: 'email_verified' },
      { subject: 'sub', avatar: 'picture' },
    ];

    assertRefused(claims.map((value) => withRecord({ claims: value, pictureHosts: PICTURE_HOSTS })), /requires claims of the keys subject, email, isEmailVerified, picture, firstName, lastName: subject, email, isEmailVerified and picture each the name of one claim/);
  });

  test('takes pictureHosts beside claims.picture: hostnames as a URL writes them, an address of this machine among them', () => {
    const lists = [['googleusercontent.com'], ['t.me', 'telesco.pe'], ['127.0.0.1'], ['localhost'], ['xn--80ak6aa92e.example']];

    assertTaken(lists.map((pictureHosts) => withRecord({ claims: PICTURE_CLAIMS, pictureHosts })));
  });

  test('refuses claims.picture without pictureHosts, and pictureHosts that are no list of hostnames in the form a URL writes them', () => {
    const lists = [
      undefined,
      null,
      [],
      'cdn.corp.example.com',
      [''],
      [42],
      ['Cdn.Corp.Example.com'],
      ['cdn.corp.example.com:443'],
      ['cdn.corp.example.com/avatars'],
      ['https://cdn.corp.example.com'],
      ['anna@cdn.corp.example.com'],
      ['cdn corp.example.com'],
      ['[::1]'],
      ['cdn.corp.example.com', ''],
    ];

    assertRefused(lists.map((pictureHosts) => withRecord({ claims: PICTURE_CLAIMS, pictureHosts })), /requires pictureHosts beside claims\.picture: a list of the hosts its picture may come from, each in lower case and without a port$/);
  });

  test('refuses pictureHosts without claims.picture: no picture would be fetched from them', () => {
    assertRefused([withRecord({ pictureHosts: PICTURE_HOSTS })], /^config\.oauth provider "corp" names pictureHosts without claims\.picture: no picture would be fetched from them$/);
  });

  test('takes pictureSize beside claims.picture: a pattern that compiles and a replacement with {size}, a "$" in it included', () => {
    const rules = [
      SIZE_RULE,
      { pattern: '=s\\d+(?=(?:-[a-z0-9]+)*$)', replacement: '=s{size}' },
      { pattern: 'w\\d+-h\\d+', replacement: 'w{size}-h{size}' },
      { pattern: 'size', replacement: '$&-{size}-$1' },
    ];

    assertTaken(rules.map((pictureSize) => withPictureSize(pictureSize)));
  });

  test('refuses pictureSize without claims.picture: there is no address of a picture to resize', () => {
    assertRefused([withRecord({ pictureSize: SIZE_RULE })], /^config\.oauth provider "corp" names pictureSize without claims\.picture: there is no address of a picture to resize$/);
  });

  test('refuses a pictureSize that is no plain object, and one that names a key it does not read', () => {
    assertRefused([null, 'size-{size}', [SIZE_RULE], 42].map((pictureSize) => withPictureSize(pictureSize)), /^config\.oauth provider "corp" requires pictureSize to be a plain object of pattern and replacement$/);
    assertRefused([withPictureSize({ ...SIZE_RULE, flags: 'i' })], /^config\.oauth provider "corp" names "flags" in pictureSize, which nothing reads: it takes pattern, replacement$/);
  });

  test('refuses a pattern that is no text, an empty one and one that does not compile', () => {
    const patterns = [undefined, null, 42, /size-\d+/, '', '(', 'size-[0-9', '*', 'a{2,1}'];

    assertRefused(patterns.map((pattern) => withPictureSize({ ...SIZE_RULE, pattern })), /^config\.oauth provider "corp" requires pictureSize\.pattern to be the source of a RegExp: a text that compiles, not empty$/);
  });

  test('refuses a replacement without {size}, where the size goes', () => {
    const replacements = [undefined, null, 512, '', 'size-512', 'size-$1', '{SIZE}', '{ size }'];

    assertRefused(replacements.map((replacement) => withPictureSize({ ...SIZE_RULE, replacement })), /^config\.oauth provider "corp" requires pictureSize\.replacement to be a text with "\{size\}" where the size goes$/);
  });

  test('refuses authorizationParams that are not a plain object of strings, or that name a parameter the flow sets', () => {
    assertTaken([{}, { prompt: 'login', hd: 'example.com' }].map((authorizationParams) => withRecord({ authorizationParams })));
    assertTaken([withRecord({ authorizationUrl: 'https://sso.corp.example.com/authorize?hd=example.com' })]);
    assertRefused([null, [], { prompt: 1 }, { prompt: null }].map((authorizationParams) => withRecord({ authorizationParams })), /requires authorizationParams to be a plain object of string values$/);
    FLOW_PARAMS.forEach((name) => {
      const message = new RegExp(`names "${name}" in authorizationParams or in the query of authorizationUrl: the flow sets it itself$`);

      assertRefused([
        withRecord({ authorizationParams: { [name]: 'value' } }),
        withRecord({ authorizationUrl: `https://sso.corp.example.com/authorize?${name}=value` }),
      ], message);
    });
  });

  test('refuses one credential without the other, naming both variables of env, and a credential that is not a text', () => {
    const halfMessage = /^config\.oauth provider "corp" has one credential without the other: set both APP_OAUTH_CORP_CLIENT_ID and APP_OAUTH_CORP_CLIENT_SECRET, or neither$/;

    assertRefused([withRecord({ clientId: 'corp-client' }), withRecord({ clientSecret: 'corp-secret' })], halfMessage);
    assertRefused([createTestConfig({ env: { APP_OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret' } }).oauth], /set both APP_OAUTH_GOOGLE_CLIENT_ID and APP_OAUTH_GOOGLE_CLIENT_SECRET, or neither$/);
    assertRefused([{ clientId: 42, clientSecret: 'corp-secret' }, { clientId: '', clientSecret: '' }].map((credentials) => withRecord(credentials)), /requires APP_OAUTH_CORP_CLIENT_ID and APP_OAUTH_CORP_CLIENT_SECRET to be non-empty strings$/);
  });
});

describe('assertOauthConfig: the section', () => {
  test('refuses a duration nobody can read and one of zero', () => {
    const { oauth } = createTestConfig();

    assert.throws(() => assertOauthConfig({ ...oauth, stateTtl: '10 minutes' }), /convertStringToMs\(value\) requires a number with a unit/);
    ['timeout', 'pictureTimeout'].forEach((key) => {
      assert.throws(() => assertOauthConfig({ ...oauth, [key]: '0s' }), { name: 'TypeError', message: 'config.oauth requires stateTtl, timeout, pictureTimeout to be above zero' }, key);
    });
  });

  test('refuses a path of the sign-in that isSafeRedirectPath refuses, and a success path inside the pages of signing in and out', () => {
    const { oauth } = createTestConfig();
    const paths = [
      { successPath: '//evil.example.com' },
      { successPath: 'https://evil.example.com' },
      { failurePath: '/auth/../login' },
      { signInSection: '' },
    ];

    paths.forEach((section) => {
      assert.throws(() => assertOauthConfig({ ...oauth, ...section }), { name: 'TypeError', message: /requires (successPath|failurePath|signInSection) to be a path of the site that isSafeRedirectPath\(\) takes$/ });
    });
    ['/auth/logout', '/auth', '/AUTH/', '/%61uth/login'].forEach((successPath) => {
      assert.throws(() => assertOauthConfig({ ...oauth, successPath }), { name: 'TypeError', message: 'config.oauth requires successPath outside signInSection' }, successPath);
    });
    assert.equal(assertOauthConfig({ ...oauth, successPath: '/authors' }), true);
  });

  test('refuses what is not the section with its list of providers', () => {
    [undefined, null, {}, { providers: {} }].forEach((oauthConfig) => {
      assert.throws(() => assertOauthConfig(oauthConfig), { name: 'TypeError', message: 'assertOauthConfig(oauthConfig) requires config.oauth with its list of providers' });
    });
  });
});

describe('assertOauthConfig: the Mini App', () => {
  test('takes miniApp null, the default of the config, and one that names a record whose claims read no email, with or without credentials', () => {
    const records = [{ ...RECORD, claims: { subject: 'id', firstName: 'first_name' } }, { ...ENABLED_RECORD, claims: { subject: 'id' } }];

    assert.equal(createTestConfig().oauth.miniApp.providerId, 'telegram');
    assertTaken([
      withMiniApp(null),
      createTestConfig().oauth,
      withMiniApp({ ...MINI_APP, maxAge: '0.5s', clockSkew: '1d' }),
      ...records.map((record) => withMiniApp({ ...MINI_APP, providerId: 'corp' }, withProviders(record))),
    ]);
  });

  test('refuses a miniApp that is neither null nor { providerId, maxAge, clockSkew }, one that names a key it does not read among them', () => {
    const values = [
      undefined,
      false,
      'telegram',
      [],
      [MINI_APP],
      new Map(Object.entries(MINI_APP)),
      { ...MINI_APP, enabled: true },
      { ...MINI_APP, providerID: 'telegram' },
    ];

    assertRefused(values.map((miniApp) => withMiniApp(miniApp)), MINI_APP_FORM_MESSAGE);
  });

  test('refuses a maxAge or a clockSkew of zero or below', () => {
    const changes = [{ maxAge: '0s' }, { maxAge: '-1h' }, { clockSkew: '0s' }, { clockSkew: '-1m' }];

    assertRefused(changes.map((change) => withMiniApp({ ...MINI_APP, ...change })), MINI_APP_DURATIONS_MESSAGE);
  });

  test('refuses a maxAge or a clockSkew nobody can read, a missing one among them', () => {
    const { maxAge, ...withoutMaxAge } = MINI_APP;
    const values = [
      { ...MINI_APP, maxAge: '1 hour' },
      { ...MINI_APP, maxAge: 3600 },
      { ...MINI_APP, clockSkew: '' },
      { ...MINI_APP, clockSkew: null },
      withoutMaxAge,
    ];

    assertRefused(values.map((miniApp) => withMiniApp(miniApp)), /^convertStringToMs\(value\) requires a number with a unit/);
  });

  test('refuses a providerId that names no record, a missing one among them, and names it', () => {
    const { providerId, ...withoutProviderId } = MINI_APP;

    assertRefused([withMiniApp({ ...MINI_APP, providerId: 'unknown' })], noRecordMessage('unknown'));
    assertRefused([withMiniApp(withoutProviderId)], noRecordMessage('undefined'));
    assertRefused([withMiniApp(MINI_APP, withProviders(ENABLED_RECORD))], noRecordMessage('telegram'));
  });

  test('refuses a record whose claims read an email or whether it is verified: a sign-in through the Mini App carries none, and would clear it', () => {
    const verifiedOnly = { ...RECORD, claims: { subject: 'sub', isEmailVerified: 'email_verified' } };

    assertRefused([withMiniApp({ ...MINI_APP, providerId: 'google' })], emailRecordMessage('google'));
    assertRefused([ENABLED_RECORD, verifiedOnly].map((record) => withMiniApp({ ...MINI_APP, providerId: 'corp' }, withProviders(record))), emailRecordMessage('corp'));
  });
});

describe('assertOauthConfig: a native app', () => {
  test('takes native off, an empty list as the config has it by default, and on with distinct deep links of an https host or a reverse-domain scheme', () => {
    assert.deepEqual(createTestConfig().oauth.native, { redirectUris: [], codeTtl: '1m' });
    assertTaken([
      createTestConfig().oauth,
      withNative({ redirectUris: NATIVE_LINKS }),
      withNative({ redirectUris: [NATIVE_LINKS[0]], codeTtl: '0.5s' }),
      createTestConfig({ env: { APP_NATIVE_REDIRECT_URIS: NATIVE_LINKS.join(', ') } }).oauth,
    ]);
  });

  test('refuses a native that is not { redirectUris, codeTtl }, one that names a key it does not read among them', () => {
    const values = [undefined, null, [], 'com.example.app:/oauth', { ...NATIVE, enabled: true }, { ...NATIVE, redirectURIs: [] }];

    assertRefused(values.map((native) => withNative(native, { isWhole: true })), NATIVE_FORM_MESSAGE);
  });

  test('refuses redirectUris that is no list, holds a deep link isNativeRedirectUri() refuses or the same one twice, a missing one among them', () => {
    const { redirectUris, ...withoutLinks } = NATIVE;
    const values = [
      { redirectUris: NATIVE_LINKS[0] },
      { redirectUris: ['http://link.example.com/native'] },
      { redirectUris: [['javascript', 'alert(1)'].join(':')] },
      { redirectUris: ['Com.Example.App:/oauth'] },
      { redirectUris: ['https://link.example.com/native?app=1'] },
      { redirectUris: [42] },
      { redirectUris: [NATIVE_LINKS[0], NATIVE_LINKS[0]] },
    ];

    assertRefused([...values.map((native) => withNative(native)), withNative(withoutLinks, { isWhole: true })], NATIVE_LINKS_MESSAGE);
  });

  test('refuses a codeTtl of zero or below, and one nobody can read', () => {
    assertRefused(['0s', '-1m'].map((codeTtl) => withNative({ codeTtl })), 'config.oauth.native requires codeTtl to be above zero');
    assertRefused(['1 minute', 60, undefined].map((codeTtl) => withNative({ codeTtl })), /^convertStringToMs\(value\) requires a number with a unit/);
  });
});

describe('assertOauthConfig: a record without openid, PKCE or a secret of env', () => {
  test('takes the record of Apple of the config with its key, with or without its client id, and a record of the tests that signs its secret and takes its answer by a form', () => {
    assertTaken([
      createTestConfig({ env: APPLE_KEY_ENV }).oauth,
      createTestConfig({ env: { ...APPLE_KEY_ENV, APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID } }).oauth,
      withProviders(SIGNING_RECORD),
      withProviders(SIGNING_ENABLED_RECORD),
    ]);
  });

  test('takes a scope without openid for a record with isOpenidOmitted, and refuses openid in it, which is for a record without', () => {
    assertTaken([...['name email', 'email', 'name'].map((scope) => withSigningRecord({ scope })), withRecord({ isOpenidOmitted: false })]);
    assertRefused(['openid name email', 'openid', 'name openid'].map((scope) => withSigningRecord({ scope })), 'config.oauth provider "corp" has isOpenidOmitted and requires a scope without "openid"');
    assertRefused([withRecord({ isOpenidOmitted: false, scope: 'name email' })], /requires a scope that holds "openid": without it there is no id_token$/);
  });

  test('takes isOpenidOmitted and isPkceSupported as booleans alone', () => {
    assertTaken([true, false].map((isPkceSupported) => withRecord({ isPkceSupported })));
    ['isOpenidOmitted', 'isPkceSupported'].forEach((key) => {
      assertRefused(['true', 1, 0, null].map((value) => withRecord({ [key]: value })), `config.oauth provider "corp" requires ${key} to be a boolean when it is given`);
    });
  });

  test('takes responseMode form_post, with PKCE or without it, and refuses any other', () => {
    assertTaken([withRecord({ responseMode: RESPONSE_MODE.FORM_POST }), withRecord({ responseMode: RESPONSE_MODE.FORM_POST, isPkceSupported: false })]);
    assertRefused(['query', 'fragment', 'FORM_POST', '', null, 42].map((responseMode) => withRecord({ responseMode })), 'config.oauth provider "corp" requires responseMode, when it is given, to be one of: form_post');
  });

  test('refuses a clientSecretJwt that is not { audience, ttl } with an audience, one that names a key it does not read among them', () => {
    const values = [
      null,
      'https://sso.corp.example.com',
      [],
      {},
      { ttl: '1h' },
      { audience: '', ttl: '1h' },
      { audience: 42, ttl: '1h' },
      { ...SIGNING_FIELDS.clientSecretJwt, algorithm: 'ES256' },
    ];

    assertRefused(values.map((clientSecretJwt) => withSigningRecord({ clientSecretJwt })), 'config.oauth provider "corp" requires clientSecretJwt to be { audience, ttl }: the "aud" and the life of the JWT it signs');
  });

  test('refuses a ttl of the client secret of zero or below, and one nobody can read, a missing one among them', () => {
    const { audience } = SIGNING_FIELDS.clientSecretJwt;

    assertRefused(['0s', '-1h'].map((ttl) => withSigningRecord({ clientSecretJwt: { audience, ttl } })), 'config.oauth provider "corp" clientSecretJwt requires ttl to be above zero');
    assertRefused(['1 hour', 3600, null, undefined].map((ttl) => withSigningRecord({ clientSecretJwt: { audience, ttl } })), /^convertStringToMs\(value\) requires a number with a unit/);
  });

  test('takes formName beside responseMode form_post: the field of the form and the dotted path of one name at least', () => {
    const forms = [
      SIGNING_FIELDS.formName,
      { field: 'user', firstName: 'name.firstName' },
      { field: 'user', lastName: 'name.lastName' },
      { field: 'profile', firstName: 'given' },
    ];

    assertTaken(forms.map((formName) => withSigningRecord({ formName })));
  });

  test('refuses a formName that is not { field, firstName, lastName } of texts with one path at least, one that names a key it does not read among them', () => {
    const forms = [
      null,
      'user',
      [],
      {},
      { field: 'user' },
      { field: '', firstName: 'name.firstName' },
      { field: 42, firstName: 'name.firstName' },
      { field: 'user', firstName: '' },
      { field: 'user', firstName: ['name', 'firstName'] },
      { field: 'user', firstName: 'name.firstName', lastName: null },
      { ...SIGNING_FIELDS.formName, middleName: 'name.middleName' },
    ];

    assertRefused(forms.map((formName) => withSigningRecord({ formName })), 'config.oauth provider "corp" requires formName to be { field, firstName, lastName }: the field of the form and the dotted paths of the names in its JSON, one of them at least');
  });

  test('refuses formName without responseMode form_post: no form comes to its callback', () => {
    const { responseMode, ...unposted } = SIGNING_RECORD;

    assertRefused([withProviders(unposted), withRecord({ formName: SIGNING_FIELDS.formName })], 'config.oauth provider "corp" names formName without responseMode "form_post": no form comes to its callback');
  });

  test('takes a revocationUrl over https, and over http only on a loopback host, and refuses any other', () => {
    const taken = ['https://sso.corp.example.com/revoke', 'http://127.0.0.1:8080/revoke', 'http://localhost/revoke', 'http://[::1]:8080/revoke'];
    const refused = ['http://sso.corp.example.com/revoke', 'ftp://sso.corp.example.com/revoke', 'https://anna:secret@sso.corp.example.com/revoke', 'sso.corp.example.com/revoke', '', null, 42];

    assertTaken(taken.map((revocationUrl) => withRecord({ revocationUrl })));
    assertRefused(refused.map((revocationUrl) => withRecord({ revocationUrl })), 'config.oauth provider "corp" requires revocationUrl to be an https URL without credentials, http only on a loopback host');
  });
});

describe('assertOauthConfig: the key that signs a client secret', () => {
  test('takes the three of the key or none: the key without a client id serves the apps alone, and any key of P-256 signs', () => {
    assertTaken([
      withProviders(SIGNING_RECORD),
      withSigningRecord(APPLE_SIGNING),
      withProviders(SIGNING_ENABLED_RECORD),
      withProviders({ ...SIGNING_ENABLED_RECORD, privateKey: encodeBase64Url(P256_KEY.privateKey) }),
    ]);
  });

  test('refuses a part of the key, with or without a client id, naming the three variables of env', () => {
    const parts = SIGNING_CREDENTIALS.flatMap((key) => [
      pick(APPLE_SIGNING, [key]),
      pick(APPLE_SIGNING, SIGNING_CREDENTIALS.filter((name) => name !== key)),
    ]);

    assertRefused(parts.flatMap((part) => [withSigningRecord(part), withSigningRecord({ ...part, clientId: APPLE_SERVICES_ID })]), KEY_PART_MESSAGE);
    assertRefused([createTestConfig({ env: pick(APPLE_KEY_ENV, ['APP_OAUTH_APPLE_TEAM_ID']) }).oauth], 'config.oauth provider "apple" has part of the key that signs its client secret: set APP_OAUTH_APPLE_TEAM_ID, APP_OAUTH_APPLE_KEY_ID and APP_OAUTH_APPLE_PRIVATE_KEY together, or none');
  });

  test('refuses a client id without the key that signs its secret', () => {
    assertRefused([withSigningRecord({ clientId: APPLE_SERVICES_ID })], `config.oauth provider "corp" has APP_OAUTH_CORP_CLIENT_ID without the key that signs its client secret: set ${CORP_KEY_NAMES} too`);
    assertRefused([createTestConfig({ env: { APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID } }).oauth], /^config\.oauth provider "apple" has APP_OAUTH_APPLE_CLIENT_ID without the key that signs its client secret/);
  });

  test('refuses a client secret beside a record that signs its own, given by env as well', () => {
    const records = [
      { ...SIGNING_RECORD, clientSecret: 'corp-secret' },
      { ...SIGNING_ENABLED_RECORD, clientSecret: 'corp-secret' },
      { ...SIGNING_RECORD, clientSecret: '' },
    ];
    const env = { ...APPLE_KEY_ENV, APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID, APP_OAUTH_APPLE_CLIENT_SECRET: 'apple-secret' };

    assertRefused(records.map((record) => withProviders(record)), 'config.oauth provider "corp" signs its client secret and reads no APP_OAUTH_CORP_CLIENT_SECRET: remove it');
    assertRefused([createTestConfig({ env }).oauth], 'config.oauth provider "apple" signs its client secret and reads no APP_OAUTH_APPLE_CLIENT_SECRET: remove it');
  });

  test('refuses a team id or a key id that is not ten upper-case letters and digits', () => {
    const ids = ['TEAM00001', 'TEAM0000001', 'team000001', 'TEAM-00001', 'TEAM 00001', 'ТЕАМ000001', '', 42];

    assertRefused(ids.flatMap((id) => [{ teamId: id }, { keyId: id }]).map((change) => withProviders({ ...SIGNING_ENABLED_RECORD, ...change })), KEY_FORM_MESSAGE);
  });

  test('refuses a private key that is not the PEM of a key of P-256 in base64url: the PEM as it is, its public half, a key of another curve or type', () => {
    const keys = [
      P256_KEY.privateKey,
      encodeBase64Url(P256_KEY.publicKey),
      encodeBase64Url(P384_KEY.privateKey),
      encodeBase64Url(ED25519_KEY.privateKey),
      encodeBase64Url('not a key'),
      '',
      42,
    ];

    assertRefused(keys.map((privateKey) => withProviders({ ...SIGNING_ENABLED_RECORD, privateKey })), KEY_FORM_MESSAGE);
  });

  test('refuses a client id beside the key that is no text, or an empty one', () => {
    assertRefused(['', 42].map((clientId) => withProviders({ ...SIGNING_ENABLED_RECORD, clientId })), 'config.oauth provider "corp" requires APP_OAUTH_CORP_CLIENT_ID to be a non-empty string');
  });

  test('refuses a client id over the 255 characters its revocation keeps, for a record with a revocationUrl alone', () => {
    const longest = 'c'.repeat(CLIENT_ID_MAX_LENGTH);
    const longer = `${longest}c`;
    const { revocationUrl, ...unrevoked } = SIGNING_ENABLED_RECORD;

    assertTaken([
      withProviders({ ...SIGNING_ENABLED_RECORD, clientId: longest }),
      withProviders({ ...unrevoked, clientId: longer }),
      withRecord({ clientId: longer, clientSecret: 'corp-secret' }),
    ]);
    assertRefused([
      withProviders({ ...SIGNING_ENABLED_RECORD, clientId: longer }),
      withRecord({ clientId: longer, clientSecret: 'corp-secret', revocationUrl }),
    ], 'config.oauth provider "corp" requires APP_OAUTH_CORP_CLIENT_ID of at most 255 characters, which its revocation keeps');
  });
});

describe('assertOauthConfig: the apps of Sign in with Apple', () => {
  test('takes appleNative off, an empty list as the config has it by default, whatever record it names and without the key of Apple', () => {
    assert.deepEqual(createTestConfig().oauth.appleNative, { providerId: 'apple', bundleIds: [] });
    assertTaken([
      createTestConfig().oauth,
      withAppleNative({ providerId: 'apple', bundleIds: [] }, withProviders(ENABLED_RECORD)),
      withAppleNative({ providerId: 'corp', bundleIds: [] }, withProviders(ENABLED_RECORD)),
      withAppleNative({ providerId: 'unknown', bundleIds: [] }),
    ]);
  });

  test('takes distinct bundle ids beside a record with the key that signs the secret of each app, with or without the client id of the site', () => {
    const env = { ...APPLE_KEY_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: `${BUNDLE_ID}, ${OTHER_BUNDLE_ID}` };
    const bundleIds = [BUNDLE_ID, 'com.example.app-beta', 'Com.Example.App2', 'a.b', `${'a'.repeat(CLIENT_ID_MAX_LENGTH - '.app'.length)}.app`];

    assert.deepEqual(createTestConfig({ env }).oauth.appleNative, { providerId: 'apple', bundleIds: [BUNDLE_ID, OTHER_BUNDLE_ID] });
    assertTaken([
      createTestConfig({ env }).oauth,
      createTestConfig({ env: { ...env, APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID } }).oauth,
      withAppleNative({ providerId: 'apple', bundleIds }),
    ]);
  });

  test('refuses an appleNative that is not { providerId, bundleIds }, one that names a key it does not read among them', () => {
    const values = [undefined, null, [], 'apple', [BUNDLE_ID], { providerId: 'apple', bundleIds: [], enabled: true }, { providerId: 'apple', bundleIDs: [] }];

    assertRefused(values.map((appleNative) => withAppleNative(appleNative)), APPLE_NATIVE_FORM_MESSAGE);
  });

  test('refuses bundleIds that is no list, holds what is no bundle id or the same one twice, a missing one among them', () => {
    const values = [
      BUNDLE_ID,
      ['com'],
      [''],
      ['com.'],
      ['.com.example'],
      ['com..example'],
      ['com.example_app'],
      ['com.example app'],
      ['com.exämple.app'],
      [`${'a'.repeat(CLIENT_ID_MAX_LENGTH - '.app'.length + 1)}.app`],
      [42],
      [BUNDLE_ID, BUNDLE_ID],
    ];

    assertRefused([...values.map((bundleIds) => withAppleNative({ providerId: 'apple', bundleIds })), withAppleNative({ providerId: 'apple' })], BUNDLE_IDS_MESSAGE);
  });

  test('refuses bundle ids beside a providerId of a record that does not sign its client secret, or of none', () => {
    assertRefused([withAppleNative({ providerId: 'corp', bundleIds: [BUNDLE_ID] }, withProviders(ENABLED_RECORD))], 'config.oauth.appleNative requires providerId to name a provider of config.oauth that signs its client secret, got "corp"');
    assertRefused([withAppleNative({ providerId: 'unknown', bundleIds: [BUNDLE_ID] })], 'config.oauth.appleNative requires providerId to name a provider of config.oauth that signs its client secret, got "unknown"');
  });

  test('refuses bundle ids beside the record of Apple without the key that signs the secret of each app', () => {
    assertRefused([createTestConfig({ env: { APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_ID } }).oauth], 'config.oauth.appleNative lists bundle ids without the key that signs the client secret of an app: set APP_OAUTH_APPLE_TEAM_ID, APP_OAUTH_APPLE_KEY_ID and APP_OAUTH_APPLE_PRIVATE_KEY');
  });

  test('refuses the client id of the site among the bundle ids: the route of an app checks no state and no nonce', () => {
    const env = { ...APPLE_KEY_ENV, APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID, APP_OAUTH_APPLE_BUNDLE_IDS: `${BUNDLE_ID}, ${APPLE_SERVICES_ID}` };

    assertRefused([createTestConfig({ env }).oauth], 'config.oauth.appleNative lists the client id of the site, APP_OAUTH_APPLE_CLIENT_ID, among the bundle ids of the apps: it takes the bundle id of an app alone');
  });
});

describe('findProvider', () => {
  test('gives the record of an id, with or without credentials, and null, never undefined, for an id no record has', () => {
    const oauthConfig = withProviders(ENABLED_RECORD, { ...RECORD, id: 'corp-off' });

    assert.equal(findProvider(oauthConfig, 'corp'), oauthConfig.providers[0]);
    assert.equal(findProvider(oauthConfig, 'corp-off'), oauthConfig.providers[1]);
    assert.equal(findEnabledProvider(oauthConfig, 'corp-off'), null);
    ['unknown', 'CORP', '', undefined, null].forEach((id) => assert.equal(findProvider(oauthConfig, id), null, String(id)));
    assert.equal(findProvider(withProviders(), 'corp'), null);
  });
});

describe('hasSigningKey and hasClientSecret', () => {
  test('hasSigningKey: the three of the key beside a record that signs its client secret, with or without its client id', () => {
    assert.equal(hasSigningKey(SIGNING_ENABLED_RECORD), true);
    assert.equal(hasSigningKey({ ...SIGNING_RECORD, ...APPLE_SIGNING }), true);
  });

  test('hasSigningKey: false for a part of the key, for a record that does not sign its secret, and for no record', () => {
    const records = [
      SIGNING_RECORD,
      ...SIGNING_CREDENTIALS.flatMap((key) => [null, ''].map((value) => ({ ...SIGNING_ENABLED_RECORD, [key]: value }))),
      { ...ENABLED_RECORD, ...APPLE_SIGNING },
      null,
      undefined,
    ];

    records.forEach((record) => assert.equal(hasSigningKey(record), false, JSON.stringify(record)));
  });

  test('hasClientSecret: the secret of env for a record that does not sign one, and the key alone for a record that does', () => {
    const cases = [
      [ENABLED_RECORD, true],
      [RECORD, false],
      [{ ...ENABLED_RECORD, clientSecret: '' }, false],
      [SIGNING_ENABLED_RECORD, true],
      [{ ...SIGNING_RECORD, ...APPLE_SIGNING }, true],
      [{ ...SIGNING_RECORD, clientId: APPLE_SERVICES_ID, clientSecret: 'corp-secret' }, false],
      [{ ...SIGNING_ENABLED_RECORD, privateKey: null }, false],
      [null, false],
      [undefined, false],
    ];

    cases.forEach(([record, expected]) => assert.equal(hasClientSecret(record), expected, JSON.stringify(record)));
  });
});

describe('listEnabledProviders and findEnabledProvider', () => {
  test('give the providers with both credentials alone, in the order of the config', () => {
    const second = { ...ENABLED_RECORD, id: 'corp-2' };
    const oauthConfig = withProviders(ENABLED_RECORD, { ...RECORD, id: 'corp-off' }, second);

    assert.deepEqual(listEnabledProviders(oauthConfig).map((provider) => provider.id), ['corp', 'corp-2']);
    assert.equal(findEnabledProvider(oauthConfig, 'corp-2'), oauthConfig.providers[2]);
    assert.equal(findEnabledProvider(oauthConfig, 'corp-off'), null);
    assert.equal(findEnabledProvider(oauthConfig, 'unknown'), null);
    assert.deepEqual(listEnabledProviders(createOauthConfig({})), []);
  });

  test('give a record that signs its client secret for its client id and its key: the key alone serves apps, and a secret of env signs nobody in', () => {
    const oauthConfig = withProviders(
      SIGNING_ENABLED_RECORD,
      { ...SIGNING_RECORD, id: 'corp-key', ...APPLE_SIGNING },
      { ...SIGNING_RECORD, id: 'corp-client', clientId: APPLE_SERVICES_ID },
      {
        ...SIGNING_RECORD,
        id: 'corp-secret',
        clientId: APPLE_SERVICES_ID,
        clientSecret: 'corp-secret',
      },
    );
    const { oauth } = createTestConfig({ env: { ...APPLE_KEY_ENV, APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID } });

    assert.deepEqual(listEnabledProviders(oauthConfig).map((provider) => provider.id), ['corp']);
    ['corp-key', 'corp-client', 'corp-secret'].forEach((id) => assert.equal(findEnabledProvider(oauthConfig, id), null, id));
    assert.deepEqual(listEnabledProviders(oauth).map((provider) => provider.id), ['apple']);
    assert.equal(findEnabledProvider(oauth, 'apple'), findProvider(oauth, 'apple'));
    assert.equal(findEnabledProvider(createTestConfig({ env: APPLE_KEY_ENV }).oauth, 'apple'), null);
  });
});

describe('createAuthorization', () => {
  test('sends the browser to the authorization endpoint with the parameters of the record and those of the flow, PKCE S256 among them', () => {
    const { url, state, verifier } = createAuthorization(ENABLED_RECORD, { redirectUri: REDIRECT_URI });
    const address = new URL(url);

    assert.equal(`${address.origin}${address.pathname}`, ENABLED_RECORD.authorizationUrl);
    assert.deepEqual(Object.fromEntries(address.searchParams), {
      prompt: 'login',
      response_type: 'code',
      client_id: 'corp-client',
      redirect_uri: REDIRECT_URI,
      scope: 'openid email',
      state,
      code_challenge: sha256(verifier, 'base64url'),
      code_challenge_method: 'S256',
    });
    [state, verifier].forEach((value) => {
      assert.equal(value.length, VERIFIER_LENGTH);
      assert.equal(isBase64Url(value), true);
    });
  });

  test('gives a new state and verifier to every authorization, and keeps the query of the authorization URL', () => {
    const record = { ...ENABLED_RECORD, authorizationUrl: 'https://sso.corp.example.com/authorize?hd=example.com' };
    const [first, second] = [1, 2].map(() => createAuthorization(record, { redirectUri: REDIRECT_URI }));

    assert.notEqual(first.state, second.state);
    assert.notEqual(first.verifier, second.verifier);
    assert.notEqual(first.state, first.verifier);
    assert.equal(new URL(first.url).searchParams.get('hd'), 'example.com');
  });

  test('binds the code of a record without PKCE by a nonce, the S256 of the verifier, with no challenge, and asks for the response_mode of the record', () => {
    const { url, state, verifier } = createAuthorization(SIGNING_ENABLED_RECORD, { redirectUri: REDIRECT_URI });

    assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
      prompt: 'login',
      response_type: 'code',
      client_id: APPLE_SERVICES_ID,
      redirect_uri: REDIRECT_URI,
      scope: 'name email',
      state,
      response_mode: 'form_post',
      nonce: toCodeChallenge(verifier),
    });
  });

  test('writes a space of the query as %20, which Apple takes in a scope where it refuses "+", and a "+" of a value as %2B', () => {
    const record = { ...SIGNING_ENABLED_RECORD, authorizationParams: { login_hint: 'anna+apple@example.com' } };
    const [signing, pkce] = [record, ENABLED_RECORD].map((provider) => new URL(createAuthorization(provider, { redirectUri: REDIRECT_URI }).url));

    assert.match(signing.search, /[?&]scope=name%20email(?:&|$)/);
    assert.match(pkce.search, /[?&]scope=openid%20email(?:&|$)/);
    assert.match(signing.search, /[?&]login_hint=anna%2Bapple%40example\.com(?:&|$)/);
    assert.equal(signing.searchParams.get('login_hint'), 'anna+apple@example.com');
    [signing, pkce].forEach((address) => assert.equal(address.search.includes('+'), false, address.search));
  });

  test('requires a provider with both credentials and the address of its callback', () => {
    const signingRecords = [{ ...SIGNING_RECORD, clientId: APPLE_SERVICES_ID }, { ...SIGNING_RECORD, ...APPLE_SIGNING }];

    [RECORD, { ...RECORD, clientId: 'corp-client' }, ...signingRecords, null].forEach((record) => {
      assert.throws(() => createAuthorization(record, { redirectUri: REDIRECT_URI }), { name: 'TypeError', message: /requires the record of a provider with both credentials$/ });
    });
    [undefined, '/api/v1/auth/corp/callback', 'ftp://app.test/callback'].forEach((redirectUri) => {
      assert.throws(() => createAuthorization(ENABLED_RECORD, { redirectUri }), { name: 'TypeError', message: /requires redirectUri, the address of its callback$/ });
    });
  });
});

describe('toCodeChallenge', () => {
  test('gives the S256 challenge of a verifier, as RFC 7636 computes it in its example and createAuthorization() sends it', () => {
    const { url, verifier } = createAuthorization(ENABLED_RECORD, { redirectUri: REDIRECT_URI });

    assert.equal(toCodeChallenge(RFC_VERIFIER), RFC_CHALLENGE);
    assert.equal(new URL(url).searchParams.get('code_challenge'), toCodeChallenge(verifier));
    assert.equal(toCodeChallenge(verifier), sha256(verifier, 'base64url'));
  });

  test('takes a verifier of RFC 7636: 43 to 128 of its unreserved characters, every one of them', () => {
    const verifiers = [
      'a'.repeat(CODE_VERIFIER_MIN_LENGTH),
      'a'.repeat(CODE_VERIFIER_MAX_LENGTH),
      VERIFIER_ALPHABET,
      VERIFIER_ALPHABET.slice(0, CODE_VERIFIER_MIN_LENGTH),
    ];

    assert.deepEqual([CODE_VERIFIER_MIN_LENGTH, CODE_VERIFIER_MAX_LENGTH], [43, 128]);
    verifiers.forEach((verifier) => {
      assert.equal(CODE_VERIFIER_REGEXP.test(verifier), true, verifier);
      assert.equal(toCodeChallenge(verifier).length, VERIFIER_LENGTH, verifier);
    });
  });

  test('refuses any other verifier: shorter or longer, with a character outside the set, and what is no text', () => {
    const texts = [
      'a'.repeat(CODE_VERIFIER_MIN_LENGTH - 1),
      'a'.repeat(CODE_VERIFIER_MAX_LENGTH + 1),
      `${RFC_VERIFIER}+`,
      `${RFC_VERIFIER}/`,
      `${RFC_VERIFIER}=`,
      `${RFC_VERIFIER} `,
      `${RFC_VERIFIER}é`,
      '',
    ];

    texts.forEach((verifier) => assert.equal(CODE_VERIFIER_REGEXP.test(verifier), false, verifier));
    [...texts, undefined, null, 42, { toString: () => RFC_VERIFIER }].forEach((verifier) => {
      assert.throws(() => toCodeChallenge(verifier), { name: 'TypeError', message: /^toCodeChallenge\(verifier\) requires a verifier of RFC 7636: 43 to 128 characters/ }, String(verifier));
    });
  });
});

describe('exchangeCode: a code the provider takes', () => {
  test('gives the claims of the id_token and no grant for a record without revocationUrl, for a form with the code, the verifier, the redirect_uri and the credentials in the body', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const exchange = prepareExchange(mock, { claims: { sub: 'subject-1', email: 'anna@example.com' } });
    const { claims, grant } = await run(() => exchangeCode(mock.record, exchange));
    const [request] = mock.requests;

    assert.equal(grant, null);
    assert.equal(claims.sub, 'subject-1');
    assert.equal(claims.email, 'anna@example.com');
    assert.equal(claims.iss, mock.url);
    assert.equal(claims.aud, 'mock-client');
    assert.deepEqual([request.method, request.path], ['POST', '/token']);
    assert.equal(request.headers.accept, 'application/json');
    assert.equal(request.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(request.headers.authorization, undefined);
    assert.deepEqual(request.form, {
      grant_type: 'authorization_code',
      code: exchange.code,
      redirect_uri: REDIRECT_URI,
      code_verifier: exchange.verifier,
      client_id: 'mock-client',
      client_secret: 'mock-secret',
    });
  });

  test('sends client_secret_basic credentials in a Basic header, each form-encoded first, and no secret in the body', async (t) => {
    const { run } = openContext();
    const clientId = 'corp:client id+1';
    const clientSecret = 'secret/=%&~';
    const mock = await createMockProvider(t, { clientAuthentication: CLIENT_AUTHENTICATION.BASIC, clientId, clientSecret });
    const { claims } = await exchangeThrough(mock, run, { consent: { claims: { sub: 'subject-2' } } });
    const [request] = mock.requests;
    const encoded = Buffer.from('corp%3Aclient+id%2B1:secret%2F%3D%25%26%7E').toString('base64');

    assert.equal(claims.sub, 'subject-2');
    assert.equal(request.headers.authorization, `Basic ${encoded}`);
    assert.equal(request.form.client_id, clientId);
    assert.equal(Object.hasOwn(request.form, 'client_secret'), false);
  });

  test('logs the call once as the service oauth-<id>, with its masked address and status, and none of its secrets', async (t) => {
    const { run, sink } = openContext();
    const mock = await createMockProvider(t);
    const exchange = prepareExchange(mock);

    await run(() => exchangeCode(mock.record, exchange));

    const lines = findLogLines(sink, REQUEST_MESSAGE);
    const written = JSON.stringify(sink.lines);

    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, LOG_LEVEL.INFO);
    assert.deepEqual({ ...lines[0].upstream, durationMs: 0 }, {
      service: 'oauth-mock',
      method: 'POST',
      url: `${mock.url}/token`,
      status: 200,
      durationMs: 0,
    });
    [exchange.code, exchange.verifier, mock.record.clientSecret].forEach((secret) => assert.equal(written.includes(secret), false));
  });

  test('takes config.oauth.timeout: a token endpoint that does not answer in it fails with "timeout"', async (t) => {
    const { run } = openContext({ oauth: { timeout: SHORT_TIMEOUT } });
    const mock = await createMockProvider(t);
    const { result: error, durationMs } = await timeIt(() => rejectionOf(exchangeThrough(mock, run, { consent: { answer: { isHanging: true } } })));

    assertUpstreamFailure(error, 'timeout');
    assert.equal(error.cause.service, 'oauth-mock');
    assert.ok(durationMs < QUICK_MS, `${durationMs} ms`);
  });

  test('fails with "network" when nothing listens on the token endpoint', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const record = { ...mock.record, tokenUrl: `http://127.0.0.1:${await getFreePort()}/token` };
    const error = await rejectionOf(exchangeThrough(mock, run, { record }));

    assert.equal(assertUpstreamFailure(error, 'network').code, 'ECONNREFUSED');
  });

  test('requires a provider with both credentials, a code, a verifier and a redirectUri', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const exchange = prepareExchange(mock);

    await assert.rejects(run(() => exchangeCode({ ...mock.record, clientSecret: null }, exchange)), { name: 'TypeError', message: /requires the record of a provider with both credentials$/ });
    await Promise.all(['code', 'verifier', 'redirectUri'].map((key) => assert.rejects(run(() => exchangeCode(mock.record, { ...exchange, [key]: '' })), {
      name: 'TypeError',
      message: /requires the code of the callback, the verifier of its flow and the redirectUri of its authorization$/,
    }, key)));
    assert.deepEqual(mock.requests, []);
  });
});

describe('exchangeCode: a refusal', () => {
  test('answers invalid_grant with AUTHENTICATION_ERROR in any status: a spent code, a verifier of another flow, a 400 and a 200', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const spent = prepareExchange(mock);
    const other = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });

    await run(() => exchangeCode(mock.record, spent));

    const errors = await Promise.all([
      rejectionOf(run(() => exchangeCode(mock.record, spent))),
      rejectionOf(run(() => exchangeCode(mock.record, { ...prepareExchange(mock), verifier: other.verifier }))),
      rejectionOf(exchangeThrough(mock, run, { consent: { answer: { status: 400, body: { error: 'invalid_grant' } } } })),
      rejectionOf(exchangeThrough(mock, run, { consent: { answer: { status: 200, body: { error: 'invalid_grant' } } } })),
    ]);

    errors.forEach((error, index) => {
      assert.ok(error instanceof AppError, String(index));
      assert.equal(error.code, 'AUTHENTICATION_ERROR', String(index));
      assert.equal(error.cause.providerError, 'invalid_grant', String(index));
      assert.equal(error.cause.service, 'oauth-mock', String(index));
    });
    assert.deepEqual(errors.map((error) => [error.cause.reason, error.cause.status]), [['status', 400], ['status', 400], ['status', 400], ['invalid-answer', 200]]);
    assert.equal(ERROR_CATALOG.AUTHENTICATION_ERROR.isAlertable, false);
  });

  test('raises no alert for invalid_grant: the first alert at the receiver is that of a route that fails after it', async (t) => {
    const mock = await createMockProvider(t);
    const { fastify, receiver } = await buildAlertApp(t);
    const exchange = prepareExchange(mock, { answer: { status: 400, body: { error: 'invalid_grant', error_description: REFUSAL_DESCRIPTION } } });

    fastify.get('/spent', async () => exchangeCode(mock.record, exchange));
    fastify.get('/boom', async () => {
      throw new Error('Route failed');
    });

    const spent = await fastify.inject('/spent');

    await fastify.inject('/boom');
    await waitFor(() => receiver.requests.length > 0, 'the alert of the failed route');

    assert.equal(spent.statusCode, 401);
    assert.equal(spent.json().code, 'AUTHENTICATION_ERROR');
    assert.deepEqual(readUrls(receiver), ['https://app.test/boom']);
  });

  test('answers any other refusal with UPSTREAM_ERROR "status", its status and OAuth error, with an alert, and nothing of its description', async (t) => {
    const mock = await createMockProvider(t);
    const { fastify, receiver } = await buildAlertApp(t);
    const exchange = prepareExchange(mock);

    fastify.get('/refused', async () => exchangeCode({ ...mock.record, clientSecret: 'another-secret' }, exchange));

    const response = await fastify.inject('/refused');
    const [alert] = await waitFor(() => receiver.requests.length > 0 && receiver.requests, 'the alert of the refusal');
    const { cause } = readBlock(alert.body, 'Error');

    assert.equal(response.statusCode, 502);
    assert.deepEqual(readTitles(receiver), [UPSTREAM_ERROR_TITLE]);
    assert.deepEqual(pick(cause, ['type', 'message', 'reason', 'service', 'method', 'url', 'status', 'providerError']), {
      type: 'UpstreamError',
      message: 'The upstream answered with a status that is not a success',
      reason: 'status',
      service: 'oauth-mock',
      method: 'POST',
      url: `${mock.url}/token`,
      status: 401,
      providerError: 'invalid_client',
    });
    assert.equal(JSON.stringify(alert.body).includes(REFUSAL_DESCRIPTION), false);
    assert.equal(JSON.stringify(alert.body).includes('another-secret'), false);
  });

  test('answers a 200 with an error member with UPSTREAM_ERROR "invalid-answer" of the check "error", and takes a null error for none', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const answers = [
      { body: { error: 'invalid_request', error_description: REFUSAL_DESCRIPTION } },
      { body: { error: { code: 400, message: REFUSAL_DESCRIPTION } } },
    ];
    const errors = await Promise.all(answers.map((answer) => rejectionOf(exchangeThrough(mock, run, { consent: { answer } }))));
    const { claims } = await exchangeThrough(mock, run, { consent: { answer: { body: { error: null, id_token: mock.createIdToken({ sub: 'subject-3' }) } } } });

    assert.deepEqual(errors.map((error) => assertInvalidAnswer(error, 'error').providerError), ['invalid_request', undefined]);
    errors.forEach((error) => assert.equal(JSON.stringify(serializeError(error)).includes(REFUSAL_DESCRIPTION), false));
    assert.equal(claims.sub, 'subject-3');
  });

  test('keeps the OAuth error out of the error when it breaks the syntax of RFC 6749 or is longer than 64 characters', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const values = ['say "no"', 'back\\slash', 'tab\there', 'é', 'x'.repeat(65), '', 42, 'x'.repeat(64)];
    const errors = await Promise.all(values.map((error) => rejectionOf(exchangeThrough(mock, run, { consent: { answer: { status: 400, body: { error } } } }))));

    assert.deepEqual(errors.map((error) => assertUpstreamFailure(error, 'status').providerError), [...values.slice(0, -1).map(() => undefined), 'x'.repeat(64)]);
  });

  test('answers a refusal without JSON by its status, and a success that is not a JSON object with "invalid-answer" of the check "json"', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const refusal = await rejectionOf(exchangeThrough(mock, run, { consent: { answer: { status: 503, body: 'Service Unavailable' } } }));
    const bodies = ['<html>Sign in</html>', '', '[1]', 'null', '"id_token"'];
    const errors = await Promise.all(bodies.map((body) => rejectionOf(exchangeThrough(mock, run, { consent: { answer: { body } } }))));

    assert.equal(assertUpstreamFailure(refusal, 'status').status, 503);
    errors.forEach((error, index) => assert.equal(assertInvalidAnswer(error, 'json', bodies[index]).status, 200));
  });
});

describe('exchangeCode: the id_token', () => {
  test('refuses an answer without an id_token, and one that is not three base64url parts with a JSON object in the middle', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const [header, payload, signature] = readIdTokenParts(mock);
    const tokens = [
      undefined,
      42,
      '',
      `${header}.${payload}`,
      `${header}.${payload}.${signature}.${signature}`,
      `${header}.${payload}.`,
      `${header}.${payload}=.${signature}`,
      `${header}.${payload}.sig+nature`,
      `${header}.${encodeBase64Url('{"sub":')}.${signature}`,
      `${header}.${encodeBase64Url('[1]')}.${signature}`,
      `${header}.${encodeBase64Url('"text"')}.${signature}`,
    ];
    const errors = await Promise.all(tokens.map((token) => rejectionOf(exchangeThrough(mock, run, { consent: { answer: { body: { id_token: token, token_type: 'Bearer' } } } }))));

    errors.forEach((error, index) => assertInvalidAnswer(error, 'id_token', String(tokens[index])));
  });

  test('takes an issuer of its list alone', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const record = { ...mock.record, issuers: ['https://first.example.com', 'accounts.mock.test'] };
    const { claims } = await exchangeThrough(mock, run, { record, consent: { claims: { iss: 'accounts.mock.test' } } });
    const errors = await Promise.all(['https://evil.example.com', undefined, `${mock.url}/`, ['accounts.mock.test']].map((iss) => rejectionOf(exchangeThrough(mock, run, { record, consent: { claims: { iss } } }))));

    assert.equal(claims.iss, 'accounts.mock.test');
    errors.forEach((error) => assertInvalidAnswer(error, 'iss'));
  });

  test('takes an audience that is the client id, as a text, as a number Telegram writes, or alone in a list', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t, { clientId: NUMERIC_CLIENT_ID });
    const audiences = [NUMERIC_CLIENT_ID, Number(NUMERIC_CLIENT_ID), [NUMERIC_CLIENT_ID], [Number(NUMERIC_CLIENT_ID), NUMERIC_CLIENT_ID]];
    const results = await Promise.all(audiences.map((aud) => exchangeThrough(mock, run, { consent: { claims: { aud } } })));

    assert.deepEqual(results.map(({ claims }) => claims.aud), audiences);
  });

  test('takes other audiences in a list only beside an azp of the client id, and refuses any other audience', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t, { clientId: NUMERIC_CLIENT_ID });
    const taken = [
      { aud: [NUMERIC_CLIENT_ID, 'other-client'], azp: NUMERIC_CLIENT_ID },
      { aud: ['other-client', Number(NUMERIC_CLIENT_ID)], azp: Number(NUMERIC_CLIENT_ID) },
    ];
    const refused = [
      { aud: 'other-client' },
      { aud: undefined },
      { aud: 1234567891 },
      { aud: [] },
      { aud: [NUMERIC_CLIENT_ID, 'other-client'] },
      { aud: [NUMERIC_CLIENT_ID, 'other-client'], azp: 'other-client' },
      { aud: ['other-client'], azp: NUMERIC_CLIENT_ID },
      { aud: { id: NUMERIC_CLIENT_ID } },
    ];
    const results = await Promise.all(taken.map((claims) => exchangeThrough(mock, run, { consent: { claims } })));
    const errors = await Promise.all(refused.map((claims) => rejectionOf(exchangeThrough(mock, run, { consent: { claims } }))));

    assert.equal(results.length, taken.length);
    errors.forEach((error, index) => assertInvalidAnswer(error, 'aud', JSON.stringify(refused[index])));
  });

  test('takes an azp only of the client id, also beside a single audience', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const { claims } = await exchangeThrough(mock, run, { consent: { claims: { azp: 'mock-client' } } });
    const errors = await Promise.all(['other-client', null, ['mock-client']].map((azp) => rejectionOf(exchangeThrough(mock, run, { consent: { claims: { azp } } }))));

    assert.equal(claims.azp, 'mock-client');
    errors.forEach((error) => assertInvalidAnswer(error, 'azp'));
  });

  test('refuses an id_token without an exp, with one that is no number, and with one that is not above now', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });

    const { run } = openContext();
    const mock = await createMockProvider(t);
    const { claims } = await exchangeThrough(mock, run, { consent: { claims: { exp: NOW_SECONDS + 1 } } });
    const values = [undefined, NOW_SECONDS, NOW_SECONDS - 1, String(NOW_SECONDS + 600), null];
    const errors = await Promise.all(values.map((exp) => rejectionOf(exchangeThrough(mock, run, { consent: { claims: { exp } } }))));

    assert.equal(claims.exp, NOW_SECONDS + 1);
    errors.forEach((error, index) => assertInvalidAnswer(error, 'exp', String(values[index])));
  });

  test('names the call in every such failure: its service, method, masked address, status and duration', async (t) => {
    const { run } = openContext();
    const mock = await createMockProvider(t);
    const error = await rejectionOf(exchangeThrough(mock, run, { consent: { claims: { iss: 'https://evil.example.com' } } }));
    const cause = assertInvalidAnswer(error, 'iss');

    assert.deepEqual({ ...cause, durationMs: 0 }, {
      reason: 'invalid-answer',
      service: 'oauth-mock',
      method: 'POST',
      url: `${mock.url}/token`,
      status: 200,
      durationMs: 0,
      check: 'iss',
    });
  });
});

describe('exchangeCode: a record that signs its client secret, without PKCE', () => {
  test('authenticates by an ES256 JWT the provider takes: the kid of the key, the team as iss, the client as sub, the audience of the record and the ttl from iat to exp', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });

    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const { claims } = await exchangeThrough(mock, run, { consent: { claims: { sub: 'subject-6' } } });
    const [request] = mock.requests;

    assert.equal(claims.sub, 'subject-6');
    assert.equal(request.headers.authorization, undefined);
    assert.deepEqual(readJwt(request.form.client_secret), {
      header: { alg: 'ES256', typ: 'JWT', kid: APPLE_SIGNING.keyId },
      claims: toSecretClaims(mock, APPLE_SERVICES_ID),
    });
  });

  test('sends the code and the redirect_uri without a code_verifier, and gives the grant of the refresh token of the answer for the client of the site', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const exchange = prepareExchange(mock);
    const { grant } = await run(() => exchangeCode(mock.record, exchange));
    const answered = await run(() => exchangeCode(mock.record, prepareAnswered(mock, { refresh_token: 'refresh-token-1' })));
    const [request] = mock.requests;

    assert.deepEqual(request.form, {
      grant_type: 'authorization_code',
      code: exchange.code,
      redirect_uri: REDIRECT_URI,
      client_id: APPLE_SERVICES_ID,
      client_secret: request.form.client_secret,
    });
    assert.equal(grant.clientId, APPLE_SERVICES_ID);
    assert.match(grant.refreshToken, TOKEN_REGEXP);
    assert.deepEqual(answered.grant, { clientId: APPLE_SERVICES_ID, refreshToken: 'refresh-token-1' });
  });

  test('gives grant null for a record without revocationUrl, and for a refresh token over the 1024 characters of its column or with a character outside printable ASCII', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const { revocationUrl, ...unrevoked } = mock.record;
    const longest = 'r'.repeat(REFRESH_TOKEN_MAX_LENGTH);
    const kept = ['!~', longest];
    const dropped = [`${longest}r`, 'refresh token', 'refresh\ttoken', 'tökén', '', 42, null];
    const results = await Promise.all([...kept, ...dropped].map((token) => run(() => exchangeCode(mock.record, prepareAnswered(mock, { refresh_token: token })))));
    const unrevokedResult = await exchangeThrough(mock, run, { record: unrevoked });

    assert.deepEqual(results.map(({ grant }) => grant), [
      ...kept.map((refreshToken) => ({ clientId: APPLE_SERVICES_ID, refreshToken })),
      ...dropped.map(() => null),
    ]);
    assert.equal(unrevokedResult.grant, null);
  });

  test('answers a verifier of another flow, so a nonce of another flow, with AUTHENTICATION_ERROR of the check "nonce", and an id_token without a nonce or with one that is no text too', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const other = createAuthorization(mock.record, { redirectUri: REDIRECT_URI });
    const nonces = [toCodeChallenge(other.verifier), undefined, null, 42];
    const errors = await Promise.all([
      rejectionOf(run(() => exchangeCode(mock.record, { ...prepareExchange(mock), verifier: other.verifier }))),
      ...nonces.map((nonce) => rejectionOf(exchangeThrough(mock, run, { consent: { claims: { nonce } } }))),
    ]);

    errors.forEach((error, index) => {
      assert.ok(error instanceof AppError, `${index}: ${error}`);
      assert.equal(error.code, 'AUTHENTICATION_ERROR', String(index));
      assert.deepEqual(error.cause, { check: 'nonce' }, String(index));
    });
  });

  test('raises no alert for the nonce of another flow: the first alert at the receiver is that of a route that fails after it', async (t) => {
    const mock = await createAppleMockProvider(t);
    const { fastify, receiver } = await buildAlertApp(t);
    const exchange = prepareExchange(mock, { claims: { nonce: randomToken() } });

    fastify.get('/other-flow', async () => exchangeCode(mock.record, exchange));
    fastify.get('/boom', async () => {
      throw new Error('Route failed');
    });

    const otherFlow = await fastify.inject('/other-flow');

    await fastify.inject('/boom');
    await waitFor(() => receiver.requests.length > 0, 'the alert of the failed route');

    assert.equal(otherFlow.statusCode, 401);
    assert.equal(otherFlow.json().code, 'AUTHENTICATION_ERROR');
    assert.deepEqual(readUrls(receiver), ['https://app.test/boom']);
  });

  test('answers a verifier of the flow cookie that is no verifier of RFC 7636 as a verifier of another flow, with AUTHENTICATION_ERROR of the check "nonce", before any call', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const exchange = prepareExchange(mock);
    const verifiers = ['abc', randomToken(CODE_VERIFIER_MAX_LENGTH)];
    const errors = await Promise.all(verifiers.map((verifier) => rejectionOf(run(() => exchangeCode(mock.record, { ...exchange, verifier })))));

    verifiers.forEach((verifier) => assert.equal(isBase64Url(verifier) && !CODE_VERIFIER_REGEXP.test(verifier), true, verifier));
    errors.forEach((error) => {
      assert.ok(error instanceof AppError, String(error));
      assert.equal(error.code, 'AUTHENTICATION_ERROR');
      assert.deepEqual(error.cause, { check: 'nonce' });
    });
    assert.equal(mock.requests.length, 0);
  });

  test('logs the call with none of its secrets: the code, the verifier, the signed client secret and the refresh token of the answer', async (t) => {
    const { run, sink } = openContext();
    const mock = await createAppleMockProvider(t);
    const exchange = prepareExchange(mock);
    const { grant } = await run(() => exchangeCode(mock.record, exchange));
    const written = JSON.stringify(sink.lines);

    assert.equal(findLogLines(sink, REQUEST_MESSAGE).length, 1);
    [exchange.code, exchange.verifier, mock.requests[0].form.client_secret, grant.refreshToken].forEach((secret) => assert.equal(written.includes(secret), false));
  });

  test('requires the client id of the site and the three of the key, before any call', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const exchange = prepareExchange(mock);
    const records = [{ ...mock.record, clientId: null }, ...SIGNING_CREDENTIALS.map((key) => ({ ...mock.record, [key]: null }))];

    await Promise.all(records.map((record) => assert.rejects(run(() => exchangeCode(record, exchange)), { name: 'TypeError', message: /requires the record of a provider with both credentials$/ })));
    assert.deepEqual(mock.requests, []);
  });
});

describe('exchangeAppCode', () => {
  test('exchanges the code of an app as that app: its bundle id as client_id and as the sub of the secret, no redirect_uri and no code_verifier, and the grant is that of the app', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });

    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const code = mock.issueAppCode({ clientId: BUNDLE_ID, claims: { sub: 'subject-7' } });
    const { claims, grant } = await run(() => exchangeAppCode(mock.record, { code, clientId: BUNDLE_ID }));
    const [request] = mock.requests;

    assert.deepEqual(pick(claims, ['sub', 'aud']), { sub: 'subject-7', aud: BUNDLE_ID });
    assert.deepEqual(request.form, {
      grant_type: 'authorization_code',
      code,
      client_id: BUNDLE_ID,
      client_secret: request.form.client_secret,
    });
    assert.deepEqual(readJwt(request.form.client_secret).claims, toSecretClaims(mock, BUNDLE_ID));
    assert.equal(grant.clientId, BUNDLE_ID);
    assert.match(grant.refreshToken, TOKEN_REGEXP);
  });

  test('serves an app by the key alone: a record without the client id of the site exchanges its code', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const code = mock.issueAppCode({ clientId: BUNDLE_ID, claims: { sub: 'subject-8' } });
    const { claims } = await run(() => exchangeAppCode({ ...mock.record, clientId: null }, { code, clientId: BUNDLE_ID }));

    assert.equal(claims.sub, 'subject-8');
  });

  test('refuses an id_token for an audience other than the bundle id, the client id of the site among them, with UPSTREAM_ERROR of the check "aud", and an azp of another client with "azp"', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const audiences = [APPLE_SERVICES_ID, OTHER_BUNDLE_ID, [BUNDLE_ID, APPLE_SERVICES_ID]];
    const errors = await Promise.all(audiences.map((aud) => rejectionOf(exchangeAppThrough(mock, run, { claims: { aud } }))));
    const partyError = await rejectionOf(exchangeAppThrough(mock, run, { claims: { azp: APPLE_SERVICES_ID } }));

    errors.forEach((error, index) => assertInvalidAnswer(error, 'aud', JSON.stringify(audiences[index])));
    assertInvalidAnswer(partyError, 'azp');
  });

  test('answers invalid_grant with AUTHENTICATION_ERROR: a spent code, and the code of another app', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const code = mock.issueAppCode({ clientId: BUNDLE_ID });

    await run(() => exchangeAppCode(mock.record, { code, clientId: BUNDLE_ID }));

    const errors = await Promise.all([
      rejectionOf(run(() => exchangeAppCode(mock.record, { code, clientId: BUNDLE_ID }))),
      rejectionOf(exchangeAppThrough(mock, run, { issuedTo: OTHER_BUNDLE_ID })),
    ]);

    errors.forEach((error, index) => {
      assert.ok(error instanceof AppError, `${index}: ${error}`);
      assert.equal(error.code, 'AUTHENTICATION_ERROR', String(index));
      assert.deepEqual([error.cause.status, error.cause.providerError], [400, 'invalid_grant'], String(index));
    });
  });

  test('requires a record with the key that signs its client secret, the code of the app and its bundle id, before any call', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const code = mock.issueAppCode({ clientId: BUNDLE_ID });
    const records = [ENABLED_RECORD, ...SIGNING_CREDENTIALS.map((key) => ({ ...mock.record, [key]: null })), null, undefined];
    const bundleIds = ['', 'com', 'com..app', 'com.example app', `${'a'.repeat(CLIENT_ID_MAX_LENGTH - '.app'.length + 1)}.app`, 42, undefined];
    const options = [{ clientId: BUNDLE_ID }, { code: '', clientId: BUNDLE_ID }, { code: 42, clientId: BUNDLE_ID }, ...bundleIds.map((clientId) => ({ code, clientId }))];

    await Promise.all(records.map((record) => assert.rejects(run(() => exchangeAppCode(record, { code, clientId: BUNDLE_ID })), {
      name: 'TypeError',
      message: 'exchangeAppCode(provider, { code, clientId }) requires the record of a provider with the key that signs its client secret',
    }, JSON.stringify(record))));
    await Promise.all([...options, undefined].map((option) => assert.rejects(run(() => exchangeAppCode(mock.record, option)), {
      name: 'TypeError',
      message: 'exchangeAppCode(provider, { code, clientId }) requires the code the app got and its bundle id',
    }, JSON.stringify(option))));
    assert.deepEqual(mock.requests, []);
  });
});

describe('revokeGrant', () => {
  test('posts the token with token_type_hint refresh_token as the client it was issued to, by a secret signed for that client, and resolves true on a 200', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const token = mock.issueRefreshToken(BUNDLE_ID);
    const isRevoked = await run(() => revokeGrant(mock.record, { clientId: BUNDLE_ID, token }));
    const [request] = mock.requests;

    assert.equal(isRevoked, true);
    assert.deepEqual(mock.revoked, [{ token, clientId: BUNDLE_ID }]);
    assert.deepEqual([request.method, request.path], ['POST', '/revoke']);
    assert.equal(request.headers.accept, 'application/json');
    assert.equal(request.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(request.headers.authorization, undefined);
    assert.deepEqual(request.form, {
      token,
      token_type_hint: 'refresh_token',
      client_id: BUNDLE_ID,
      client_secret: request.form.client_secret,
    });
    assert.equal(readJwt(request.form.client_secret).claims.sub, BUNDLE_ID);
  });

  test('revokes a token of the site through a record of the key alone, and resolves true for a token the provider does not know any more', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const token = mock.issueRefreshToken();
    const unknownToken = randomToken();
    const results = await Promise.all([
      run(() => revokeGrant({ ...mock.record, clientId: null }, { clientId: APPLE_SERVICES_ID, token })),
      run(() => revokeGrant(mock.record, { clientId: APPLE_SERVICES_ID, token: unknownToken })),
    ]);

    assert.deepEqual(results, [true, true]);
    assert.deepEqual(mock.revoked.map((revoked) => revoked.token).toSorted(), [token, unknownToken].toSorted());
  });

  test('authenticates a record of a secret of env by that secret: in the body for client_secret_post, in a Basic header for client_secret_basic', async (t) => {
    const { run } = openContext();
    const mocks = await Promise.all([CLIENT_AUTHENTICATION.POST, CLIENT_AUTHENTICATION.BASIC].map((clientAuthentication) => createMockProvider(t, { clientAuthentication })));
    const token = randomToken();
    const results = await Promise.all(mocks.map((mock) => run(() => revokeGrant({ ...mock.record, revocationUrl: `${mock.url}/revoke` }, { clientId: mock.record.clientId, token }))));
    const [post, basic] = mocks.map((mock) => mock.requests[0]);

    assert.deepEqual(results, [true, true]);
    assert.deepEqual(post.form, {
      token,
      token_type_hint: 'refresh_token',
      client_id: 'mock-client',
      client_secret: 'mock-secret',
    });
    assert.deepEqual(basic.form, { token, token_type_hint: 'refresh_token', client_id: 'mock-client' });
    assert.equal(basic.headers.authorization, `Basic ${Buffer.from('mock-client:mock-secret').toString('base64')}`);
  });

  test('rejects any other status with UPSTREAM_ERROR "status" that names the call, its status and its OAuth error: invalid_grant for a token of another client', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const error = await rejectionOf(run(() => revokeGrant(mock.record, { clientId: APPLE_SERVICES_ID, token: mock.issueRefreshToken(BUNDLE_ID) })));
    const cause = assertUpstreamFailure(error, 'status');

    assert.deepEqual({ ...cause, durationMs: 0 }, {
      reason: 'status',
      service: 'oauth-apple',
      method: 'POST',
      url: `${mock.url}/revoke`,
      status: 400,
      durationMs: 0,
      providerError: 'invalid_grant',
    });
    assert.deepEqual(mock.revoked, []);
  });

  test('names the OAuth error of a refusal alone, none for an answer without JSON, and nothing of its description', async (t) => {
    const { run } = openContext();
    const answers = [
      { status: 400, body: { error: 'invalid_request', error_description: REFUSAL_DESCRIPTION } },
      { status: 401, body: { error: 'invalid_client', error_description: REFUSAL_DESCRIPTION } },
      { status: 503, body: 'Service Unavailable' },
    ];
    const errors = await Promise.all(answers.map(async (answer) => {
      const mock = await createAppleMockProvider(t);

      mock.setRevokeAnswer(answer);

      return rejectionOf(run(() => revokeGrant(mock.record, { clientId: APPLE_SERVICES_ID, token: randomToken() })));
    }));

    assert.deepEqual(errors.map((error) => pick({ ...assertUpstreamFailure(error, 'status') }, ['status', 'providerError'])), [
      { status: 400, providerError: 'invalid_request' },
      { status: 401, providerError: 'invalid_client' },
      { status: 503 },
    ]);
    errors.forEach((error) => assert.equal(JSON.stringify(serializeError(error)).includes(REFUSAL_DESCRIPTION), false));
  });

  test('logs each call as the service oauth-<id> with its masked address and status, and neither the token nor the secret, revoked or refused', async (t) => {
    const { run, sink } = openContext();
    const mock = await createAppleMockProvider(t);
    const tokens = [mock.issueRefreshToken(), mock.issueRefreshToken(BUNDLE_ID)];

    await run(() => revokeGrant(mock.record, { clientId: APPLE_SERVICES_ID, token: tokens[0] }));

    const error = await rejectionOf(run(() => revokeGrant(mock.record, { clientId: APPLE_SERVICES_ID, token: tokens[1] })));
    const written = JSON.stringify([sink.lines, serializeError(error)]);
    const secrets = [...tokens, ...mock.requests.map((request) => request.form.client_secret)];

    assert.deepEqual(findLogLines(sink, REQUEST_MESSAGE).map((line) => ({ ...line.upstream, durationMs: 0 })), [200, 400].map((status) => ({
      service: 'oauth-apple',
      method: 'POST',
      url: `${mock.url}/revoke`,
      status,
      durationMs: 0,
    })));
    secrets.forEach((secret) => assert.equal(written.includes(secret), false));
  });

  test('requires a record with a revocationUrl and the secret of its client, the client id and the token, before any call', async (t) => {
    const { run } = openContext();
    const mock = await createAppleMockProvider(t);
    const { revocationUrl, ...unrevoked } = mock.record;
    const token = randomToken();
    const records = [
      unrevoked,
      { ...mock.record, revocationUrl: 'http://sso.corp.example.com/revoke' },
      ...SIGNING_CREDENTIALS.map((key) => ({ ...mock.record, [key]: null })),
      { ...ENABLED_RECORD, clientSecret: null, revocationUrl },
      null,
    ];
    const options = [{ token }, { clientId: '', token }, { clientId: 42, token }, { clientId: BUNDLE_ID }, { clientId: BUNDLE_ID, token: '' }];

    await Promise.all(records.map((record) => assert.rejects(run(() => revokeGrant(record, { clientId: BUNDLE_ID, token })), {
      name: 'TypeError',
      message: 'revokeGrant(provider, { clientId, token }) requires the record of a provider with a revocationUrl and the secret of its client',
    }, JSON.stringify(record))));
    await Promise.all([...options, undefined].map((option) => assert.rejects(run(() => revokeGrant(mock.record, option)), {
      name: 'TypeError',
      message: 'revokeGrant(provider, { clientId, token }) requires the client the token was issued to and the token',
    }, JSON.stringify(option))));
    assert.deepEqual(mock.requests, []);
  });
});

describe('readProviderProfile: the subject', () => {
  const PROVIDER = createOauthConfig({}).providers[0];

  function readSubject(sub) {
    return readProviderProfile(PROVIDER, { sub }).subject;
  }

  test('takes printable ASCII up to 255 characters, a space inside it too, and a safe integer that is not negative as its digits', () => {
    ['1', 'abc', '!~', '12 3', 'a'.repeat(255)].forEach((sub) => assert.equal(readSubject(sub), sub));
    assert.deepEqual([0, 123456789, Number.MAX_SAFE_INTEGER].map((sub) => readSubject(sub)), ['0', '123456789', String(Number.MAX_SAFE_INTEGER)]);
  });

  test('refuses a space at either end, which utf8mb4_bin would not tell apart, and any other text or value', () => {
    const values = ['123 ', ' 123', ' ', '', 'a'.repeat(256), 'tab\tx', 'line\nbreak', 'ü', -1, 1.5, 2 ** 53, null, undefined, {}, ['1'], true];

    values.forEach((sub) => {
      const error = errorOf(() => readSubject(sub));

      assert.deepEqual({ ...assertInvalidAnswer(error, 'subject', JSON.stringify(sub)) }, {
        reason: 'invalid-answer',
        service: 'oauth-google',
        method: 'POST',
        url: 'https://oauth2.googleapis.com/token',
        check: 'subject',
      });
    });
  });

  test('reads the subject from the claim the record names: Telegram keys its identity by "id", not by "sub"', () => {
    const telegram = createOauthConfig({}).providers[1];

    assert.equal(readProviderProfile(telegram, { id: 777000, sub: 'opaque-subject' }).subject, '777000');
  });
});

describe('readProviderProfile: the rest of it', () => {
  const PROVIDER = createOauthConfig({}).providers[0];
  const SUBJECT = { sub: 'subject-4' };
  const PICTURE_HOST = 'lh3.googleusercontent.com';
  const PICTURE_ORIGIN = `https://${PICTURE_HOST}`;

  function readProfile(claims) {
    return readProviderProfile(PROVIDER, { ...SUBJECT, ...claims });
  }

  function readPicture(picture) {
    return readProfile({ picture }).pictureUrl;
  }

  test('reads an email in its normal form, and null for a value that is not one', () => {
    assert.equal(readProfile({ email: '  Anna.Petrenko@Example.COM ' }).email, 'anna.petrenko@example.com');
    ['not-an-email', 'anna@example', '', 42, null, ['anna@example.com'], { email: 'anna@example.com' }, `${'a'.repeat(250)}@example.com`].forEach((email) => {
      assert.equal(readProfile({ email, email_verified: true }).email, null, JSON.stringify(email));
    });
  });

  test('takes an email as verified for true or "true" alone, and never an email it has not read', () => {
    const verified = [true, 'true'].map((value) => readProfile({ email: 'anna@example.com', email_verified: value }).isEmailVerified);
    const unverified = [false, 'false', 'TRUE', 1, null, undefined].map((value) => readProfile({ email: 'anna@example.com', email_verified: value }).isEmailVerified);

    assert.deepEqual(verified, [true, true]);
    assert.deepEqual(unverified, unverified.map(() => false));
    assert.equal(readProfile({ email: 'not-an-email', email_verified: true }).isEmailVerified, false);
    assert.equal(readProfile({ email_verified: true }).isEmailVerified, false);
  });

  test('takes the first word of a name: "Anna Maria" is Anna, and "😀" no name at all', () => {
    assert.deepEqual(pickNames(readProfile({ given_name: 'Anna Maria', family_name: 'Kovalenko' })), { firstName: 'Anna', lastName: 'Kovalenko' });
    assert.deepEqual(pickNames(readProfile({ given_name: '😀', family_name: '😀' })), { firstName: null, lastName: null });
    assert.deepEqual(pickNames(readProfile({})), { firstName: null, lastName: null });
  });

  test('takes the next claim the record lists when the first gives no name', () => {
    assert.equal(readProfile({ given_name: '😀', name: 'Borys Petrenko' }).firstName, 'Borys');
    assert.equal(readProfile({ given_name: 42, name: 'Borys' }).firstName, 'Borys');
    assert.equal(readProfile({ given_name: 'Anna', name: 'Borys' }).firstName, 'Anna');
  });

  // The hosts of the record are checked by the fetch, at the address and at each redirect.
  test('reads the address of the picture over https, or over http to a host of this machine, up to the 2048 characters of a URL', () => {
    const path = '/a/';
    const longest = `${PICTURE_ORIGIN}${path}${'a'.repeat(URL_MAX_LENGTH - PICTURE_ORIGIN.length - path.length)}`;
    const addresses = [
      `${PICTURE_ORIGIN}/a/ACg8ocK=s96-c`,
      'https://t.me/i/userpic/320/anna.jpg',
      'https://other.example.com/photo.png',
      'http://127.0.0.1:8080/photo.png',
      'http://localhost/photo.png',
      longest,
    ];

    assert.equal(longest.length, URL_MAX_LENGTH);
    addresses.forEach((picture) => assert.deepEqual([readPicture(picture), toValidPictureUrl(picture)], [picture, picture], picture));
  });

  test('reads null for any other address of the picture: http elsewhere, another scheme, credentials, a longer one, and what is not an address', () => {
    const values = [
      'http://lh3.googleusercontent.com/a/photo.png',
      'http://10.0.0.5/photo.png',
      'ftp://lh3.googleusercontent.com/a/photo.png',
      'data:image/png;base64,iVBORw0KGgo=',
      `https://anna:secret@${PICTURE_HOST}/a/photo.png`,
      `${PICTURE_HOST}/a/photo.png`,
      `${PICTURE_ORIGIN}/${'a'.repeat(URL_MAX_LENGTH)}`,
      '',
      42,
      null,
      [`${PICTURE_ORIGIN}/a/photo.png`],
      { href: `${PICTURE_ORIGIN}/a/photo.png` },
    ];

    values.forEach((picture) => assert.deepEqual([readPicture(picture), toValidPictureUrl(picture)], [null, null], JSON.stringify(picture)));
  });

  test('reads no picture from a provider whose record names no claim of it, nor from claims without one', () => {
    assert.equal(readProviderProfile(RECORD, { sub: 'subject-5', picture: `${PICTURE_ORIGIN}/a/photo.png` }).pictureUrl, null);
    assert.equal(readProfile({}).pictureUrl, null);
  });

  test('reads no email from a provider whose record names none, and keeps the claims as they came', () => {
    const telegram = createOauthConfig({}).providers[1];
    const claims = {
      id: 777000,
      email: 'anna@example.com',
      email_verified: true,
      given_name: 'Anna',
    };
    const profile = readProviderProfile(telegram, claims);

    assert.deepEqual({ ...profile, claims: null }, {
      subject: '777000',
      email: null,
      isEmailVerified: false,
      firstName: 'Anna',
      lastName: null,
      pictureUrl: null,
      claims: null,
    });
    assert.equal(profile.claims, claims);
  });

  test('requires the record of a provider and the claims', () => {
    [[null, SUBJECT], [PROVIDER, null], [PROVIDER, [SUBJECT]], [{}, SUBJECT]].forEach(([provider, claims]) => {
      assert.throws(() => readProviderProfile(provider, claims), { name: 'TypeError', message: /^readProviderProfile\(provider, claims, \{ firstName, lastName \}\) requires the record of a provider and the claims exchangeCode\(\) gave$/ });
    });
  });
});

describe('readProviderProfile: a name given beside the claims', () => {
  const GOOGLE = findProvider(createOauthConfig({}), 'google');
  const APPLE = findProvider(createOauthConfig({}), 'apple');
  const SUBJECT = { sub: 'subject-9' };
  const GIVEN = Object.freeze({ firstName: 'Olena', lastName: 'Shevchenko' });
  const NO_NAME = Object.freeze({ firstName: null, lastName: null });

  test('fills the names of a record that reads none from its claims, as that of Apple, with the name posted at the first consent or handed over by an app', () => {
    assert.deepEqual(pickNames(readProviderProfile(APPLE, SUBJECT, GIVEN)), GIVEN);
  });

  test('takes the claims first, and a given name only where they give none', () => {
    const cases = [
      [{ given_name: 'Anna', family_name: 'Kovalenko' }, { firstName: 'Anna', lastName: 'Kovalenko' }],
      [{ given_name: 'Anna' }, { firstName: 'Anna', lastName: 'Shevchenko' }],
      [{ family_name: 'Kovalenko' }, { firstName: 'Olena', lastName: 'Kovalenko' }],
      [{ given_name: '😀', name: '😀', family_name: 42 }, GIVEN],
    ];

    cases.forEach(([claims, names]) => assert.deepEqual(pickNames(readProviderProfile(GOOGLE, { ...SUBJECT, ...claims }, GIVEN)), names, JSON.stringify(claims)));
  });

  test('reads a given name as it reads the name of a claim: its first word, and null for one that is no name', () => {
    const values = ['😀', '', '   ', 42, null, undefined, ['Anna'], { name: 'Anna' }];

    assert.deepEqual(pickNames(readProviderProfile(APPLE, SUBJECT, { firstName: 'Anna Maria', lastName: ' Kovalenko ' })), { firstName: 'Anna', lastName: 'Kovalenko' });
    values.forEach((value) => assert.deepEqual(pickNames(readProviderProfile(APPLE, SUBJECT, { firstName: value, lastName: value })), NO_NAME, JSON.stringify(value)));
    assert.deepEqual([{}, undefined].map((given) => pickNames(readProviderProfile(APPLE, SUBJECT, given))), [NO_NAME, NO_NAME]);
  });
});

describe('listPictureUrls', () => {
  const SIZED_RECORD = freezeDeep({
    ...RECORD,
    claims: PICTURE_CLAIMS,
    pictureHosts: PICTURE_HOSTS,
    pictureSize: SIZE_RULE,
  });
  const PICTURE_URL = 'https://cdn.corp.example.com/avatars/size-96/anna.png';
  const SIZE = 512;

  function listWith(pictureSize, pictureUrl = PICTURE_URL) {
    return listPictureUrls({ ...SIZED_RECORD, pictureSize }, { pictureUrl, size: SIZE });
  }

  test('gives the address the rule of the record writes for the size first, and then the address of the claim', () => {
    assert.deepEqual(listPictureUrls(SIZED_RECORD, { pictureUrl: PICTURE_URL, size: SIZE }), ['https://cdn.corp.example.com/avatars/size-512/anna.png', PICTURE_URL]);
  });

  test('gives the address of the claim alone for a record without a rule, and for an address its rule leaves as it is', () => {
    const unsized = 'https://cdn.corp.example.com/avatars/anna.png';
    const sized = 'https://cdn.corp.example.com/avatars/size-512/anna.png';

    assert.deepEqual(listPictureUrls(RECORD, { pictureUrl: PICTURE_URL, size: SIZE }), [PICTURE_URL]);
    assert.deepEqual([listWith(SIZE_RULE, unsized), listWith(SIZE_RULE, sized)], [[unsized], [sized]]);
  });

  test('writes the replacement as it is, "$&" and "$1" included, with the size in place of every {size}', () => {
    assert.deepEqual(listWith({ pattern: 'size-(\\d+)', replacement: '$&-$1-{size}x{size}' }), ['https://cdn.corp.example.com/avatars/$&-$1-512x512/anna.png', PICTURE_URL]);
  });

  test('leaves out a resized address that the address of a claim could not be: http to another host, credentials, one over the length of a URL', () => {
    const rules = [
      { pattern: '^https://', replacement: 'http://{size}.' },
      { pattern: '^https://', replacement: 'https://anna:{size}@' },
      { pattern: 'size-\\d+', replacement: `${'x'.repeat(URL_MAX_LENGTH)}{size}` },
    ];

    rules.forEach((pictureSize) => assert.deepEqual(listWith(pictureSize), [PICTURE_URL], pictureSize.replacement.slice(0, 16)));
  });

  test('requires the record of a provider, an address toValidPictureUrl takes and a size in whole pixels', () => {
    const cases = [
      [null, { pictureUrl: PICTURE_URL, size: SIZE }],
      [SIZED_RECORD, { pictureUrl: 'http://cdn.corp.example.com/avatars/size-96/anna.png', size: SIZE }],
      [SIZED_RECORD, { size: SIZE }],
      ...[0, 1.5, '512', undefined].map((size) => [SIZED_RECORD, { pictureUrl: PICTURE_URL, size }]),
    ];

    cases.forEach(([provider, options]) => {
      assert.throws(() => listPictureUrls(provider, options), {
        name: 'TypeError',
        message: 'listPictureUrls(provider, { pictureUrl, size }) requires the record of a provider, the address of the picture its profile gives and the size in pixels',
      }, JSON.stringify(options));
    });
    assert.throws(() => listPictureUrls(SIZED_RECORD), TypeError);
  });
});

describe('readFormName', () => {
  const APPLE = findProvider(createOauthConfig({}), 'apple');
  const NO_NAME = Object.freeze({ firstName: null, lastName: null });

  function readPosted(user, provider = APPLE) {
    return readFormName(provider, { code: 'code-1', state: 'state-1', user });
  }

  test('reads the name of the JSON Apple posts in "user" at the first consent by the paths of the record, as readProviderProfile reads a name', () => {
    const user = { name: { firstName: 'Anna Maria', lastName: 'Kovalenko' }, email: 'anna@privaterelay.appleid.com' };

    assert.deepEqual(readPosted(JSON.stringify(user)), { firstName: 'Anna', lastName: 'Kovalenko' });
  });

  test('reads null for a name its path does not reach in the JSON, or reaches as no name', () => {
    const cases = [
      [{ name: { firstName: 'Anna' } }, { firstName: 'Anna', lastName: null }],
      [{ email: 'anna@privaterelay.appleid.com' }, NO_NAME],
      [{}, NO_NAME],
      [{ name: 'Anna Kovalenko' }, NO_NAME],
      [{ name: [{ firstName: 'Anna' }] }, NO_NAME],
      [{ 'name.firstName': 'Anna' }, NO_NAME],
      [{ name: { firstName: '😀', lastName: 42 } }, NO_NAME],
      [{ name: { firstName: { text: 'Anna' }, lastName: ['Kovalenko'] } }, NO_NAME],
    ];

    cases.forEach(([user, names]) => assert.deepEqual(readPosted(JSON.stringify(user)), names, JSON.stringify(user)));
  });

  test('reads the paths the record names alone: null for a name whose path it does not name', () => {
    const record = { ...APPLE, formName: { field: 'user', lastName: 'name.lastName' } };

    assert.deepEqual(readPosted(JSON.stringify({ name: { firstName: 'Anna', lastName: 'Kovalenko' } }), record), { firstName: null, lastName: 'Kovalenko' });
  });

  test('reads null for a field that is missing or holds no JSON object, and for a record without formName', () => {
    const values = [undefined, '', 'Anna', '{"name":', '[{"name":{"firstName":"Anna"}}]', '"Anna"', 'null', '42', 42, ['{}']];
    const user = JSON.stringify({ name: { firstName: 'Anna' } });

    values.forEach((value) => assert.equal(readPosted(value), null, JSON.stringify(value)));
    [{}, undefined, { profile: user }].forEach((form) => assert.equal(readFormName(APPLE, form), null, JSON.stringify(form)));
    assert.equal(readPosted(user, findProvider(createOauthConfig({}), 'google')), null);
  });

  test('requires the record of a provider', () => {
    [null, undefined, 'apple', 42].forEach((provider) => {
      assert.throws(() => readFormName(provider, {}), {
        name: 'TypeError',
        message: 'readFormName(provider, form) requires the record of a provider and the form its callback took',
      }, String(provider));
    });
  });
});
