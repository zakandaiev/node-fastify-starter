import { MODE } from '#config/env.js';
import { createConfig } from '#config/index.js';
import { createRateLimitConfig } from '#config/rate-limit.js';
import { createVerificationConfig, VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { assertVerificationConfig } from '#core/verification/index.js';
import { CONTACT_TYPE } from '#enums/contact-type.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { omit } from '#utils/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const VERIFICATION = Object.freeze({
  ttl: '10m',
  cooldown: '1m',
  maxAttempts: 3,
  dailyLimit: 10,
  addressDailyLimit: 20,
  typeDailyLimits: Object.freeze({ [CONTACT_TYPE.PHONE]: 1000 }),
  dailyWindow: '1d',
});

const CODE_LENGTH = 6;
const DIGIT_COUNT = 10;
const GUESS_CHANCE_MAX = 1e-4;

const DURATION_KEYS = Object.freeze(['ttl', 'cooldown', 'dailyWindow']);
const COUNT_KEYS = Object.freeze(['maxAttempts', 'dailyLimit', 'addressDailyLimit']);
const NOT_DURATIONS = Object.freeze(['0s', '-1m', '10 minutes', '100ms', '', 600, null, undefined]);
const NOT_COUNTS = Object.freeze([0, -1, 1.5, '3', Number.NaN, Infinity, 2 ** 53, null, undefined]);

const NOT_TYPE_LIMITS = Object.freeze([null, undefined, [], 'phone', 1000, [[CONTACT_TYPE.PHONE, 1000]], new Map([[CONTACT_TYPE.PHONE, 1000]])]);
const NOT_CONTACT_TYPES = Object.freeze(['PHONE', 'sms', 'telegram', '']);

const SECTIONS_MESSAGE = 'assertVerificationConfig(config) requires the result of createConfig()';
const SETTINGS_MESSAGE = 'config.verification requires ttl, cooldown, dailyWindow to be durations above zero and maxAttempts, dailyLimit, addressDailyLimit positive integers';
const TYPE_LIMITS_MESSAGE = 'config.verification requires typeDailyLimits to map values of CONTACT_TYPE to positive integers';
const TTL_MESSAGE = 'config.verification requires ttl not to be longer than dailyWindow: the rows the caps count must hold the live code';
const CHECK_LIMIT_MESSAGE = 'config.rateLimit.routes.contactCheck requires max to be a whole number not below config.verification.maxAttempts: the limiter would refuse a code the database still takes';
const COOLDOWN_MESSAGE = 'config.verification requires cooldown to be longer than config.worker.clockSkew: the check takes the skew off the cooldown, which would then hold nothing';

const { routes: ROUTE_LIMITS } = createRateLimitConfig();

function buildConfig(env) {
  return createConfig(createTestEnv(env));
}

function configWith({ verification = {}, contactCheck = {} } = {}) {
  return createTestConfig({
    verification,
    rateLimit: { routes: { ...ROUTE_LIMITS, contactCheck: { ...ROUTE_LIMITS.contactCheck, ...contactCheck } } },
  });
}

function assertRefused(changes, message) {
  assert.throws(() => assertVerificationConfig(configWith(changes)), { name: 'TypeError', message }, inspect(changes));
}

describe('config.verification', () => {
  test('takes nothing from env: it is the same in every mode', () => {
    Object.values(MODE).forEach((mode) => assert.deepEqual(buildConfig({ APP_MODE: mode }).verification, createVerificationConfig(), mode));
  });

  test('lets a code be typed for 10 minutes and a new one go a minute after it, uses a code up with three wrong ones, and sends a user ten codes a day, a mailbox twenty from all the other users and all the users together a thousand codes of a phone', () => {
    assert.deepEqual(createVerificationConfig(), VERIFICATION);
  });

  test('lets the other users together send a mailbox more codes a day than one user may be sent: no single account uses an address up before its owner asks for a code', () => {
    const { dailyLimit, addressDailyLimit } = createVerificationConfig();

    assert.ok(addressDailyLimit > dailyLimit);
  });

  test('caps the codes of a phone all the users together are sent a day, and of no other type: an SMS is paid for', () => {
    assert.deepEqual(Object.keys(createVerificationConfig().typeDailyLimits), [CONTACT_TYPE.PHONE]);
  });

  test('lets all the users together be sent more codes of a type a day than one user or one address may be: one account never meets the cap of a type alone', () => {
    const { dailyLimit, addressDailyLimit, typeDailyLimits } = createVerificationConfig();

    Object.entries(typeDailyLimits).forEach(([type, limit]) => assert.ok(limit > Math.max(dailyLimit, addressDailyLimit), type));
  });

  test('is frozen, and a test replaces one value of it', () => {
    const { verification } = createTestConfig({ verification: { ttl: '1m' } });

    assert.ok(isDeepFrozen(createVerificationConfig()));
    assert.deepEqual(verification, { ...VERIFICATION, ttl: '1m' });
    assert.ok(isDeepFrozen(verification));
  });

  test('passes the check the entrypoints make of the config of the app, in every mode', () => {
    Object.values(MODE).forEach((mode) => assert.equal(assertVerificationConfig(buildConfig({ APP_MODE: mode })), true, mode));
  });
});

describe('VERIFICATION_CODE_LENGTH', () => {
  test('makes a code six digits', () => {
    assert.equal(VERIFICATION_CODE_LENGTH, CODE_LENGTH);
  });

  test('lets a day of guesses, every attempt of every code of the daily cap, find a code less than once in ten thousand', () => {
    const { dailyLimit, maxAttempts } = createVerificationConfig();

    assert.ok((dailyLimit * maxAttempts) / DIGIT_COUNT ** VERIFICATION_CODE_LENGTH < GUESS_CHANCE_MAX);
  });
});

describe('assertVerificationConfig', () => {
  test('takes the config of the app', () => {
    assert.equal(assertVerificationConfig(createTestConfig()), true);
  });

  test('requires the result of createConfig(): config.verification, and the preset of the check of a code in config.rateLimit', () => {
    const config = createTestConfig();
    const { rateLimit } = config;
    const wrong = {
      'no config': undefined,
      null: null,
      'an empty one': {},
      'a text': 'config',
      'no verification': omit(config, ['verification']),
      'verification as a list': { ...config, verification: Object.values(VERIFICATION) },
      'verification as a text': { ...config, verification: 'strict' },
      'no rateLimit': omit(config, ['rateLimit']),
      'no preset of the check': { ...config, rateLimit: { ...rateLimit, routes: omit(rateLimit.routes, ['contactCheck']) } },
      'a preset of the check that is no object': { ...config, rateLimit: { ...rateLimit, routes: { ...rateLimit.routes, contactCheck: [5, '1m'] } } },
      'no worker': omit(config, ['worker']),
      'a clockSkew nobody can read': { ...config, worker: { ...config.worker, clockSkew: '5 seconds' } },
    };

    Object.entries(wrong).forEach(([name, value]) => {
      assert.throws(() => assertVerificationConfig(value), { name: 'TypeError', message: SECTIONS_MESSAGE }, name);
    });
  });

  test('refuses a ttl, a cooldown or a dailyWindow that is no duration above zero', () => {
    DURATION_KEYS.forEach((key) => NOT_DURATIONS.forEach((value) => assertRefused({ verification: { [key]: value } }, SETTINGS_MESSAGE)));
  });

  test('refuses a maxAttempts, a dailyLimit or an addressDailyLimit that is no positive integer', () => {
    COUNT_KEYS.forEach((key) => NOT_COUNTS.forEach((value) => assertRefused({ verification: { [key]: value } }, SETTINGS_MESSAGE)));
  });

  test('refuses a typeDailyLimits that is no plain object, one that names a type CONTACT_TYPE does not, and one that gives a type a cap that is no positive integer', () => {
    NOT_TYPE_LIMITS.forEach((typeDailyLimits) => assertRefused({ verification: { typeDailyLimits } }, TYPE_LIMITS_MESSAGE));
    NOT_CONTACT_TYPES.forEach((type) => assertRefused({ verification: { typeDailyLimits: { [CONTACT_TYPE.PHONE]: 1000, [type]: 1000 } } }, TYPE_LIMITS_MESSAGE));
    NOT_COUNTS.forEach((limit) => assertRefused({ verification: { typeDailyLimits: { [CONTACT_TYPE.PHONE]: limit } } }, TYPE_LIMITS_MESSAGE));
  });

  test('takes a typeDailyLimits that caps no type, and one that caps every type', () => {
    const everyType = Object.fromEntries(Object.values(CONTACT_TYPE).map((type) => [type, 1]));

    [{}, everyType].forEach((typeDailyLimits) => {
      assert.equal(assertVerificationConfig(configWith({ verification: { typeDailyLimits } })), true, inspect(typeDailyLimits));
    });
  });

  test('refuses a ttl longer than dailyWindow: the rows the daily caps count must hold the live code', () => {
    [{ ttl: '1.001d' }, { ttl: '2h', dailyWindow: '1h' }, { ttl: '10m', dailyWindow: '9.99m' }].forEach((verification) => {
      assertRefused({ verification }, TTL_MESSAGE);
    });
    [{ ttl: '1d' }, { ttl: '24h' }, { ttl: '1h', dailyWindow: '1h' }].forEach((verification) => {
      assert.equal(assertVerificationConfig(configWith({ verification })), true, inspect(verification));
    });
  });

  test('refuses a max of the check of a code below maxAttempts, and one it cannot compare, such as a function: the limiter would refuse a code the database still takes', () => {
    assertRefused({ verification: { maxAttempts: 6 } }, CHECK_LIMIT_MESSAGE);
    assertRefused({ contactCheck: { max: 2 } }, CHECK_LIMIT_MESSAGE);
    assertRefused({ contactCheck: { max: () => 5 } }, CHECK_LIMIT_MESSAGE);
    assert.equal(assertVerificationConfig(configWith({ verification: { maxAttempts: 5 } })), true);
    assert.equal(assertVerificationConfig(configWith({ contactCheck: { max: 3 } })), true);
  });

  test('refuses a cooldown not longer than config.worker.clockSkew: the check takes the skew off the cooldown, and nothing would be left of it', () => {
    [{ cooldown: '5s' }, { cooldown: '4s' }].forEach((verification) => assertRefused({ verification }, COOLDOWN_MESSAGE));
    assert.throws(() => assertVerificationConfig(createTestConfig({ worker: { clockSkew: '1m' } })), { name: 'TypeError', message: COOLDOWN_MESSAGE });
    assert.equal(assertVerificationConfig(configWith({ verification: { cooldown: '6s' } })), true);
  });
});
