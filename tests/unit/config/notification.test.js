import { createConfig } from '#config/index.js';
import { LOCALE } from '#enums/locale.js';
import { createTestConfig, createTestEnv } from '#root/tests/helper/config.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import { convertStringToMs } from '#utils/date.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// Never sent anywhere: a config test only reads them.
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

function buildConfig(env) {
  return createConfig(createTestEnv(env));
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

  test('points to the home page, the sessions and the page of the email of the site by paths, which the address of the app makes whole', () => {
    const { notification, app } = buildConfig({ APP_HOST: 'example.com' });

    assert.deepEqual(notification.links, { home: '/', sessions: '/settings/sessions', email: '/settings/email' });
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
});
