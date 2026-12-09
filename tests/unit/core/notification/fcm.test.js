import { createContext, runInContext } from '#core/context/index.js';
import { toUpstreamAppError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { fcmProvider } from '#core/notification/providers/fcm.js';
import { ProviderRefusal } from '#core/notification/providers/failure.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { getFreePort } from '#root/tests/helper/process.js';
import {
  createFcmReceiver,
  FCM_PATH,
  FCM_REFUSALS,
  FCM_SERVICE_ACCOUNT,
  FCM_TEST_ENV,
  FCM_TOKEN_REFUSALS,
  readFcmAssertion,
  readPushSection,
  refuseFcmCall,
  toFcmMessageName,
  toServiceAccountEnvValue,
} from '#root/tests/helper/push.js';
import { createUntrustedServer } from '#root/tests/helper/tls.js';
import { mapSeries } from '#utils/async.js';
import {
  addToDate,
  convertStringToMs,
  nowUtc,
  toUnixSeconds,
} from '#utils/date.js';
import { sha256 } from '#utils/hash.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';

const { FCM } = NOTIFICATION_PROVIDER;

const REGISTRATION_TOKEN = 'cTestDevice0123:APA91bH3_token-of-the-test-device_0123456789abcdefABCDEF';
const TITLE = 'A new way to sign in';
const BODY = 'Google can now sign you in to Acme.';
const SITE_PATH = '/settings/sessions';
const MESSAGE = Object.freeze({ title: TITLE, body: BODY, url: SITE_PATH });
const TYPE = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;

const UUID_HYPHENS_REGEXP = /-/g;
const SITE_URL = `https://app.test${SITE_PATH}`;
const FRONTEND_URL = `https://www.app.test${SITE_PATH}`;

const MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_AUDIENCE = 'https://oauth2.googleapis.com/token';
const ASSERTION_LIFE_SECONDS = 3600;

const TTL_MAX_SECONDS = 2419200;
const TEN_MINUTES_SECONDS = 600;

// The seconds a slow machine may take between the moment a test reads the clock and the send.
const SEND_SLACK_SECONDS = 30;

const TOKEN_LIFE_MS = convertStringToMs('3599s');
const { tokenRefreshMargin } = createTestConfig().notification;
const REFRESH_MARGIN_MS = convertStringToMs(tokenRefreshMargin);
const CLOCK_START_MS = 1000;

const SHORT_TIMEOUT = '0.3s';
const HANGING = Object.freeze({ isHanging: true });
const TOKEN_SERVICE = 'push-fcm-token';

const RSA_OPTIONS = Object.freeze({ modulusLength: 2048 });

const SEND_REFUSAL = 'fcmProvider.send(message, recipient, { settings, config, notificationId, notificationType, expiresAt }) requires a subscription with its token, the id and the type of the notification, and the end of the push';

const REFUSED_AUTH = Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: 'auth' });
const REFUSED_TLS = Object.freeze({ kind: CHANNEL_FAILURE.REFUSED, reason: 'tls' });
const UNAVAILABLE = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' });

function createSubscription(token = REGISTRATION_TOKEN) {
  return {
    id: uuidv7(),
    provider: FCM,
    token,
    tokenHash: sha256(token),
  };
}

function answerFcm({ token = () => null, send = () => null } = {}) {
  const counts = { token: 0, send: 0 };

  function respond(request) {
    if (request.path === FCM_PATH.TOKEN) {
      counts.token += 1;

      return token(counts.token);
    }

    if (request.path === FCM_PATH.SEND) {
      counts.send += 1;

      return send(counts.send);
    }

    return null;
  }

  return respond;
}

function createConfigOf(receiver, { settings = {}, env = {}, ...sections } = {}) {
  const section = readPushSection(receiver, { env: { ...FCM_TEST_ENV, ...env } });
  const providers = { ...section.providers, [FCM]: { ...section.providers[FCM], ...settings } };

  return createTestConfig({ env, ...sections, notification: { push: { ...section, providers }, ...sections.notification } });
}

function bindSend(config) {
  const settings = config.notification.push.providers.fcm;
  const context = createContext({ config, log: createLogger(config.logger) });

  function send({
    message = MESSAGE,
    recipient = createSubscription(),
    notificationId = uuidv7(),
    notificationType = TYPE,
    expiresAt = addToDate(nowUtc(), '1d').toISOString(),
  } = {}) {
    return runInContext(context, () => fcmProvider.send(message, recipient, {
      settings,
      config,
      notificationId,
      notificationType,
      expiresAt,
    }));
  }

  return send;
}

async function openFcm(t, respond = answerFcm(), { account, ...options } = {}) {
  const receiver = await createFcmReceiver(t, respond, { account });
  const config = createConfigOf(receiver, options);

  return { receiver, send: bindSend(config) };
}

function readBearers(receiver) {
  return receiver.findSends().map((request) => request.headers.authorization);
}

function readSentMessage(receiver, index = 0) {
  return receiver.findSends()[index].body.message;
}

function mockClock(t) {
  const clock = { now: CLOCK_START_MS };

  t.mock.method(performance, 'now', () => clock.now);

  return clock;
}

function refusalOf(status, { providerCode = null, isTokenCall = false } = {}) {
  return new ProviderRefusal({
    provider: FCM,
    status,
    providerCode,
    isTokenCall,
  });
}

function wayFailureOf(reason, code, service = 'push-fcm') {
  return toUpstreamAppError(new UpstreamError(reason, { service, code }));
}

function tokenWayFailureOf(reason, code) {
  return wayFailureOf(reason, code, TOKEN_SERVICE);
}

function refuseEcho() {
  return refuseFcmCall(400, 'INVALID_ARGUMENT', `Invalid registration ${REGISTRATION_TOKEN} for "${TITLE}": ${BODY}`, [{
    '@type': 'type.googleapis.com/google.rpc.BadRequest',
    fieldViolations: [{ field: 'message.token', description: REGISTRATION_TOKEN }],
  }]);
}

describe('fcmProvider.send(): the token', () => {
  test('gets a token by the JWT-bearer grant with an assertion of the service account the token endpoint takes, then posts the message with it', async (t) => {
    const { receiver, send } = await openFcm(t);
    const sent = await send();
    const [tokenRequest] = receiver.findTokenCalls();
    const [sendRequest] = receiver.findSends();
    const { header, claims, failed } = readFcmAssertion(tokenRequest);

    assert.deepEqual(sent, { providerMessageId: toFcmMessageName(1) });
    assert.deepEqual(failed, []);
    assert.equal(tokenRequest.method, 'POST');
    assert.equal(tokenRequest.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(tokenRequest.headers.accept, 'application/json');
    assert.deepEqual(Object.keys(tokenRequest.body).sort(), ['assertion', 'grant_type']);
    assert.equal(tokenRequest.body.grant_type, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    assert.deepEqual(header, { alg: 'RS256', typ: 'JWT', kid: FCM_SERVICE_ACCOUNT.fields.private_key_id });
    assert.deepEqual([claims.iss, claims.scope, claims.aud], [FCM_SERVICE_ACCOUNT.fields.client_email, MESSAGING_SCOPE, TOKEN_AUDIENCE]);
    assert.equal(claims.exp - claims.iat, ASSERTION_LIFE_SECONDS);
    assert.ok(Math.abs(claims.iat - toUnixSeconds(nowUtc())) <= SEND_SLACK_SECONDS, String(claims.iat));
    assert.equal(sendRequest.method, 'POST');
    assert.equal(sendRequest.headers.authorization, 'Bearer fcm-token-1');
    assert.match(sendRequest.headers['content-type'], /^application\/json/);
    assert.equal(sendRequest.headers.accept, 'application/json');
    assert.deepEqual(receiver.requests.map((request) => request.path), [FCM_PATH.TOKEN, FCM_PATH.SEND]);
  });

  test('names no kid in the assertion of an account whose key file has no private_key_id', async (t) => {
    const { private_key_id: keyId, ...fields } = FCM_SERVICE_ACCOUNT.fields;
    const account = { fields, publicKey: FCM_SERVICE_ACCOUNT.publicKey };
    const { receiver, send } = await openFcm(t, answerFcm(), { account, env: { APP_PUSH_FCM_SERVICE_ACCOUNT: toServiceAccountEnvValue(fields) } });

    await send();

    const { header, failed } = readFcmAssertion(receiver.findTokenCalls()[0], account);

    assert.equal(typeof keyId, 'string');
    assert.deepEqual(failed, []);
    assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' });
  });

  test('sends nothing when the token endpoint refuses an assertion signed by a key that is not the one of the account: a refusal of the app for its credentials', async (t) => {
    const other = { fields: FCM_SERVICE_ACCOUNT.fields, publicKey: generateKeyPairSync('rsa', RSA_OPTIONS).publicKey };
    const { receiver, send } = await openFcm(t, answerFcm(), { account: other });
    const error = await rejectionOf(send());

    assert.deepEqual(readFcmAssertion(receiver.findTokenCalls()[0], other).failed, ['signature']);
    assert.deepEqual(fcmProvider.classify(error), REFUSED_AUTH);
    assert.equal(receiver.findSends().length, 0);
  });

  test('gets one token for many sends, those at the same time included', async (t) => {
    const { receiver, send } = await openFcm(t);

    await Promise.all([send(), send(), send()]);
    await send();
    assert.equal(receiver.findTokenCalls().length, 1);
    assert.deepEqual(readBearers(receiver), ['Bearer fcm-token-1', 'Bearer fcm-token-1', 'Bearer fcm-token-1', 'Bearer fcm-token-1']);
  });

  test('keeps a token for each set of settings: the sends of another config get a token of their own', async (t) => {
    const { receiver, send } = await openFcm(t);
    const sendOther = bindSend(createConfigOf(receiver));

    await send();
    await sendOther();
    await send();
    assert.equal(receiver.findTokenCalls().length, 2);
    assert.deepEqual(readBearers(receiver), ['Bearer fcm-token-1', 'Bearer fcm-token-2', 'Bearer fcm-token-1']);
  });

  test('keeps a token for the expires_in of its answer less config.notification.tokenRefreshMargin, from the start of the call that got it', async (t) => {
    const clock = mockClock(t);
    const { receiver, send } = await openFcm(t);
    const endsAt = CLOCK_START_MS + TOKEN_LIFE_MS - REFRESH_MARGIN_MS;

    await send();
    clock.now = endsAt - 1;
    await send();
    clock.now = endsAt;
    await send();
    assert.deepEqual(readBearers(receiver), ['Bearer fcm-token-1', 'Bearer fcm-token-1', 'Bearer fcm-token-2']);
  });

  test('gets a fresh token after a 401 of the token, one without a code of FCM, and sends once more with it: Google may drop a token before its end', async (t) => {
    const { receiver, send } = await openFcm(t, answerFcm({ send: (count) => (count === 1 ? FCM_REFUSALS.UNAUTHENTICATED : null) }));

    assert.deepEqual(await send(), { providerMessageId: toFcmMessageName(1) });
    await send();
    assert.equal(receiver.findTokenCalls().length, 2);
    assert.deepEqual(readBearers(receiver), ['Bearer fcm-token-1', 'Bearer fcm-token-2', 'Bearer fcm-token-2']);
  });

  test('gives up after a second 401 of the token, a refusal of the app for its credentials', async (t) => {
    const { receiver, send } = await openFcm(t, answerFcm({ send: () => FCM_REFUSALS.UNAUTHENTICATED }));
    const error = await rejectionOf(send());

    assert.equal(error instanceof ProviderRefusal, true);
    assert.equal(error.message, 'fcm refused the message: HTTP 401');
    assert.deepEqual([error.status, error.providerCode, error.isTokenCall], [401, null, false]);
    assert.deepEqual(fcmProvider.classify(error), REFUSED_AUTH);
    assert.equal(receiver.findTokenCalls().length, 2);
    assert.deepEqual(readBearers(receiver), ['Bearer fcm-token-1', 'Bearer fcm-token-2']);
  });

  test('takes a 401 of THIRD_PARTY_AUTH_ERROR for a refusal of the APNs key of the project at once: no fresh token, and the token stays for the sends after it', async (t) => {
    const { receiver, send } = await openFcm(t, answerFcm({ send: (count) => (count === 1 ? FCM_REFUSALS.THIRD_PARTY_AUTH_ERROR : null) }));
    const error = await rejectionOf(send());

    assert.equal(error.message, 'fcm refused the message: HTTP 401, code THIRD_PARTY_AUTH_ERROR');
    assert.deepEqual(fcmProvider.classify(error), { kind: CHANNEL_FAILURE.REFUSED, reason: 'code-THIRD_PARTY_AUTH_ERROR' });
    assert.deepEqual([receiver.findTokenCalls().length, receiver.findSends().length], [1, 1]);
    assert.deepEqual(await send(), { providerMessageId: toFcmMessageName(1) });
    assert.deepEqual(readBearers(receiver), ['Bearer fcm-token-1', 'Bearer fcm-token-1']);
    assert.equal(receiver.findTokenCalls().length, 1);
  });

  test('sends nothing when the grant is refused, a refusal of the app for its credentials (a bad key, a wrong clock), and asks for a token again at the next send', async (t) => {
    const grantRefusals = [FCM_TOKEN_REFUSALS.INVALID_SIGNATURE, FCM_TOKEN_REFUSALS.INVALID_TIME, FCM_TOKEN_REFUSALS.INVALID_CLIENT];

    await Promise.all(grantRefusals.map(async (refusal) => {
      const label = refusal.body.error_description;
      const { receiver, send } = await openFcm(t, answerFcm({ token: (count) => (count === 1 ? refusal : null) }));
      const error = await rejectionOf(send());

      assert.equal(error instanceof ProviderRefusal, true, label);
      assert.equal(error.message, `fcm refused the token request: HTTP ${refusal.status}`, label);
      assert.deepEqual([error.status, error.isTokenCall], [refusal.status, true], label);
      assert.deepEqual(fcmProvider.classify(error), REFUSED_AUTH, label);
      assert.equal(receiver.findSends().length, 0, label);
      assert.deepEqual(await send(), { providerMessageId: toFcmMessageName(1) }, label);
      assert.deepEqual(readBearers(receiver), ['Bearer fcm-token-1'], label);
    }));
  });

  test('takes a token endpoint that fails or answers without access_token for a failure of Google, temporary: a token call carries no push', async (t) => {
    const cases = [
      [FCM_TOKEN_REFUSALS.UNAVAILABLE, UNAVAILABLE],
      [{ status: 429, body: { error: 'rate_limit_exceeded' } }, { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'rate-limited' }],
      [{ status: 200, body: { token_type: 'Bearer', expires_in: 3599 } }, UNAVAILABLE],
      [{ status: 200 }, UNAVAILABLE],
    ];

    await Promise.all(cases.map(async ([answer, failure]) => {
      const { receiver, send } = await openFcm(t, answerFcm({ token: () => answer }));
      const error = await rejectionOf(send());

      assert.deepEqual([error.status, error.isTokenCall], [answer.status, true], JSON.stringify(answer));
      assert.deepEqual(fcmProvider.classify(error), failure, JSON.stringify(answer));
      assert.equal(receiver.findSends().length, 0, JSON.stringify(answer));
    }));
  });

  test('takes a failure of the way to the token endpoint for a temporary one, a deadline included, and its TLS the app cannot set up for a refusal', async (t) => {
    const downUrl = `http://127.0.0.1:${await getFreePort()}/token`;
    const untrusted = await createUntrustedServer(t);
    const hanging = await openFcm(t, answerFcm({ token: () => HANGING }), { notification: { channelTimeout: SHORT_TIMEOUT } });
    const unreached = await openFcm(t, answerFcm(), { settings: { tokenUrl: downUrl } });
    const tls = await openFcm(t, answerFcm(), { settings: { tokenUrl: `${untrusted.url}/token` } });

    assert.deepEqual(fcmProvider.classify(await rejectionOf(hanging.send())), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'timeout' });
    assert.deepEqual(fcmProvider.classify(await rejectionOf(unreached.send())), { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unreached' });
    assert.deepEqual(fcmProvider.classify(await rejectionOf(tls.send())), REFUSED_TLS);
    assert.deepEqual([hanging.receiver.findSends().length, untrusted.requests.length], [0, 0]);
  });
});

describe('fcmProvider.send(): the message', () => {
  test('writes the registration token, the title and the body, and as data the type and the absolute url, all of them text', async (t) => {
    const { receiver, send } = await openFcm(t);

    await send();

    const message = readSentMessage(receiver);

    assert.equal(message.token, REGISTRATION_TOKEN);
    assert.deepEqual(message.notification, { title: TITLE, body: BODY });
    assert.deepEqual(message.data, { type: TYPE, url: SITE_URL });
    Object.values(message.data).forEach((value) => assert.equal(typeof value, 'string', value));
    assert.deepEqual(Object.keys(message).sort(), ['android', 'apns', 'data', 'notification', 'token', 'webpush']);
  });

  test('tags the push with the id of its notification on every platform, Topic of web push being the id without its hyphens', async (t) => {
    const { receiver, send } = await openFcm(t);
    const notificationId = uuidv7();

    await send({ notificationId });

    const { android, apns, webpush } = readSentMessage(receiver);

    assert.equal(android.notification.tag, notificationId);
    assert.equal(apns.headers['apns-collapse-id'], notificationId);
    assert.equal(webpush.notification.tag, notificationId);
    assert.equal(webpush.headers.Topic, notificationId.replace(UUID_HYPHENS_REGEXP, ''));
    assert.match(webpush.headers.Topic, /^[0-9a-f]{32}$/);
  });

  test('asks a high priority of Android and a high urgency of web push, and names nothing else of Android and APNs', async (t) => {
    const { receiver, send } = await openFcm(t);

    await send();

    const { android, apns, webpush } = readSentMessage(receiver);

    assert.deepEqual(Object.keys(android).sort(), ['notification', 'priority', 'ttl']);
    assert.equal(android.priority, 'HIGH');
    assert.deepEqual(Object.keys(apns.headers).sort(), ['apns-collapse-id', 'apns-expiration']);
    assert.deepEqual(Object.keys(webpush.headers).sort(), ['TTL', 'Topic', 'Urgency']);
    assert.equal(webpush.headers.Urgency, 'high');
  });

  test('names the life of the push by the whole seconds left to its end, from 1 to 28 days: android ttl, web push TTL, and apns-expiration the second it ends', async (t) => {
    const now = nowUtc();
    const cases = [
      [addToDate(now, '10m').toISOString(), (ttl) => ttl > TEN_MINUTES_SECONDS - SEND_SLACK_SECONDS && ttl <= TEN_MINUTES_SECONDS],
      [addToDate(now, '40d').toISOString(), (ttl) => ttl === TTL_MAX_SECONDS],
      [addToDate(now, '-1m').toISOString(), (ttl) => ttl === 1],
      [addToDate(now, '10m'), (ttl) => ttl > TEN_MINUTES_SECONDS - SEND_SLACK_SECONDS && ttl <= TEN_MINUTES_SECONDS],
    ];
    const { receiver, send } = await openFcm(t);

    await mapSeries(cases, ([expiresAt]) => send({ expiresAt }));
    receiver.findSends().forEach((request, index) => {
      const [expiresAt, isExpected] = cases[index];
      const { android, apns, webpush } = request.body.message;
      const ttl = Number(webpush.headers.TTL);
      const expiration = Number(apns.headers['apns-expiration']);

      assert.equal(isExpected(ttl), true, `${expiresAt}: ${ttl}`);
      assert.equal(android.ttl, `${ttl}s`, String(expiresAt));
      assert.equal(typeof apns.headers['apns-expiration'], 'string', String(expiresAt));
      assert.ok(Math.abs(expiration - (toUnixSeconds(nowUtc()) + ttl)) <= SEND_SLACK_SECONDS, `${expiresAt}: ${expiration}`);
    });
  });

  test('gives a web push its link to open over https alone, and a push without a url neither a url nor a link', async (t) => {
    const receiver = await createFcmReceiver(t);
    const sendSecure = bindSend(createConfigOf(receiver));
    const sendPlain = bindSend(createConfigOf(receiver, { env: { APP_PROTOCOL: 'http', APP_HOST: 'localhost:4173' } }));

    await sendSecure();
    await sendPlain();
    await sendSecure({ message: { ...MESSAGE, url: null } });

    const [secure, plain, bare] = receiver.findSends().map((request) => request.body.message);

    assert.deepEqual(secure.webpush.fcm_options, { link: SITE_URL });
    assert.deepEqual(plain.data, { type: TYPE, url: `http://localhost:4173${SITE_PATH}` });
    assert.equal(Object.hasOwn(plain.webpush, 'fcm_options'), false);
    assert.deepEqual(bare.data, { type: TYPE });
    assert.equal(Object.hasOwn(bare.webpush, 'fcm_options'), false);
  });

  test('points the url of the data and the link of a web push to the page on the host of the frontend under APP_SITE_HOST, not on that of the API', async (t) => {
    const { receiver, send } = await openFcm(t, answerFcm(), { env: SITE_TEST_ENV });

    await send();

    const { data, webpush } = readSentMessage(receiver);

    assert.deepEqual(data, { type: TYPE, url: FRONTEND_URL });
    assert.deepEqual(webpush.fcm_options, { link: FRONTEND_URL });
  });

  test('gives null for the name of the message of an answer without one', async (t) => {
    const { send } = await openFcm(t, answerFcm({ send: () => ({ status: 200, body: {} }) }));

    assert.deepEqual(await send(), { providerMessageId: null });
  });

  test('requires a subscription with its token, the UUID of the notification, its type and the end of the push, and calls nothing without them', async (t) => {
    const { receiver, send } = await openFcm(t);
    const calls = [
      { recipient: createSubscription('') },
      { recipient: { ...createSubscription(), token: undefined } },
      { recipient: null },
      { notificationId: 'not-a-uuid' },
      { notificationId: null },
      { notificationType: '' },
      { notificationType: null },
      { expiresAt: null },
      { expiresAt: 'tomorrow' },
    ];

    await Promise.all(calls.map((call, index) => assert.rejects(send(call), { name: 'TypeError', message: SEND_REFUSAL }, String(index))));
    assert.deepEqual(receiver.requests, []);
  });
});

describe('fcmProvider.send(): a refusal of FCM', () => {
  const ROWS = [
    ['an app gone from the device, its token with it: routine', FCM_REFUSALS.UNREGISTERED, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'unregistered', isRoutine: true }],
    ['a token of another project', FCM_REFUSALS.SENDER_ID_MISMATCH, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'sender-id-mismatch' }],
    ['INVALID_ARGUMENT of an FcmError that names no field of the message: a text that is no token', FCM_REFUSALS.INVALID_TOKEN, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-token' }],
    ['a BadRequest that names a field of the message, without an FcmError', FCM_REFUSALS.INVALID_DATA, { kind: CHANNEL_FAILURE.REFUSED, reason: 'code-400' }],
    ['INVALID_ARGUMENT of an FcmError beside a BadRequest that names a field of the message', FCM_REFUSALS.INVALID_DATA_CODED, { kind: CHANNEL_FAILURE.REFUSED, reason: 'code-INVALID_ARGUMENT' }],
    ['THIRD_PARTY_PERMISSION_DENIED of a web push registration made with other web push keys', FCM_REFUSALS.THIRD_PARTY_PERMISSION_DENIED, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'third-party-permission-denied' }],
    ['PERMISSION_DENIED of an account without the role', FCM_REFUSALS.PERMISSION_DENIED, { kind: CHANNEL_FAILURE.REFUSED, reason: 'code-403' }],
    ['a 404 without an FcmError: a wrong project or path, never a device', FCM_REFUSALS.NOT_FOUND, { kind: CHANNEL_FAILURE.REFUSED, reason: 'code-404' }],
    ['a bare 404 of a proxy', FCM_REFUSALS.BARE_NOT_FOUND, { kind: CHANNEL_FAILURE.REFUSED, reason: 'code-404' }],
    ['QUOTA_EXCEEDED', FCM_REFUSALS.QUOTA_EXCEEDED, { kind: CHANNEL_FAILURE.TEMPORARY, reason: 'rate-limited' }],
    ['UNAVAILABLE', FCM_REFUSALS.UNAVAILABLE, UNAVAILABLE],
    ['INTERNAL', FCM_REFUSALS.INTERNAL, UNAVAILABLE],
  ];

  test('classifies each refusal of the send by the code of its FcmError, then by its status', async (t) => {
    await Promise.all(ROWS.map(async ([what, answer, failure]) => {
      const { receiver, send } = await openFcm(t, answerFcm({ send: () => answer }));
      const error = await rejectionOf(send());

      assert.equal(error instanceof ProviderRefusal, true, what);
      assert.deepEqual(fcmProvider.classify(error), failure, what);
      assert.deepEqual([receiver.findTokenCalls().length, receiver.findSends().length], [1, 1], what);
    }));
  });

  test('keeps the code of an FcmError in the refusal and its message, and the status alone without one', async (t) => {
    const cases = [
      [FCM_REFUSALS.UNREGISTERED, 'UNREGISTERED', 'fcm refused the message: HTTP 404, code UNREGISTERED'],
      [FCM_REFUSALS.INVALID_DATA, null, 'fcm refused the message: HTTP 400'],
      [FCM_REFUSALS.BARE_NOT_FOUND, null, 'fcm refused the message: HTTP 404'],
    ];

    await Promise.all(cases.map(async ([answer, providerCode, message]) => {
      const { send } = await openFcm(t, answerFcm({ send: () => answer }));
      const error = await rejectionOf(send());

      assert.deepEqual([error.provider, error.status, error.providerCode, error.isTokenCall], [FCM, answer.status, providerCode, false], message);
      assert.equal(error.message, message);
    }));
  });

  test('never names the private key, the assertion, the access token, the registration token or the text of the push in what it rejects with', async (t) => {
    const echo = refuseEcho();
    const { receiver, send } = await openFcm(t, answerFcm({ send: () => echo }));
    const error = await rejectionOf(send());
    const written = JSON.stringify([serializeError(error), error.message, fcmProvider.classify(error)]);
    const { assertion } = receiver.findTokenCalls()[0].body;
    const keyLine = FCM_SERVICE_ACCOUNT.fields.private_key.split('\n')[1];

    [keyLine, assertion, 'fcm-token-1', REGISTRATION_TOKEN, TITLE, BODY].forEach((secret) => {
      assert.equal(written.includes(secret), false, secret.slice(0, 16));
    });
  });

  test('takes a deadline of the send for an unknown failure: FCM may have taken the push', async (t) => {
    const { receiver, send } = await openFcm(t, answerFcm({ send: () => HANGING }), { notification: { channelTimeout: SHORT_TIMEOUT } });

    assert.deepEqual(fcmProvider.classify(await rejectionOf(send())), { kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' });
    assert.equal(receiver.findSends().length, 1);
  });
});

describe('fcmProvider.classify()', () => {
  const CASES = [
    ['a 401 that outlived a fresh token', refusalOf(401), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['a 403 without a code', refusalOf(403), CHANNEL_FAILURE.REFUSED, 'code-403'],
    ['a 400 without a code', refusalOf(400), CHANNEL_FAILURE.REFUSED, 'code-400'],
    ['a code FCM adds later', refusalOf(400, { providerCode: 'SOMETHING_NEW' }), CHANNEL_FAILURE.REFUSED, 'code-SOMETHING_NEW'],
    ['a limit', refusalOf(429), CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a fault of FCM', refusalOf(500), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a refused grant', refusalOf(400, { isTokenCall: true }), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['a grant of a client Google does not know', refusalOf(401, { isTokenCall: true }), REFUSED_AUTH.kind, REFUSED_AUTH.reason],
    ['a grant answered 403', refusalOf(403, { isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a grant answered 404, never a device gone', refusalOf(404, { providerCode: 'UNREGISTERED', isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'unavailable'],
    ['a grant over the limit', refusalOf(429, { isTokenCall: true }), CHANNEL_FAILURE.TEMPORARY, 'rate-limited'],
    ['a refused connection', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNREFUSED'), CHANNEL_FAILURE.TEMPORARY, 'unreached'],
    ['a certificate of FCM the app does not trust', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'DEPTH_ZERO_SELF_SIGNED_CERT'), REFUSED_TLS.kind, REFUSED_TLS.reason],
    ['a deadline of the send', wayFailureOf(UPSTREAM_FAILURE.TIMEOUT), CHANNEL_FAILURE.UNKNOWN, 'timeout'],
    ['a connection reset during the send', wayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNRESET'), CHANNEL_FAILURE.UNKNOWN, 'interrupted'],
    ['an address that is no URL', wayFailureOf(UPSTREAM_FAILURE.INVALID_URL), CHANNEL_FAILURE.REFUSED, 'address'],
    ['a deadline of the token call', tokenWayFailureOf(UPSTREAM_FAILURE.TIMEOUT), CHANNEL_FAILURE.TEMPORARY, 'timeout'],
    ['a token call cut on its way', tokenWayFailureOf(UPSTREAM_FAILURE.NETWORK, 'ECONNRESET'), CHANNEL_FAILURE.TEMPORARY, 'interrupted'],
    ['an expired certificate of the token endpoint', tokenWayFailureOf(UPSTREAM_FAILURE.NETWORK, 'CERT_HAS_EXPIRED'), REFUSED_TLS.kind, REFUSED_TLS.reason],
    ['an error of no call', new TypeError('Unexpected'), CHANNEL_FAILURE.TEMPORARY, null],
  ];

  CASES.forEach(([what, error, kind, reason]) => {
    test(`"${kind}" for ${what}`, () => {
      assert.deepEqual(fcmProvider.classify(error), { kind, reason });
    });
  });
});
