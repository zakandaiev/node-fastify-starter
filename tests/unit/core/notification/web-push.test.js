import { createHttpConfig } from '#config/http.js';
import { createContext, runInContext } from '#core/context/index.js';
import { toUpstreamAppError, UpstreamError } from '#core/http/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { webPushProvider } from '#core/notification/providers/web-push.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { UPSTREAM_FAILURE } from '#enums/upstream-failure.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { getFreePort } from '#root/tests/helper/process.js';
import {
  createWebPushReceiver,
  createWebPushSubscriber,
  createWebPushSubscription,
  readPushSection,
  readVapidAuthorization,
  readWebPush,
  WEB_PUSH_HTTP_SECTION,
  WEB_PUSH_KEYS,
  WEB_PUSH_PATH,
  WEB_PUSH_TEST_ENV,
} from '#root/tests/helper/push.js';
import { createUntrustedServer } from '#root/tests/helper/tls.js';
import { mapSeries } from '#utils/async.js';
import {
  addToDate,
  convertStringToMs,
  convertStringToSeconds,
  nowUtc,
  toUnixSeconds,
} from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import { isWebPushKey } from '#utils/web-push.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { WEBPUSH } = NOTIFICATION_PROVIDER;

const TITLE = 'A new way to sign in';
const BODY = 'Google can now sign you in to Acme.';
const SITE_PATH = '/settings/sessions';
const MESSAGE = Object.freeze({ title: TITLE, body: BODY, url: SITE_PATH });
const TYPE = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;

const SITE_URL = `https://app.test${SITE_PATH}`;
const FRONTEND_URL = `https://www.app.test${SITE_PATH}`;
const SUBJECT = 'https://app.test';

const LOOPBACK = '127.0.0.1';
const PUSH_SERVICE_HOST = 'fcm.googleapis.com';

// A label over 63 characters: the lookup of such a name fails without a query.
const UNRESOLVABLE_SITE = `${'a'.repeat(64)}.test`;

const UUID_HYPHENS_REGEXP = /-/g;

// RFC 8030: a Topic is 1 to 32 characters of base64url.
const TOPIC_REGEXP = /^[A-Za-z0-9_-]{1,32}$/;

const RECORD_SIZE = 4096;
const TEN_MINUTES_SECONDS = 600;

// The seconds a slow machine may take between the moment a test reads the clock and the send.
const SEND_SLACK_SECONDS = 30;

const { tokenRefreshMargin } = createTestConfig().notification;
const TOKEN_TTL = createTestConfig({ env: WEB_PUSH_TEST_ENV }).notification.push.providers[WEBPUSH].tokenTtl;
const TOKEN_TTL_MS = convertStringToMs(TOKEN_TTL);
const TOKEN_REFRESH_MS = TOKEN_TTL_MS - convertStringToMs(tokenRefreshMargin);
const CLOCK_START_MS = 1000;
const SECOND_MS = 1000;
const HOUR_MS = convertStringToMs('1h');

const SHORT_TIMEOUT = '0.3s';
const HANGING = Object.freeze({ isHanging: true });
const SERVICE = 'push-webpush';

const UPSTREAM_REQUEST_MESSAGE = 'Upstream request';

const SEND_REFUSAL = 'webPushProvider.send(message, recipient, { settings, config, notificationId, notificationType, expiresAt }) requires a subscription with its endpoint, the id and the type of the notification, and the end of the push';

const GONE = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'gone', isRoutine: true });
const VAPID_REFUSED = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'vapid' });
const KEY_CHANGED = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'key-changed', isRoutine: true });
const OFF_LIST = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'host' });
const UNRESOLVED = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'unresolved' });
const REDIRECTED = Object.freeze({ kind: CHANNEL_FAILURE.PERMANENT, reason: 'redirect' });
const RATE_LIMITED = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: 'rate-limited' });
const UNAVAILABLE = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' });
const UNREACHED = Object.freeze({ kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unreached' });

function createConfigOf(receiver, {
  settings = {},
  env = {},
  http = WEB_PUSH_HTTP_SECTION,
  ...sections
} = {}) {
  const section = readPushSection(receiver, { env: { ...WEB_PUSH_TEST_ENV, ...env } });
  const providers = { ...section.providers, [WEBPUSH]: { ...section.providers[WEBPUSH], ...settings } };

  return createTestConfig({
    env,
    http,
    ...sections,
    notification: { push: { ...section, providers }, ...sections.notification },
  });
}

function bindSend(config, log = createLogger(config.logger)) {
  const settings = config.notification.push.providers[WEBPUSH];
  const context = createContext({ config, log });

  function send(recipient, {
    message = MESSAGE,
    notificationId = uuidv7(),
    notificationType = TYPE,
    expiresAt = addToDate(nowUtc(), '1d').toISOString(),
  } = {}) {
    return runInContext(context, () => webPushProvider.send(message, recipient, {
      settings,
      config,
      notificationId,
      notificationType,
      expiresAt,
    }));
  }

  return send;
}

async function openWebPush(t, respond, options) {
  const receiver = await createWebPushReceiver(t, respond);
  const config = createConfigOf(receiver, options);

  return { receiver, config, send: bindSend(config) };
}

function readTokens(receiver) {
  return receiver.findPushes().map((request) => readVapidAuthorization(request, { audience: receiver.origin, subject: SUBJECT }).token);
}

// The clock the life of a token goes by, and the clock of its exp: a host asleep moves the second alone.
function mockClocks(t) {
  const clock = { now: CLOCK_START_MS };
  const wallStartMs = Date.now();

  t.mock.method(performance, 'now', () => clock.now);
  t.mock.timers.enable({ apis: ['Date'], now: wallStartMs });

  function moveTo(ms, { isAsleep = false } = {}) {
    if (!isAsleep) {
      clock.now = CLOCK_START_MS + ms;
    }

    t.mock.timers.setTime(wallStartMs + ms);
  }

  return moveTo;
}

// A push service judges the exp of a token by its own clock, and refuses one that has passed with 401, as autopush does.
function refuseEndedToken(request) {
  return readVapidAuthorization(request, { audience: null, subject: SUBJECT }).failed.includes('life')
    ? { status: 401 }
    : null;
}

function failureOf(reason, details = {}) {
  return toUpstreamAppError(new UpstreamError(reason, { service: SERVICE, ...details }));
}

describe('webPushProvider.send(): the push', () => {
  test('posts the payload encrypted to the keys of the subscription, which its browser reads back: the tag, the type, the title, the body and the absolute url', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const { subscriber, subscription } = createWebPushSubscription(receiver);
    const notificationId = uuidv7();
    const sent = await send(subscription, { notificationId });
    const [push] = receiver.findPushes();
    const read = readWebPush(push, subscriber);

    assert.deepEqual(sent, { providerMessageId: null });
    assert.equal(push.method, 'POST');
    assert.equal(`${receiver.url}${push.path}`, subscription.token);
    assert.deepEqual(read.payload, {
      tag: notificationId,
      type: TYPE,
      title: TITLE,
      body: BODY,
      url: SITE_URL,
    });
    assert.equal(read.recordSize, RECORD_SIZE);
    assert.equal(isWebPushKey(read.senderKey), true);
    assert.notEqual(read.senderKey, WEB_PUSH_KEYS.publicKey);
  });

  test('sends the body whole with its length, never in chunks, as WNS takes it', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const { subscription } = createWebPushSubscription(receiver);

    await send(subscription);

    const [push] = receiver.findPushes();

    assert.equal(push.headers['content-length'], String(push.bytes.length));
    assert.equal(push.headers['transfer-encoding'], undefined);
  });

  test('writes the headers a push service reads: a high Urgency, the id of the notification as the Topic, and the body as aes128gcm of octets', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const { subscription } = createWebPushSubscription(receiver);
    const notificationId = uuidv7();

    await send(subscription, { notificationId });

    const { headers } = receiver.findPushes()[0];

    assert.equal(headers.urgency, 'high');
    assert.equal(headers.topic, notificationId.replace(UUID_HYPHENS_REGEXP, ''));
    assert.match(headers.topic, TOPIC_REGEXP);
    assert.equal(headers['content-encoding'], 'aes128gcm');
    assert.equal(headers['content-type'], 'application/octet-stream');
  });

  test('names the life of the push by the whole seconds left to its end in TTL, at least 1, from an ISO text or a Date', async (t) => {
    const now = nowUtc();
    const cases = [
      [addToDate(now, '10m').toISOString(), (ttl) => ttl > TEN_MINUTES_SECONDS - SEND_SLACK_SECONDS && ttl <= TEN_MINUTES_SECONDS],
      [addToDate(now, '28d').toISOString(), (ttl) => ttl > convertStringToSeconds('28d') - SEND_SLACK_SECONDS && ttl <= convertStringToSeconds('28d')],
      [addToDate(now, '-1m').toISOString(), (ttl) => ttl === 1],
      [addToDate(now, '10m'), (ttl) => ttl > TEN_MINUTES_SECONDS - SEND_SLACK_SECONDS && ttl <= TEN_MINUTES_SECONDS],
    ];
    const { receiver, send } = await openWebPush(t);
    const { subscription } = createWebPushSubscription(receiver);

    await mapSeries(cases, ([expiresAt]) => send(subscription, { expiresAt }));
    receiver.findPushes().forEach((request, index) => {
      const [expiresAt, isExpected] = cases[index];
      const ttl = Number(request.headers.ttl);

      assert.equal(request.headers.ttl, String(ttl), String(expiresAt));
      assert.equal(isExpected(ttl), true, `${expiresAt}: ${ttl}`);
    });
  });

  test('gives a push without a url a url of null, and the absolute url of a site over plain http as it is', async (t) => {
    const receiver = await createWebPushReceiver(t);
    const sendSecure = bindSend(createConfigOf(receiver));
    const sendPlain = bindSend(createConfigOf(receiver, { env: { APP_PROTOCOL: 'http', APP_HOST: 'localhost:4173' } }));
    const { subscriber, subscription } = createWebPushSubscription(receiver);

    await sendSecure(subscription, { message: { ...MESSAGE, url: null } });
    await sendPlain(subscription);

    const [bare, plain] = receiver.findPushes().map((request) => readWebPush(request, subscriber).payload);

    assert.equal(bare.url, null);
    assert.equal(plain.url, `http://localhost:4173${SITE_PATH}`);
  });

  test('opens the page on the host of the frontend under APP_SITE_HOST, while its token keeps the address of the API as the subject', async (t) => {
    const receiver = await createWebPushReceiver(t);
    const send = bindSend(createConfigOf(receiver, { env: SITE_TEST_ENV }));
    const { subscriber, subscription } = createWebPushSubscription(receiver);

    await send(subscription);

    const [push] = receiver.findPushes();

    assert.equal(readWebPush(push, subscriber).payload.url, FRONTEND_URL);
    assert.deepEqual(readVapidAuthorization(push, { audience: receiver.origin, subject: SUBJECT }).failed, []);
  });

  test('logs the push as a call of push-webpush to the site of its push service alone, never the path of the endpoint', async (t) => {
    const sink = createLogSink();
    const receiver = await createWebPushReceiver(t);
    const config = createConfigOf(receiver, { logger: { level: 'info', stream: sink.stream } });
    const { subscription } = createWebPushSubscription(receiver);

    await bindSend(config)(subscription);

    const [line] = findLogLines(sink, UPSTREAM_REQUEST_MESSAGE);
    const written = JSON.stringify(sink.lines);

    assert.deepEqual({ ...line.upstream, durationMs: 0 }, {
      service: SERVICE,
      method: 'POST',
      url: `${receiver.url}/***`,
      status: 201,
      durationMs: 0,
      redirectCount: 0,
    });
    assert.equal(written.includes(new URL(subscription.token).pathname), false);
    assert.equal(written.includes(readTokens(receiver)[0]), false);
  });

  test('requires a subscription with its endpoint, the UUID of the notification, its type and the end of the push, and calls nothing without them', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const { subscription } = createWebPushSubscription(receiver);
    const calls = [
      [{ ...subscription, token: '' }],
      [{ ...subscription, token: undefined }],
      [null],
      [subscription, { notificationId: 'not-a-uuid' }],
      [subscription, { notificationId: null }],
      [subscription, { notificationType: '' }],
      [subscription, { notificationType: null }],
      [subscription, { expiresAt: null }],
      [subscription, { expiresAt: 'tomorrow' }],
    ];

    await Promise.all(calls.map((call, index) => assert.rejects(send(...call), { name: 'TypeError', message: SEND_REFUSAL }, String(index))));
    assert.deepEqual(receiver.requests, []);
  });
});

describe('webPushProvider.send(): the VAPID token', () => {
  test('signs a token the key k verifies: ES256 of the public key of the app, the origin of the endpoint as aud, the subject of the app, and an exp tokenTtl ahead', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const { subscription } = createWebPushSubscription(receiver);

    await send(subscription);

    const {
      key,
      header,
      claims,
      failed,
    } = readVapidAuthorization(receiver.findPushes()[0], { audience: receiver.origin, subject: SUBJECT });
    const expectedExp = toUnixSeconds(nowUtc()) + convertStringToSeconds(TOKEN_TTL);

    assert.deepEqual(failed, []);
    assert.equal(key, WEB_PUSH_KEYS.publicKey);
    assert.deepEqual(header, { alg: 'ES256', typ: 'JWT' });
    assert.deepEqual(Object.keys(claims).sort(), ['aud', 'exp', 'sub']);
    assert.ok(Math.abs(claims.exp - expectedExp) <= SEND_SLACK_SECONDS, String(claims.exp));
  });

  test('signs one token for many pushes to one push service, those at the same time included', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const subscriptions = [1, 2, 3, 4].map(() => createWebPushSubscription(receiver).subscription);

    await Promise.all(subscriptions.slice(0, 3).map((subscription) => send(subscription)));
    await send(subscriptions[3]);

    const tokens = readTokens(receiver);

    assert.equal(tokens.length, subscriptions.length);
    assert.equal(new Set(tokens).size, 1);
  });

  test('signs a token for each push service an endpoint names, its origin being the aud of the token', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const other = await createWebPushReceiver(t);
    const { subscription } = createWebPushSubscription(receiver);
    const { subscription: otherSubscription } = createWebPushSubscription(other);

    await send(subscription);
    await send(otherSubscription);
    await send(subscription);

    const [first, second] = readTokens(receiver);
    const [otherToken] = readTokens(other);
    const otherAuthorization = readVapidAuthorization(other.findPushes()[0], { audience: other.origin, subject: SUBJECT });

    assert.notEqual(receiver.origin, other.origin);
    assert.equal(first, second);
    assert.notEqual(otherToken, first);
    assert.deepEqual(otherAuthorization.failed, []);
  });

  test('keeps the tokens of each set of settings apart: the pushes of another config sign their own', async (t) => {
    const moveTo = mockClocks(t);
    const { receiver, send } = await openWebPush(t);
    const sendOther = bindSend(createConfigOf(receiver));
    const { subscription } = createWebPushSubscription(receiver);

    await send(subscription);
    moveTo(SECOND_MS);
    await sendOther(subscription);
    await send(subscription);

    const [first, other, third] = readTokens(receiver);

    assert.equal(first, third);
    assert.notEqual(other, first);
  });

  test('signs the token of a push service again config.notification.tokenRefreshMargin before its end, by the clock of the process', async (t) => {
    const moveTo = mockClocks(t);
    const { receiver, send } = await openWebPush(t);
    const { subscription } = createWebPushSubscription(receiver);

    await send(subscription);
    moveTo(TOKEN_REFRESH_MS - 1);
    await send(subscription);
    moveTo(TOKEN_REFRESH_MS);
    await send(subscription);

    const [first, second, third] = readTokens(receiver);
    const authorizations = receiver.findPushes().map((request) => readVapidAuthorization(request, { audience: receiver.origin, subject: SUBJECT }));

    assert.equal(second, first);
    assert.notEqual(third, first);
    assert.equal(authorizations[2].claims.exp - authorizations[0].claims.exp, Math.floor(TOKEN_REFRESH_MS / SECOND_MS));
    authorizations.forEach(({ failed }, index) => assert.deepEqual(failed, [], String(index)));
  });

  test('signs the token again once its push service refuses it, as one whose exp has passed by the wall clock while the clock of the process stood with the host asleep: the push goes, and the next one carries the new token', async (t) => {
    const moveTo = mockClocks(t);
    const { receiver, send } = await openWebPush(t, refuseEndedToken);
    const { subscription } = createWebPushSubscription(receiver);

    await send(subscription);
    moveTo(TOKEN_TTL_MS + SECOND_MS, { isAsleep: true });

    const sent = await send(subscription);

    await send(subscription);

    const authorizations = receiver.findPushes().map((request) => readVapidAuthorization(request, { audience: receiver.origin, subject: SUBJECT }));
    const [first, refused, renewed, next] = authorizations.map(({ token }) => token);

    assert.deepEqual(sent, { providerMessageId: null });
    assert.equal(authorizations.length, 4);
    assert.equal(refused, first);
    assert.deepEqual(authorizations[1].failed, ['life']);
    assert.notEqual(renewed, first);
    assert.deepEqual(authorizations[2].failed, []);
    assert.equal(next, renewed);
  });

  test('signs one token again for the pushes to a push service refused at the same time, the host having slept past its exp: each push goes under it', async (t) => {
    const moveTo = mockClocks(t);
    const { receiver, send } = await openWebPush(t, refuseEndedToken);
    const subscriptions = [1, 2, 3].map(() => createWebPushSubscription(receiver).subscription);

    await send(subscriptions[0]);
    moveTo(TOKEN_TTL_MS + SECOND_MS, { isAsleep: true });

    const sent = await Promise.all(subscriptions.map((subscription) => send(subscription)));
    const [first, ...later] = readTokens(receiver);
    const renewed = later.filter((token) => token !== first);

    assert.deepEqual(sent, subscriptions.map(() => ({ providerMessageId: null })));
    assert.equal(later.length, subscriptions.length * 2);
    assert.equal(renewed.length, subscriptions.length);
    assert.equal(new Set(renewed).size, 1);
  });

  test('signs the token again once its push service refuses it an hour after its signing or later, by the wall clock, and refuses the subscription for good when the new token is refused too; a refusal of a younger token is the subscription\'s after one call: vapid', async (t) => {
    const moveTo = mockClocks(t);
    const { receiver, send } = await openWebPush(t, () => ({ status: 403 }));
    const { subscription } = createWebPushSubscription(receiver);
    const errors = await mapSeries([0, HOUR_MS - 1, HOUR_MS, HOUR_MS], (ms) => {
      moveTo(ms);

      return rejectionOf(send(subscription));
    });
    const tokens = readTokens(receiver);
    const [first] = tokens;
    const renewed = tokens.at(-1);

    errors.forEach((error, index) => assert.deepEqual(webPushProvider.classify(error), VAPID_REFUSED, String(index)));
    assert.notEqual(renewed, first);
    assert.deepEqual(tokens, [first, first, first, renewed, renewed]);
  });

  test('keeps the tokens of tokenCacheSize push services at once: the one sent to longest ago gives way, and its next push signs a new token', async (t) => {
    const moveTo = mockClocks(t);
    const receivers = await Promise.all([1, 2, 3].map(() => createWebPushReceiver(t)));
    const subscriptions = receivers.map((receiver) => createWebPushSubscription(receiver).subscription);
    const sendTwo = bindSend(createConfigOf(receivers[0], { settings: { tokenCacheSize: 2 } }));

    await mapSeries([0, 1, 0, 2, 1, 0], async (index, step) => {
      moveTo(step * SECOND_MS);
      await sendTwo(subscriptions[index]);
    });

    const tokens = receivers.map((receiver) => readTokens(receiver));

    assert.equal(tokens[0][1], tokens[0][0]);
    assert.notEqual(tokens[0][2], tokens[0][0]);
    assert.notEqual(tokens[1][1], tokens[1][0]);
    assert.equal(tokens[2].length, 1);
  });
});

describe('webPushProvider.send(): a subscription refused before any call', () => {
  test('refuses a subscription made for another key of the app, or with no key, as permanent and routine without a call: key-changed', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const { subscription } = createWebPushSubscription(receiver, { publicKey: createWebPushSubscriber().p256dh });
    const subscriptions = [subscription, { ...subscription, vapidKeyHash: null }, { ...subscription, vapidKeyHash: undefined }];
    const errors = await Promise.all(subscriptions.map((recipient) => rejectionOf(send(recipient))));

    errors.forEach((error, index) => {
      assert.deepEqual(webPushProvider.classify(error), KEY_CHANGED, String(index));
      assert.equal(error.message, 'webpush refused the subscription before any call: key-changed');
    });
    assert.deepEqual(receiver.requests, []);
  });

  test('refuses a stored endpoint the rule of an endpoint refuses, a push service the app no longer sends to among them, as permanent without a call: host', async (t) => {
    const receiver = await createWebPushReceiver(t);
    const send = bindSend(createConfigOf(receiver, { settings: { allowedHosts: [PUSH_SERVICE_HOST, LOOPBACK] } }));
    const sendOffList = bindSend(createConfigOf(receiver, { settings: { allowedHosts: [PUSH_SERVICE_HOST] } }));
    const { subscription } = createWebPushSubscription(receiver);
    const endpoints = [
      `https://example.com${WEB_PUSH_PATH}device`,
      `https://${PUSH_SERVICE_HOST}:8443/fcm/send/device`,
      `http://${PUSH_SERVICE_HOST}/fcm/send/device`,
      `https://anna:secret@${PUSH_SERVICE_HOST}/fcm/send/device`,
      `https://${PUSH_SERVICE_HOST}/fcm/send/device#push`,
      `${subscription.token}#push`,
    ];
    const errors = await Promise.all([
      ...endpoints.map((token) => rejectionOf(send({ ...subscription, token }))),
      rejectionOf(sendOffList(subscription)),
    ]);

    errors.forEach((error, index) => {
      assert.deepEqual(webPushProvider.classify(error), OFF_LIST, String(index));
      assert.equal(error.message, 'webpush refused the subscription before any call: host', String(index));
    });
    assert.deepEqual(receiver.requests, []);
  });
});

describe('webPushProvider.send(): an answer of the push service', () => {
  const ROWS = [
    ['a 404 of a subscription that has ended', { status: 404 }, GONE],
    ['a 410 of a subscription that is gone', { status: 410 }, GONE],
    ['a 401 of a token signed within the hour', { status: 401 }, VAPID_REFUSED],
    ['a 403 of a token signed within the hour', { status: 403 }, VAPID_REFUSED],
    ['a 413 of a push too large', { status: 413 }, { kind: CHANNEL_FAILURE.REFUSED, reason: 'too-large' }],
    ['a 400 of an endpoint whose path the push service does not take', { status: 400 }, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'code-400' }],
    ['a 429 of a limit', { status: 429, headers: { 'retry-after': '60' } }, RATE_LIMITED],
    ['a 406 of WNS, its throttle', { status: 406 }, RATE_LIMITED],
    ['a 500', { status: 500 }, UNAVAILABLE],
    ['a 502', { status: 502 }, UNAVAILABLE],
    ['a 503', { status: 503 }, UNAVAILABLE],
    ['a 405 no table names', { status: 405 }, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'code-405' }],
    ['a 415', { status: 415 }, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'code-415' }],
    ['a 300, no redirect it follows', { status: 300 }, { kind: CHANNEL_FAILURE.PERMANENT, reason: 'code-300' }],
    ...[301, 302, 303, 307, 308].map((status) => [`a redirect ${status}, never followed`, { status, headers: { location: `${WEB_PUSH_PATH}elsewhere` } }, REDIRECTED]),
  ];

  test('takes the push at any 2xx, and classifies every other status by the table of the push services, a 401 and a 403 of a token signed within the hour among them, each after one call', async (t) => {
    const accepted = await Promise.all([200, 201, 202, 204].map(async (status) => {
      const { receiver, send } = await openWebPush(t, () => ({ status }));
      const sent = await send(createWebPushSubscription(receiver).subscription);

      return [sent, receiver.findPushes().length];
    }));

    accepted.forEach((outcome) => assert.deepEqual(outcome, [{ providerMessageId: null }, 1]));
    await Promise.all(ROWS.map(async ([what, answer, failure]) => {
      const { receiver, send } = await openWebPush(t, () => answer);
      const error = await rejectionOf(send(createWebPushSubscription(receiver).subscription));

      assert.deepEqual(webPushProvider.classify(error), failure, what);
      assert.equal(receiver.requests.length, 1, what);
    }));
  });

  test('takes a deadline of the push for an unknown failure: the push service may have taken it', async (t) => {
    const { receiver, send } = await openWebPush(t, () => HANGING, { notification: { channelTimeout: SHORT_TIMEOUT } });
    const error = await rejectionOf(send(createWebPushSubscription(receiver).subscription));

    assert.deepEqual(webPushProvider.classify(error), { kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' });
    assert.equal(receiver.findPushes().length, 1);
  });

  test('takes a push service nobody answers at for a temporary failure, a TLS the app cannot set up and a private address for refusals of the app, and a host no resolver knows for one of the endpoint: unresolved', async (t) => {
    const { receiver, send } = await openWebPush(t);
    const untrusted = await createUntrustedServer(t);
    const sendPrivate = bindSend(createConfigOf(receiver, { http: createHttpConfig() }));
    const sendUnresolvable = bindSend(createConfigOf(receiver, { settings: { allowedHosts: [UNRESOLVABLE_SITE] } }));
    const { subscription } = createWebPushSubscription(receiver);
    const downToken = `http://${LOOPBACK}:${await getFreePort()}${WEB_PUSH_PATH}device`;
    const errors = await Promise.all([
      rejectionOf(send({ ...subscription, token: downToken })),
      rejectionOf(send({ ...subscription, token: `${untrusted.url}${WEB_PUSH_PATH}device` })),
      rejectionOf(sendPrivate(subscription)),
      rejectionOf(sendUnresolvable({ ...subscription, token: `https://${UNRESOLVABLE_SITE}${WEB_PUSH_PATH}device` })),
    ]);

    assert.deepEqual(errors.map((error) => webPushProvider.classify(error)), [
      UNREACHED,
      { kind: CHANNEL_FAILURE.REFUSED, reason: 'tls' },
      { kind: CHANNEL_FAILURE.REFUSED, reason: 'private-address' },
      UNRESOLVED,
    ]);
    assert.deepEqual([untrusted.requests, receiver.requests], [[], []]);
  });

  test('never names the private key, the token, the endpoint, the secret of the subscription or the text of the push in what it rejects with', async (t) => {
    const { receiver, send } = await openWebPush(t, () => ({ status: 400, body: { reason: 'BadWebPushTopic' } }));
    const { subscription } = createWebPushSubscription(receiver);
    const error = await rejectionOf(send(subscription));
    const written = JSON.stringify([serializeError(error), error.message, webPushProvider.classify(error)]);
    const [token] = readTokens(receiver);

    [WEB_PUSH_KEYS.privateKey, token, new URL(subscription.token).pathname, subscription.auth, TITLE, BODY].forEach((secret) => {
      assert.equal(written.includes(secret), false, secret.slice(0, 16));
    });
  });
});

describe('webPushProvider.classify()', () => {
  const CASES = [
    ['a 404', failureOf(UPSTREAM_FAILURE.STATUS, { status: 404 }), GONE],
    ['a 410', failureOf(UPSTREAM_FAILURE.STATUS, { status: 410 }), GONE],
    ['a 401', failureOf(UPSTREAM_FAILURE.STATUS, { status: 401 }), VAPID_REFUSED],
    ['a 403', failureOf(UPSTREAM_FAILURE.STATUS, { status: 403 }), VAPID_REFUSED],
    ['a 413', failureOf(UPSTREAM_FAILURE.STATUS, { status: 413 }), { kind: CHANNEL_FAILURE.REFUSED, reason: 'too-large' }],
    ['a 400', failureOf(UPSTREAM_FAILURE.STATUS, { status: 400 }), { kind: CHANNEL_FAILURE.PERMANENT, reason: 'code-400' }],
    ['a 429', failureOf(UPSTREAM_FAILURE.STATUS, { status: 429 }), RATE_LIMITED],
    ['a 406', failureOf(UPSTREAM_FAILURE.STATUS, { status: 406 }), RATE_LIMITED],
    ['a 504', failureOf(UPSTREAM_FAILURE.STATUS, { status: 504 }), UNAVAILABLE],
    ['a 422', failureOf(UPSTREAM_FAILURE.STATUS, { status: 422 }), { kind: CHANNEL_FAILURE.PERMANENT, reason: 'code-422' }],
    ['a 499', failureOf(UPSTREAM_FAILURE.STATUS, { status: 499 }), { kind: CHANNEL_FAILURE.PERMANENT, reason: 'code-499' }],
    ['a host off the allow-list', failureOf(UPSTREAM_FAILURE.REFUSED_HOST), OFF_LIST],
    ['the UpstreamError of a host off the allow-list itself', new UpstreamError(UPSTREAM_FAILURE.REFUSED_HOST, { service: SERVICE }), OFF_LIST],
    ['a host no resolver knows', failureOf(UPSTREAM_FAILURE.NETWORK, { code: 'ENOTFOUND' }), UNRESOLVED],
    ['a resolver that could not answer for now', failureOf(UPSTREAM_FAILURE.NETWORK, { code: 'EAI_AGAIN' }), UNREACHED],
    ['a private address', failureOf(UPSTREAM_FAILURE.REFUSED_ADDRESS), { kind: CHANNEL_FAILURE.REFUSED, reason: 'private-address' }],
    ['a redirect it never follows', failureOf(UPSTREAM_FAILURE.TOO_MANY_REDIRECTS, { status: 307 }), REDIRECTED],
    ['an address that is no URL', failureOf(UPSTREAM_FAILURE.INVALID_URL), { kind: CHANNEL_FAILURE.REFUSED, reason: 'address' }],
    ['a refused connection', failureOf(UPSTREAM_FAILURE.NETWORK, { code: 'ECONNREFUSED' }), UNREACHED],
    ['a certificate the app does not trust', failureOf(UPSTREAM_FAILURE.NETWORK, { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), { kind: CHANNEL_FAILURE.REFUSED, reason: 'tls' }],
    ['a deadline', failureOf(UPSTREAM_FAILURE.TIMEOUT), { kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' }],
    ['a connection reset during the push', failureOf(UPSTREAM_FAILURE.NETWORK, { code: 'ECONNRESET' }), { kind: CHANNEL_FAILURE.UNKNOWN, reason: 'interrupted' }],
    ['an error of no call', new TypeError('Unexpected'), { kind: CHANNEL_FAILURE.TEMPORARY, reason: null }],
  ];

  CASES.forEach(([what, error, failure]) => {
    test(`"${failure.kind}" "${failure.reason}" for ${what}`, () => {
      assert.deepEqual(webPushProvider.classify(error), failure);
    });
  });
});
