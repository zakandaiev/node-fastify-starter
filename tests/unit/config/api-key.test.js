import { createConfig } from '#config/index.js';
import { assertApiKeyConfig } from '#core/auth/api-key.js';
import { createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const DEFAULTS = createConfig(createTestEnv()).apiKey;

const PREFIX_MESSAGE = 'config.apiKey requires prefix to be a lower-case letter, 1 to 15 lower-case letters and digits, and "_", such as "nfs_": a secret scanner finds a key by it';
const COUNT_MESSAGE = 'config.apiKey requires maxPerUser, memoryMaxEntries to be positive integers';
const DURATION_MESSAGE = 'config.apiKey requires touchInterval, memoryTtl to be above zero';

describe('config.apiKey', () => {
  test('opens a key with "nfs_", lets a user hold ten, writes the time of the last use once an hour and keeps ten thousand checked keys in memory for an hour', () => {
    assert.deepEqual(DEFAULTS, {
      prefix: 'nfs_',
      maxPerUser: 10,
      touchInterval: '1h',
      memoryTtl: '1h',
      memoryMaxEntries: 10_000,
    });
    assert.ok(isDeepFrozen(DEFAULTS));
    assert.equal(assertApiKeyConfig(DEFAULTS), true);
  });

  test('keeps a checked key in memory longer than a request is let in by the memory alone: the limiter counts by what the memory holds', () => {
    const { auth } = createConfig(createTestEnv());

    assert.ok(convertStringToMs(DEFAULTS.memoryTtl) > convertStringToMs(auth.registryMemoryTtl));
  });
});

describe('assertApiKeyConfig', () => {
  test('takes a prefix of 3 to 17 characters: a lower-case letter, lower-case letters and digits, and "_"', () => {
    ['ab_', 'nfs_', 'acme2_', `a${'b'.repeat(15)}_`].forEach((prefix) => {
      assert.equal(assertApiKeyConfig({ ...DEFAULTS, prefix }), true, prefix);
    });
  });

  test('refuses a prefix without its "_", too short or too long, in capitals, opening with a digit or with a character a key may not carry, and one that is no text', () => {
    ['nfs', 'a_', `a${'b'.repeat(16)}_`, 'NFS_', '1nfs_', 'nfs-_', 'n_s_', '', null, 42].forEach((prefix) => {
      assert.throws(() => assertApiKeyConfig({ ...DEFAULTS, prefix }), { name: 'TypeError', message: PREFIX_MESSAGE }, inspect(prefix));
    });
  });

  test('refuses a cap of keys and a ceiling of the memory that are no positive integers', () => {
    [0, -1, 1.5, '10', null].forEach((value) => {
      assert.throws(() => assertApiKeyConfig({ ...DEFAULTS, maxPerUser: value }), { name: 'TypeError', message: COUNT_MESSAGE }, inspect(value));
      assert.throws(() => assertApiKeyConfig({ ...DEFAULTS, memoryMaxEntries: value }), { name: 'TypeError', message: COUNT_MESSAGE }, inspect(value));
    });
  });

  test('refuses an interval of the touch and a life in memory of zero, and a duration it cannot read', () => {
    ['0s', '0m'].forEach((value) => {
      assert.throws(() => assertApiKeyConfig({ ...DEFAULTS, touchInterval: value }), { name: 'TypeError', message: DURATION_MESSAGE }, value);
      assert.throws(() => assertApiKeyConfig({ ...DEFAULTS, memoryTtl: value }), { name: 'TypeError', message: DURATION_MESSAGE }, value);
    });
    assert.throws(() => assertApiKeyConfig({ ...DEFAULTS, touchInterval: 'hourly' }), TypeError);
  });

  test('refuses what is no section of the config', () => {
    [undefined, null, 'nfs_'].forEach((section) => {
      assert.throws(() => assertApiKeyConfig(section), { name: 'TypeError', message: 'assertApiKeyConfig(apiKeyConfig) requires the apiKey section of the config' });
    });
  });
});
