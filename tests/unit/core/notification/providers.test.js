import { readWebPushSettings } from '#config/notification.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createLogger, serializeError } from '#core/logger/index.js';
import { alertChannelFailure, alertFailover, CHANNEL_FAILURE } from '#core/notification/channels/failure.js';
import { ProviderRefusal } from '#core/notification/providers/failure.js';
import { fcmProvider } from '#core/notification/providers/fcm.js';
import {
  assertNotificationConfig,
  assertWebPushSettings,
  classifyChainError,
  describeProviderFailure,
  FAN_OUT_CHANNELS,
  findNotificationProvider,
  hasCallingCode,
  listCandidates,
  listChannelProviders,
  listWebhookProviders,
  NOTIFICATION_PROVIDERS,
  ProviderChainError,
  readProviderSettings,
  sendThroughProviders,
  toReasonPair,
} from '#core/notification/providers/index.js';
import { kyivstarProvider } from '#core/notification/providers/kyivstar.js';
import { telegramProvider } from '#core/notification/providers/telegram.js';
import { twilioProvider } from '#core/notification/providers/twilio.js';
import { webPushProvider } from '#core/notification/providers/web-push.js';
import { readWebhookUrl, WEBHOOK_ROUTE_PREFIX } from '#core/notification/providers/webhook.js';
import { createRedis } from '#core/redis/index.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { THROTTLE_CLASS } from '#enums/throttle-class.js';
import {
  accept,
  createAlertReceiver,
  NO_THROTTLE,
  readBlock,
} from '#root/tests/helper/alert.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { getFreePort } from '#root/tests/helper/process.js';
import { FCM_SERVICE_ACCOUNT, FCM_TEST_ENV, WEB_PUSH_TEST_ENV } from '#root/tests/helper/push.js';
import { REDIS_DOWN_ENV } from '#root/tests/helper/redis.js';
import {
  createSmsReceiver,
  KYIVSTAR_TEST_ENV,
  readSmsSection,
  SMS_PATH,
  SMS_TEST_ENV,
  TWILIO_TEST_ENV,
} from '#root/tests/helper/sms.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { createUntrustedServer } from '#root/tests/helper/tls.js';
import { mapSeries } from '#utils/async.js';
import { addToDate, nowUtc } from '#utils/date.js';
import { uuidv7 } from '#utils/id.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const LOOPBACK = '127.0.0.1';

const PHONE = '+380671234567';
const PHONE_DIGITS = '380671234567';
const FOREIGN_PHONE = '+447700900123';
const TEXT = '048213 is your Acme code. Do not share it.';
const MESSAGE = Object.freeze({ text: TEXT });

const KYIVSTAR_MESSAGE_ID = '20200000-0000-0000-0000-000000000001';
const TWILIO_MESSAGE_ID = 'SM0123456789abcdef0123456789abcdef';

const { SMS, PUSH } = NOTIFICATION_CHANNEL;
const {
  KYIVSTAR,
  TWILIO,
  TELEGRAM,
  FCM,
  WEBPUSH,
} = NOTIFICATION_PROVIDER;

const SHORT_TIMEOUT = '0.3s';
const QUICK_MS = 2000;

const REFUSED_TITLE = 'Notification channel refused the app';
const RECIPIENT_TITLE = 'Notification refused by its recipient';
const FAILOVER_TITLE = 'Notification provider failed over';
const UNKNOWN_TITLE = 'Notification provider gave no answer';

// A warm process delivers an alert to the local receiver in under the millisecond of NO_THROTTLE, and the throttle then
// holds back the next alert of its class.
const PAST_THROTTLE_MS = 5;

// What the providers answer when they do not take the message: each names the recipient in its text, as real ones do.
const ANSWER = Object.freeze({
  KYIVSTAR_TOKEN_REFUSED: { status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed' } },
  KYIVSTAR_INVALID_RECIPIENT: { status: 422, body: { errorCode: 1002001, errorMsg: `Invalid recipient ${PHONE_DIGITS}` } },
  KYIVSTAR_ALPHA_NAME: { status: 403, body: { errorCode: 1001003, errorMsg: `Alpha name TestSender is not allowed for ${PHONE_DIGITS}` } },
  KYIVSTAR_UNAVAILABLE: { status: 503, body: { errorCode: 5000000, errorMsg: 'Service unavailable' } },
  KYIVSTAR_RATE_LIMITED: { status: 429, body: { errorCode: 4290000, errorMsg: 'Too many requests' } },
  TWILIO_REFUSED_AUTH: { status: 401, body: { code: 20003, message: 'Authenticate', status: 401 } },
  TWILIO_REGION: { status: 400, body: { code: 21408, message: `Permission to send an SMS has not been enabled for the region indicated by the 'To' number: ${PHONE}`, status: 400 } },
  TWILIO_UNAVAILABLE: { status: 503, body: { code: 20500, message: 'Service unavailable', status: 503 } },
  HANGING: { isHanging: true },
});

const CHAIN_MESSAGE_PREFIX = 'No provider of the sms channel sent the message: ';

function createRow(payload = {}) {
  return {
    id: uuidv7(),
    userId: uuidv7(),
    type: NOTIFICATION_TYPE.USER_VERIFY_PHONE,
    channel: SMS,
    attempts: 1,
    payload,
  };
}

// Answers each path with its answers one after another, the last one repeated; a path not named, by default.
function answerPaths(answers) {
  const counts = new Map();

  function respond(request) {
    if (!Object.hasOwn(answers, request.path)) {
      return null;
    }

    const list = answers[request.path];
    const count = counts.get(request.path) ?? 0;

    counts.set(request.path, count + 1);

    return list[Math.min(count, list.length - 1)];
  }

  return respond;
}

// Takes each connection and cuts it once the request has come: the provider may have taken the message, no answer comes.
async function createCutServer(t) {
  const server = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.once('data', () => socket.destroy());
  });

  t.after(() => server.close());
  server.listen(0, LOOPBACK);
  await once(server, 'listening');

  return `http://${LOOPBACK}:${server.address().port}`;
}

function mergeProviders(providers, overrides) {
  return Object.fromEntries(Object.entries(providers).map(([id, settings]) => [
    id,
    settings === null
      ? null
      : { ...settings, ...overrides[id] },
  ]));
}

// The providers point at an SMS receiver and the alerts at one of their own. The dedupe and the throttle of the alerts
// live in the memory of a Redis of the test alone, never started: no test holds back an alert of another.
async function openChain(t, {
  respond,
  sms = {},
  providers = {},
  notification = {},
} = {}) {
  const receiver = await createSmsReceiver(t, respond);
  const alerts = await createAlertReceiver(t, accept);
  const section = readSmsSection(receiver, sms);
  const config = createTestConfig({
    env: { ...REDIS_DOWN_ENV, ...alerts.env.webhook },
    alert: { ...alerts.config.alert, throttleWindow: NO_THROTTLE },
    notification: { sms: { ...section, providers: mergeProviders(section.providers, providers) }, ...notification },
  });
  const log = createLogger(config.logger);
  const { cache, ...main } = config.redis;
  const redis = createRedis(main, { log, label: 'Alert Redis' });

  t.after(() => redis.close());

  const context = createContext({ config, log, redis });

  function run(fn) {
    return runInContext(context, fn);
  }

  function send(recipient = PHONE, row = createRow()) {
    return run(() => sendThroughProviders(SMS, MESSAGE, recipient, { row }));
  }

  return {
    receiver,
    alerts,
    run,
    send,
  };
}

function countRequests(receiver) {
  return {
    kyivstarToken: receiver.findRequests(SMS_PATH.KYIVSTAR_TOKEN).length,
    kyivstarSms: receiver.findRequests(SMS_PATH.KYIVSTAR_SMS).length,
    twilio: receiver.findRequests(SMS_PATH.TWILIO_MESSAGES).length,
  };
}

function readAlerts(alerts) {
  return alerts.requests.map((request) => {
    const error = readBlock(request.body, 'Error');

    return {
      title: request.body.title,
      throttleClass: request.body.throttleClass,
      provider: error.provider,
      reason: error.reason,
    };
  });
}

// A refusal of the app is alerted at once, a failure; a failover once the next provider sent, a warning.
function refusedAlertOf(provider, reason) {
  return {
    title: REFUSED_TITLE,
    throttleClass: THROTTLE_CLASS.FAILURE,
    provider,
    reason,
  };
}

function failoverAlertOf(provider, reason) {
  return {
    title: FAILOVER_TITLE,
    throttleClass: THROTTLE_CLASS.WARNING,
    provider,
    reason,
  };
}

function unknownAlertOf(provider, reason) {
  return {
    title: UNKNOWN_TITLE,
    throttleClass: THROTTLE_CLASS.WARNING,
    provider,
    reason,
  };
}

async function alertPastThrottle(row, failure, error) {
  await sleep(PAST_THROTTLE_MS);

  return alertChannelFailure(row, failure, error);
}

function assertChainError(error, { kind, provider, reason }) {
  assert.equal(error instanceof ProviderChainError, true, String(error));
  assert.deepEqual({ kind: error.kind, provider: error.provider, reason: error.reason }, { kind, provider, reason });
}

function withSms(config, sms) {
  return createTestConfig({ notification: { ...config.notification, sms: { ...config.notification.sms, ...sms } } });
}

function withTelegram(config, telegram) {
  return createTestConfig({ notification: { ...config.notification, telegram: { ...config.notification.telegram, ...telegram } } });
}

function withPush(config, push) {
  return createTestConfig({ notification: { ...config.notification, push: { ...config.notification.push, ...push } } });
}

const CONFIG = createTestConfig();
const SMS_CONFIG = createTestConfig({ env: SMS_TEST_ENV });
const TWILIO_CONFIG = createTestConfig({ env: TWILIO_TEST_ENV });
const KYIVSTAR_CONFIG = createTestConfig({ env: KYIVSTAR_TEST_ENV });
const TELEGRAM_CONFIG = createTestConfig({ env: TELEGRAM_BOT_ENV });
const FCM_CONFIG = createTestConfig({ env: FCM_TEST_ENV });
const WEB_PUSH_CONFIG = createTestConfig({ env: WEB_PUSH_TEST_ENV });
const ALL_CONFIG = createTestConfig({
  env: {
    ...SMS_TEST_ENV,
    ...TELEGRAM_BOT_ENV,
    ...FCM_TEST_ENV,
    ...WEB_PUSH_TEST_ENV,
  },
});

function withWebPush(settings) {
  const { providers } = WEB_PUSH_CONFIG.notification.push;

  return withPush(WEB_PUSH_CONFIG, { providers: { ...providers, [WEBPUSH]: { ...providers[WEBPUSH], ...settings } } });
}

describe('NOTIFICATION_PROVIDERS', () => {
  test('has a record of every NOTIFICATION_PROVIDER under its id, each of a channel with a send, a classify and its most calls', () => {
    assert.deepEqual(Object.keys(NOTIFICATION_PROVIDERS).sort(), Object.values(NOTIFICATION_PROVIDER).sort());
    Object.entries(NOTIFICATION_PROVIDERS).forEach(([id, provider]) => {
      assert.equal(provider.id, id);
      assert.equal(Object.values(NOTIFICATION_CHANNEL).includes(provider.channel), true, id);
      assert.equal(typeof provider.send, 'function', id);
      assert.equal(typeof provider.classify, 'function', id);
      assert.equal(Number.isInteger(provider.maxCalls) && provider.maxCalls > 0, true, id);
      assert.equal(Object.isFrozen(provider), true, id);
    });
  });

  test('gives SMS to Twilio and Kyivstar, Telegram to the bot of the app and push to FCM and Web Push, and nothing to the channels without providers', () => {
    const channels = Object.fromEntries(Object.values(NOTIFICATION_PROVIDERS).map((provider) => [provider.id, provider.channel]));

    assert.deepEqual(channels, {
      [TWILIO]: SMS,
      [KYIVSTAR]: SMS,
      [TELEGRAM]: NOTIFICATION_CHANNEL.TELEGRAM,
      [FCM]: PUSH,
      [WEBPUSH]: PUSH,
    });
  });

  test('reaches any device FCM knows in a send of a token and the message, both again after a 401 of the token, and takes no reports', () => {
    assert.equal(NOTIFICATION_PROVIDERS[FCM], fcmProvider);
    assert.equal(fcmProvider.callingCodes, null);
    assert.equal(fcmProvider.maxCalls, 4);
    assert.equal(fcmProvider.webhook, undefined);
  });

  test('reaches a browser through its push service in a call, and once more under a VAPID token the app signs again after a refusal of it, and takes no reports', () => {
    assert.equal(NOTIFICATION_PROVIDERS[WEBPUSH], webPushProvider);
    assert.equal(webPushProvider.callingCodes, null);
    assert.equal(webPushProvider.maxCalls, 2);
    assert.equal(webPushProvider.webhook, undefined);
  });

  test('reaches any number through Twilio and the numbers of Ukraine alone through Kyivstar, whose send is a token and the send, both again after a 401', () => {
    assert.equal(NOTIFICATION_PROVIDERS[TWILIO], twilioProvider);
    assert.equal(NOTIFICATION_PROVIDERS[KYIVSTAR], kyivstarProvider);
    assert.equal(twilioProvider.callingCodes, null);
    assert.deepEqual(kyivstarProvider.callingCodes, ['380']);
    assert.deepEqual([twilioProvider.maxCalls, kyivstarProvider.maxCalls], [1, 4]);
  });

  test('reaches any chat through the bot in one call a send', () => {
    assert.equal(NOTIFICATION_PROVIDERS[TELEGRAM], telegramProvider);
    assert.equal(telegramProvider.callingCodes, null);
    assert.equal(telegramProvider.maxCalls, 1);
  });

  test('gives a webhook of delivery reports to Twilio alone: the reports of Kyivstar go unsigned to one address of the account, and the webhook of the bot is a route of its own', () => {
    assert.equal(typeof twilioProvider.verifyWebhook, 'function');
    assert.equal(typeof twilioProvider.parseWebhook, 'function');
    assert.equal(twilioProvider.webhook.mediaType, 'application/x-www-form-urlencoded');
    assert.equal(kyivstarProvider.webhook, undefined);
    assert.equal(telegramProvider.webhook, undefined);
  });

  test('findNotificationProvider() finds a provider by its id and nothing by any other key', () => {
    assert.equal(findNotificationProvider(TWILIO), twilioProvider);
    assert.equal(findNotificationProvider(KYIVSTAR), kyivstarProvider);
    assert.equal(findNotificationProvider(TELEGRAM), telegramProvider);
    assert.equal(findNotificationProvider(FCM), fcmProvider);
    ['nexmo', 'sms', 'Twilio', 'Telegram', 'constructor', '__proto__', 'toString', '', null, undefined, 42].forEach((id) => {
      assert.equal(findNotificationProvider(id), null, String(id));
    });
  });
});

describe('the providers that are on', () => {
  test('readProviderSettings() gives the settings of a provider in config.notification.<channel>.providers, or null', () => {
    assert.deepEqual(readProviderSettings(SMS_CONFIG, twilioProvider), {
      apiUrl: 'https://api.twilio.com/2010-04-01',
      accountSid: TWILIO_TEST_ENV.APP_SMS_TWILIO_ACCOUNT_SID,
      authToken: TWILIO_TEST_ENV.APP_SMS_TWILIO_AUTH_TOKEN,
      from: TWILIO_TEST_ENV.APP_SMS_TWILIO_FROM,
      messagingServiceSid: null,
    });
    assert.deepEqual(readProviderSettings(SMS_CONFIG, kyivstarProvider), {
      tokenUrl: 'https://api-gateway.kyivstar.ua/idp/oauth2/token',
      apiUrl: 'https://api-gateway.kyivstar.ua/rest/v1',
      clientId: KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_CLIENT_ID,
      clientSecret: KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_CLIENT_SECRET,
      from: KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_FROM,
    });
    assert.deepEqual(readProviderSettings(TELEGRAM_CONFIG, telegramProvider), {
      apiUrl: 'https://api.telegram.org',
      botToken: TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN,
      botUsername: TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_USERNAME,
    });
    assert.deepEqual(readProviderSettings(FCM_CONFIG, fcmProvider), {
      apiUrl: 'https://fcm.googleapis.com/v1',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      projectId: FCM_SERVICE_ACCOUNT.fields.project_id,
      clientEmail: FCM_SERVICE_ACCOUNT.fields.client_email,
      privateKeyId: FCM_SERVICE_ACCOUNT.fields.private_key_id,
      privateKey: FCM_SERVICE_ACCOUNT.fields.private_key,
    });
    assert.equal(readProviderSettings(SMS_CONFIG, fcmProvider), null);
    assert.equal(readProviderSettings(CONFIG, twilioProvider), null);
    assert.equal(readProviderSettings(TWILIO_CONFIG, kyivstarProvider), null);
    assert.equal(readProviderSettings(SMS_CONFIG, telegramProvider), null);
  });

  test('takes the address of a test server of Kyivstar from APP_SMS_KYIVSTAR_API_URL', () => {
    const config = createTestConfig({ env: { ...KYIVSTAR_TEST_ENV, APP_SMS_KYIVSTAR_API_URL: 'https://api-gateway.kyivstar.ua/sandbox/rest/v1' } });

    assert.equal(readProviderSettings(config, kyivstarProvider).apiUrl, 'https://api-gateway.kyivstar.ua/sandbox/rest/v1');
  });

  test('listChannelProviders() lists the providers that are on in the order of the failover of their channel', () => {
    assert.deepEqual(SMS_CONFIG.notification.sms.failover, [KYIVSTAR, TWILIO]);
    assert.deepEqual(listChannelProviders(SMS_CONFIG, SMS), [kyivstarProvider, twilioProvider]);
    assert.deepEqual(listChannelProviders(withSms(SMS_CONFIG, { failover: [TWILIO, KYIVSTAR] }), SMS), [twilioProvider, kyivstarProvider]);
    assert.deepEqual(listChannelProviders(TWILIO_CONFIG, SMS), [twilioProvider]);
    assert.deepEqual(listChannelProviders(KYIVSTAR_CONFIG, SMS), [kyivstarProvider]);
    assert.deepEqual(listChannelProviders(CONFIG, SMS), []);
  });

  test('listChannelProviders() leaves out a provider with settings that the failover does not name, and lists nothing for a channel without providers', () => {
    assert.deepEqual(listChannelProviders(withSms(SMS_CONFIG, { failover: [TWILIO] }), SMS), [twilioProvider]);
    [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL, NOTIFICATION_CHANNEL.TELEGRAM, 'constructor'].forEach((channelName) => {
      assert.deepEqual(listChannelProviders(SMS_CONFIG, channelName), [], channelName);
    });
  });

  test('listChannelProviders() lists the bot for the telegram channel while its settings are there and its failover names it, and the bot alone', () => {
    assert.deepEqual(TELEGRAM_CONFIG.notification.telegram.failover, [TELEGRAM]);
    assert.deepEqual(listChannelProviders(TELEGRAM_CONFIG, NOTIFICATION_CHANNEL.TELEGRAM), [telegramProvider]);
    assert.deepEqual(listChannelProviders(ALL_CONFIG, NOTIFICATION_CHANNEL.TELEGRAM), [telegramProvider]);
    assert.deepEqual(listChannelProviders(ALL_CONFIG, SMS), [kyivstarProvider, twilioProvider]);
    assert.deepEqual(listChannelProviders(TELEGRAM_CONFIG, SMS), []);
    assert.deepEqual(listChannelProviders(CONFIG, NOTIFICATION_CHANNEL.TELEGRAM), []);
    assert.deepEqual(listChannelProviders(withTelegram(TELEGRAM_CONFIG, { failover: [] }), NOTIFICATION_CHANNEL.TELEGRAM), []);
  });

  test('FAN_OUT_CHANNELS names push alone: its providers are no chain, each device goes through the one it is registered with', () => {
    assert.deepEqual(FAN_OUT_CHANNELS, [PUSH]);
    assert.equal(Object.isFrozen(FAN_OUT_CHANNELS), true);
  });

  test('listChannelProviders() lists the providers of a fan-out channel that are on, in the order of NOTIFICATION_PROVIDERS, whatever a failover would name', () => {
    assert.equal(Object.hasOwn(FCM_CONFIG.notification.push, 'failover'), false);
    assert.deepEqual(listChannelProviders(FCM_CONFIG, PUSH), [fcmProvider]);
    assert.deepEqual(listChannelProviders(WEB_PUSH_CONFIG, PUSH), [webPushProvider]);
    assert.deepEqual(listChannelProviders(ALL_CONFIG, PUSH), [fcmProvider, webPushProvider]);
    assert.deepEqual(listChannelProviders(withPush(ALL_CONFIG, { failover: [WEBPUSH] }), PUSH), [fcmProvider, webPushProvider]);
    assert.deepEqual(listChannelProviders(withPush(FCM_CONFIG, { failover: [] }), PUSH), [fcmProvider]);
    assert.deepEqual(listChannelProviders(CONFIG, PUSH), []);
    assert.deepEqual(listChannelProviders(SMS_CONFIG, PUSH), []);
    assert.deepEqual(listChannelProviders(FCM_CONFIG, SMS), []);
  });

  test('listWebhookProviders() lists the providers that are on and post reports: Twilio alone, never the bot', () => {
    assert.deepEqual(listWebhookProviders(SMS_CONFIG), [twilioProvider]);
    assert.deepEqual(listWebhookProviders(TWILIO_CONFIG), [twilioProvider]);
    assert.deepEqual(listWebhookProviders(ALL_CONFIG), [twilioProvider]);
    assert.deepEqual(listWebhookProviders(KYIVSTAR_CONFIG), []);
    assert.deepEqual(listWebhookProviders(TELEGRAM_CONFIG), []);
    assert.deepEqual(listWebhookProviders(FCM_CONFIG), []);
    assert.deepEqual(listWebhookProviders(WEB_PUSH_CONFIG), []);
    assert.deepEqual(listWebhookProviders(CONFIG), []);
  });
});

describe('the countries a provider reaches', () => {
  test('hasCallingCode() takes a number that starts with "+" and one of the calling codes', () => {
    assert.equal(hasCallingCode(['380'], PHONE), true);
    assert.equal(hasCallingCode(['44', '380'], FOREIGN_PHONE), true);
    assert.equal(hasCallingCode(['1'], '+12025550123'), true);
    assert.equal(hasCallingCode(['380'], '+37061234567'), false);
    assert.equal(hasCallingCode(['380'], FOREIGN_PHONE), false);
    assert.equal(hasCallingCode(['380'], PHONE_DIGITS), false);
    assert.equal(hasCallingCode(['380'], null), false);
    assert.equal(hasCallingCode(['380'], 380671234567), false);
  });

  test('hasCallingCode() takes any recipient for calling codes of null: a provider of every country', () => {
    [PHONE, FOREIGN_PHONE, '+12025550123'].forEach((recipient) => assert.equal(hasCallingCode(null, recipient), true, recipient));
  });

  test('listCandidates() lists the providers that are on and reach the recipient, in the order of the failover', () => {
    assert.deepEqual(listCandidates(SMS_CONFIG, SMS, PHONE), [kyivstarProvider, twilioProvider]);
    assert.deepEqual(listCandidates(SMS_CONFIG, SMS, FOREIGN_PHONE), [twilioProvider]);
    assert.deepEqual(listCandidates(withSms(SMS_CONFIG, { failover: [TWILIO, KYIVSTAR] }), SMS, PHONE), [twilioProvider, kyivstarProvider]);
    assert.deepEqual(listCandidates(KYIVSTAR_CONFIG, SMS, FOREIGN_PHONE), []);
    assert.deepEqual(listCandidates(CONFIG, SMS, PHONE), []);
  });
});

describe('readWebhookUrl()', () => {
  test('gives the address of the webhook route of a provider under the API of the app, the one a provider signs', () => {
    assert.equal(WEBHOOK_ROUTE_PREFIX, '/v1/webhooks');
    assert.equal(readWebhookUrl(SMS_CONFIG, TWILIO), 'https://app.test/api/v1/webhooks/twilio');
    assert.equal(readWebhookUrl(createTestConfig({ env: { APP_PROTOCOL: 'http', APP_HOST: 'localhost:4173' } }), TWILIO), 'http://localhost:4173/api/v1/webhooks/twilio');
  });
});

describe('assertNotificationConfig(): what it takes', () => {
  test('takes the config of the app with no provider, with either of them and with both', () => {
    [CONFIG, TWILIO_CONFIG, KYIVSTAR_CONFIG, SMS_CONFIG].forEach((config) => assert.equal(assertNotificationConfig(config), true));
  });

  test('takes the config of the app with the bot, alone and beside the SMS providers', () => {
    [TELEGRAM_CONFIG, ALL_CONFIG].forEach((config, index) => assert.equal(assertNotificationConfig(config), true, String(index)));
  });

  test('takes a failover of the bot without it while it is off, a deep link of any life above zero and a webhook of any positive size', () => {
    const configs = [
      withTelegram(CONFIG, { failover: [] }),
      withTelegram(TELEGRAM_CONFIG, { linkTtl: '1s' }),
      withTelegram(TELEGRAM_CONFIG, { linkTtl: '1d' }),
      withTelegram(TELEGRAM_CONFIG, { webhookBodyLimit: 1 }),
    ];

    configs.forEach((config, index) => assert.equal(assertNotificationConfig(config), true, String(index)));
  });

  test('takes the config of the app with FCM or Web Push, alone and beside the other providers, its push section without a failover, and a push.ttl from 1s to 28d', () => {
    const configs = [
      FCM_CONFIG,
      WEB_PUSH_CONFIG,
      ALL_CONFIG,
      withPush(FCM_CONFIG, { ttl: '1s' }),
      withPush(FCM_CONFIG, { ttl: '28d' }),
      withPush(CONFIG, { ttl: '4w' }),
    ];

    assert.equal(Object.hasOwn(FCM_CONFIG.notification.push, 'failover'), false);
    configs.forEach((config, index) => assert.equal(assertNotificationConfig(config), true, String(index)));
  });

  test('takes a failover without a provider that is off, any order of it, and calling codes of 1 to 6 digits', () => {
    const configs = [
      withSms(CONFIG, { failover: [] }),
      withSms(TWILIO_CONFIG, { failover: [TWILIO] }),
      withSms(SMS_CONFIG, { failover: [TWILIO, KYIVSTAR] }),
      withSms(SMS_CONFIG, { callingCodes: ['1'] }),
      withSms(SMS_CONFIG, { callingCodes: ['380', '44', '123456'] }),
    ];

    configs.forEach((config, index) => assert.equal(assertNotificationConfig(config), true, String(index)));
  });
});

describe('assertNotificationConfig(): what it refuses', () => {
  function assertRefused(configs, message) {
    configs.forEach((config, index) => {
      assert.throws(() => assertNotificationConfig(config), { name: 'TypeError', message }, String(index));
    });
  }

  test('requires the result of createConfig()', () => {
    assertRefused([null, undefined, {}, { notification: SMS_CONFIG.notification }, { worker: SMS_CONFIG.worker }], 'assertNotificationConfig(config) requires the result of createConfig()');
  });

  test('requires channelTimeout, tokenRefreshMargin and defaultTokenLife to be durations above zero', () => {
    const zeros = [
      createTestConfig({ env: SMS_TEST_ENV, notification: { channelTimeout: '0s' } }),
      createTestConfig({ env: SMS_TEST_ENV, notification: { tokenRefreshMargin: '0s' } }),
      createTestConfig({ env: SMS_TEST_ENV, notification: { defaultTokenLife: '0s' } }),
      createTestConfig({ notification: { defaultTokenLife: '0.0001s' } }),
    ];
    const malformed = [
      createTestConfig({ env: SMS_TEST_ENV, notification: { channelTimeout: 'soon' } }),
      createTestConfig({ env: SMS_TEST_ENV, notification: { tokenRefreshMargin: null } }),
      createTestConfig({ env: SMS_TEST_ENV, notification: { defaultTokenLife: 300 } }),
      createTestConfig({ notification: { defaultTokenLife: undefined } }),
    ];

    assertRefused(zeros, 'config.notification requires channelTimeout, tokenRefreshMargin, defaultTokenLife to be above zero');
    malformed.forEach((config, index) => assert.throws(() => assertNotificationConfig(config), TypeError, String(index)));
  });

  test('requires the section of the sms channel', () => {
    assertRefused([createTestConfig({ notification: { sms: null } })], 'config.notification.sms requires the providers of the sms channel and their failover');
  });

  test('requires the providers of the section, an object, and its failover, a list', () => {
    const configs = [
      withSms(SMS_CONFIG, { providers: null }),
      withSms(SMS_CONFIG, { providers: [] }),
      withSms(SMS_CONFIG, { failover: null }),
      withSms(SMS_CONFIG, { failover: KYIVSTAR }),
    ];

    assertRefused(configs, 'config.notification.sms requires providers, the settings of each provider or null, and failover, their order');
  });

  test('refuses settings of a provider that NOTIFICATION_PROVIDERS has not for the channel', () => {
    const { providers } = SMS_CONFIG.notification.sms;

    assertRefused([
      withSms(SMS_CONFIG, { providers: { ...providers, nexmo: null } }),
      withSms(SMS_CONFIG, { providers: { ...providers, constructor: null } }),
    ], 'config.notification.sms.providers names a provider that NOTIFICATION_PROVIDERS has not for the sms channel');
  });

  test('refuses a failover of an id it does not know, of a provider of another channel, or of an id named twice', () => {
    const configs = [
      withSms(SMS_CONFIG, { failover: [KYIVSTAR, TWILIO, TWILIO] }),
      withSms(SMS_CONFIG, { failover: [KYIVSTAR, TWILIO, 'nexmo'] }),
      withSms(SMS_CONFIG, { failover: [KYIVSTAR, TWILIO, TELEGRAM] }),
      withSms(SMS_CONFIG, { failover: [KYIVSTAR, TWILIO, 42] }),
    ];

    assertRefused(configs, 'config.notification.sms.failover requires the ids of providers of the sms channel, each once');
  });

  test('refuses the settings of a provider that its failover leaves out: they would send nothing', () => {
    assertRefused([withSms(SMS_CONFIG, { failover: [KYIVSTAR] })], 'config.notification.sms.failover requires every provider with settings: without twilio its settings would send nothing');
    assertRefused([withSms(SMS_CONFIG, { failover: [TWILIO] })], 'config.notification.sms.failover requires every provider with settings: without kyivstar its settings would send nothing');
  });

  test('requires a non-empty list of distinct calling codes of 1 to 6 digits without "+"', () => {
    const lists = [[], ['+380'], ['0380'], ['1234567'], ['38 0'], [''], [380], ['380', '380'], '380', null];

    assertRefused(lists.map((callingCodes) => withSms(SMS_CONFIG, { callingCodes })), 'config.notification.sms.callingCodes requires a non-empty list of distinct calling codes, 1 to 6 digits without "+", such as "380"');
  });

  test('requires the section of the telegram channel, its providers and its failover, as of any channel with providers', () => {
    const { providers } = TELEGRAM_CONFIG.notification.telegram;

    assertRefused([createTestConfig({ notification: { telegram: null } })], 'config.notification.telegram requires the providers of the telegram channel and their failover');
    assertRefused([
      withTelegram(TELEGRAM_CONFIG, { providers: null }),
      withTelegram(TELEGRAM_CONFIG, { failover: TELEGRAM }),
    ], 'config.notification.telegram requires providers, the settings of each provider or null, and failover, their order');
    assertRefused([withTelegram(TELEGRAM_CONFIG, { providers: { ...providers, [TWILIO]: null } })], 'config.notification.telegram.providers names a provider that NOTIFICATION_PROVIDERS has not for the telegram channel');
    assertRefused([
      withTelegram(TELEGRAM_CONFIG, { failover: [TELEGRAM, TWILIO] }),
      withTelegram(TELEGRAM_CONFIG, { failover: [TELEGRAM, TELEGRAM] }),
    ], 'config.notification.telegram.failover requires the ids of providers of the telegram channel, each once');
    assertRefused([withTelegram(TELEGRAM_CONFIG, { failover: [] })], 'config.notification.telegram.failover requires every provider with settings: without telegram its settings would send nothing');
  });

  test('requires the section of the push channel and its providers, those of push alone, and no failover: a fan-out channel has none', () => {
    const { providers } = FCM_CONFIG.notification.push;

    assertRefused([createTestConfig({ notification: { push: null } })], 'config.notification.push requires the providers of the push channel');
    assertRefused([
      withPush(FCM_CONFIG, { providers: null }),
      withPush(FCM_CONFIG, { providers: [] }),
    ], 'config.notification.push requires providers, the settings of each provider or null');
    assertRefused([
      withPush(FCM_CONFIG, { providers: { ...providers, [TWILIO]: null } }),
      withPush(FCM_CONFIG, { providers: { ...providers, apns: null } }),
    ], 'config.notification.push.providers names a provider that NOTIFICATION_PROVIDERS has not for the push channel');
  });

  test('checks the settings of Web Push at the start too, while it is on: a VAPID token of a life RFC 8292 refuses stops the app', () => {
    assertRefused([withWebPush({ tokenTtl: '24h' }), withWebPush({ tokenTtl: '5m' })], 'config.notification.push.providers.webpush.tokenTtl requires a duration above 1h and config.notification.tokenRefreshMargin together, and up to 24h less that margin: a token refused for its end must be old enough to be signed again, and RFC 8292 lets a VAPID token live 24h at most, which a push service whose clock is behind refuses');
    assertRefused([withWebPush({ tokenCacheSize: 0 })], 'config.notification.push.providers.webpush.tokenCacheSize requires a positive integer, the VAPID tokens kept at once');
    assertRefused([withWebPush({ allowedHosts: [] })], 'config.notification.push.providers.webpush.allowedHosts requires a non-empty list of host names in lower case, the push services an endpoint may name');
    assert.equal(FCM_CONFIG.notification.push.providers[WEBPUSH], null);
    assert.equal(assertNotificationConfig(FCM_CONFIG), true);
  });

  test('keeps failover required of every channel that is no fan-out: an sms or a telegram section without one is refused', () => {
    const { failover: smsFailover, ...sms } = SMS_CONFIG.notification.sms;
    const { failover: botFailover, ...telegram } = TELEGRAM_CONFIG.notification.telegram;

    assert.deepEqual([smsFailover, botFailover], [[KYIVSTAR, TWILIO], [TELEGRAM]]);
    assertRefused([createTestConfig({ notification: { ...SMS_CONFIG.notification, sms } })], 'config.notification.sms requires providers, the settings of each provider or null, and failover, their order');
    assertRefused([createTestConfig({ notification: { ...TELEGRAM_CONFIG.notification, telegram } })], 'config.notification.telegram requires providers, the settings of each provider or null, and failover, their order');
  });

  test('requires push.ttl to be a duration from 1s to 28d, the life FCM keeps a push for, while FCM is off too', () => {
    const ttls = ['0s', '0.5s', '-1d', '29d', '5w'];
    const malformed = ['soon', '10', null, undefined, 86400].map((ttl) => withPush(FCM_CONFIG, { ttl }));

    assertRefused([...ttls.map((ttl) => withPush(FCM_CONFIG, { ttl })), withPush(CONFIG, { ttl: '29d' })], 'config.notification.push.ttl requires a duration from 1s to 28d, the life FCM keeps a push for');
    malformed.forEach((config, index) => assert.throws(() => assertNotificationConfig(config), TypeError, String(index)));
  });

  test('requires linkTtl of the telegram channel to be a duration above zero, while the bot is off too', () => {
    const zeros = [withTelegram(TELEGRAM_CONFIG, { linkTtl: '0s' }), withTelegram(TELEGRAM_CONFIG, { linkTtl: '-10m' }), withTelegram(CONFIG, { linkTtl: '0m' })];
    const malformed = ['soon', '10', null, undefined, 600].map((linkTtl) => withTelegram(TELEGRAM_CONFIG, { linkTtl }));

    assertRefused(zeros, 'config.notification.telegram requires linkTtl to be above zero');
    malformed.forEach((config, index) => assert.throws(() => assertNotificationConfig(config), TypeError, String(index)));
  });

  test('requires webhookBodyLimit of the telegram channel to be a positive integer of bytes, while the bot is off too', () => {
    const limits = [0, -1, 1.5, '262144', null, undefined, Number.POSITIVE_INFINITY];
    const configs = [
      ...limits.map((webhookBodyLimit) => withTelegram(TELEGRAM_CONFIG, { webhookBodyLimit })),
      withTelegram(CONFIG, { webhookBodyLimit: 0 }),
    ];

    assertRefused(configs, 'config.notification.telegram.webhookBodyLimit requires a positive integer, the bytes of the largest update the webhook of the bot reads');
  });

  test('asks linkTtl and webhookBodyLimit of no channel but telegram: the sms channel has neither', () => {
    assert.equal(Object.hasOwn(SMS_CONFIG.notification.sms, 'linkTtl'), false);
    assert.equal(Object.hasOwn(SMS_CONFIG.notification.sms, 'webhookBodyLimit'), false);
    assert.equal(assertNotificationConfig(withSms(SMS_CONFIG, { linkTtl: '0s', webhookBodyLimit: 0 })), true);
  });
});

describe('assertNotificationConfig(): the worst attempt of a chain', () => {
  function withTimes(env, { lease, channelTimeout = '20s' }) {
    return createTestConfig({ env, worker: { lease }, notification: { channelTimeout } });
  }

  test('refuses a lease whose last row would not outlive every provider that is on making each of its calls up to its deadline', () => {
    assert.throws(() => assertNotificationConfig(withTimes(SMS_TEST_ENV, { lease: '200s' })), {
      name: 'TypeError',
      message: 'config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the sms providers: 5 calls of config.notification.channelTimeout',
    });
    assert.throws(() => assertNotificationConfig(withTimes(TWILIO_TEST_ENV, { lease: '40s' })), {
      name: 'TypeError',
      message: 'config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the sms providers: 1 calls of config.notification.channelTimeout',
    });
    assert.throws(() => assertNotificationConfig(withTimes(SMS_TEST_ENV, { lease: '10m', channelTimeout: '60s' })), TypeError);
  });

  test('counts the call of the bot apart from the SMS providers: each channel sends a row of its own', () => {
    assert.throws(() => assertNotificationConfig(withTimes(TELEGRAM_BOT_ENV, { lease: '40s' })), {
      name: 'TypeError',
      message: 'config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the telegram providers: 1 calls of config.notification.channelTimeout',
    });
    assert.equal(assertNotificationConfig(withTimes(TELEGRAM_BOT_ENV, { lease: '41s' })), true);
    assert.equal(assertNotificationConfig(withTimes({ ...SMS_TEST_ENV, ...TELEGRAM_BOT_ENV }, { lease: '201s' })), true);
  });

  test('counts the calls of the push provider of the most calls apart from the chains of the other channels: a fan-out channel sends to its devices at once', () => {
    assert.throws(() => assertNotificationConfig(withTimes(FCM_TEST_ENV, { lease: '160s' })), {
      name: 'TypeError',
      message: 'config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the push providers: 4 calls of config.notification.channelTimeout',
    });
    assert.equal(assertNotificationConfig(withTimes(FCM_TEST_ENV, { lease: '161s' })), true);
    assert.equal(assertNotificationConfig(withTimes({ ...SMS_TEST_ENV, ...FCM_TEST_ENV }, { lease: '201s' })), true);
    assert.throws(() => assertNotificationConfig(withTimes({ ...FCM_TEST_ENV, ...WEB_PUSH_TEST_ENV }, { lease: '160s' })), {
      name: 'TypeError',
      message: 'config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the push providers: 4 calls of config.notification.channelTimeout',
    });
    assert.equal(assertNotificationConfig(withTimes({ ...FCM_TEST_ENV, ...WEB_PUSH_TEST_ENV }, { lease: '161s' })), true);
    assert.throws(() => assertNotificationConfig(withTimes(WEB_PUSH_TEST_ENV, { lease: '80s' })), {
      name: 'TypeError',
      message: 'config.worker requires lease to leave the row a drain takes up last more than the worst attempt of the push providers: 2 calls of config.notification.channelTimeout',
    });
    assert.equal(assertNotificationConfig(withTimes(WEB_PUSH_TEST_ENV, { lease: '81s' })), true);
  });

  test('takes a lease whose last row outlives the worst attempt, and any lease while no provider is on', () => {
    assert.equal(assertNotificationConfig(withTimes(SMS_TEST_ENV, { lease: '201s' })), true);
    assert.equal(assertNotificationConfig(withTimes(TWILIO_TEST_ENV, { lease: '41s' })), true);
    assert.equal(assertNotificationConfig(withTimes(SMS_TEST_ENV, { lease: '10m', channelTimeout: '59s' })), true);
    assert.equal(assertNotificationConfig(withTimes({}, { lease: '1s' })), true);
  });
});

describe('assertWebPushSettings()', () => {
  const SETTINGS = readWebPushSettings(createTestEnv(WEB_PUSH_TEST_ENV));
  const NAME = 'config.notification.push.providers.webpush';

  function assertRefused(changes, message) {
    changes.forEach((change, index) => {
      assert.throws(() => assertWebPushSettings({ ...SETTINGS, ...change }, CONFIG), { name: 'TypeError', message }, String(index));
    });
  }

  test('takes null, while Web Push is off, and the settings the config gives', () => {
    assert.equal(assertWebPushSettings(null, CONFIG), true);
    assert.equal(assertWebPushSettings(SETTINGS, CONFIG), true);
  });

  test('requires tokenTtl to be a duration above 1h and config.notification.tokenRefreshMargin together, so a token refused for its end is old enough to be signed again, and up to 24h less that margin: RFC 8292 allows 24h, which a push service whose clock is behind refuses', () => {
    const message = `${NAME}.tokenTtl requires a duration above 1h and config.notification.tokenRefreshMargin together, and up to 24h less that margin: a token refused for its end must be old enough to be signed again, and RFC 8292 lets a VAPID token live 24h at most, which a push service whose clock is behind refuses`;

    assertRefused(['5m', '1m', '0s', '-1h', '1h', '65m', '1436m', '24h', '1d', '24.01h', '25h', '2d'].map((tokenTtl) => ({ tokenTtl })), message);
    ['65.01m', '66m', '2h', '12h', '1435m'].forEach((tokenTtl) => assert.equal(assertWebPushSettings({ ...SETTINGS, tokenTtl }, CONFIG), true, tokenTtl));
    assert.throws(() => assertWebPushSettings(SETTINGS, createTestConfig({ notification: { tokenRefreshMargin: '12h' } })), { name: 'TypeError', message });
    ['soon', '12', null, undefined, 43200].forEach((tokenTtl) => {
      assert.throws(() => assertWebPushSettings({ ...SETTINGS, tokenTtl }, CONFIG), TypeError, String(tokenTtl));
    });
  });

  test('requires tokenCacheSize to be a positive integer', () => {
    assertRefused([0, -1, 1.5, '1000', null, undefined, Number.POSITIVE_INFINITY].map((tokenCacheSize) => ({ tokenCacheSize })), `${NAME}.tokenCacheSize requires a positive integer, the VAPID tokens kept at once`);
  });

  test('requires allowedHosts to be a non-empty list of host names in lower case, and takes a loopback one, as a test receiver is', () => {
    const lists = [[], null, undefined, 'fcm.googleapis.com', ['https://fcm.googleapis.com'], ['FCM.googleapis.com'], ['fcm.googleapis.com:443'], [''], [42]];

    assertRefused(lists.map((allowedHosts) => ({ allowedHosts })), `${NAME}.allowedHosts requires a non-empty list of host names in lower case, the push services an endpoint may name`);
    [['127.0.0.1'], ['localhost', 'fcm.googleapis.com']].forEach((allowedHosts) => {
      assert.equal(assertWebPushSettings({ ...SETTINGS, allowedHosts }, CONFIG), true, allowedHosts.join());
    });
  });

  test('requires the settings as an object or null, and the result of createConfig()', () => {
    const message = 'assertWebPushSettings(settings, config) requires the settings of Web Push or null, and the result of createConfig()';

    [undefined, 'settings', 42].forEach((settings) => {
      assert.throws(() => assertWebPushSettings(settings, CONFIG), { name: 'TypeError', message }, String(settings));
    });
    assert.throws(() => assertWebPushSettings(SETTINGS, undefined), { name: 'TypeError', message });
  });
});

describe('describeProviderFailure() and toReasonPair()', () => {
  test('describeProviderFailure() names the provider, the kind and the reason of a failure, leaving out a part it lacks', () => {
    assert.equal(describeProviderFailure({ provider: KYIVSTAR, kind: CHANNEL_FAILURE.REFUSED, reason: 'auth' }), 'kyivstar:refused:auth');
    assert.equal(describeProviderFailure({ provider: FCM, kind: CHANNEL_FAILURE.TEMPORARY, reason: null }), 'fcm:temporary');
  });

  test('toReasonPair() pairs the provider with its reason, an empty one when the failure has none', () => {
    assert.equal(toReasonPair({ provider: TWILIO, kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' }), 'twilio:unavailable');
    assert.equal(toReasonPair({ provider: FCM, kind: CHANNEL_FAILURE.TEMPORARY, reason: null }), 'fcm:');
  });
});

describe('ProviderChainError and classifyChainError()', () => {
  test('names the channel and what each provider made of its failure, and is temporary with the reason of each while none settled the outcome', () => {
    const error = new ProviderChainError(SMS, [
      { provider: KYIVSTAR, kind: CHANNEL_FAILURE.REFUSED, reason: 'auth' },
      { provider: TWILIO, kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' },
    ]);

    assert.equal(error instanceof Error, true);
    assert.equal(error.name, 'ProviderChainError');
    assert.equal(error.message, `${CHAIN_MESSAGE_PREFIX}kyivstar:refused:auth, twilio:temporary:unavailable`);
    assertChainError(error, { kind: CHANNEL_FAILURE.TEMPORARY, provider: undefined, reason: 'kyivstar:auth,twilio:unavailable' });
  });

  test('takes the kind, the provider and the reason of a last failure that settled the outcome: the recipient refused, or the message may have gone', () => {
    [CHANNEL_FAILURE.PERMANENT, CHANNEL_FAILURE.UNKNOWN].forEach((kind) => {
      const error = new ProviderChainError(SMS, [
        { provider: KYIVSTAR, kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' },
        { provider: TWILIO, kind, reason: 'settled' },
      ]);

      assertChainError(error, { kind, provider: TWILIO, reason: 'settled' });
    });
  });

  test('is temporary without a reason when no provider takes the recipient', () => {
    const error = new ProviderChainError(SMS, []);

    assert.equal(error.message, `${CHAIN_MESSAGE_PREFIX}none takes the recipient`);
    assertChainError(error, { kind: CHANNEL_FAILURE.TEMPORARY, provider: undefined, reason: null });
  });

  test('classifyChainError() gives the kind, the reason and the provider of a chain, and temporary for anything else', () => {
    const error = new ProviderChainError(SMS, [{ provider: KYIVSTAR, kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-recipient' }]);

    assert.deepEqual(classifyChainError(error), { kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-recipient', provider: KYIVSTAR });
    [new Error('Unexpected'), new TypeError('bug'), null, undefined].forEach((other) => {
      assert.deepEqual(classifyChainError(other), { kind: CHANNEL_FAILURE.TEMPORARY, reason: null }, String(other));
    });
  });
});

describe('sendThroughProviders(): what it refuses', () => {
  const REFUSAL = 'sendThroughProviders(channelName, message, recipient, { row }) requires a channel of NOTIFICATION_PROVIDERS with a failover, the rendered message, the address and the row the drain holds';

  test('throws a TypeError at once, before any provider is asked, for a channel without providers or a fan-out one, a message that is no object, a recipient that is no non-empty string and a row without the UUID of its id', async (t) => {
    const {
      receiver,
      alerts,
      run,
      send,
    } = await openChain(t);
    const row = createRow();
    const calls = [
      [NOTIFICATION_CHANNEL.EMAIL, MESSAGE, PHONE, { row }],
      [NOTIFICATION_CHANNEL.WEB, MESSAGE, PHONE, { row }],
      [PUSH, MESSAGE, PHONE, { row }],
      ['whatsapp', MESSAGE, PHONE, { row }],
      [undefined, MESSAGE, PHONE, { row }],
      [SMS, null, PHONE, { row }],
      [SMS, TEXT, PHONE, { row }],
      [SMS, [MESSAGE], PHONE, { row }],
      [SMS, MESSAGE, '', { row }],
      [SMS, MESSAGE, null, { row }],
      [SMS, MESSAGE, Number(PHONE_DIGITS), { row }],
      [SMS, MESSAGE, PHONE, { row: { ...row, id: 'not-a-uuid' } }],
      [SMS, MESSAGE, PHONE, { row: { ...row, id: undefined } }],
      [SMS, MESSAGE, PHONE, { row: null }],
      [SMS, MESSAGE, PHONE, {}],
      [SMS, MESSAGE, PHONE],
    ];

    calls.forEach((args, index) => {
      assert.throws(() => run(() => sendThroughProviders(...args)), { name: 'TypeError', message: REFUSAL }, String(index));
    });
    assert.throws(() => sendThroughProviders('whatsapp', MESSAGE, PHONE, { row }), { name: 'TypeError', message: REFUSAL });
    assert.deepEqual(await send(PHONE, row), { provider: KYIVSTAR, providerMessageId: KYIVSTAR_MESSAGE_ID });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 1, twilio: 0 });
    assert.deepEqual(alerts.requests, []);
  });
});

describe('sendThroughProviders(): the order', () => {
  test('sends through the first provider of the failover that reaches the recipient, and names it and its id of the message', async (t) => {
    const { receiver, alerts, send } = await openChain(t);

    assert.deepEqual(await send(), { provider: KYIVSTAR, providerMessageId: KYIVSTAR_MESSAGE_ID });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 1, twilio: 0 });
    assert.deepEqual(alerts.requests, []);
  });

  test('follows the order config.notification.sms.failover names', async (t) => {
    const { receiver, send } = await openChain(t, { sms: { failover: [TWILIO, KYIVSTAR] } });

    assert.deepEqual(await send(), { provider: TWILIO, providerMessageId: TWILIO_MESSAGE_ID });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 0, kyivstarSms: 0, twilio: 1 });
  });

  test('passes by a provider that does not reach the country of the recipient, and tells no failover of it', async (t) => {
    const { receiver, alerts, send } = await openChain(t);

    assert.deepEqual(await send(FOREIGN_PHONE), { provider: TWILIO, providerMessageId: TWILIO_MESSAGE_ID });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 0, kyivstarSms: 0, twilio: 1 });
    assert.deepEqual(alerts.requests, []);
  });

  test('passes by a provider that is off', async (t) => {
    const { receiver, send } = await openChain(t, { sms: { env: TWILIO_TEST_ENV } });

    assert.deepEqual(await send(), { provider: TWILIO, providerMessageId: TWILIO_MESSAGE_ID });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 0, kyivstarSms: 0, twilio: 1 });
  });

  test('fails temporary, without a reason, when no provider that is on reaches the recipient', async (t) => {
    const { receiver, send } = await openChain(t, { sms: { env: KYIVSTAR_TEST_ENV } });
    const error = await rejectionOf(send(FOREIGN_PHONE));

    assertChainError(error, { kind: CHANNEL_FAILURE.TEMPORARY, provider: undefined, reason: null });
    assert.deepEqual(receiver.requests, []);
  });

  test('gives null for the id of the message of a provider that answered without one', async (t) => {
    const respond = answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: [{ status: 200, body: { reqId: 'test-request' } }] });
    const { send } = await openChain(t, { respond });

    assert.deepEqual(await send(), { provider: KYIVSTAR, providerMessageId: null });
  });
});

describe('sendThroughProviders(): a provider that fails', () => {
  test('stops at a permanent failure, final: no other provider sends a message the recipient refused, and the drain alone tells it', async (t) => {
    const respond = answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: [ANSWER.KYIVSTAR_INVALID_RECIPIENT] });
    const { receiver, alerts, send } = await openChain(t, { respond });
    const error = await rejectionOf(send());

    assertChainError(error, { kind: CHANNEL_FAILURE.PERMANENT, provider: KYIVSTAR, reason: 'invalid-recipient' });
    assert.equal(classifyChainError(error).kind, CHANNEL_FAILURE.PERMANENT);
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 1, twilio: 0 });
    assert.deepEqual(alerts.requests, []);
  });

  test('goes on to the next provider after a refusal of the app, and alerts the refusal at once as a failure', async (t) => {
    const respond = answerPaths({ [SMS_PATH.KYIVSTAR_TOKEN]: [ANSWER.KYIVSTAR_TOKEN_REFUSED] });
    const { receiver, alerts, send } = await openChain(t, { respond });
    const row = createRow();

    assert.deepEqual(await send(PHONE, row), { provider: TWILIO, providerMessageId: TWILIO_MESSAGE_ID });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 0, twilio: 1 });
    assert.deepEqual(readAlerts(alerts), [refusedAlertOf(KYIVSTAR, 'auth')]);
    assert.deepEqual(readBlock(alerts.requests[0].body, 'Error').id, row.id);
  });

  test('goes on to the next provider after a certificate of the first that the app does not trust, and alerts its TLS at once as a refusal of the app', async (t) => {
    const untrusted = await createUntrustedServer(t);
    const { receiver, alerts, send } = await openChain(t, { providers: { [KYIVSTAR]: { apiUrl: `${untrusted.url}/kyivstar/rest/v1` } } });

    assert.deepEqual(await send(), { provider: TWILIO, providerMessageId: TWILIO_MESSAGE_ID });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 0, twilio: 1 });
    assert.deepEqual(untrusted.requests, []);
    assert.deepEqual(readAlerts(alerts), [refusedAlertOf(KYIVSTAR, 'tls')]);
  });

  test('fails temporary after a refusal of each provider, each alerted at once: the drain retries what a fix of the settings ends', async (t) => {
    const respond = answerPaths({ [SMS_PATH.KYIVSTAR_TOKEN]: [ANSWER.KYIVSTAR_TOKEN_REFUSED], [SMS_PATH.TWILIO_MESSAGES]: [ANSWER.TWILIO_REFUSED_AUTH] });
    const { alerts, send } = await openChain(t, { respond });
    const error = await rejectionOf(send());

    assertChainError(error, { kind: CHANNEL_FAILURE.TEMPORARY, provider: undefined, reason: 'kyivstar:auth,twilio:auth' });
    assert.deepEqual(readAlerts(alerts), [refusedAlertOf(KYIVSTAR, 'auth'), refusedAlertOf(TWILIO, 'auth')]);
  });

  test('goes on to the next provider after a failure that surely sent nothing, and warns of the failover once the next one sent: a 503, a 429, a refused connection', async (t) => {
    const downUrl = `http://${LOOPBACK}:${await getFreePort()}`;
    const cases = [
      { reason: 'unavailable', options: { respond: answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: [ANSWER.KYIVSTAR_UNAVAILABLE] }) } },
      { reason: 'rate-limited', options: { respond: answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: [ANSWER.KYIVSTAR_RATE_LIMITED] }) } },
      { reason: 'unreached', options: { providers: { [KYIVSTAR]: { apiUrl: downUrl } } } },
    ];

    await Promise.all(cases.map(async ({ reason, options }) => {
      const { receiver, alerts, send } = await openChain(t, options);

      assert.deepEqual(await send(), { provider: TWILIO, providerMessageId: TWILIO_MESSAGE_ID }, reason);
      assert.equal(countRequests(receiver).twilio, 1, reason);
      assert.deepEqual(readAlerts(alerts), [failoverAlertOf(KYIVSTAR, reason)], reason);
    }));
  });

  test('fails temporary with no alert when every provider failed and surely sent nothing: nothing is lost, the drain retries it', async (t) => {
    const respond = answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: [ANSWER.KYIVSTAR_UNAVAILABLE], [SMS_PATH.TWILIO_MESSAGES]: [ANSWER.TWILIO_UNAVAILABLE] });
    const { receiver, alerts, send } = await openChain(t, { respond });
    const error = await rejectionOf(send());

    assertChainError(error, { kind: CHANNEL_FAILURE.TEMPORARY, provider: undefined, reason: 'kyivstar:unavailable,twilio:unavailable' });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 1, twilio: 1 });
    assert.deepEqual(alerts.requests, []);
  });

  test('stops at a deadline of the send, unknown: the provider may have taken the message, and no other one sends it at once', async (t) => {
    const respond = answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: [ANSWER.HANGING] });
    const { receiver, alerts, send } = await openChain(t, { respond, notification: { channelTimeout: SHORT_TIMEOUT } });
    const { result: error, durationMs } = await timeIt(() => rejectionOf(send()));

    assertChainError(error, { kind: CHANNEL_FAILURE.UNKNOWN, provider: KYIVSTAR, reason: 'timeout' });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 1, twilio: 0 });
    assert.deepEqual(alerts.requests, []);
    assert.ok(durationMs < QUICK_MS, `${durationMs} ms`);
  });

  test('stops at a connection cut after the request went, unknown: the provider may have taken the message', async (t) => {
    const cutUrl = await createCutServer(t);
    const { receiver, alerts, send } = await openChain(t, { providers: { [KYIVSTAR]: { apiUrl: cutUrl } } });
    const error = await rejectionOf(send());

    assertChainError(error, { kind: CHANNEL_FAILURE.UNKNOWN, provider: KYIVSTAR, reason: 'interrupted' });
    assert.deepEqual(countRequests(receiver), { kyivstarToken: 1, kyivstarSms: 0, twilio: 0 });
    assert.deepEqual(alerts.requests, []);
  });

  test('goes on to the next provider when the token call fails in any way but a refusal of the credentials: a token call carries no message', async (t) => {
    const cutUrl = await createCutServer(t);
    const cases = [
      { what: 'a deadline', options: { respond: answerPaths({ [SMS_PATH.KYIVSTAR_TOKEN]: [ANSWER.HANGING] }), notification: { channelTimeout: SHORT_TIMEOUT } } },
      { what: 'a connection cut', options: { providers: { [KYIVSTAR]: { tokenUrl: cutUrl } } } },
      { what: 'a 503', options: { respond: answerPaths({ [SMS_PATH.KYIVSTAR_TOKEN]: [ANSWER.KYIVSTAR_UNAVAILABLE] }) } },
    ];

    await Promise.all(cases.map(async ({ what, options }) => {
      const { receiver, alerts, send } = await openChain(t, options);

      assert.deepEqual(await send(), { provider: TWILIO, providerMessageId: TWILIO_MESSAGE_ID }, what);
      assert.equal(countRequests(receiver).kyivstarSms, 0, what);
      assert.deepEqual(readAlerts(alerts).map((alert) => [alert.title, alert.provider]), [[FAILOVER_TITLE, KYIVSTAR]], what);
    }));
  });

  test('names neither the recipient, nor the text, nor what a provider answered, in its error and its alerts', async (t) => {
    const respond = answerPaths({ [SMS_PATH.KYIVSTAR_SMS]: [ANSWER.KYIVSTAR_ALPHA_NAME], [SMS_PATH.TWILIO_MESSAGES]: [ANSWER.TWILIO_REGION] });
    const { alerts, send } = await openChain(t, { respond });
    const error = await rejectionOf(send());
    const written = JSON.stringify([serializeError(error), error.message, alerts.requests.map((request) => request.body)]);

    assertChainError(error, { kind: CHANNEL_FAILURE.TEMPORARY, provider: undefined, reason: 'kyivstar:code-1001003,twilio:code-21408' });
    assert.equal(alerts.requests.length, 2);
    [PHONE_DIGITS, TEXT, ANSWER.KYIVSTAR_ALPHA_NAME.body.errorMsg, ANSWER.TWILIO_REGION.body.message].forEach((secret) => {
      assert.equal(written.includes(secret), false, secret);
    });
  });
});

describe('sendThroughProviders(): the payload of the row', () => {
  test('gives the provider the id of the row and the end its payload names', async (t) => {
    const { receiver, send } = await openChain(t, { sms: { failover: [TWILIO, KYIVSTAR] } });
    const row = createRow({ expiresAt: addToDate(nowUtc(), '10m').toISOString() });

    await send(PHONE, row);

    const [request] = receiver.findRequests(SMS_PATH.TWILIO_MESSAGES);

    assert.equal(request.body.StatusCallback, `https://app.test/api/v1/webhooks/twilio?id=${row.id}`);
    assert.ok(Number(request.body.ValidityPeriod) > 0 && Number(request.body.ValidityPeriod) <= 600, request.body.ValidityPeriod);
  });
});

describe('alertChannelFailure() and alertFailover()', () => {
  test('alert a refusal of the app at once as a failure, a refusal of the recipient and a provider that gave no answer as warnings, and nothing of a failure a retry may end', async (t) => {
    const { alerts, run } = await openChain(t);
    const row = createRow();
    const error = new ProviderRefusal({ provider: KYIVSTAR, status: 401 });
    const failures = [
      { provider: KYIVSTAR, kind: CHANNEL_FAILURE.REFUSED, reason: 'auth' },
      { provider: TWILIO, kind: CHANNEL_FAILURE.PERMANENT, reason: 'invalid-recipient' },
      { provider: KYIVSTAR, kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' },
      { provider: KYIVSTAR, kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' },
    ];
    const results = await run(() => mapSeries(failures, (failure) => alertPastThrottle(row, failure, error)));

    assert.deepEqual(results, [true, true, false, true]);
    assert.deepEqual(readAlerts(alerts), [
      refusedAlertOf(KYIVSTAR, 'auth'),
      {
        title: RECIPIENT_TITLE,
        throttleClass: THROTTLE_CLASS.WARNING,
        provider: TWILIO,
        reason: 'invalid-recipient',
      },
      unknownAlertOf(KYIVSTAR, 'timeout'),
    ]);
  });

  test('tell a provider that gave no answer once for its channel, the provider and the reason, whatever row it failed, and again for another provider or another reason', async (t) => {
    const { alerts, run } = await openChain(t);
    const failures = [
      { provider: KYIVSTAR, kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' },
      { provider: KYIVSTAR, kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' },
      { provider: KYIVSTAR, kind: CHANNEL_FAILURE.UNKNOWN, reason: 'interrupted' },
      { provider: TWILIO, kind: CHANNEL_FAILURE.UNKNOWN, reason: 'timeout' },
    ];

    await run(() => mapSeries(failures, (failure) => alertPastThrottle(createRow(), failure, new Error('No answer'))));

    assert.deepEqual(readAlerts(alerts), [unknownAlertOf(KYIVSTAR, 'timeout'), unknownAlertOf(KYIVSTAR, 'interrupted'), unknownAlertOf(TWILIO, 'timeout')]);
    assert.match(readBlock(alerts.requests[0].body, 'Error').message, /may have gone/);
  });

  test('name the row, its type, channel and attempts, and the provider and the reason of the failure', async (t) => {
    const { alerts, run } = await openChain(t);
    const row = createRow();

    await run(() => alertFailover(row, { provider: KYIVSTAR, kind: CHANNEL_FAILURE.TEMPORARY, reason: 'unavailable' }, new Error('Service unavailable')));

    const [request] = alerts.requests;
    const block = readBlock(request.body, 'Error');

    assert.deepEqual(readAlerts(alerts), [failoverAlertOf(KYIVSTAR, 'unavailable')]);
    assert.deepEqual([block.table, block.id, block.type, block.channel, block.attempts], ['notifications', row.id, row.type, SMS, row.attempts]);
  });
});
