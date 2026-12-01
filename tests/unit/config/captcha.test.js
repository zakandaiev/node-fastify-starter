import { createConfig } from '#config/index.js';
import { assertCaptchaConfig } from '#core/captcha/index.js';
import { CAPTCHA_TEST_ENV } from '#root/tests/helper/captcha.js';
import { createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

function buildConfig(env) {
  return createConfig(createTestEnv(env));
}

describe('config.captcha', () => {
  test('checks with the secret of APP_RECAPTCHA_SECRET at siteverify of Google, and lets a score under 0.5 through with an alert', () => {
    const { captcha } = buildConfig(CAPTCHA_TEST_ENV);

    assert.deepEqual(captcha, {
      secret: CAPTCHA_TEST_ENV.APP_RECAPTCHA_SECRET,
      verifyUrl: 'https://www.google.com/recaptcha/api/siteverify',
      lowScore: 0.5,
    });
    assert.ok(isDeepFrozen(captcha));
    assert.equal(assertCaptchaConfig(captcha), true);
  });

  test('has no secret without APP_RECAPTCHA_SECRET or with a blank one, and is still a section the plugin takes', () => {
    [{}, { APP_RECAPTCHA_SECRET: '' }, { APP_RECAPTCHA_SECRET: ' ' }].forEach((env) => {
      const { captcha } = buildConfig(env);

      assert.equal(captcha.secret, null);
      assert.equal(assertCaptchaConfig(captcha), true);
    });
  });
});
