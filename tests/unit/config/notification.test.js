import { createConfig } from '#config/index.js';
import { readWebPushSettings } from '#config/notification.js';
import { TELEGRAM_API_URL } from '#config/telegram.js';
import { assertWebPushSettings, NOTIFICATION_PROVIDERS } from '#core/notification/providers/index.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { createTestConfig, createTestEnv, TEST_ENV } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import {
  FCM_SERVICE_ACCOUNT,
  FCM_TEST_ENV,
  WEB_PUSH_KEYS,
  WEB_PUSH_TEST_ENV,
} from '#root/tests/helper/push.js';
import { KYIVSTAR_TEST_ENV, SMS_TEST_ENV, TWILIO_TEST_ENV } from '#root/tests/helper/sms.js';
import { TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { convertStringToMs } from '#utils/date.js';
import { isHostname, isWebUrl } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const SMTP_ENV = Object.freeze({
  APP_SMTP_HOST: 'smtp.example.com',
  APP_SMTP_PORT: '587',
  APP_SMTP_FROM: 'info@example.com',
});
const SMTP_CREDENTIALS_ENV = Object.freeze({ APP_SMTP_USER: 'mailer', APP_SMTP_PASSWORD: 'mailer-password' });

const RELAY_EMAIL = Object.freeze({
  host: 'smtp.example.com',
  port: 587,
  user: null,
  password: null,
  from: 'info@example.com',
});

const PATH_START = '/';

const CORE_LINKS = Object.freeze({
  home: '/',
  sessions: '/settings/sessions',
  email: '/settings/email',
  telegram: '/settings/notifications',
  apiKeys: '/settings/api-keys',
});

const NO_SMS_PROVIDERS = readProvidersOff(NOTIFICATION_CHANNEL.SMS);

const TWILIO_SETTINGS = Object.freeze({
  apiUrl: 'https://api.twilio.com/2010-04-01',
  accountSid: TWILIO_TEST_ENV.APP_SMS_TWILIO_ACCOUNT_SID,
  authToken: TWILIO_TEST_ENV.APP_SMS_TWILIO_AUTH_TOKEN,
  from: TWILIO_TEST_ENV.APP_SMS_TWILIO_FROM,
  messagingServiceSid: null,
});

const TWILIO_SERVICE_SID = `MG${'0123456789abcdef'.repeat(2)}`;

const KYIVSTAR_SETTINGS = Object.freeze({
  tokenUrl: 'https://api-gateway.kyivstar.ua/idp/oauth2/token',
  apiUrl: 'https://api-gateway.kyivstar.ua/rest/v1',
  clientId: KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_CLIENT_ID,
  clientSecret: KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_CLIENT_SECRET,
  from: KYIVSTAR_TEST_ENV.APP_SMS_KYIVSTAR_FROM,
});

const KYIVSTAR_SANDBOX_URL = 'https://api-gateway.kyivstar.ua/sandbox/rest/v1';
const HTTPS_PROTOCOL = 'https:';
const CALLING_CODE_REGEXP = /^[1-9][0-9]{0,5}$/;

const TELEGRAM_SETTINGS = Object.freeze({
  apiUrl: 'https://api.telegram.org',
  botToken: TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN,
  botUsername: TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_USERNAME,
});

const NO_TELEGRAM_PROVIDERS = readProvidersOff(NOTIFICATION_CHANNEL.TELEGRAM);

const WEBHOOK_BODY_LIMIT = 256 * 1024;

const NO_PUSH_PROVIDERS = readProvidersOff(NOTIFICATION_CHANNEL.PUSH);

const FCM_SETTINGS = Object.freeze({
  apiUrl: 'https://fcm.googleapis.com/v1',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  projectId: FCM_SERVICE_ACCOUNT.fields.project_id,
  clientEmail: FCM_SERVICE_ACCOUNT.fields.client_email,
  privateKeyId: FCM_SERVICE_ACCOUNT.fields.private_key_id,
  privateKey: FCM_SERVICE_ACCOUNT.fields.private_key,
});

const PUSH_TTL = '1d';

const WEB_PUSH_SETTINGS = Object.freeze({
  ...WEB_PUSH_KEYS,
  subject: `https://${TEST_ENV.APP_HOST}`,
  allowedHosts: ['fcm.googleapis.com', 'jmt17.google.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com'],
  tokenTtl: '12h',
  tokenCacheSize: 1000,
});

const ADMIN_EMAIL = 'anna@example.com';
const ADMIN_MAILTO = `mailto:${ADMIN_EMAIL}`;

function readProvidersOff(channelName) {
  return Object.freeze(Object.fromEntries(Object.values(NOTIFICATION_PROVIDERS)
    .filter((provider) => provider.channel === channelName)
    .map((provider) => [provider.id, null])));
}

function buildConfig(env) {
  return createConfig(createTestEnv(env));
}

function readWebPushOf(env = {}) {
  return readWebPushSettings(createTestEnv({ ...WEB_PUSH_TEST_ENV, ...env }));
}

function readTwilioOf(sender) {
  return buildConfig({ ...TWILIO_TEST_ENV, APP_SMS_TWILIO_FROM: sender }).notification.sms.providers.twilio;
}

function readProviderUrls(providers) {
  return Object.values(providers).flatMap((settings) => [settings?.apiUrl, settings?.tokenUrl]).filter(Boolean);
}

describe('config.notification', () => {
  test('has the email channel off without the host of SMTP', () => {
    assert.equal(buildConfig().notification.email, null);
    assert.equal(createTestConfig().notification.email, null);
  });

  test('turns the email channel on with the host, the port and the From address, with no credentials when none are given', () => {
    assert.deepEqual(buildConfig(SMTP_ENV).notification.email, RELAY_EMAIL);
  });

  test('takes the user and the password of SMTP when they are given', () => {
    assert.deepEqual(buildConfig({ ...SMTP_ENV, ...SMTP_CREDENTIALS_ENV }).notification.email, {
      ...RELAY_EMAIL,
      user: 'mailer',
      password: 'mailer-password',
    });
  });

  test('keeps the From address in the form an email is stored in: trimmed and in lower case', () => {
    assert.equal(buildConfig({ ...SMTP_ENV, APP_SMTP_FROM: ' Info@Example.COM ' }).notification.email.from, RELAY_EMAIL.from);
  });

  test('writes in English when neither the user nor the payload names a language the templates are written in', () => {
    assert.equal(buildConfig().notification.defaultLocale, LOCALE.EN);
  });

  test('points to the home page, the sessions, the page of the email, the settings of the notifications, where a chat of Telegram is linked, and the page of the API keys, the links of the core, each link by a path of the site, which the address of the app makes whole', () => {
    const { notification, app } = buildConfig({ APP_HOST: 'example.com' });

    assert.partialDeepStrictEqual(notification.links, CORE_LINKS);
    Object.values(notification.links).forEach((path) => {
      assert.ok(path.startsWith(PATH_START) && !path.startsWith(`${PATH_START}${PATH_START}`), path);
      assert.equal(new URL(path, app.url).origin, app.url, path);
    });
  });

  test('waits for each step of a send a duration with a unit above zero', () => {
    assert.ok(convertStringToMs(buildConfig().notification.channelTimeout) > 0);
  });

  test('is frozen with its channel and its links, and a test replaces one value of it', () => {
    const { notification } = buildConfig(SMTP_ENV);
    const overridden = createTestConfig({ notification: { channelTimeout: '1s' } });

    assert.ok(isDeepFrozen(notification));
    assert.equal(overridden.notification.channelTimeout, '1s');
    assert.equal(overridden.notification.defaultLocale, notification.defaultLocale);
    assert.deepEqual(overridden.notification.links, notification.links);
  });

  test('has every SMS provider off without its settings', () => {
    assert.deepEqual(buildConfig().notification.sms.providers, NO_SMS_PROVIDERS);
    assert.deepEqual(createTestConfig().notification.sms.providers, NO_SMS_PROVIDERS);
  });

  test('turns Twilio on with its account SID, its auth token and its sender, at version 2010-04-01 of its API', () => {
    assert.deepEqual(buildConfig(TWILIO_TEST_ENV).notification.sms.providers, { ...NO_SMS_PROVIDERS, [NOTIFICATION_PROVIDER.TWILIO]: TWILIO_SETTINGS });
  });

  test('turns Kyivstar on with its client id, its client secret and its sender, and calls the production server for its token and its API', () => {
    assert.deepEqual(buildConfig(KYIVSTAR_TEST_ENV).notification.sms.providers, { ...NO_SMS_PROVIDERS, [NOTIFICATION_PROVIDER.KYIVSTAR]: KYIVSTAR_SETTINGS });
  });

  test('turns both providers of the core on with the settings of both', () => {
    assert.deepEqual(buildConfig(SMS_TEST_ENV).notification.sms.providers, {
      ...NO_SMS_PROVIDERS,
      [NOTIFICATION_PROVIDER.KYIVSTAR]: KYIVSTAR_SETTINGS,
      [NOTIFICATION_PROVIDER.TWILIO]: TWILIO_SETTINGS,
    });
  });

  test('calls the API of Kyivstar at the server APP_SMS_KYIVSTAR_API_URL names, such as its sandbox, and still takes the token from the production one', () => {
    const { kyivstar } = buildConfig({ ...KYIVSTAR_TEST_ENV, APP_SMS_KYIVSTAR_API_URL: KYIVSTAR_SANDBOX_URL }).notification.sms.providers;

    assert.deepEqual(kyivstar, { ...KYIVSTAR_SETTINGS, apiUrl: KYIVSTAR_SANDBOX_URL });
  });

  test('keeps the sender of each provider as it is written: a network tells "Alpha" from "alpha"', () => {
    const { providers } = buildConfig({ ...SMS_TEST_ENV, APP_SMS_KYIVSTAR_FROM: 'MyShop', APP_SMS_TWILIO_FROM: 'My Shop' }).notification.sms;

    assert.deepEqual([providers.kyivstar.from, providers.twilio.from], ['MyShop', 'My Shop']);
  });

  test('sends through Twilio from the Messaging Service a sender of "MG" names, with no From number, and from any other sender as typed, with no Messaging Service', () => {
    assert.deepEqual(readTwilioOf(TWILIO_SERVICE_SID), { ...TWILIO_SETTINGS, from: null, messagingServiceSid: TWILIO_SERVICE_SID });
    ['+380671234567', 'My Shop', '2FA'].forEach((sender) => {
      assert.deepEqual(readTwilioOf(sender), { ...TWILIO_SETTINGS, from: sender, messagingServiceSid: null }, sender);
    });
  });

  test('calls every provider of the core at an https address', () => {
    const env = {
      ...SMS_TEST_ENV,
      ...TELEGRAM_BOT_ENV,
      ...FCM_TEST_ENV,
      ...WEB_PUSH_TEST_ENV,
    };
    const { sms, telegram, push } = buildConfig(env).notification;

    readProviderUrls({ ...sms.providers, ...telegram.providers, ...push.providers }).forEach((address) => {
      assert.equal(isWebUrl(address), true, address);
      assert.equal(new URL(address).protocol, HTTPS_PROTOCOL, address);
    });
  });

  test('tries Kyivstar before Twilio, of the providers of the core, and names each provider of the section once', () => {
    const { failover, providers } = buildConfig(SMS_TEST_ENV).notification.sms;

    assert.partialDeepStrictEqual(failover, [NOTIFICATION_PROVIDER.KYIVSTAR, NOTIFICATION_PROVIDER.TWILIO]);
    assert.deepEqual(failover.toSorted(), Object.keys(providers).toSorted());
  });

  test('sends an SMS to the numbers of Ukraine, the country of the core, by the calling code 380 without its "+", and by country codes alone, which never open with 0', () => {
    const { callingCodes } = buildConfig().notification.sms;

    assert.partialDeepStrictEqual(callingCodes, ['380']);
    callingCodes.forEach((code) => assert.match(code, CALLING_CODE_REGEXP));
  });

  test('fetches the access token of a provider again a duration with a unit before it ends, longer than a call of a provider may take', () => {
    const { tokenRefreshMargin, channelTimeout } = buildConfig().notification;

    assert.ok(convertStringToMs(tokenRefreshMargin) > convertStringToMs(channelTimeout));
  });

  test('keeps an access token whose answer names no life as if it lived a duration with a unit, half of which, all a token under twice the margin is kept for, outlives a call of a provider', () => {
    const { defaultTokenLife, channelTimeout } = buildConfig().notification;

    assert.ok(convertStringToMs(defaultTokenLife) / 2 > convertStringToMs(channelTimeout));
  });

  test('is frozen with the SMS section, its providers and its lists', () => {
    const { notification } = buildConfig(SMS_TEST_ENV);

    assert.ok(isDeepFrozen(notification.sms));
    assert.ok(isDeepFrozen(buildConfig().notification.sms));
  });

  test('has the bot of the Telegram channel off without its settings', () => {
    assert.deepEqual(buildConfig().notification.telegram.providers, NO_TELEGRAM_PROVIDERS);
    assert.deepEqual(createTestConfig().notification.telegram.providers, NO_TELEGRAM_PROVIDERS);
  });

  test('turns the bot on with its token and its username, and calls the Bot API at the address the bot of the alerts is called at', () => {
    const { notification, alert } = buildConfig(TELEGRAM_BOT_ENV);

    assert.deepEqual(notification.telegram.providers, { ...NO_TELEGRAM_PROVIDERS, [NOTIFICATION_PROVIDER.TELEGRAM]: TELEGRAM_SETTINGS });
    assert.deepEqual([notification.telegram.providers.telegram.apiUrl, alert.telegramApiUrl], [TELEGRAM_API_URL, TELEGRAM_API_URL]);
  });

  test('sends a message of Telegram through its one provider, named once', () => {
    const { failover, providers } = buildConfig(TELEGRAM_BOT_ENV).notification.telegram;

    assert.deepEqual(failover, [NOTIFICATION_PROVIDER.TELEGRAM]);
    assert.deepEqual(failover.toSorted(), Object.keys(providers).toSorted());
  });

  test('lets a deep link link a chat for a duration with a unit above zero', () => {
    assert.ok(convertStringToMs(buildConfig().notification.telegram.linkTtl) > 0);
  });

  test('reads an update of up to 256 KiB at the webhook of the bot', () => {
    const { webhookBodyLimit } = buildConfig().notification.telegram;

    assert.equal(webhookBodyLimit, WEBHOOK_BODY_LIMIT);
    assert.ok(Number.isSafeInteger(webhookBodyLimit));
  });

  test('is frozen with the Telegram section, its provider and its list, and a test replaces one value of it', () => {
    const overridden = createTestConfig({ notification: { telegram: { ...buildConfig().notification.telegram, linkTtl: '1s' } } });

    assert.ok(isDeepFrozen(buildConfig(TELEGRAM_BOT_ENV).notification.telegram));
    assert.ok(isDeepFrozen(buildConfig().notification.telegram));
    assert.equal(overridden.notification.telegram.linkTtl, '1s');
  });

  test('has FCM and Web Push, the providers of the push channel, off without the key of the service account and the private key of VAPID', () => {
    assert.deepEqual(buildConfig().notification.push.providers, NO_PUSH_PROVIDERS);
    assert.deepEqual(createTestConfig().notification.push.providers, NO_PUSH_PROVIDERS);
  });

  test('turns FCM on with the key of its service account, its project, its email and the id and the PEM of its key, and calls the API of FCM and the token endpoint of Google', () => {
    assert.deepEqual(buildConfig(FCM_TEST_ENV).notification.push.providers, { ...NO_PUSH_PROVIDERS, [NOTIFICATION_PROVIDER.FCM]: FCM_SETTINGS });
  });

  test('turns Web Push on with its private key, beside FCM or alone', () => {
    assert.deepEqual(buildConfig(WEB_PUSH_TEST_ENV).notification.push.providers, { ...NO_PUSH_PROVIDERS, [NOTIFICATION_PROVIDER.WEBPUSH]: WEB_PUSH_SETTINGS });
    assert.deepEqual(buildConfig({ ...FCM_TEST_ENV, ...WEB_PUSH_TEST_ENV }).notification.push.providers, {
      ...NO_PUSH_PROVIDERS,
      [NOTIFICATION_PROVIDER.FCM]: FCM_SETTINGS,
      [NOTIFICATION_PROVIDER.WEBPUSH]: WEB_PUSH_SETTINGS,
    });
  });

  test('names no failover of the push channel: each device is registered with a provider of its own', () => {
    assert.equal(Object.hasOwn(buildConfig(FCM_TEST_ENV).notification.push, 'failover'), false);
  });

  test('lets a push wait for its device a day at most, a duration with a unit above zero', () => {
    const { ttl } = buildConfig().notification.push;

    assert.equal(ttl, PUSH_TTL);
    assert.ok(convertStringToMs(ttl) > 0);
  });

  test('is frozen with the push section, its providers and their keys, and a test replaces one value of it', () => {
    const overridden = createTestConfig({ notification: { push: { ...buildConfig().notification.push, ttl: '1s' } } });

    assert.ok(isDeepFrozen(buildConfig({ ...FCM_TEST_ENV, ...WEB_PUSH_TEST_ENV }).notification.push));
    assert.ok(isDeepFrozen(buildConfig().notification.push));
    assert.equal(overridden.notification.push.ttl, '1s');
  });
});

describe('readWebPushSettings', () => {
  test('has Web Push off without its private key', () => {
    assert.equal(readWebPushSettings(createTestEnv()), null);
  });

  test('turns Web Push on with its private key: the key and the public key it makes, the subject of its tokens, the push services of the browsers, tokens of 12 hours and a thousand of them kept, all frozen', () => {
    const settings = readWebPushOf();

    assert.deepEqual(settings, WEB_PUSH_SETTINGS);
    assert.ok(isDeepFrozen(settings));
    settings.allowedHosts.forEach((host) => assert.equal(isHostname(host), true, host));
  });

  test('signs its tokens in the name of the address of the app while it is https on a host that is no loopback, or else of the first admin email, or else of the address all the same', () => {
    const subjects = [
      [{ APP_HOST: 'example.com' }, 'https://example.com'],
      [{ APP_HOST: 'example.com:8443', APP_ADMIN_EMAILS: ADMIN_EMAIL }, 'https://example.com:8443'],
      [{ APP_PROTOCOL: 'http', APP_HOST: 'localhost:4173', APP_ADMIN_EMAILS: ' Anna@Example.COM , borys@example.com' }, ADMIN_MAILTO],
      [{ APP_PROTOCOL: 'http', APP_HOST: 'example.com', APP_ADMIN_EMAILS: ADMIN_EMAIL }, ADMIN_MAILTO],
      [{ APP_HOST: 'localhost:4173', APP_ADMIN_EMAILS: ADMIN_EMAIL }, ADMIN_MAILTO],
      [{ APP_HOST: '127.0.0.1', APP_ADMIN_EMAILS: ADMIN_EMAIL }, ADMIN_MAILTO],
      [{ APP_HOST: '127.0.0.1', APP_ADMIN_EMAILS: 'anna@приклад.укр' }, 'mailto:anna@xn--80aikifvh.xn--j1amh'],
      [{ APP_PROTOCOL: 'http', APP_HOST: 'localhost:4173' }, 'http://localhost:4173'],
      [{ APP_HOST: '127.0.0.1' }, 'https://127.0.0.1'],
    ];

    subjects.forEach(([env, subject]) => assert.equal(readWebPushOf(env).subject, subject, JSON.stringify(env)));
  });

  test('keeps a VAPID token for less than the day of RFC 8292 and more than the refresh margin of a token, as the start of the app checks', () => {
    assert.equal(assertWebPushSettings(readWebPushOf(), buildConfig()), true);
    assert.ok(convertStringToMs(WEB_PUSH_SETTINGS.tokenTtl) > convertStringToMs(buildConfig().notification.tokenRefreshMargin));
  });
});
