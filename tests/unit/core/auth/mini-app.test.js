import {
  findSignInProvider,
  readMiniAppLimitKey,
  readMiniAppProfile,
  readMiniAppSettings,
} from '#core/auth/mini-app.js';
import { findProvider } from '#core/auth/oauth/provider.js';
import { ERROR_CATALOG } from '#enums/error-code.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { assertAppError, REFUSAL } from '#root/tests/helper/error.js';
import { signInitData, TELEGRAM_BOT_ENV } from '#root/tests/helper/telegram.js';
import { convertStringToSeconds, nowUtc, toUnixSeconds } from '#utils/date.js';
import { mapValues } from '#utils/object.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';

const BOT_TOKEN = TELEGRAM_BOT_ENV.APP_TELEGRAM_BOT_TOKEN;
const OTHER_BOT_TOKEN = '123456789:another-bot_token-of-the-test';

const TELEGRAM_CREDENTIALS_ENV = Object.freeze({
  APP_OAUTH_TELEGRAM_CLIENT_ID: '1234567890',
  APP_OAUTH_TELEGRAM_CLIENT_SECRET: 'telegram-secret',
});
const GOOGLE_CREDENTIALS_ENV = Object.freeze({
  APP_OAUTH_GOOGLE_CLIENT_ID: 'google-client.apps.example.com',
  APP_OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
});
const BOTH_ENV = Object.freeze({ ...TELEGRAM_CREDENTIALS_ENV, ...TELEGRAM_BOT_ENV });

const MINI_APP = Object.freeze({ providerId: 'telegram', maxAge: '30m', clockSkew: '2m' });

const ON_CONFIG = createTestConfig({ env: TELEGRAM_BOT_ENV });
const MAX_AGE_SECONDS = convertStringToSeconds(ON_CONFIG.oauth.miniApp.maxAge);

// An auth_date set against a bound of now stays this far from it: a slow run must not carry it over.
const MARGIN_SECONDS = 60;

const ADDRESS = '8.8.8.8';
const OTHER_ADDRESS = '8.8.4.4';
const IPV6_ADDRESS = '2a00:1450:4001:81a::200e';
const IPV6_NETWORK = '2a00:1450:4001:81a::';

const USER = Object.freeze({
  id: 777000111,
  first_name: 'Anna',
  last_name: 'Kovalenko',
  username: 'anna_k',
  language_code: 'uk',
  photo_url: 'https://t.me/i/userpic/320/anna.jpg',
});
const OTHER_USER = Object.freeze({ id: 777000222, first_name: 'Borys' });

const QUERY_ID = 'AAHdF6IQAAAAAN0XohDtest';
const THIRD_PARTY_SIGNATURE = 'third-party_signature-of_telegram';

// The person in a key of the limiter: base64url of an HMAC-SHA256, 32 bytes.
const PERSON_KEY_REGEXP = /^telegram:[\w-]{43}:8\.8\.8\.8$/;

function nowSeconds() {
  return toUnixSeconds(nowUtc());
}

function signStale() {
  return signInitData({ user: USER, auth_date: String(nowSeconds() - MAX_AGE_SECONDS - MARGIN_SECONDS) });
}

function withUser(initData, user) {
  const params = new URLSearchParams(initData);

  params.set('user', JSON.stringify(user));

  return params.toString();
}

function readKeyOf(body, ip = ADDRESS) {
  return readMiniAppLimitKey({ ip, server: { config: ON_CONFIG }, body });
}

// By node:crypto, apart from the code under test: the HMAC-SHA256 of the Telegram id keyed by the token of the bot.
function toPersonKey(userId, address = ADDRESS) {
  return `telegram:${createHmac('sha256', BOT_TOKEN).update(String(userId)).digest('base64url')}:${address}`;
}

describe('readMiniAppSettings', () => {
  test('gives the record config.oauth.miniApp names, the token of the bot of the Telegram channel, an hour of maxAge and a minute of clockSkew, while both are set', () => {
    const settings = readMiniAppSettings(ON_CONFIG);
    const telegram = findProvider(ON_CONFIG.oauth, 'telegram');

    assert.deepEqual(settings, {
      provider: telegram,
      botToken: BOT_TOKEN,
      maxAge: '1h',
      clockSkew: '1m',
    });
    assert.equal(settings.provider, telegram);
  });

  test('takes the durations config.oauth.miniApp gives', () => {
    const settings = readMiniAppSettings(createTestConfig({ env: TELEGRAM_BOT_ENV, oauth: { miniApp: MINI_APP } }));

    assert.deepEqual([settings.maxAge, settings.clockSkew], [MINI_APP.maxAge, MINI_APP.clockSkew]);
  });

  test('gives null, the Mini App off, while config.oauth.miniApp is null or missing, while the bot is not set, and while miniApp names a record config.oauth does not hold', () => {
    const configs = {
      'miniApp null': createTestConfig({ env: TELEGRAM_BOT_ENV, oauth: { miniApp: null } }),
      'no miniApp': createTestConfig({ env: TELEGRAM_BOT_ENV, oauth: { miniApp: undefined } }),
      'no bot': createTestConfig(),
      'no bot, the credentials of the record set': createTestConfig({ env: TELEGRAM_CREDENTIALS_ENV }),
      'an unknown record': createTestConfig({ env: TELEGRAM_BOT_ENV, oauth: { miniApp: { ...MINI_APP, providerId: 'unknown' } } }),
    };

    assert.deepEqual(mapValues(configs, (config) => readMiniAppSettings(config)), mapValues(configs, () => null));
  });
});

describe('findSignInProvider', () => {
  test('gives a record with both credentials, whether the Mini App is on or not', () => {
    const configs = {
      'the credentials alone': createTestConfig({ env: TELEGRAM_CREDENTIALS_ENV }),
      'the credentials and the Mini App': createTestConfig({ env: BOTH_ENV }),
      'the credentials and the bot, the Mini App off': createTestConfig({ env: BOTH_ENV, oauth: { miniApp: null } }),
    };
    const google = createTestConfig({ env: { ...GOOGLE_CREDENTIALS_ENV, ...TELEGRAM_BOT_ENV } });

    Object.entries(configs).forEach(([what, config]) => {
      const provider = findSignInProvider(config, 'telegram');

      assert.equal(provider, findProvider(config.oauth, 'telegram'), what);
      assert.equal(provider.clientId, TELEGRAM_CREDENTIALS_ENV.APP_OAUTH_TELEGRAM_CLIENT_ID, what);
    });
    assert.equal(findSignInProvider(google, 'google'), findProvider(google.oauth, 'google'));
  });

  test('gives the record of the Mini App, without credentials, while the Mini App is on', () => {
    const provider = findSignInProvider(ON_CONFIG, 'telegram');

    assert.equal(provider, findProvider(ON_CONFIG.oauth, 'telegram'));
    assert.deepEqual([provider.clientId, provider.clientSecret], [null, null]);
  });

  test('gives null, never undefined, for a record of neither, for another record while the Mini App is on, and for an id no record has', () => {
    const cases = [
      ['neither', createTestConfig(), 'telegram'],
      ['the bot set, the Mini App off', createTestConfig({ env: TELEGRAM_BOT_ENV, oauth: { miniApp: null } }), 'telegram'],
      ['another record while the Mini App is on', ON_CONFIG, 'google'],
      ['an unknown id while the Mini App is on', ON_CONFIG, 'unknown'],
      ['an unknown id beside a record with credentials', createTestConfig({ env: TELEGRAM_CREDENTIALS_ENV }), 'unknown'],
    ];

    cases.forEach(([what, config, providerId]) => assert.equal(findSignInProvider(config, providerId), null, what));
  });
});

describe('readMiniAppProfile', () => {
  test('gives the profile signInWithProvider() takes: the Telegram id for the subject, no email, the names and the picture of the user, and the user alone for the claims', () => {
    const initData = signInitData({ user: USER, query_id: QUERY_ID, signature: THIRD_PARTY_SIGNATURE });

    assert.deepEqual(readMiniAppProfile(readMiniAppSettings(ON_CONFIG), initData), {
      subject: '777000111',
      email: null,
      isEmailVerified: false,
      firstName: 'Anna',
      lastName: 'Kovalenko',
      pictureUrl: 'https://t.me/i/userpic/320/anna.jpg',
      claims: USER,
    });
  });

  test('refuses initData that fails a check with AUTHENTICATION_ERROR of the message of the catalog, whose cause names the check for the log', () => {
    const settings = readMiniAppSettings(ON_CONFIG);
    const refused = {
      form: '',
      signature: signInitData({ user: USER }, OTHER_BOT_TOKEN),
      'auth-date': signStale(),
      user: signInitData({ query_id: QUERY_ID }),
    };

    Object.entries(refused).forEach(([check, initData]) => {
      assert.throws(() => readMiniAppProfile(settings, initData), (error) => {
        assertAppError(error, REFUSAL.UNAUTHENTICATED);
        assert.deepEqual([error.message, error.cause], [ERROR_CATALOG.AUTHENTICATION_ERROR.message, { check }], check);

        return true;
      }, check);
    });
  });
});

describe('readMiniAppLimitKey', () => {
  test('keys verified initData as "telegram:<HMAC of the Telegram id by the token of the bot>:<address>", with the id nowhere in it', () => {
    const key = readKeyOf({ initData: signInitData({ user: USER }) });

    assert.match(key, PERSON_KEY_REGEXP);
    assert.equal(key, toPersonKey(USER.id));
    assert.equal(key.includes(String(USER.id)), false);
  });

  test('gives one user one key whatever else its initData holds, and two users two keys', () => {
    const keys = [
      signInitData({ user: USER }),
      signInitData({ user: { ...USER, first_name: 'Hanna' }, query_id: QUERY_ID, signature: THIRD_PARTY_SIGNATURE }),
      signInitData({ user: USER, auth_date: String(nowSeconds() - MARGIN_SECONDS) }),
    ].map((initData) => readKeyOf({ initData }));
    const otherKey = readKeyOf({ initData: signInitData({ user: OTHER_USER }) });

    assert.deepEqual(keys, keys.map(() => toPersonKey(USER.id)));
    assert.equal(otherKey, toPersonKey(OTHER_USER.id));
    assert.notEqual(otherKey, keys[0]);
  });

  test('keeps the address in the key as readAddressKey reads it: another address is another key, an IPv6 one keyed by its /64', () => {
    const body = { initData: signInitData({ user: USER }) };
    const addresses = {
      [ADDRESS]: ADDRESS,
      [OTHER_ADDRESS]: OTHER_ADDRESS,
      '::ffff:8.8.8.8': ADDRESS,
      [IPV6_ADDRESS]: IPV6_NETWORK,
      '2a00:1450:4001:81a::1': IPV6_NETWORK,
      garbage: 'unknown',
    };

    assert.deepEqual(
      mapValues(addresses, (address, ip) => readKeyOf(body, ip)),
      mapValues(addresses, (address) => toPersonKey(USER.id, address)),
    );
  });

  test('gives initData that does not pass the address key: of another bot, changed after signing, stale, without a user', () => {
    const refused = {
      'of another bot': signInitData({ user: USER }, OTHER_BOT_TOKEN),
      'changed after signing': withUser(signInitData({ user: USER }), OTHER_USER),
      stale: signStale(),
      'without a user': signInitData({ query_id: QUERY_ID }),
      empty: '',
    };

    assert.deepEqual(mapValues(refused, (initData) => readKeyOf({ initData })), mapValues(refused, () => 'ip:8.8.8.8'));
    assert.deepEqual(mapValues(refused, (initData) => readKeyOf({ initData }, IPV6_ADDRESS)), mapValues(refused, () => `ip:${IPV6_NETWORK}`));
  });

  test('gives the address key, and throws nothing, for a body without initData as a text: none, null, a text, a list, initData a number or an object', () => {
    const initData = signInitData({ user: USER });
    const bodies = {
      'no body': undefined,
      null: null,
      'a text': initData,
      'a list': [initData],
      'an empty object': {},
      'initData a number': { initData: 42 },
      'initData an object': { initData: { user: USER } },
      'initData null': { initData: null },
    };

    assert.deepEqual(mapValues(bodies, (body) => readKeyOf(body)), mapValues(bodies, () => 'ip:8.8.8.8'));
  });
});
