import { readAppleNativeSettings } from '#core/auth/apple.js';
import { findProvider } from '#core/auth/oauth/provider.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { APPLE_SIGNING } from '#root/tests/helper/oauth.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const BUNDLE_ID = 'com.example.app';
const OTHER_BUNDLE_ID = 'com.example.other';

const KEY_ENV = Object.freeze({
  APP_OAUTH_APPLE_TEAM_ID: APPLE_SIGNING.teamId,
  APP_OAUTH_APPLE_KEY_ID: APPLE_SIGNING.keyId,
  APP_OAUTH_APPLE_PRIVATE_KEY: APPLE_SIGNING.privateKey,
});
const APPS_ENV = Object.freeze({ ...KEY_ENV, APP_OAUTH_APPLE_BUNDLE_IDS: `${BUNDLE_ID},${OTHER_BUNDLE_ID}` });

describe('readAppleNativeSettings', () => {
  test('is null while config.oauth.appleNative lists no app, as by default, with the key of Apple or without it', () => {
    assert.equal(readAppleNativeSettings(createTestConfig()), null);
    assert.equal(readAppleNativeSettings(createTestConfig({ env: KEY_ENV })), null);
  });

  test('gives the record of Apple and the bundle ids while the list holds an app and the record has its key, with no client id of the site', () => {
    const config = createTestConfig({ env: APPS_ENV });
    const settings = readAppleNativeSettings(config);

    assert.deepEqual(settings, { provider: findProvider(config.oauth, 'apple'), bundleIds: [BUNDLE_ID, OTHER_BUNDLE_ID] });
    assert.equal(settings.provider, findProvider(config.oauth, 'apple'));
    assert.equal(settings.provider.clientId, null);
  });

  test('is null for bundle ids beside a record without its key, or beside a providerId no record has', () => {
    const appleNative = { providerId: 'apple', bundleIds: [BUNDLE_ID] };
    const keyless = createTestConfig({ oauth: { appleNative } });
    const unknown = createTestConfig({ env: KEY_ENV, oauth: { appleNative: { ...appleNative, providerId: 'nobody' } } });

    assert.deepEqual([keyless, unknown].map((config) => readAppleNativeSettings(config)), [null, null]);
  });
});
