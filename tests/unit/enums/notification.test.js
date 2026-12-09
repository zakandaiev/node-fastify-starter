import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_PROVIDER } from '#enums/notification-provider.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { OUTBOX_STATUS } from '#enums/outbox-status.js';
import { TASK_TYPE } from '#enums/task-type.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const PRIMARY_LANGUAGE_REGEXP = /^[a-z]{2,3}$/;

const PROVIDER_COLUMN_LENGTH = 32;

function toTypeName(type) {
  return type.replaceAll('.', '_').toUpperCase();
}

describe('NOTIFICATION_TYPE', () => {
  test('names the notifications the app sends, those of the core among them, each name being its type in upper case with an underscore for the dot', () => {
    assert.partialDeepStrictEqual(NOTIFICATION_TYPE, {
      USER_WELCOME: 'user.welcome',
      USER_IDENTITY_LINKED: 'user.identity_linked',
      USER_VERIFY_EMAIL: 'user.verify_email',
      USER_EMAIL_CHANGED: 'user.email_changed',
      USER_EMAIL_UNDELIVERABLE: 'user.email_undeliverable',
      USER_VERIFY_PHONE: 'user.verify_phone',
      USER_TELEGRAM_LINKED: 'user.telegram_linked',
      USER_TELEGRAM_UNLINKED: 'user.telegram_unlinked',
      USER_TELEGRAM_UNDELIVERABLE: 'user.telegram_undeliverable',
      USER_API_KEY_CREATED: 'user.api_key_created',
    });
    assert.ok(Object.isFrozen(NOTIFICATION_TYPE));
    Object.entries(NOTIFICATION_TYPE).forEach(([name, type]) => assert.equal(name, toTypeName(type)));
  });
});

describe('NOTIFICATION_CHANNEL', () => {
  test('names the channels a notification goes by, the inbox of the site, email, SMS, Telegram and push, each name being its value in upper case', () => {
    assert.deepEqual(NOTIFICATION_CHANNEL, {
      WEB: 'web',
      EMAIL: 'email',
      SMS: 'sms',
      TELEGRAM: 'telegram',
      PUSH: 'push',
    });
    assert.ok(Object.isFrozen(NOTIFICATION_CHANNEL));
    Object.entries(NOTIFICATION_CHANNEL).forEach(([name, channel]) => assert.equal(name, channel.toUpperCase()));
  });
});

describe('NOTIFICATION_PROVIDER', () => {
  test('names the services a channel sends its messages through, those of the core among them: Twilio and Kyivstar for SMS, the Bot API of Telegram, and Firebase Cloud Messaging and Web Push for push, each name being its value in upper case', () => {
    assert.partialDeepStrictEqual(NOTIFICATION_PROVIDER, {
      TWILIO: 'twilio',
      KYIVSTAR: 'kyivstar',
      TELEGRAM: 'telegram',
      FCM: 'fcm',
      WEBPUSH: 'webpush',
    });
    assert.ok(Object.isFrozen(NOTIFICATION_PROVIDER));
    Object.entries(NOTIFICATION_PROVIDER).forEach(([name, provider]) => assert.equal(name, provider.toUpperCase()));
  });

  test('gives every provider a value that the address of its webhook takes as it is and notifications.provider holds: the column has no check, the enum is the set', () => {
    Object.values(NOTIFICATION_PROVIDER).forEach((provider) => {
      assert.equal(encodeURIComponent(provider), provider);
      assert.ok(provider.length <= PROVIDER_COLUMN_LENGTH, provider);
    });
  });
});

describe('OUTBOX_STATUS', () => {
  test('names the states of a row of the outbox, a notification ending sent and a task done, each name being its value in upper case', () => {
    assert.deepEqual(OUTBOX_STATUS, {
      PENDING: 'pending',
      PROCESSING: 'processing',
      SENT: 'sent',
      DONE: 'done',
      FAILED: 'failed',
      CANCELLED: 'cancelled',
    });
    assert.ok(Object.isFrozen(OUTBOX_STATUS));
    Object.entries(OUTBOX_STATUS).forEach(([name, status]) => assert.equal(name, status.toUpperCase()));
  });
});

describe('TASK_TYPE', () => {
  test('names the one-off tasks of the worker, those of the core among them: the copy of a picture and the revocation of a grant, each name being its type in upper case with an underscore for the dot', () => {
    assert.partialDeepStrictEqual(TASK_TYPE, {
      USER_PROVIDER_PICTURE: 'user.provider_picture',
      PROVIDER_TOKEN_REVOKE: 'provider.token_revoke',
    });
    assert.ok(Object.isFrozen(TASK_TYPE));
    Object.entries(TASK_TYPE).forEach(([name, type]) => assert.equal(name, toTypeName(type)));
  });
});

describe('LOCALE', () => {
  test('names the languages the templates of the notifications are written in, English and Ukrainian of the core among them, each name being its value in upper case', () => {
    assert.partialDeepStrictEqual(LOCALE, { EN: 'en', UK: 'uk' });
    assert.ok(Object.isFrozen(LOCALE));
    Object.entries(LOCALE).forEach(([name, locale]) => assert.equal(name, locale.toUpperCase()));
  });

  test('gives every language as the primary subtag of a BCP 47 tag, in the canonical form the engine reads it in', () => {
    Object.values(LOCALE).forEach((locale) => {
      assert.match(locale, PRIMARY_LANGUAGE_REGEXP);
      assert.deepEqual(Intl.getCanonicalLocales(locale), [locale]);
      assert.equal(new Intl.Locale(locale).language, locale);
    });
  });

  test('gives only languages the engine writes dates and numbers in', () => {
    Object.values(LOCALE).forEach((locale) => {
      assert.deepEqual(Intl.DateTimeFormat.supportedLocalesOf([locale]), [locale]);
      assert.deepEqual(Intl.NumberFormat.supportedLocalesOf([locale]), [locale]);
    });
  });
});
