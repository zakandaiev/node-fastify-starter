import { createContext, runInContext } from '#core/context/index.js';
import { toUpstreamAppError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { ProviderRefusal } from '#core/notification/providers/failure.js';
import { kyivstarProvider } from '#core/notification/providers/kyivstar.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { getFreePort } from '#root/tests/helper/process.js';
import {
  createSmsReceiver,
  KYIVSTAR_TEST_ENV,
  readSmsSection,
  SMS_PATH,
} from '#root/tests/helper/sms.js';
import { createUntrustedServer } from '#root/tests/helper/tls.js';
import { mapSeries } from '#utils/async.js';
import { addToDate, convertStringToMs, nowUtc } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { KYIVSTAR } = NOTIFICATION_PROVIDER;

const PHONE = '+380671234567';
const PHONE_DIGITS = '380671234567';
const TEXT = '048213 — ваш код Acme. Нікому його не кажіть.';
const MESSAGE = Object.freeze({ text: TEXT });
const MESSAGE_ID = '20200000-0000-0000-0000-000000000001';

const TOKEN_LIFE_SECONDS = 3600;
const TOKEN_LIFE = '1h';
const TOKEN_LIFE_MS = convertStringToMs(TOKEN_LIFE);
const { defaultTokenLife, tokenRefreshMargin } = createTestConfig().notification;
const DEFAULT_TOKEN_LIFE_MS = convertStringToMs(defaultTokenLife);
const REFRESH_MARGIN_MS = convertStringToMs(tokenRefreshMargin);
const CLOCK_START_MS = 1000;

const TTL_MAX_SECONDS = 86400;
const TEN_MINUTES_SECONDS = 600;

// The seconds a slow machine may take between the moment a test reads the clock and the send.
const SEND_SLACK_SECONDS = 30;

const SHORT_TIMEOUT = '0.3s';

const UNAUTHORIZED = Object.freeze({ status: 401, body: { errorCode: 1001001, errorMsg: 'Unauthorized' } });
const HANGING = Object.freeze({ isHanging: true });
const REFUSED_AUTH = Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: 'auth' });
const REFUSED_TLS = Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: 'tls' });

const TOKEN_SERVICE = 'sms-kyivstar-token';

// Issues token-1, token-2, and so on: each call of the grant gets a token of its own, of the life its fields name.
function issueToken(count, lifeFields = { expires_in: TOKEN_LIFE_SECONDS }) {
  return { status: 200, body: { access_token: `token-${count}`, token_type: 'Bearer', ...lifeFields } };
}

function takeMessage() {
  return null;
}

// Answers the grant with token(n) and the send with sms(n), n counted from 1 for each path apart; null is the default.
function answerKyivstar({ token = issueToken, sms = takeMessage } = {}) {
  const counts = { token: 0, sms: 0 };

  function respond(request) {
    if (request.path === SMS_PATH.KYIVSTAR_TOKEN) {
      counts.token += 1;

      return token(counts.token);
    }

    if (request.path === SMS_PATH.KYIVSTAR_SMS) {
      counts.sms += 1;

      return sms(counts.sms);
    }

    return null;
  }

  return respond;
}

function createConfigOf(receiver, { settings = {}, notification = {} } = {}) {
  const section = readSmsSection(receiver, { env: KYIVSTAR_TEST_ENV, failover: [KYIVSTAR] });
  const providers = { ...section.providers, [KYIVSTAR]: { ...section.providers[KYIVSTAR], ...settings } };

  return createTestConfig({ notification: { sms: { ...section, providers }, ...notification } });
}

function bindSend(config) {
  const settings = config.notification.sms.providers.kyivstar;
  const context = createContext({ config, log: createLogger(config.logger) });

  function send({ expiresAt = null } = {}) {
    return runInContext(context, () => kyivstarProvider.send(MESSAGE, PHONE, {
      settings,
      config,
      notificationId: uuidv7(),
      expiresAt,
    }));
  }

  return send;
}

async function openKyivstar(t, respond = answerKyivstar(), options = {}) {
  const receiver = await createSmsReceiver(t, respond);
  const config = createConfigOf(receiver, options);

  return { receiver, send: bindSend(config) };
}

function readTokenRequests(receiver) {
  return receiver.findRequests(SMS_PATH.KYIVSTAR_TOKEN);
}

function readSmsRequests(receiver) {
  return receiver.findRequests(SMS_PATH.KYIVSTAR_SMS);
}

function readBearers(receiver) {
  return readSmsRequests(receiver).map((request) => request.headers.authorization);
}

// The clock the life of a token goes by.
function mockClock(t) {
  const clock = { now: CLOCK_START_MS };

  t.mock.method(performance, 'now', () => clock.now);

  return clock;
}

function refusalOf(status, providerCode = null, { isTokenCall = false } = {}) {
  return new ProviderRefusal({
    provider: KYIVSTAR,
    status,
    providerCode,
    isTokenCall,
  });
}

function wayFailureOf(reason, code, service = 'sms-kyivstar') {
  return toUpstreamAppError(new UpstreamError(reason, { service, code }));
}

function tokenWayFailureOf(reason, code) {
  return wayFailureOf(reason, code, TOKEN_SERVICE);
}

describe('kyivstarProvider.send(): the requests', () => {
  test('gets a token by the client credentials grant with Basic credentials of the client, then posts the message as JSON with that token', async (t) => {
    const { receiver, send } = await openKyivstar(t);
    const sent = await send();
    const [tokenRequest] = readTokenRequests(receiver);
    const [smsRequest] = readSmsRequests(receiver);

    assert.deepEqual(sent, { providerMessageId: MESSAGE_ID });
    assert.equal(tokenRequest.method, 'POST');
    assert.equal(tokenRequest.headers.authorization, `Basic ${Buffer.from('test-client-id:test-client-secret').toString('base64')}`);
    assert.equal(tokenRequest.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(tokenRequest.headers.accept, 'application/json');
    assert.equal(tokenRequest.text, 'grant_type=client_credentials');
    assert.equal(smsRequest.method, 'POST');
    assert.equal(smsRequest.headers.authorization, 'Bearer token-1');
    assert.match(smsRequest.headers['content-type'], /^application\/json/);
    assert.equal(smsRequest.headers.accept, 'application/json');
    assert.deepEqual(receiver.requests.map((request) => request.path), [SMS_PATH.KYIVSTAR_TOKEN, SMS_PATH.KYIVSTAR_SMS]);
  });

  test('writes the number without its "+", the sender name as typed and one segment at most: the gateway refuses a longer text rather than bill two', async (t) => {
    const { receiver, send } = await openKyivstar(t);

    await send();
    assert.deepEqual(readSmsRequests(receiver)[0].body, {
      from: KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_FROM,
      to: PHONE_DIGITS,
      text: TEXT,
      maxSegments: 1,
    });
  });

  test('names the life of the message by the whole seconds left to the end its payload names, from 1 to 86400', async (t) => {
    const now = nowUtc();
    const cases = [
      [addToDate(now, '10m').toISOString(), (ttl) => ttl > TEN_MINUTES_SECONDS - SEND_SLACK_SECONDS && ttl <= TEN_MINUTES_SECONDS],
      [addToDate(now, '2d').toISOString(), (ttl) => ttl === TTL_MAX_SECONDS],
      [addToDate(now, '-1m').toISOString(), (ttl) => ttl === 1],
    ];
    const { receiver, send } = await openKyivstar(t);

    await mapSeries(cases, ([expiresAt]) => send({ expiresAt }));
    readSmsRequests(receiver).forEach((request, index) => {
      const [expiresAt, isExpected] = cases[index];

      assert.equal(Number.isInteger(request.body.messageTtlSec), true, expiresAt);
      assert.equal(isExpected(request.body.messageTtlSec), true, `${expiresAt}: ${request.body.messageTtlSec}`);
    });
  });

  test('names no life of the message for a payload without an end it can read', async (t) => {
    const { receiver, send } = await openKyivstar(t);

    await send({ expiresAt: null });
    await send({ expiresAt: 'tomorrow' });
    readSmsRequests(receiver).forEach((request) => assert.equal(Object.hasOwn(request.body, 'messageTtlSec'), false));
  });

  test('gives null for the id of the message of an answer without a msgId', async (t) => {
    const { send } = await openKyivstar(t, answerKyivstar({ sms: () => ({ status: 200, body: { reqId: 'test-request' } }) }));

    assert.deepEqual(await send(), { providerMessageId: null });
  });
});

describe('kyivstarProvider.send(): the token', () => {
  test('gets one token for many sends, those at the same time included', async (t) => {
    const { receiver, send } = await openKyivstar(t);

    await Promise.all([send(), send(), send()]);
    await send();
    assert.equal(readTokenRequests(receiver).length, 1);
    assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-1', 'Bearer token-1', 'Bearer token-1']);
  });

  test('keeps a token for each set of settings: the sends of another config get a token of their own', async (t) => {
    const { receiver, send } = await openKyivstar(t);
    const sendOther = bindSend(createConfigOf(receiver));

    await send();
    await sendOther();
    await send();
    assert.equal(readTokenRequests(receiver).length, 2);
    assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-2', 'Bearer token-1']);
  });

  test('gets a fresh token after a 401 of the send and sends once more with it: the gateway may drop a token before its end', async (t) => {
    const { receiver, send } = await openKyivstar(t, answerKyivstar({ sms: (count) => (count === 1 ? UNAUTHORIZED : null) }));

    assert.deepEqual(await send(), { providerMessageId: MESSAGE_ID });
    await send();
    assert.equal(readTokenRequests(receiver).length, 2);
    assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-2', 'Bearer token-2']);
  });

  test('gives up after a second 401, a refusal of the app for its credentials', async (t) => {
    const { receiver, send } = await openKyivstar(t, answerKyivstar({ sms: () => UNAUTHORIZED }));
    const error = await rejectionOf(send());

    assert.equal(error instanceof ProviderRefusal, true);
    assert.equal(error.message, 'kyivstar refused the message: HTTP 401, code 1001001');
    assert.deepEqual([error.status, error.isTokenCall], [401, false]);
    assert.deepEqual(kyivstarProvider.classify(error), REFUSED_AUTH);
    assert.equal(readTokenRequests(receiver).length, 2);
    assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-2']);
  });

  test('sends nothing when the grant is refused, a refusal of the app for its credentials, and asks for a token again at the next send', async (t) => {
    const grantRefusals = [
      { status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed' } },
      { status: 400, body: { error: 'invalid_grant' } },
    ];

    await Promise.all(grantRefusals.map(async (refusal) => {
      const { receiver, send } = await openKyivstar(t, answerKyivstar({ token: (count) => (count === 1 ? refusal : issueToken(count)) }));
      const error = await rejectionOf(send());

      assert.equal(error instanceof ProviderRefusal, true, String(refusal.status));
      assert.equal(error.message, `kyivstar refused the token request: HTTP ${refusal.status}`);
      assert.deepEqual([error.status, error.isTokenCall], [refusal.status, true]);
      assert.deepEqual(kyivstarProvider.classify(error), REFUSED_AUTH, String(refusal.status));
      assert.equal(readSmsRequests(receiver).length, 0, String(refusal.status));
      assert.deepEqual(await send(), { providerMessageId: MESSAGE_ID }, String(refusal.status));
      assert.deepEqual(readBearers(receiver), ['Bearer token-2'], String(refusal.status));
    }));
  });

  test('sends nothing for a token answer without access_token, and takes it for a failure of the gateway, not of the credentials', async (t) => {
    const answers = [
      { status: 200, body: { token_type: 'Bearer', expires_in: TOKEN_LIFE_SECONDS } },
      { status: 200, body: { access_token: '', expires_in: TOKEN_LIFE_SECONDS } },
      { status: 200 },
    ];

    await Promise.all(answers.map(async (answer) => {
      const { receiver, send } = await openKyivstar(t, answerKyivstar({ token: () => answer }));
      const error = await rejectionOf(send());

      assert.equal(error instanceof ProviderRefusal, true, JSON.stringify(answer));
      assert.deepEqual([error.status, error.isTokenCall], [200, true], JSON.stringify(answer));
      assert.equal(readSmsRequests(receiver).length, 0, JSON.stringify(answer));
      assert.deepEqual(kyivstarProvider.classify(error), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' }, JSON.stringify(answer));
    }));
  });
});

describe('kyivstarProvider.send(): a refusal', () => {
  test('reads the code of a refusal the gateway writes as a number or as text', async (t) => {
    await Promise.all([1002001, '1002001'].map(async (errorCode) => {
      const { send } = await openKyivstar(t, answerKyivstar({ sms: () => ({ status: 422, body: { errorCode, errorMsg: 'Invalid recipient' } }) }));
      const error = await rejectionOf(send());

      assert.equal(error.providerCode, 1002001, typeof errorCode);
      assert.deepEqual(kyivstarProvider.classify(error), { kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-recipient' }, typeof errorCode);
    }));
  });

  test('never names the secret of the client, the token or the recipient in what it rejects with', async (t) => {
    const { send } = await openKyivstar(t, answerKyivstar({
      sms: () => ({ status: 422, body: { errorCode: 1002002, errorMsg: `Number ${PHONE_DIGITS} is not allowed in the sandbox` } }),
    }));
    const error = await rejectionOf(send());
    const written = JSON.stringify([serializeError(error), error.message]);

    assert.equal(error.message, 'kyivstar refused the message: HTTP 422, code 1002002');
    [KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_CLIENT_SECRET, 'token-1', PHONE_DIGITS, TEXT].forEach((secret) => {
      assert.equal(written.includes(secret), false, secret);
    });
  });
});

describe('kyivstarProvider.send(): a failure of the way there', () => {
  test('takes a failure of the way to the token endpoint for a temporary one, a deadline included: a token call carries no message', async (t) => {
    const downUrl = `http://127.0.0.1:${await getFreePort()}/token`;
    const hanging = await openKyivstar(t, answerKyivstar({ token: () => HANGING }), { notification: { channelTimeout: SHORT_TIMEOUT } });
    const unreached = await openKyivstar(t, answerKyivstar(), { settings: { tokenUrl: downUrl } });

    assert.deepEqual(kyivstarProvider.classify(await rejectionOf(hanging.send())), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'timeout' });
    assert.deepEqual(kyivstarProvider.classify(await rejectionOf(unreached.send())), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unreached' });
    assert.equal(readSmsRequests(hanging.receiver).length, 0);
  });

  test('takes a TLS of the token endpoint the app cannot set up for a refusal of the app, and sends nothing: a certificate it does not trust, https to a port of plain http', async (t) => {
    const untrusted = await createUntrustedServer(t);
    const receiver = await createSmsReceiver(t, answerKyivstar());
    const sends = [`${untrusted.url}/token`, `https://${new URL(receiver.url).host}${SMS_PATH.KYIVSTAR_TOKEN}`]
      .map((tokenUrl) => bindSend(createConfigOf(receiver, { settings: { tokenUrl } })));
    const errors = await Promise.all(sends.map((send) => rejectionOf(send())));

    errors.forEach((error, index) => assert.deepEqual(kyivstarProvider.classify(error), REFUSED_TLS, String(index)));
    assert.deepEqual([untrusted.requests, receiver.requests], [[], []]);
  });

  test('takes a deadline of the send for an unknown failure: the gateway may have taken the message', async (t) => {
    const { receiver, send } = await openKyivstar(t, answerKyivstar({ sms: () => HANGING }), { notification: { channelTimeout: SHORT_TIMEOUT } });

    assert.deepEqual(kyivstarProvider.classify(await rejectionOf(send())), { kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' });
    assert.equal(readSmsRequests(receiver).length, 1);
  });
});

describe('kyivstarProvider.send(): the life of a token', () => {
  test('keeps a token for the expires_in of its answer less config.notification.tokenRefreshMargin, from the start of the call that got it', async (t) => {
    const clock = mockClock(t);
    const { receiver, send } = await openKyivstar(t);
    const endsAt = CLOCK_START_MS + TOKEN_LIFE_MS - REFRESH_MARGIN_MS;

    await send();
    clock.now = endsAt - 1;
    await send();
    clock.now = endsAt;
    await send();
    assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
  });

  test('keeps a token whose answer names no life, or none it can read, as if it lived config.notification.defaultTokenLife: for half of it, less than twice the margin', async (t) => {
    const clock = mockClock(t);
    const lives = [{}, { expires_in: null }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: 'soon' }];
    const endsAt = CLOCK_START_MS + DEFAULT_TOKEN_LIFE_MS / 2;

    assert.ok(DEFAULT_TOKEN_LIFE_MS < 2 * REFRESH_MARGIN_MS);
    await mapSeries(lives, async (lifeFields) => {
      const { receiver, send } = await openKyivstar(t, answerKyivstar({ token: (count) => issueToken(count, lifeFields) }));

      clock.now = CLOCK_START_MS;
      await send();
      clock.now = endsAt - 1;
      await send();
      clock.now = endsAt;
      await send();
      assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-1', 'Bearer token-2'], JSON.stringify(lifeFields));
    });
  });

  test('takes the life of a token whose answer names none from config.notification.defaultTokenLife, less the margin, as that of one whose answer names it', async (t) => {
    const clock = mockClock(t);
    const { receiver, send } = await openKyivstar(t, answerKyivstar({ token: (count) => issueToken(count, {}) }), { notification: { defaultTokenLife: TOKEN_LIFE } });
    const endsAt = CLOCK_START_MS + TOKEN_LIFE_MS - REFRESH_MARGIN_MS;

    await send();
    clock.now = endsAt - 1;
    await send();
    clock.now = endsAt;
    await send();
    assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
  });

  test('reads an expires_in written as text', async (t) => {
    const clock = mockClock(t);
    const { receiver, send } = await openKyivstar(t, answerKyivstar({ token: (count) => issueToken(count, { expires_in: String(TOKEN_LIFE_SECONDS) }) }));
    const endsAt = CLOCK_START_MS + TOKEN_LIFE_MS - REFRESH_MARGIN_MS;

    await send();
    clock.now = endsAt - 1;
    await send();
    clock.now = endsAt;
    await send();
    assert.deepEqual(readBearers(receiver), ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
  });
});

describe('kyivstarProvider.classify()', () => {
  const CASES = [
    ['a number the gateway cannot read', refusalOf(422, 1002001), CHANNEL_FAILURE.PERMANENT, 'invalid-recipient'],
    ['a number outside the sandbox', refusalOf(422, 1002002), CHANNEL_FAILURE.REFUSED, 'code-1002002'],
    ['a 422 without a code', refusalOf(422), CHANNEL_FAILURE.REFUSED, 'code-422'],
    ['a request the gateway refuses', refusalOf(400, 1000001), CHANNEL_FAILURE.REFUSED, 'code-1000001'],
    ['a 400 without a code', refusalOf(400), CHANNEL_FAILURE.REFUSED, 'code-400'],
    ['a 401 that outlived a fresh token', refusalOf(401, 1001001), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['an alpha name the account may not use', refusalOf(403, 1001003), CHANNEL_FAILURE.REFUSED, 'code-1001003'],
    ['a text over one segment', refusalOf(413, 1001004), CHANNEL_FAILURE.REFUSED, 'code-1001004'],
    ['a path the gateway does not know', refusalOf(404), CHANNEL_FAILURE.REFUSED, 'code-404'],
    ['a limit of the gateway', refusalOf(429), CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a fault of the gateway', refusalOf(500), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a 503', refusalOf(503, 5000000), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a refused grant', refusalOf(401, null, { isTokenCall: true }), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['a grant of a request the endpoint refuses', refusalOf(400, null, { isTokenCall: true }), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['a grant answered 422, never a refusal of the recipient', refusalOf(422, 1002001, { isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a grant answered 403', refusalOf(403, null, { isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a grant answered 404', refusalOf(404, null, { isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a grant over the limit', refusalOf(429, null, { isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a grant the gateway failed', refusalOf(503, null, { isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a refused connection', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNREFUSED'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a name that is not found', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ENOTFOUND'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a send the connect deadline of fetch() ended before its TLS was up', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'UND_ERR_CONNECT_TIMEOUT'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a certificate of the gateway the app does not trust', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'DEPTH_ZERO_SELF_SIGNED_CERT'), REFUSED_TLS.kind, REFUSED_TLS.reason],
    ['a token call the connect deadline of fetch() ended before its TLS was up', tokenWayFailureOf(UPSTREAM_FAILURE.NETWORK, 'UND_ERR_CONNECT_TIMEOUT'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['an expired certificate of the token endpoint', tokenWayFailureOf(UPSTREAM_FAILURE.NETWORK, 'CERT_HAS_EXPIRED'), REFUSED_TLS.kind, REFUSED_TLS.reason],
    ['https to a token endpoint of plain http', tokenWayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ERR_SSL_WRONG_VERSION_NUMBER'), REFUSED_TLS.kind, REFUSED_TLS.reason],
    ['a deadline of the token call', tokenWayFailureOf(UPSTREAM_FAILURE.TIMEOUT), CHANNEL_FAILURE.TEMPORARY, 'timeout'],
    ['a token call cut on its way', tokenWayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNRESET'), CHANNEL_FAILURE.TEMPORARY, 'interrupted'],
    ['a deadline of the send', wayFailureOf(UPSTREAM_FAILURE.TIMEOUT), CHANNEL_FAILURE.UNKNOWN, 'timeout'],
    ['a connection reset during the send', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNRESET'), CHANNEL_FAILURE.UNKNOWN, 'interrupted'],
    ['an address that is no URL', wayFailureOf(UPSTREAM_FAILURE.INVALID_URL), CHANNEL_FAILURE.REFUSED, 'address'],
    ['an error of no call', new TypeError('Unexpected'), CHANNEL_FAILURE.TEMPORARY, null],
  ];

  CASES.forEach(([what, error, kind, reason]) => {
    test(`"${kind}" for ${what}`, () => {
      assert.deepEqual(kyivstarProvider.classify(error), { kind, reason });
    });
  });
});
