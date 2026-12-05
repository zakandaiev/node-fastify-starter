import { createContext, runInContext } from '#core/context/index.js';
import { toUpstreamAppError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { ProviderRefusal } from '#core/notification/providers/failure.js';
import {
  classifyTokenFailure,
  createTokenCaches,
  fetchProviderToken,
  isTokenFailure,
} from '#core/notification/providers/token.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { createSmsReceiver } from '#root/tests/helper/sms.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { KYIVSTAR } = NOTIFICATION_PROVIDER;

const SERVICE = 'sms-test-token';
const OTHER_SERVICE = 'sms-test';
const TOKEN_PATH = '/token';
const GRANT = 'grant_type=client_credentials';
const SECRET = 'test-client-secret';
const BASIC_CREDENTIALS = `Basic ${Buffer.from(`test-client-id:${SECRET}`).toString('base64')}`;
const CODE_KEY = 'errorCode';

const CONFIG = createTestConfig();
const DEFAULT_TOKEN_LIFE_MS = convertStringToMs(CONFIG.notification.defaultTokenLife);
const TOKEN_LIFE_SECONDS = 3600;
const TOKEN_LIFE_MS = convertStringToMs('1h');

const REQUEST_REFUSAL = 'fetchProviderToken({ provider, service, url, headers, body, secrets, codeKey }, config) requires the provider, the service of its token call and the grant as the text of a form';
const CACHES_REFUSAL = 'createTokenCaches(fetchToken) requires a function of the settings and the config that fetches a token';

const REFUSED_AUTH = Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: 'auth' });

function issueToken(lifeFields = { expires_in: TOKEN_LIFE_SECONDS }) {
  return { status: 200, body: { access_token: 'token-1', token_type: 'Bearer', ...lifeFields } };
}

function fetchFrom(receiver, request = {}) {
  const context = createContext({ config: CONFIG, log: createLogger(CONFIG.logger) });

  return runInContext(context, () => fetchProviderToken({
    provider: KYIVSTAR,
    service: SERVICE,
    url: `${receiver.url}${TOKEN_PATH}`,
    body: GRANT,
    secrets: [SECRET],
    ...request,
  }, CONFIG));
}

function tokenRefusalOf(status, { isTokenCall = true } = {}) {
  return new ProviderRefusal({ provider: KYIVSTAR, status, isTokenCall });
}

function wayFailureOf(reason, code, service = SERVICE) {
  return toUpstreamAppError(new UpstreamError(reason, { service, code }));
}

describe('fetchProviderToken()', () => {
  test('posts the grant as a form that asks for JSON, with the headers of the caller, and gives the token and its life in milliseconds', async (t) => {
    const receiver = await createSmsReceiver(t, () => issueToken());
    const issued = await fetchFrom(receiver, { headers: { authorization: BASIC_CREDENTIALS } });
    const [request] = receiver.requests;

    assert.deepEqual(issued, { token: 'token-1', expiresInMs: TOKEN_LIFE_MS });
    assert.deepEqual([request.method, request.path, request.text], ['POST', TOKEN_PATH, GRANT]);
    assert.equal(request.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(request.headers.accept, 'application/json');
    assert.equal(request.headers.authorization, BASIC_CREDENTIALS);
  });

  test('reads a life written as text, and takes config.notification.defaultTokenLife for an answer that names none it can read: expires_in is only RECOMMENDED', async (t) => {
    const lives = [
      [{ expires_in: String(TOKEN_LIFE_SECONDS) }, TOKEN_LIFE_MS],
      [{}, DEFAULT_TOKEN_LIFE_MS],
      [{ expires_in: 0 }, DEFAULT_TOKEN_LIFE_MS],
      [{ expires_in: -1 }, DEFAULT_TOKEN_LIFE_MS],
      [{ expires_in: 'soon' }, DEFAULT_TOKEN_LIFE_MS],
    ];

    await Promise.all(lives.map(async ([lifeFields, expiresInMs]) => {
      const receiver = await createSmsReceiver(t, () => issueToken(lifeFields));

      assert.deepEqual(await fetchFrom(receiver), { token: 'token-1', expiresInMs }, JSON.stringify(lifeFields));
    }));
  });

  test('throws a ProviderRefusal of the token call for a refusal and for a success without access_token, with the number the answer names under codeKey, and never its text', async (t) => {
    const cases = [
      [{ status: 401, body: { errorCode: 1001001, errorMsg: `Client ${SECRET} is unknown` } }, { codeKey: CODE_KEY }, 1001001, 'kyivstar refused the token request: HTTP 401, code 1001001'],
      [{ status: 401, body: { errorCode: 1001001 } }, {}, null, 'kyivstar refused the token request: HTTP 401'],
      [{ status: 400, body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } }, { codeKey: CODE_KEY }, null, 'kyivstar refused the token request: HTTP 400'],
      [{ status: 200, body: { token_type: 'Bearer' } }, {}, null, 'kyivstar refused the token request: HTTP 200'],
      [{ status: 200, body: { access_token: '' } }, {}, null, 'kyivstar refused the token request: HTTP 200'],
      [{ status: 503 }, {}, null, 'kyivstar refused the token request: HTTP 503'],
    ];

    await Promise.all(cases.map(async ([answer, request, providerCode, message]) => {
      const receiver = await createSmsReceiver(t, () => answer);
      const error = await rejectionOf(fetchFrom(receiver, request));
      const written = JSON.stringify([serializeError(error), error.message]);

      assert.equal(error instanceof ProviderRefusal, true, message);
      assert.deepEqual([error.provider, error.status, error.providerCode, error.isTokenCall], [KYIVSTAR, answer.status, providerCode, true], message);
      assert.equal(error.message, message);
      assert.equal(written.includes(SECRET), false, message);
    }));
  });

  test('requires the provider, the service of its token call and the grant as the text of a form, before any call', async (t) => {
    const receiver = await createSmsReceiver(t, () => issueToken());
    const requests = [
      { provider: '' },
      { provider: null },
      { service: '' },
      { service: undefined },
      { body: undefined },
      { body: { grant_type: 'client_credentials' } },
      { headers: [] },
      { headers: 'authorization: Basic' },
    ];

    await Promise.all(requests.map((request, index) => assert.rejects(fetchFrom(receiver, request), { name: 'TypeError', message: REQUEST_REFUSAL }, String(index))));
    await assert.rejects(fetchProviderToken(null, CONFIG), { name: 'TypeError', message: REQUEST_REFUSAL });
    assert.deepEqual(receiver.requests, []);
  });
});

describe('createTokenCaches()', () => {
  test('keeps one cache for each set of settings, which fetches its token through fetchToken(settings, config)', async () => {
    const calls = [];
    const readTokenCache = createTokenCaches(async (settings, config) => {
      calls.push([settings, config]);

      return { token: `token-${calls.length}`, expiresInMs: TOKEN_LIFE_MS };
    });
    const settings = Object.freeze({ clientId: 'test-client-id' });
    const twin = Object.freeze({ clientId: 'test-client-id' });
    const cache = readTokenCache(settings, CONFIG);

    assert.equal(readTokenCache(settings, CONFIG), cache);
    assert.notEqual(readTokenCache(twin, CONFIG), cache);
    assert.equal(await cache.read(), 'token-1');
    assert.equal(await readTokenCache(settings, CONFIG).read(), 'token-1');
    assert.equal(await readTokenCache(twin, CONFIG).read(), 'token-2');
    assert.deepEqual(calls, [[settings, CONFIG], [twin, CONFIG]]);
  });

  test('requires a function that fetches a token', () => {
    [undefined, null, 'fetchToken', { fetchToken: () => null }].forEach((fetchToken, index) => {
      assert.throws(() => createTokenCaches(fetchToken), { name: 'TypeError', message: CACHES_REFUSAL }, String(index));
    });
  });
});

describe('isTokenFailure()', () => {
  test('is true of a refusal of a token call and of a failure of the way to the service of the call, and false of anything else', () => {
    const cases = [
      [tokenRefusalOf(401), true],
      [tokenRefusalOf(503), true],
      [tokenRefusalOf(401, { isTokenCall: false }), false],
      [wayFailureOf(UPSTREAM_FAILURE.TIMEOUT), true],
      [new UpstreamError(UPSTREAM_FAILURE.NETWORK, { service: SERVICE, code: 'ECONNRESET' }), true],
      [wayFailureOf(UPSTREAM_FAILURE.TIMEOUT, undefined, OTHER_SERVICE), false],
      [new TypeError('Unexpected'), false],
      [null, false],
    ];

    cases.forEach(([error, isExpected], index) => assert.equal(isTokenFailure(error, SERVICE), isExpected, String(index)));
  });
});

describe('classifyTokenFailure()', () => {
  const CASES = [
    ['a refused grant', tokenRefusalOf(400), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['a client the endpoint does not know', tokenRefusalOf(401), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['a grant answered 403', tokenRefusalOf(403), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a success without a token', tokenRefusalOf(200), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a grant over the limit', tokenRefusalOf(429), CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a grant the endpoint failed', tokenRefusalOf(503), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a deadline of the token call, which carries no message', wayFailureOf(UPSTREAM_FAILURE.TIMEOUT), CHANNEL_FAILURE.TEMPORARY, 'timeout'],
    ['a token call cut on its way', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNRESET'), CHANNEL_FAILURE.TEMPORARY, 'interrupted'],
    ['a token endpoint never reached', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNREFUSED'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['an expired certificate of the token endpoint', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'CERT_HAS_EXPIRED'), CHANNEL_FAILURE.REFUSED, 'tls'],
    ['a token address that is no URL', wayFailureOf(UPSTREAM_FAILURE.INVALID_URL), CHANNEL_FAILURE.REFUSED, 'address'],
    ['an error of no call', new TypeError('Unexpected'), CHANNEL_FAILURE.TEMPORARY, null],
  ];

  CASES.forEach(([what, error, kind, reason]) => {
    test(`"${kind}" for ${what}`, () => {
      assert.deepEqual(classifyTokenFailure(error), { kind, reason });
    });
  });
});
