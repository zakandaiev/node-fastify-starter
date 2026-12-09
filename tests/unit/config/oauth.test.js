import { createConfig } from '#config/index.js';
import { createOauthConfig, toCredentialEnvNames } from '#config/oauth.js';
import {
  assertOauthConfig,
  findProvider,
  listEnabledProviders,
  listPictureUrls,
} from '#core/auth/oauth/provider.js';
import { CLIENT_AUTHENTICATION } from '#enums/client-authentication.js';
import { IMAGE_PROFILE } from '#enums/image-profile.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { APPLE_SERVICES_ID, APPLE_SIGNING, pickProviders } from '#root/tests/helper/oauth.js';
import { convertStringToMs, convertStringToSeconds } from '#utils/date.js';
import { freezeDeep, omit } from '#utils/object.js';
import { isSafeRedirectPath } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const MINUTE_SECONDS = 60;
const PICTURE_TIMEOUT_MS = 5000;

const GOOGLE_PICTURE = 'https://lh3.googleusercontent.com/a/ACg8ocJ4mVqTnXk2bW9pLr7sYd0fHe3uZa1cQo5iGj8tEw6xNy';
const TELEGRAM_PICTURE = 'https://t.me/i/userpic/320/anna_kovalenko.jpg';
const OPENID_SCOPE = 'openid';
const HTTPS_PROTOCOL = 'https:';
const ENDPOINT_KEYS = Object.freeze(['authorizationUrl', 'tokenUrl', 'revocationUrl']);
const SIGNING_KEYS = Object.freeze(['teamId', 'keyId', 'privateKey']);
const BUNDLE_IDS = Object.freeze(['com.example.app', 'com.example.app.widget']);
const APPLE_KEY_NAMES = 'APP_OAUTH_APPLE_TEAM_ID, APP_OAUTH_APPLE_KEY_ID and APP_OAUTH_APPLE_PRIVATE_KEY';

const GOOGLE = freezeDeep({
  id: 'google',
  name: 'Google',
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
  authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  scope: 'openid email profile',
  authorizationParams: { prompt: 'select_account' },
  clientAuthentication: 'client_secret_post',
  claims: {
    subject: 'sub',
    email: 'email',
    isEmailVerified: 'email_verified',
    firstName: ['given_name', 'name'],
    lastName: 'family_name',
    picture: 'picture',
  },
  pictureHosts: ['googleusercontent.com'],
  pictureSize: { pattern: '=s\\d+(?=(?:-[a-z0-9]+)*$)', replacement: '=s{size}' },
  clientId: null,
  clientSecret: null,
});

const TELEGRAM = freezeDeep({
  id: 'telegram',
  name: 'Telegram',
  issuers: ['https://oauth.telegram.org'],
  authorizationUrl: 'https://oauth.telegram.org/auth',
  tokenUrl: 'https://oauth.telegram.org/token',
  scope: 'openid profile',
  authorizationParams: {},
  clientAuthentication: 'client_secret_basic',
  claims: {
    subject: 'id',
    firstName: ['given_name', 'name'],
    lastName: 'family_name',
    picture: 'picture',
  },
  pictureHosts: ['t.me', 'telesco.pe'],
  clientId: null,
  clientSecret: null,
});

const APPLE = freezeDeep({
  id: 'apple',
  name: 'Apple',
  issuers: ['https://appleid.apple.com'],
  authorizationUrl: 'https://appleid.apple.com/auth/authorize',
  tokenUrl: 'https://appleid.apple.com/auth/token',
  scope: 'name email',
  isOpenidOmitted: true,
  authorizationParams: {},
  responseMode: 'form_post',
  isPkceSupported: false,
  clientAuthentication: 'client_secret_post',
  clientSecretJwt: { audience: 'https://appleid.apple.com', ttl: '1h' },
  claims: {
    subject: 'sub',
    email: 'email',
    isEmailVerified: 'email_verified',
  },
  formName: { field: 'user', firstName: 'name.firstName', lastName: 'name.lastName' },
  revocationUrl: 'https://appleid.apple.com/auth/revoke',
  clientId: null,
  clientSecret: null,
  teamId: null,
  keyId: null,
  privateKey: null,
});

const CORE_PROVIDERS = Object.freeze({ google: GOOGLE, telegram: TELEGRAM, apple: APPLE });
const CORE_IDS = Object.freeze(Object.keys(CORE_PROVIDERS));

const GOOGLE_ENV = Object.freeze({
  APP_OAUTH_GOOGLE_CLIENT_ID: 'config-google-client.apps.example.com',
  APP_OAUTH_GOOGLE_CLIENT_SECRET: 'config-google-secret',
});
const TELEGRAM_ENV = Object.freeze({
  APP_OAUTH_TELEGRAM_CLIENT_ID: '1234567890',
  APP_OAUTH_TELEGRAM_CLIENT_SECRET: 'config-telegram-secret',
});
const APPLE_ENV = Object.freeze({
  APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID,
  APP_OAUTH_APPLE_TEAM_ID: APPLE_SIGNING.teamId,
  APP_OAUTH_APPLE_KEY_ID: APPLE_SIGNING.keyId,
  APP_OAUTH_APPLE_PRIVATE_KEY: APPLE_SIGNING.privateKey,
});
const APPLE_SECRET = 'config-apple-secret';

function readProviders(env) {
  return createConfig(createTestEnv(env)).oauth.providers;
}

function readCoreProviders(env) {
  return pickProviders(readProviders(env), CORE_IDS);
}

function isInSection(path, section) {
  return path === section || path.startsWith(`${section}/`);
}

describe('config.oauth', () => {
  test('holds the records of the core, Google, Telegram and Apple in this order, each off without its credentials, and Apple reads beside them the team, the key id and the key that sign its client secret', () => {
    const { oauth } = createConfig(createTestEnv());

    [oauth.providers, createOauthConfig({}).providers].forEach((providers) => {
      const found = pickProviders(providers, CORE_IDS);

      CORE_IDS.forEach((id) => assert.deepEqual(found[id], CORE_PROVIDERS[id], id));
      assert.partialDeepStrictEqual(providers.map(({ id }) => id), CORE_IDS);
    });
    assert.deepEqual(listEnabledProviders(oauth), []);
  });

  test('takes the credentials of a provider from APP_OAUTH_<ID>_CLIENT_ID and APP_OAUTH_<ID>_CLIENT_SECRET', () => {
    assert.deepEqual(readCoreProviders({ ...GOOGLE_ENV, ...TELEGRAM_ENV }), {
      google: { ...GOOGLE, clientId: GOOGLE_ENV.APP_OAUTH_GOOGLE_CLIENT_ID, clientSecret: GOOGLE_ENV.APP_OAUTH_GOOGLE_CLIENT_SECRET },
      telegram: { ...TELEGRAM, clientId: TELEGRAM_ENV.APP_OAUTH_TELEGRAM_CLIENT_ID, clientSecret: TELEGRAM_ENV.APP_OAUTH_TELEGRAM_CLIENT_SECRET },
      apple: APPLE,
    });
  });

  test('takes the credentials of one provider without touching the others', () => {
    assert.deepEqual(readCoreProviders(TELEGRAM_ENV).google, GOOGLE);
    assert.deepEqual(readCoreProviders(GOOGLE_ENV).telegram, TELEGRAM);
    assert.deepEqual(readCoreProviders({ ...GOOGLE_ENV, ...TELEGRAM_ENV }).apple, APPLE);
    assert.deepEqual(pickProviders(readProviders(APPLE_ENV), [GOOGLE.id, TELEGRAM.id]), { google: GOOGLE, telegram: TELEGRAM });
  });

  test('takes one credential without the other as it is, and a blank one for none: the auth routes refuse half of a provider at start', () => {
    const secretOnly = { APP_OAUTH_GOOGLE_CLIENT_SECRET: GOOGLE_ENV.APP_OAUTH_GOOGLE_CLIENT_SECRET };

    assert.deepEqual(readCoreProviders(secretOnly).google, { ...GOOGLE, clientSecret: GOOGLE_ENV.APP_OAUTH_GOOGLE_CLIENT_SECRET });
    assert.deepEqual(readCoreProviders({ APP_OAUTH_GOOGLE_CLIENT_ID: '  ', APP_OAUTH_GOOGLE_CLIENT_SECRET: '' }).google, GOOGLE);
  });

  test('takes the client id of Apple from APP_OAUTH_APPLE_CLIENT_ID and the key that signs its client secret from APP_OAUTH_APPLE_TEAM_ID, APP_OAUTH_APPLE_KEY_ID and APP_OAUTH_APPLE_PRIVATE_KEY: with them the record is on and the start check takes it', () => {
    const { oauth } = createConfig(createTestEnv(APPLE_ENV));

    assert.deepEqual(findProvider(oauth, APPLE.id), { ...APPLE, clientId: APPLE_SERVICES_ID, ...APPLE_SIGNING });
    assert.deepEqual(listEnabledProviders(oauth).map(({ id }) => id), [APPLE.id]);
    assert.equal(assertOauthConfig(oauth), true);
  });

  test('reads the key that signs a client secret for the record of Apple alone: Google and Telegram take no APP_OAUTH_<ID>_TEAM_ID, _KEY_ID or _PRIVATE_KEY', () => {
    const credentials = { ...GOOGLE_ENV, ...TELEGRAM_ENV };
    const keys = Object.fromEntries([GOOGLE.id, TELEGRAM.id].flatMap((id) => {
      const names = toCredentialEnvNames(id);

      return SIGNING_KEYS.map((key) => [names[key], APPLE_SIGNING[key]]);
    }));
    const providers = readProviders({ ...credentials, ...keys });
    const { google, telegram, apple } = pickProviders(providers, CORE_IDS);

    assert.deepEqual(providers, readProviders(credentials));
    assert.deepEqual(apple, APPLE);
    [google, telegram].forEach((provider) => {
      SIGNING_KEYS.forEach((key) => assert.equal(Object.hasOwn(provider, key), false, `${provider.id} ${key}`));
    });
  });

  test('takes part of the key of Apple, its client id without the key and APP_OAUTH_APPLE_CLIENT_SECRET as they are, and a blank variable for none: the start check refuses each, a record that signs its client secret having no secret to read', () => {
    const blank = Object.fromEntries(Object.values(toCredentialEnvNames(APPLE.id)).map((name) => [name, '  ']));
    const refused = [
      [
        { APP_OAUTH_APPLE_TEAM_ID: APPLE_SIGNING.teamId },
        { teamId: APPLE_SIGNING.teamId },
        `config.oauth provider "apple" has part of the key that signs its client secret: set ${APPLE_KEY_NAMES} together, or none`,
      ],
      [
        { APP_OAUTH_APPLE_CLIENT_ID: APPLE_SERVICES_ID },
        { clientId: APPLE_SERVICES_ID },
        `config.oauth provider "apple" has APP_OAUTH_APPLE_CLIENT_ID without the key that signs its client secret: set ${APPLE_KEY_NAMES} too`,
      ],
      [
        { ...APPLE_ENV, APP_OAUTH_APPLE_CLIENT_SECRET: APPLE_SECRET },
        { clientId: APPLE_SERVICES_ID, clientSecret: APPLE_SECRET, ...APPLE_SIGNING },
        'config.oauth provider "apple" signs its client secret and reads no APP_OAUTH_APPLE_CLIENT_SECRET: remove it',
      ],
    ];

    assert.deepEqual(readCoreProviders(blank).apple, APPLE);
    refused.forEach(([env, credentials, message]) => {
      const { oauth } = createConfig(createTestEnv(env));

      assert.deepEqual(findProvider(oauth, APPLE.id), { ...APPLE, ...credentials });
      assert.throws(() => assertOauthConfig(oauth), { name: 'TypeError', message });
    });
  });

  test('names the variables of the credentials by the id in upper case, with an underscore for a hyphen: the client and its secret, and the team, the key id and the key that sign a client secret', () => {
    assert.deepEqual(toCredentialEnvNames('google'), {
      clientId: 'APP_OAUTH_GOOGLE_CLIENT_ID',
      clientSecret: 'APP_OAUTH_GOOGLE_CLIENT_SECRET',
      teamId: 'APP_OAUTH_GOOGLE_TEAM_ID',
      keyId: 'APP_OAUTH_GOOGLE_KEY_ID',
      privateKey: 'APP_OAUTH_GOOGLE_PRIVATE_KEY',
    });
    assert.deepEqual(toCredentialEnvNames('apple'), {
      clientId: 'APP_OAUTH_APPLE_CLIENT_ID',
      clientSecret: 'APP_OAUTH_APPLE_CLIENT_SECRET',
      teamId: 'APP_OAUTH_APPLE_TEAM_ID',
      keyId: 'APP_OAUTH_APPLE_KEY_ID',
      privateKey: 'APP_OAUTH_APPLE_PRIVATE_KEY',
    });
    assert.deepEqual(toCredentialEnvNames('corp-sso-2'), {
      clientId: 'APP_OAUTH_CORP_SSO_2_CLIENT_ID',
      clientSecret: 'APP_OAUTH_CORP_SSO_2_CLIENT_SECRET',
      teamId: 'APP_OAUTH_CORP_SSO_2_TEAM_ID',
      keyId: 'APP_OAUTH_CORP_SSO_2_KEY_ID',
      privateKey: 'APP_OAUTH_CORP_SSO_2_PRIVATE_KEY',
    });
  });

  test('is frozen to its leaves, the lists and the claims of every record and the bundle ids of the apps included', () => {
    const { oauth } = createConfig(createTestEnv({ ...GOOGLE_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_IDS[0] }));

    assert.ok(isDeepFrozen(oauth));
    assert.ok(isDeepFrozen(createOauthConfig({})));
    assert.throws(() => findProvider(oauth, GOOGLE.id).issuers.push('https://evil.example.com'), TypeError);
    assert.throws(() => { findProvider(oauth, TELEGRAM.id).claims.subject = 'sub'; }, TypeError);
    assert.throws(() => { findProvider(oauth, APPLE.id).formName.field = 'name'; }, TypeError);
    assert.throws(() => oauth.appleNative.bundleIds.push(BUNDLE_IDS[1]), TypeError);
  });

  test('gives a sign-in ten minutes at its provider and a call of the token endpoint a deadline', () => {
    const { oauth } = createConfig(createTestEnv());

    assert.equal(convertStringToSeconds(oauth.stateTtl), 10 * MINUTE_SECONDS);
    assert.ok(convertStringToMs(oauth.timeout) > 0, oauth.timeout);
  });

  test('gives the copy of a picture five seconds, the most a worker waits for it whatever addresses it tries', () => {
    const { oauth } = createConfig(createTestEnv());

    assert.equal(convertStringToMs(oauth.pictureTimeout), PICTURE_TIMEOUT_MS);
  });

  test('asks Google for its picture at the size of the avatar: "=s96-c" at the end of the address becomes "=s512-c", and an address without that option stays alone', () => {
    const { oauth, upload } = createConfig(createTestEnv());
    const size = upload.image.profiles[IMAGE_PROFILE.AVATAR].maxSize;
    const { google, telegram } = pickProviders(oauth.providers, CORE_IDS);
    const resized = [
      [`${GOOGLE_PICTURE}=s96-c`, `${GOOGLE_PICTURE}=s512-c`],
      [`${GOOGLE_PICTURE}=s96`, `${GOOGLE_PICTURE}=s512`],
      [`${GOOGLE_PICTURE}=s96-c-k-no`, `${GOOGLE_PICTURE}=s512-c-k-no`],
    ];
    const kept = [
      GOOGLE_PICTURE,
      `${GOOGLE_PICTURE}=w96-h96`,
      'https://lh3.googleusercontent.com/-XdUIqdMkCWA/AAAAAAAAAAI/AAAAAAAAAAA/4252rscbv5M/s96-c/photo.jpg',
    ];

    resized.forEach(([pictureUrl, sized]) => assert.deepEqual(listPictureUrls(google, { pictureUrl, size }), [sized, pictureUrl], pictureUrl));
    kept.forEach((pictureUrl) => assert.deepEqual(listPictureUrls(google, { pictureUrl, size }), [pictureUrl], pictureUrl));
    assert.deepEqual(listPictureUrls(telegram, { pictureUrl: TELEGRAM_PICTURE, size }), [TELEGRAM_PICTURE]);
  });

  test('ends a sign-in on paths of the site: a failure inside the pages of signing in, a success outside them', () => {
    const { oauth } = createConfig(createTestEnv());

    assert.deepEqual([oauth.successPath, oauth.failurePath, oauth.signInSection], ['/', '/auth/login', '/auth']);
    [oauth.successPath, oauth.failurePath, oauth.signInSection].forEach((path) => assert.ok(isSafeRedirectPath(path), path));
    assert.equal(isInSection(oauth.failurePath, oauth.signInSection), true);
    assert.equal(isInSection(oauth.successPath, oauth.signInSection), false);
  });

  test('asks every provider for an id_token over https, with a way of client authentication it knows: by openid in its scope, or without it for a record that says its provider omits it, as Apple does, and the start check takes every record', () => {
    readProviders().forEach((provider) => {
      assert.equal(provider.scope.split(' ').includes(OPENID_SCOPE), provider.isOpenidOmitted !== true, provider.id);
      ENDPOINT_KEYS
        .filter((key) => provider[key] !== undefined)
        .forEach((key) => assert.equal(new URL(provider[key]).protocol, HTTPS_PROTOCOL, `${provider.id} ${key}`));
      assert.ok(Object.values(CLIENT_AUTHENTICATION).includes(provider.clientAuthentication), provider.id);
    });
    assert.equal(assertOauthConfig(createOauthConfig({})), true);
  });

  test('keeps the sign-in of a native app off without a deep link in APP_NATIVE_REDIRECT_URIS, and on with the list of its links, each as it is written, and a minute for the exchange of a code', () => {
    const links = ['com.example.app:/oauth', 'https://link.example.com/native'];
    const { native } = createConfig(createTestEnv({ APP_NATIVE_REDIRECT_URIS: ` ${links.join(' , ')} ,` })).oauth;

    assert.deepEqual(createConfig(createTestEnv()).oauth.native, { redirectUris: [], codeTtl: '1m' });
    assert.deepEqual(createOauthConfig({}).native, { redirectUris: [], codeTtl: '1m' });
    assert.deepEqual(native, { redirectUris: links, codeTtl: '1m' });
    assert.equal(convertStringToSeconds(native.codeTtl), MINUTE_SECONDS);
    assert.ok(isDeepFrozen(native));
  });

  test('keeps a deep link APP_NATIVE_REDIRECT_URIS names twice once, so its start check takes what the env check took', () => {
    const links = ['com.example.app:/oauth', 'https://link.example.com/native'];
    const { oauth } = createConfig(createTestEnv({ APP_NATIVE_REDIRECT_URIS: [...links, links[0], links[1]].join(',') }));

    assert.deepEqual(oauth.native.redirectUris, links);
    assert.equal(assertOauthConfig(oauth), true);
  });

  test('keeps the sign-in of an Apple app off without a bundle id in APP_OAUTH_APPLE_BUNDLE_IDS, and on with the list of its bundle ids for the record of Apple, each trimmed and once, so the start check takes what env gave', () => {
    const off = { providerId: APPLE.id, bundleIds: [] };
    const env = { ...APPLE_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: ` ${BUNDLE_IDS.join(' , ')} , ${BUNDLE_IDS[0]},` };
    const { oauth } = createConfig(createTestEnv(env));

    assert.deepEqual(createConfig(createTestEnv()).oauth.appleNative, off);
    assert.deepEqual(createOauthConfig({}).appleNative, off);
    assert.deepEqual(oauth.appleNative, { providerId: APPLE.id, bundleIds: BUNDLE_IDS });
    assert.ok(isDeepFrozen(oauth.appleNative));
    assert.equal(assertOauthConfig(oauth), true);
  });

  test('takes the key of Apple without its client id: the apps of APP_OAUTH_APPLE_BUNDLE_IDS sign in while the sign-in on the web stays off', () => {
    const env = { ...omit(APPLE_ENV, ['APP_OAUTH_APPLE_CLIENT_ID']), APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_IDS.join(',') };
    const { oauth } = createConfig(createTestEnv(env));

    assert.deepEqual(findProvider(oauth, APPLE.id), { ...APPLE, ...APPLE_SIGNING });
    assert.deepEqual(oauth.appleNative.bundleIds, BUNDLE_IDS);
    assert.deepEqual(listEnabledProviders(oauth), []);
    assert.equal(assertOauthConfig(oauth), true);
  });

  test('has the start check refuse the bundle ids of APP_OAUTH_APPLE_BUNDLE_IDS without the key of Apple, a value that is no bundle id, and the client id of the site among them, with a TypeError', () => {
    const refused = [
      [
        { APP_OAUTH_APPLE_BUNDLE_IDS: BUNDLE_IDS[0] },
        `config.oauth.appleNative lists bundle ids without the key that signs the client secret of an app: set ${APPLE_KEY_NAMES}`,
      ],
      [
        { ...APPLE_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: `${BUNDLE_IDS[0]},app` },
        'config.oauth.appleNative requires bundleIds to be a list of distinct bundle ids, such as com.example.app: letters, digits and "-" in parts parted by dots',
      ],
      [
        { ...APPLE_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: `${BUNDLE_IDS[0]},${APPLE_SERVICES_ID}` },
        'config.oauth.appleNative lists the client id of the site, APP_OAUTH_APPLE_CLIENT_ID, among the bundle ids of the apps: it takes the bundle id of an app alone',
      ],
    ];

    refused.forEach(([env, message]) => {
      const { oauth } = createConfig(createTestEnv(env));

      assert.throws(() => assertOauthConfig(oauth), { name: 'TypeError', message }, env.APP_OAUTH_APPLE_BUNDLE_IDS);
    });
  });

  test('takes the providers of a test as it is given them: another provider is one more record', () => {
    const record = {
      ...GOOGLE,
      id: 'mock',
      name: 'Mock',
      issuers: ['http://127.0.0.1:9999'],
      clientId: 'mock-client',
      clientSecret: 'mock-secret',
    };
    const config = createTestConfig({ oauth: { providers: [record] } });

    assert.deepEqual(config.oauth.providers, [record]);
    assert.equal(config.oauth.stateTtl, createTestConfig().oauth.stateTtl);
    assert.ok(isDeepFrozen(config.oauth));
  });
});
