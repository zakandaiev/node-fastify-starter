import { VERIFICATION_CODE_LENGTH } from '#config/verification.js';
import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { PUSH_MESSAGE_MAX_BYTES, renderNotification } from '#core/notification/render.js';
import { SMS_MAX_LENGTH } from '#core/notification/sms.js';
import { findNotificationTemplate, NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { TELEGRAM_MAX_LENGTH } from '#core/telegram/bot-api.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { hasCode, UNKNOWN_REGIONAL_LOCALE } from '#root/tests/helper/notification.js';
import { freezeDeep, omit } from '#utils/object.js';
import { isFunction, isNonEmptyString, isObject } from '#utils/type.js';
import { isSafeRedirectPath } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CONFIG = createTestConfig();
const HOST = 'app.test';
const SITE_URL = `https://${HOST}`;
const HOME_PATH = '/';
const SESSIONS_PATH = '/settings/sessions';
const EMAIL_PATH = '/settings/email';
const TELEGRAM_PATH = '/settings/notifications';
const API_KEYS_PATH = '/settings/api-keys';

const TYPES = Object.freeze(Object.values(NOTIFICATION_TYPE));
const CHANNELS = Object.freeze(Object.values(NOTIFICATION_CHANNEL));
const LOCALES = Object.freeze(Object.values(LOCALE));
const KYIV = 'Europe/Kyiv';

const SECURITY_CHANNELS = Object.freeze([NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL, NOTIFICATION_CHANNEL.TELEGRAM, NOTIFICATION_CHANNEL.PUSH]);
const CORE_TYPE_CHANNELS = freezeDeep({
  [NOTIFICATION_TYPE.USER_WELCOME]: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
  [NOTIFICATION_TYPE.USER_IDENTITY_LINKED]: SECURITY_CHANNELS,
  [NOTIFICATION_TYPE.USER_VERIFY_EMAIL]: [NOTIFICATION_CHANNEL.EMAIL],
  [NOTIFICATION_TYPE.USER_EMAIL_CHANGED]: SECURITY_CHANNELS,
  [NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE]: [NOTIFICATION_CHANNEL.WEB],
  [NOTIFICATION_TYPE.USER_VERIFY_PHONE]: [NOTIFICATION_CHANNEL.SMS],
  [NOTIFICATION_TYPE.USER_TELEGRAM_LINKED]: SECURITY_CHANNELS,
  [NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED]: SECURITY_CHANNELS,
  [NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE]: [NOTIFICATION_CHANNEL.WEB],
  [NOTIFICATION_TYPE.USER_API_KEY_CREATED]: SECURITY_CHANNELS,
});
const CORE_TYPES = Object.freeze(Object.keys(CORE_TYPE_CHANNELS));

const CODE_TYPES = Object.freeze(TYPES.filter((type) => hasCode(NOTIFICATION_TEMPLATES[type]?.example)));
const CORE_CODE_TYPES = Object.freeze([NOTIFICATION_TYPE.USER_VERIFY_EMAIL, NOTIFICATION_TYPE.USER_VERIFY_PHONE]);
const ADDRESSABLE_TYPES = Object.freeze([
  NOTIFICATION_TYPE.USER_VERIFY_EMAIL,
  NOTIFICATION_TYPE.USER_EMAIL_CHANGED,
  NOTIFICATION_TYPE.USER_VERIFY_PHONE,
  NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
]);

const LINKED_AT = '2026-11-28T10:15:00.000Z';
const UNSAFE_PROVIDER = '<b>Acme & "Co"</b>';
const ESCAPED_PROVIDER = '&lt;b&gt;Acme &amp; &quot;Co&quot;&lt;/b&gt;';

const CODE = '048213';

const LEAKED_VALUES = Object.freeze(['undefined', 'null', 'NaN', '[object Object]', 'Invalid Date']);

const MISSHAPEN = freezeDeep({
  firstName: 42,
  providerName: {},
  ip: [],
  linkedAt: true,
  unlinkedAt: 42,
  email: 42,
  changedAt: {},
  ttlMinutes: 'ten',
  secret: { code: 48213 },
  name: 42,
  scopes: 'users:read',
});
const MISSHAPEN_WITH_CODE = freezeDeep({ ...MISSHAPEN, secret: { code: CODE } });

const SIGNATURE_DELIMITER = '\n-- \n';
const PARAGRAPH_SEPARATOR = '\n\n';
const LINK_REGEXP = /<a [^>]*href="([^"]+)"/g;

const OFF_SITE_MESSAGE = /: the web message of 'user\.welcome' requires a "url" that is a path of the site or null$/;
const OFF_SITE_PUSH_MESSAGE = /: the push message of 'user\.identity_linked' requires a "url" that is a path of the site or null$/;
const TOO_LONG_PUSH_MESSAGE = new RegExp(`: the push message of 'user\\.identity_linked' requires a JSON of at most ${PUSH_MESSAGE_MAX_BYTES} bytes in UTF-8$`);

function run(fn, config = CONFIG) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

function render(options) {
  return run(() => renderNotification({ timeZone: KYIV, ...options }));
}

function renderEmail(type, payload, locale = LOCALE.EN, timeZone = KYIV) {
  return render({
    type,
    channel: NOTIFICATION_CHANNEL.EMAIL,
    payload,
    locale,
    timeZone,
  });
}

function renderWeb(type, payload, locale = LOCALE.EN) {
  return render({
    type,
    channel: NOTIFICATION_CHANNEL.WEB,
    payload,
    locale,
  });
}

function renderSms(type, payload, locale = LOCALE.EN, config = CONFIG) {
  return run(() => renderNotification({
    type,
    channel: NOTIFICATION_CHANNEL.SMS,
    payload,
    locale,
  }), config);
}

function renderTelegram(type, payload, locale = LOCALE.EN) {
  return render({
    type,
    channel: NOTIFICATION_CHANNEL.TELEGRAM,
    payload,
    locale,
  });
}

function renderPush(type, payload, locale = LOCALE.EN) {
  return render({
    type,
    channel: NOTIFICATION_CHANNEL.PUSH,
    payload,
    locale,
  });
}

function readJsonBytes(message) {
  return Buffer.byteLength(JSON.stringify(message));
}

function readChannels(type) {
  return CORE_TYPE_CHANNELS[type] ?? CHANNELS.filter((channel) => isFunction(NOTIFICATION_TEMPLATES[type]?.[channel]));
}

function listRendered(type, payload) {
  return CODE_TYPES.includes(type) && !hasCode(payload)
    ? []
    : readChannels(type);
}

function readHeadline(message) {
  return message.title ?? message.subject ?? message.text;
}

function readContent(message) {
  return message.body ?? message.text;
}

function assertNoLeak(text, label) {
  LEAKED_VALUES.forEach((value) => assert.equal(text.includes(value), false, `${label} holds "${value}"`));
}

function assertWebMessage(message, { label }) {
  assert.equal(isObject(message), true, label);
  assert.equal(isNonEmptyString(message.title) && isNonEmptyString(message.body), true, label);
  assert.equal(message.url === null || isSafeRedirectPath(message.url), true, label);
  assertNoLeak(`${message.title} ${message.body}`, label);
}

function assertEmailMessage(message, { locale, label }) {
  assert.equal(isObject(message), true, label);
  assert.equal([message.subject, message.text, message.html].every(isNonEmptyString), true, label);
  assert.match(message.html, new RegExp(`^<!DOCTYPE html>\n<html lang="${locale}">`), label);
  assert.equal(message.text.startsWith(message.subject), true, label);
  assert.equal(message.text.includes(SIGNATURE_DELIMITER), true, label);
  Array.from(message.html.matchAll(LINK_REGEXP), ([, href]) => href).forEach((href) => {
    assert.equal(href.startsWith(`${SITE_URL}/`), true, label);
    assert.equal(message.text.includes(href.replaceAll('&amp;', '&')), true, label);
  });
  assertNoLeak(`${message.subject} ${message.text} ${message.html}`, label);
}

function assertSmsMessage(message, { label }) {
  assert.equal(isObject(message), true, label);
  assert.deepEqual(Object.keys(message), ['text'], label);
  assert.equal(isNonEmptyString(message.text), true, label);
  assert.ok(message.text.length <= SMS_MAX_LENGTH, `${label}: ${message.text.length} characters`);
  assertNoLeak(message.text, label);
}

function assertTelegramMessage(message, { label }) {
  assert.equal(isObject(message), true, label);
  assert.deepEqual(Object.keys(message), ['text'], label);
  assert.equal(isNonEmptyString(message.text), true, label);
  assert.ok(message.text.length <= TELEGRAM_MAX_LENGTH, `${label}: ${message.text.length} characters`);
  assertNoLeak(message.text, label);
}

function assertPushMessage(message, { label }) {
  assertWebMessage(message, { label });
  assert.deepEqual(Object.keys(message), ['title', 'body', 'url'], label);
  assert.ok(readJsonBytes(message) <= PUSH_MESSAGE_MAX_BYTES, `${label}: ${readJsonBytes(message)} bytes`);
}

const MESSAGE_CHECKS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: assertWebMessage,
  [NOTIFICATION_CHANNEL.EMAIL]: assertEmailMessage,
  [NOTIFICATION_CHANNEL.SMS]: assertSmsMessage,
  [NOTIFICATION_CHANNEL.TELEGRAM]: assertTelegramMessage,
  [NOTIFICATION_CHANNEL.PUSH]: assertPushMessage,
});

function renderEach(type, payload, locale) {
  return {
    [NOTIFICATION_CHANNEL.WEB]: renderWeb(type, payload, locale),
    [NOTIFICATION_CHANNEL.EMAIL]: renderEmail(type, payload, locale),
    [NOTIFICATION_CHANNEL.SMS]: renderSms(type, payload, locale),
    [NOTIFICATION_CHANNEL.TELEGRAM]: renderTelegram(type, payload, locale),
    [NOTIFICATION_CHANNEL.PUSH]: renderPush(type, payload, locale),
  };
}

function assertRendered(type, payload, { channels, locale = LOCALE.EN, label }) {
  const messages = renderEach(type, payload, locale);

  assert.deepEqual(CHANNELS.filter((channel) => messages[channel] !== null), CHANNELS.filter((channel) => channels.includes(channel)), label);
  channels.forEach((channel) => MESSAGE_CHECKS[channel](messages[channel], { locale, label: `${label} ${channel}` }));
}

function listParagraphs(text) {
  return text.split(PARAGRAPH_SEPARATOR);
}

describe('NOTIFICATION_TEMPLATES', () => {
  test('has a template for every NOTIFICATION_TYPE, and nothing else, the types of the core among them', () => {
    assert.deepEqual(Object.keys(NOTIFICATION_TEMPLATES).sort(), [...TYPES].sort());
    assert.deepEqual(CORE_TYPES.filter((type) => !TYPES.includes(type)), []);
  });

  test('gives each template an example payload and a function for each channel it is written for, and none for another: user.verify_email is an email alone, user.email_undeliverable and user.telegram_undeliverable notices of the inbox alone, user.verify_phone an SMS alone', () => {
    Object.entries(NOTIFICATION_TEMPLATES).forEach(([type, template]) => {
      assert.equal(isObject(template.example), true, type);
      assert.deepEqual(CHANNELS.filter((channel) => isFunction(template[channel])), readChannels(type), type);
    });
  });

  test('gives the templates of the core whose message is a code, user.verify_email and user.verify_phone, an example that carries one', () => {
    assert.deepEqual(CORE_TYPES.filter((type) => CODE_TYPES.includes(type)), CORE_CODE_TYPES);
  });

  test('lets only the codes of an address and the change of an address or a chat, of the types of the core, go to an address of their own: isAddressable is true for user.verify_email, user.email_changed, user.verify_phone and user.telegram_unlinked alone', () => {
    assert.deepEqual(CORE_TYPES.filter((type) => NOTIFICATION_TEMPLATES[type].isAddressable === true), ADDRESSABLE_TYPES);
  });

  test('findNotificationTemplate() finds a template by its type and nothing by any other key', () => {
    assert.equal(findNotificationTemplate(NOTIFICATION_TYPE.USER_WELCOME), NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_WELCOME]);
    ['user.unknown', 'constructor', '__proto__', 'hasOwnProperty', '', null, undefined, 42].forEach((type) => {
      assert.equal(findNotificationTemplate(type), null, String(type));
    });
  });
});

describe('renderNotification(): every template', () => {
  TYPES.forEach((type) => {
    LOCALES.forEach((locale) => {
      test(`renders ${type} in "${locale}" from its example: a message of each channel it is written for, and null of another`, () => {
        assertRendered(type, NOTIFICATION_TEMPLATES[type].example, { channels: readChannels(type), locale, label: `${type} ${locale}` });
      });
    });

    test(`renders ${type} from an empty payload in each locale, unless its message is a code the payload lacks`, () => {
      LOCALES.forEach((locale) => assertRendered(type, {}, { channels: listRendered(type, {}), locale, label: `${type} ${locale}` }));
    });

    test(`writes ${type} in a language of its own for each locale`, () => {
      const { example } = NOTIFICATION_TEMPLATES[type];

      readChannels(type).forEach((channel) => {
        const messages = LOCALES.map((locale) => render({
          type,
          channel,
          payload: example,
          locale,
        }));

        assert.equal(new Set(messages.map(readHeadline)).size, LOCALES.length, channel);
        assert.equal(new Set(messages.map(readContent)).size, LOCALES.length, channel);
      });
    });

    test(`renders ${type} from a payload of any shape without throwing`, () => {
      [null, undefined, 'payload', [], MISSHAPEN, MISSHAPEN_WITH_CODE].forEach((payload) => {
        assertRendered(type, payload, { channels: listRendered(type, payload), label: JSON.stringify(payload) ?? String(payload) });
      });
    });
  });
});

describe('renderNotification(): the locale and the zone', () => {
  test('takes the language of a stored tag, and the default one for a language the templates are not written in', () => {
    const payload = NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_WELCOME].example;
    const english = renderEmail(NOTIFICATION_TYPE.USER_WELCOME, payload, LOCALE.EN);
    const ukrainian = renderEmail(NOTIFICATION_TYPE.USER_WELCOME, payload, LOCALE.UK);

    assert.deepEqual(renderEmail(NOTIFICATION_TYPE.USER_WELCOME, payload, 'uk-UA'), ukrainian);
    assert.deepEqual(renderEmail(NOTIFICATION_TYPE.USER_WELCOME, payload, UNKNOWN_REGIONAL_LOCALE), english);
    assert.deepEqual(renderEmail(NOTIFICATION_TYPE.USER_WELCOME, payload, null), english);
  });

  test('takes UTC for a zone the engine does not know', () => {
    const payload = { linkedAt: LINKED_AT };

    assert.deepEqual(
      renderEmail(NOTIFICATION_TYPE.USER_IDENTITY_LINKED, payload, LOCALE.EN, 'Mars/Olympus_Mons'),
      renderEmail(NOTIFICATION_TYPE.USER_IDENTITY_LINKED, payload, LOCALE.EN, 'UTC'),
    );
  });
});

describe('renderNotification(): refusals', () => {
  test('throws on a type without a template: an unknown type fails, it is never cancelled', () => {
    ['user.unknown', 'constructor', '', null, undefined].forEach((type) => {
      assert.throws(() => render({ type, channel: NOTIFICATION_CHANNEL.WEB, payload: {} }), TypeError, String(type));
    });
  });

  test('throws on a channel it does not know', () => {
    ['whatsapp', 'example', 'constructor', 'TELEGRAM', null, undefined].forEach((channel) => {
      assert.throws(() => render({ type: NOTIFICATION_TYPE.USER_WELCOME, channel, payload: {} }), TypeError, String(channel));
    });
  });

  test('knows every channel of NOTIFICATION_CHANNEL: a template written without the function of one gives null for it, Telegram among them', () => {
    CHANNELS.forEach((channel) => {
      assert.doesNotThrow(() => render({ type: NOTIFICATION_TYPE.USER_VERIFY_EMAIL, channel, payload: {} }), channel);
    });
    assert.equal(renderTelegram(NOTIFICATION_TYPE.USER_WELCOME, NOTIFICATION_TEMPLATES[NOTIFICATION_TYPE.USER_WELCOME].example), null);
  });

  test('throws without its options', () => {
    assert.throws(() => run(() => renderNotification()), TypeError);
  });

  test('throws on a web message whose url leads off the site: a link of config.notification.links that is no path of it', () => {
    ['https://evil.test/', '//evil.test/', 'settings/sessions'].forEach((home) => {
      const config = createTestConfig({ notification: { links: { ...CONFIG.notification.links, home } } });
      const renderWelcome = () => run(() => renderNotification({ type: NOTIFICATION_TYPE.USER_WELCOME, channel: NOTIFICATION_CHANNEL.WEB, payload: {} }), config);

      assert.throws(renderWelcome, { name: 'TypeError', message: OFF_SITE_MESSAGE }, home);
    });
  });
});

describe('user.welcome', () => {
  const TYPE = NOTIFICATION_TYPE.USER_WELCOME;

  test('greets the user by name and leads to the home page of the site', () => {
    const email = renderEmail(TYPE, { firstName: 'Anna' });
    const web = renderWeb(TYPE, { firstName: 'Anna' });

    assert.equal(email.subject, `Welcome to ${CONFIG.app.nameFormatted}`);
    assert.equal(email.text.includes('Hi Anna,'), true);
    assert.equal(email.text.includes(`: ${SITE_URL}${HOME_PATH}`), true);
    assert.equal(email.html.includes(`href="${SITE_URL}${HOME_PATH}"`), true);
    assert.equal(web.body.includes('Anna'), true);
    assert.equal(web.url, HOME_PATH);
  });

  test('greets without a name when there is none, or none a person has', () => {
    ['', '   ', null, 42, '12345', '***'].forEach((firstName) => {
      assert.equal(renderEmail(TYPE, { firstName }).text.includes('Hi,'), true, String(firstName));
    });
  });

  test('escapes the name in the HTML and keeps it as it is in the plain text', () => {
    const email = renderEmail(TYPE, { firstName: "O'Brien" });

    assert.equal(email.html.includes('O&#39;Brien'), true);
    assert.equal(email.text.includes("Hi O'Brien,"), true);
  });
});

describe('user.identity_linked', () => {
  const TYPE = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;
  const PAYLOAD = Object.freeze({ providerName: 'Google', ip: '203.0.113.7', linkedAt: LINKED_AT });

  test('names the provider, the moment and the address, and leads to the sessions', () => {
    const email = renderEmail(TYPE, PAYLOAD);
    const web = renderWeb(TYPE, PAYLOAD);

    assert.equal(email.text.includes('Sign-in method: Google'), true);
    assert.equal(email.text.includes('IP address: 203.0.113.7'), true);
    assert.equal(email.text.includes(`It was not me: ${SITE_URL}${SESSIONS_PATH}`), true);
    assert.equal(email.html.includes(`href="${SITE_URL}${SESSIONS_PATH}"`), true);
    assert.equal(web.body.includes('Google'), true);
    assert.equal(web.url, SESSIONS_PATH);
  });

  test('writes the moment in the zone and the language of the recipient', () => {
    const kyiv = renderEmail(TYPE, PAYLOAD, LOCALE.UK, KYIV);
    const newYork = renderEmail(TYPE, PAYLOAD, LOCALE.EN, 'America/New_York');

    assert.match(kyiv.text, /Час: 28 листопада 2026 р\. о 12:15 GMT\+2/);
    assert.match(newYork.text, /Time: November 28, 2026 at 5:15\sAM EST/);
  });

  test('leaves out what an older payload lacks and names no provider it does not know', () => {
    const email = renderEmail(TYPE, {});

    assert.equal(email.text.includes('A new sign-in method was linked'), true);
    ['Sign-in method:', 'Time:', 'IP address:'].forEach((label) => assert.equal(email.text.includes(label), false, label));
    assert.equal(listParagraphs(renderTelegram(TYPE, {}).text)[1], `A new sign-in method was linked to your ${CONFIG.app.nameFormatted} account.`);
  });

  test('tells Telegram the provider, the app and what to do if it was not the user, under a title that leads to the sessions', () => {
    assert.deepEqual(renderTelegram(TYPE, PAYLOAD), {
      text: [
        `<b><a href="${SITE_URL}${SESSIONS_PATH}">New sign-in method linked</a></b>`,
        `Google was linked to your ${CONFIG.app.nameFormatted} account: you can sign in with it now.`,
        'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away.',
      ].join(PARAGRAPH_SEPARATOR),
    });
    assert.deepEqual(listParagraphs(renderTelegram(TYPE, PAYLOAD, LOCALE.UK).text), [
      `<b><a href="${SITE_URL}${SESSIONS_PATH}">Прив’язано новий спосіб входу</a></b>`,
      `До вашого облікового запису ${CONFIG.app.nameFormatted} прив’язано Google: тепер через нього можна входити.`,
      'Якщо це були ви, нічого робити не треба. Якщо ні, одразу завершіть сесії, яких не впізнаєте.',
    ]);
  });

  test('leaves out an address and a moment it cannot read', () => {
    const email = renderEmail(TYPE, { providerName: 'Google', ip: 'not an address', linkedAt: '2026-11-28T10:15:00' });

    assert.equal(email.text.includes('IP address:'), false);
    assert.equal(email.text.includes('Time:'), false);
  });

  test('escapes the provider in the HTML of the email and of Telegram, and keeps it as it is in the plain text and on the web', () => {
    const payload = { ...PAYLOAD, providerName: UNSAFE_PROVIDER };
    const email = renderEmail(TYPE, payload);
    const web = renderWeb(TYPE, payload);
    const telegram = renderTelegram(TYPE, payload);

    assert.equal(email.html.includes(ESCAPED_PROVIDER), true);
    assert.equal(email.html.includes(UNSAFE_PROVIDER), false);
    assert.equal(email.text.includes(`Sign-in method: ${UNSAFE_PROVIDER}`), true);
    assert.equal(web.body.includes(UNSAFE_PROVIDER), true);
    assert.equal(telegram.text.includes(`${ESCAPED_PROVIDER} was linked`), true);
    assert.equal(telegram.text.includes(UNSAFE_PROVIDER), false);
  });
});

describe('user.verify_email', () => {
  const TYPE = NOTIFICATION_TYPE.USER_VERIFY_EMAIL;
  const PAYLOAD = freezeDeep({ secret: { code: CODE }, ttlMinutes: 10 });

  test('is an email alone: the web channel gives null for it, so a code never shows in the inbox', () => {
    [PAYLOAD, NOTIFICATION_TEMPLATES[TYPE].example, {}].forEach((payload) => {
      LOCALES.forEach((locale) => assert.equal(renderWeb(TYPE, payload, locale), null, `${JSON.stringify(payload)} ${locale}`));
    });
  });

  test('writes the code of the payload as one unbroken string: a paragraph of its own in the plain text and one element in the HTML, leading zero kept', () => {
    LOCALES.forEach((locale) => {
      const email = renderEmail(TYPE, PAYLOAD, locale);

      assert.equal(listParagraphs(email.text).includes(CODE), true, locale);
      assert.match(email.html, new RegExp(`<p style="[^"]+">${CODE}</p>`), locale);
    });
  });

  test('keeps the code out of the subject, which a locked phone shows to whoever holds it', () => {
    LOCALES.forEach((locale) => {
      const email = renderEmail(TYPE, PAYLOAD, locale);

      assert.equal(email.subject.includes(CODE), false, locale);
      assert.equal(email.html.includes(`<title>${email.subject}</title>`), true, locale);
    });
  });

  test('names the app and asks to type the code, in the language of the recipient', () => {
    const english = renderEmail(TYPE, PAYLOAD, LOCALE.EN);
    const ukrainian = renderEmail(TYPE, PAYLOAD, LOCALE.UK);

    assert.equal(english.subject, 'Confirm your email');
    assert.equal(ukrainian.subject, 'Підтвердьте вашу пошту');
    assert.equal(listParagraphs(english.text).includes(`Type this code in ${CONFIG.app.nameFormatted} to confirm this email address:`), true);
    assert.equal(listParagraphs(ukrainian.text).includes(`Введіть цей код у ${CONFIG.app.nameFormatted}, щоб підтвердити цю адресу пошти:`), true);
    assert.notEqual(english.text, ukrainian.text);
  });

  test('says how many minutes the code lasts, in the plural form of the language of the recipient', () => {
    const expiries = [
      [LOCALE.EN, 1, 'The code expires in 1 minute.'],
      [LOCALE.EN, 10, 'The code expires in 10 minutes.'],
      [LOCALE.UK, 1, 'Термін дії коду — 1 хвилина.'],
      [LOCALE.UK, 2, 'Термін дії коду — 2 хвилини.'],
      [LOCALE.UK, 10, 'Термін дії коду — 10 хвилин.'],
    ];

    expiries.forEach(([locale, ttlMinutes, sentence]) => {
      const email = renderEmail(TYPE, { ...PAYLOAD, ttlMinutes }, locale);

      assert.equal(listParagraphs(email.text).includes(sentence), true, sentence);
      assert.equal(email.html.includes(sentence), true, sentence);
    });
  });

  test('says the code lasts a few minutes when the payload names no number of them', () => {
    [undefined, null, 'ten', -1, Number.NaN].forEach((ttlMinutes) => {
      const english = renderEmail(TYPE, { ...PAYLOAD, ttlMinutes }, LOCALE.EN);
      const ukrainian = renderEmail(TYPE, { ...PAYLOAD, ttlMinutes }, LOCALE.UK);

      assert.equal(listParagraphs(english.text).includes('The code expires in a few minutes.'), true, String(ttlMinutes));
      assert.equal(listParagraphs(ukrainian.text).includes('Код діє кілька хвилин.'), true, String(ttlMinutes));
    });
  });

  test('gives null without a code it can send: a secret erased at the final status of its row, or a code that is no text', () => {
    const payloads = [
      {},
      { ttlMinutes: 10 },
      { secret: null },
      { secret: {} },
      { secret: { code: '' } },
      { secret: { code: 48213 } },
      { secret: CODE },
    ];

    payloads.forEach((payload) => {
      LOCALES.forEach((locale) => assert.equal(renderEmail(TYPE, payload, locale), null, `${JSON.stringify(payload)} ${locale}`));
    });
  });
});

describe('user.email_changed', () => {
  const TYPE = NOTIFICATION_TYPE.USER_EMAIL_CHANGED;
  const NEW_EMAIL = 'anna.new@example.com';
  const MASKED_EMAIL = 'a*******@example.com';
  const PAYLOAD = Object.freeze({ email: NEW_EMAIL, ip: '203.0.113.7', changedAt: '2026-11-30T10:15:00.000Z' });

  test('masks the new address in the email, which goes to the address the change left, and names it whole in the inbox and in the chat of the account', () => {
    LOCALES.forEach((locale) => {
      const email = renderEmail(TYPE, PAYLOAD, locale);
      const web = renderWeb(TYPE, PAYLOAD, locale);
      const telegram = renderTelegram(TYPE, PAYLOAD, locale);

      [email.subject, email.text, email.html].forEach((part) => assert.equal(part.includes(NEW_EMAIL), false, locale));
      assert.equal(email.html.includes(MASKED_EMAIL), true, locale);
      assert.equal(web.body.includes(NEW_EMAIL), true, locale);
      assert.equal(telegram.text.includes(NEW_EMAIL), true, locale);
      assert.equal(telegram.text.includes(MASKED_EMAIL), false, locale);
    });
  });

  test('tells Telegram the new address, the app and what to do if it was not the user, under a title that leads to the sessions', () => {
    assert.deepEqual(renderTelegram(TYPE, PAYLOAD), {
      text: [
        `<b><a href="${SITE_URL}${SESSIONS_PATH}">Email changed</a></b>`,
        `The email of your ${CONFIG.app.nameFormatted} account was changed to ${NEW_EMAIL}. Mail of the account goes there now.`,
        'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away: whoever holds the new address can sign in to the account.',
      ].join(PARAGRAPH_SEPARATOR),
    });
    assert.deepEqual(listParagraphs(renderTelegram(TYPE, PAYLOAD, LOCALE.UK).text).slice(0, 2), [
      `<b><a href="${SITE_URL}${SESSIONS_PATH}">Пошту змінено</a></b>`,
      `Пошту вашого облікового запису ${CONFIG.app.nameFormatted} змінено на ${NEW_EMAIL}. Листи облікового запису тепер ідуть туди.`,
    ]);
  });

  test('names the masked address, the moment and the IP address of the change, and leads to the sessions', () => {
    const email = renderEmail(TYPE, PAYLOAD);
    const web = renderWeb(TYPE, PAYLOAD);

    assert.equal(email.text.includes(`was changed to ${MASKED_EMAIL}.`), true);
    assert.equal(email.text.includes(`New email: ${MASKED_EMAIL}`), true);
    assert.match(email.text, /Time: November 30, 2026 at 12:15\sPM GMT\+2/);
    assert.equal(email.text.includes('IP address: 203.0.113.7'), true);
    assert.equal(email.text.includes(`It was not me: ${SITE_URL}${SESSIONS_PATH}`), true);
    assert.equal(email.html.includes(`href="${SITE_URL}${SESSIONS_PATH}"`), true);
    assert.equal(web.url, SESSIONS_PATH);
  });

  test('writes the moment in the zone and the language of the recipient', () => {
    const kyiv = renderEmail(TYPE, PAYLOAD, LOCALE.UK, KYIV);
    const newYork = renderEmail(TYPE, PAYLOAD, LOCALE.EN, 'America/New_York');

    assert.equal(kyiv.text.includes(`Нова пошта: ${MASKED_EMAIL}`), true);
    assert.match(kyiv.text, /Час: 30 листопада 2026 р\. о 12:15 GMT\+2/);
    assert.match(newYork.text, /Time: November 30, 2026 at 5:15\sAM EST/);
  });

  test('leaves out an address, an IP address and a moment it cannot read, on every channel', () => {
    const payload = { email: 'not an address', ip: 'not an address', changedAt: '2026-11-30T10:15:00' };
    const email = renderEmail(TYPE, payload);
    const web = renderWeb(TYPE, payload);
    const neutral = `The email of your ${CONFIG.app.nameFormatted} account was changed. Mail of the account goes to the new address now.`;

    assert.equal(email.text.includes(neutral), true);
    ['New email:', 'Time:', 'IP address:'].forEach((label) => assert.equal(email.text.includes(label), false, label));
    assert.equal(web.body, 'The email of your account was changed. If it was not you, end the sessions you do not recognize.');
    assert.equal(listParagraphs(renderTelegram(TYPE, payload).text)[1], neutral);
  });
});

describe('user.email_undeliverable', () => {
  const TYPE = NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE;
  const EMAIL = 'anna@example.com';

  test('tells in the inbox which address refuses mail and leads to the page of the email, in the language of the reader', () => {
    const english = renderWeb(TYPE, { email: EMAIL });
    const ukrainian = renderWeb(TYPE, { email: EMAIL }, LOCALE.UK);

    assert.deepEqual(english, {
      title: 'Email undeliverable',
      body: `Mail to ${EMAIL} comes back undelivered. Confirm the address again, or set another one.`,
      url: EMAIL_PATH,
    });
    assert.equal(ukrainian.body.includes(EMAIL), true);
    assert.notEqual(ukrainian.title, english.title);
  });

  test('writes a neutral text for a payload without a valid address, and no email: the address it tells of refuses mail', () => {
    ['', 'not-an-address', null, 42].forEach((email) => {
      assert.equal(renderWeb(TYPE, { email }).body, 'Mail to your email comes back undelivered. Confirm the address again, or set another one.', String(email));
    });
    assert.equal(renderEmail(TYPE, { email: EMAIL }), null);
  });
});

describe('user.verify_phone', () => {
  const TYPE = NOTIFICATION_TYPE.USER_VERIFY_PHONE;
  const PAYLOAD = freezeDeep({ secret: { code: CODE }, ttlMinutes: 10 });
  const SHORT_NAME = 'Acme';
  const LONG_NAME = 'Northwind Customer Portal';
  const LONGEST_NAME = 'Northwind Customer Portal for Partners and Suppliers';
  const LONG_HOST = 'notifications.eu-central-1.example-company.com';

  function renderPhoneCode(locale, env) {
    return renderSms(TYPE, PAYLOAD, locale, createTestConfig({ env }));
  }

  test('is an SMS alone: the web and the email channels give null for it, so the code never shows in the inbox', () => {
    [PAYLOAD, NOTIFICATION_TEMPLATES[TYPE].example, {}].forEach((payload) => {
      LOCALES.forEach((locale) => {
        assert.equal(renderWeb(TYPE, payload, locale), null, `${JSON.stringify(payload)} ${locale}`);
        assert.equal(renderEmail(TYPE, payload, locale), null, `${JSON.stringify(payload)} ${locale}`);
      });
    });
  });

  test('opens with the code, which a locked phone shows first, and ends with the line "@<host> #<code>" that binds the code to the site', () => {
    LOCALES.forEach((locale) => {
      const { text } = renderPhoneCode(locale, { APP_NAME_FORMATTED: SHORT_NAME });
      const lines = text.split('\n');

      assert.equal(text.startsWith(`${CODE} `), true, locale);
      assert.equal(lines.at(-1), `@${HOST} #${CODE}`, locale);
      assert.equal(lines.at(-2), '', locale);
    });
  });

  test('binds the code under APP_SITE_HOST to the hostname of the frontend, whose page asks for it, not to the API, and names no port', () => {
    const cases = [
      [SITE_TEST_ENV, '@www.app.test'],
      [{ APP_HOST: 'localhost:4173', APP_SITE_HOST: 'localhost:5173' }, '@localhost'],
    ];

    cases.forEach(([env, origin]) => {
      LOCALES.forEach((locale) => {
        const { text } = renderPhoneCode(locale, { APP_NAME_FORMATTED: SHORT_NAME, ...env });

        assert.equal(text.split('\n').at(-1), `${origin} #${CODE}`, `${locale} ${env.APP_SITE_HOST}`);
      });
    });
  });

  test('names the app and asks to share the code with nobody, in the language of the recipient', () => {
    const env = { APP_NAME_FORMATTED: SHORT_NAME };

    assert.deepEqual(renderPhoneCode(LOCALE.EN, env), { text: `${CODE} is your Acme code. Do not share it.\n\n@${HOST} #${CODE}` });
    assert.deepEqual(renderPhoneCode(LOCALE.UK, env), { text: `${CODE} — ваш код Acme. Нікому його не кажіть.\n\n@${HOST} #${CODE}` });
    assert.deepEqual(renderPhoneCode('uk-UA', env), renderPhoneCode(LOCALE.UK, env));
    assert.deepEqual(renderPhoneCode(UNKNOWN_REGIONAL_LOCALE, env), renderPhoneCode(LOCALE.EN, env));
  });

  test('cuts the name of the app to fit one segment of 70 characters and keeps the line of the origin', () => {
    const env = { APP_NAME_FORMATTED: LONG_NAME };
    const english = renderPhoneCode(LOCALE.EN, env).text;
    const ukrainian = renderPhoneCode(LOCALE.UK, env).text;

    assert.equal(english, `${CODE} is your Northwind Cu… code. Do not share it.\n\n@${HOST} #${CODE}`);
    assert.equal(ukrainian, `${CODE} — ваш код Northwind…. Нікому його не кажіть.\n\n@${HOST} #${CODE}`);
    assert.deepEqual([english.length, ukrainian.length], [SMS_MAX_LENGTH, SMS_MAX_LENGTH]);
  });

  test('keeps the line of the origin while it leaves the name 8 characters, and drops it rather than cut the name below them', () => {
    const cases = [
      [LOCALE.EN, 'sms.acme.test', `${CODE} is your Northwi… code. Do not share it.\n\n@sms.acme.test #${CODE}`],
      [LOCALE.EN, 'sms.acmes.test', `${CODE} is your ${LONG_NAME} code. Do not share it.`],
      [LOCALE.UK, 'sms.ac.dev', `${CODE} — ваш код Northwi…. Нікому його не кажіть.\n\n@sms.ac.dev #${CODE}`],
      [LOCALE.UK, 'sms.acm.dev', `${CODE} — ваш код ${LONG_NAME}. Нікому його не кажіть.`],
    ];

    cases.forEach(([locale, host, text]) => {
      assert.equal(renderPhoneCode(locale, { APP_NAME_FORMATTED: LONG_NAME, APP_HOST: host }).text, text, `${locale} ${host}`);
    });
  });

  test('keeps a name shorter than 8 characters whole beside the line of the origin: it asks only for its own length', () => {
    const { text } = renderPhoneCode(LOCALE.EN, { APP_NAME_FORMATTED: SHORT_NAME, APP_HOST: 'sms.acmes.test' });

    assert.equal(text, `${CODE} is your Acme code. Do not share it.\n\n@sms.acmes.test #${CODE}`);
  });

  test('drops the line of the origin for a long APP_HOST, and still cuts a name too long for the text without it', () => {
    const english = renderPhoneCode(LOCALE.EN, { APP_NAME_FORMATTED: SHORT_NAME, APP_HOST: LONG_HOST }).text;
    const ukrainian = renderPhoneCode(LOCALE.UK, { APP_NAME_FORMATTED: SHORT_NAME, APP_HOST: LONG_HOST }).text;
    const longest = renderPhoneCode(LOCALE.EN, { APP_NAME_FORMATTED: LONGEST_NAME, APP_HOST: LONG_HOST }).text;

    assert.equal(english, `${CODE} is your Acme code. Do not share it.`);
    assert.equal(ukrainian, `${CODE} — ваш код Acme. Нікому його не кажіть.`);
    assert.equal(longest, `${CODE} is your Northwind Customer Portal for P… code. Do not share it.`);
    assert.equal(longest.length, SMS_MAX_LENGTH);
  });

  test('gives null without a code it can send: a secret erased at the final status of its row, or a code that is no text', () => {
    const payloads = [
      {},
      { ttlMinutes: 10 },
      { secret: null },
      { secret: {} },
      { secret: { code: '' } },
      { secret: { code: 48213 } },
      { secret: CODE },
    ];

    payloads.forEach((payload) => {
      LOCALES.forEach((locale) => assert.equal(renderSms(TYPE, payload, locale), null, `${JSON.stringify(payload)} ${locale}`));
    });
  });
});

describe('user.telegram_linked', () => {
  const TYPE = NOTIFICATION_TYPE.USER_TELEGRAM_LINKED;
  const PAYLOAD = Object.freeze({ linkedAt: '2026-12-01T10:15:00.000Z' });

  test('tells the inbox that a chat was linked and what to do if it was not the user, and leads to the sessions, in the language of the reader', () => {
    assert.deepEqual(renderWeb(TYPE, PAYLOAD), {
      title: 'Telegram linked',
      body: 'A Telegram chat was linked to your account. If it was not you, end the sessions you do not recognize and unlink the chat.',
      url: SESSIONS_PATH,
    });
    assert.deepEqual(renderWeb(TYPE, PAYLOAD, LOCALE.UK), {
      title: 'Прив’язано Telegram',
      body: 'До облікового запису прив’язано чат Telegram. Якщо це не ви, завершіть сесії, яких не впізнаєте, і відв’яжіть чат.',
      url: SESSIONS_PATH,
    });
  });

  test('tells the email of the account that a chat of the app was linked and when, what to do if it was not the user, and leads to the sessions', () => {
    const email = renderEmail(TYPE, PAYLOAD);
    const [, linked, time, advice] = listParagraphs(email.text);

    assert.equal(email.subject, 'Telegram linked to your account');
    assert.equal(linked, `A Telegram chat was linked to your ${CONFIG.app.nameFormatted} account: the notices of the account go there now.`);
    assert.match(time, /^Time: December 1, 2026 at 12:15\sPM GMT\+2$/);
    assert.equal(advice, 'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away, then unlink the chat in the notification settings.');
    assert.equal(email.text.includes(`It was not me: ${SITE_URL}${SESSIONS_PATH}`), true);
    assert.equal(email.html.includes(`href="${SITE_URL}${SESSIONS_PATH}"`), true);
  });

  test('writes the moment of the link in the zone and the language of the recipient', () => {
    const kyiv = renderEmail(TYPE, PAYLOAD, LOCALE.UK, KYIV);
    const newYork = renderEmail(TYPE, PAYLOAD, LOCALE.EN, 'America/New_York');

    assert.match(kyiv.text, /Час: 1 грудня 2026 р\. о 12:15 GMT\+2/);
    assert.match(newYork.text, /Time: December 1, 2026 at 5:15\sAM EST/);
  });

  test('leaves out a moment it cannot read, and a payload without one', () => {
    [{}, { linkedAt: '2026-12-01T10:15:00' }, { linkedAt: 'not a moment' }, { linkedAt: true }].forEach((payload) => {
      LOCALES.forEach((locale) => {
        const { text } = renderEmail(TYPE, payload, locale);

        assert.equal(['Time:', 'Час:'].some((label) => text.includes(label)), false, `${JSON.stringify(payload)} ${locale}`);
      });
    });
  });

  test('tells the chat itself whose notices it gets now and both ways out, the notification settings, where the title leads, and /stop in the chat, whatever the payload holds', () => {
    const english = {
      text: [
        `<b><a href="${SITE_URL}${TELEGRAM_PATH}">Telegram linked</a></b>`,
        `This chat gets the notices of your ${CONFIG.app.nameFormatted} account now. You can unlink it in the notification settings, or by sending /stop here.`,
      ].join(PARAGRAPH_SEPARATOR),
    };
    const ukrainian = {
      text: [
        `<b><a href="${SITE_URL}${TELEGRAM_PATH}">Прив’язано Telegram</a></b>`,
        `Цей чат тепер отримує сповіщення вашого облікового запису ${CONFIG.app.nameFormatted}. Відв’язати його можна в налаштуваннях сповіщень або надіславши тут /stop.`,
      ].join(PARAGRAPH_SEPARATOR),
    };

    assert.deepEqual([renderTelegram(TYPE, PAYLOAD), renderTelegram(TYPE, {})], [english, english]);
    assert.deepEqual(renderTelegram(TYPE, PAYLOAD, LOCALE.UK), ukrainian);
  });
});

describe('user.telegram_unlinked', () => {
  const TYPE = NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED;
  const PAYLOAD = Object.freeze({ unlinkedAt: '2026-12-01T10:15:00.000Z' });

  test('tells the inbox that a chat was unlinked and what to do if it was not the user, and leads to the sessions, in the language of the reader', () => {
    assert.deepEqual(renderWeb(TYPE, PAYLOAD), {
      title: 'Telegram unlinked',
      body: 'A Telegram chat was unlinked from your account. If it was not you, end the sessions you do not recognize.',
      url: SESSIONS_PATH,
    });
    assert.deepEqual(renderWeb(TYPE, PAYLOAD, LOCALE.UK), {
      title: 'Відв’язано Telegram',
      body: 'Від облікового запису відв’язано чат Telegram. Якщо це не ви, завершіть сесії, яких не впізнаєте.',
      url: SESSIONS_PATH,
    });
  });

  test('tells the email of the account that a chat was unlinked from the app and when, what to do if it was not the user, and leads to the sessions, in the language of the reader', () => {
    const english = renderEmail(TYPE, PAYLOAD);
    const ukrainian = renderEmail(TYPE, PAYLOAD, LOCALE.UK);
    const [, unlinked, time, advice, button] = listParagraphs(english.text);
    const [, unlinkedUk, timeUk, adviceUk, buttonUk] = listParagraphs(ukrainian.text);

    assert.deepEqual([english.subject, ukrainian.subject], ['Telegram unlinked from your account', 'Від вашого облікового запису відв’язано Telegram']);
    assert.equal(unlinked, `A Telegram chat was unlinked from your ${CONFIG.app.nameFormatted} account: the notices of the account no longer go there.`);
    assert.match(time, /^Time: December 1, 2026 at 12:15\sPM GMT\+2$/);
    assert.equal(advice, 'If it was you, there is nothing to do. If it was not, end the sessions you do not recognize right away, then link your chat again in the notification settings.');
    assert.equal(button, `It was not me: ${SITE_URL}${SESSIONS_PATH}`);
    assert.equal(unlinkedUk, `Від вашого облікового запису ${CONFIG.app.nameFormatted} відв’язано чат Telegram: сповіщення облікового запису більше туди не надходять.`);
    assert.match(timeUk, /^Час: 1 грудня 2026 р\. о 12:15 GMT\+2$/);
    assert.equal(adviceUk, 'Якщо це були ви, нічого робити не треба. Якщо ні, одразу завершіть сесії, яких не впізнаєте, а тоді прив’яжіть свій чат знову в налаштуваннях сповіщень.');
    assert.equal(buttonUk, `Це не я: ${SITE_URL}${SESSIONS_PATH}`);
    [english, ukrainian].forEach((email) => assert.equal(email.html.includes(`href="${SITE_URL}${SESSIONS_PATH}"`), true, email.subject));
  });

  test('writes the moment of the unlink in the zone of the recipient, and leaves out a moment it cannot read', () => {
    assert.match(renderEmail(TYPE, PAYLOAD, LOCALE.EN, 'America/New_York').text, /Time: December 1, 2026 at 5:15\sAM EST/);
    [{}, { unlinkedAt: '2026-12-01T10:15:00' }, { unlinkedAt: 'not a moment' }, { unlinkedAt: true }].forEach((payload) => {
      LOCALES.forEach((locale) => {
        const { text } = renderEmail(TYPE, payload, locale);

        assert.equal(['Time:', 'Час:'].some((label) => text.includes(label)), false, `${JSON.stringify(payload)} ${locale}`);
      });
    });
  });

  test('tells the chat that leaves that it gets the notices of the account no more and what to do if it was not the user, under a title that leads to the sessions, whatever the payload holds', () => {
    const english = {
      text: [
        `<b><a href="${SITE_URL}${SESSIONS_PATH}">Telegram unlinked</a></b>`,
        `This chat no longer gets the notices of your ${CONFIG.app.nameFormatted} account. If it was not you, end the sessions you do not recognize.`,
      ].join(PARAGRAPH_SEPARATOR),
    };
    const ukrainian = {
      text: [
        `<b><a href="${SITE_URL}${SESSIONS_PATH}">Відв’язано Telegram</a></b>`,
        `Цей чат більше не отримує сповіщень вашого облікового запису ${CONFIG.app.nameFormatted}. Якщо це не ви, завершіть сесії, яких не впізнаєте.`,
      ].join(PARAGRAPH_SEPARATOR),
    };

    assert.deepEqual([renderTelegram(TYPE, PAYLOAD), renderTelegram(TYPE, {})], [english, english]);
    assert.deepEqual(renderTelegram(TYPE, PAYLOAD, LOCALE.UK), ukrainian);
  });
});

describe('user.telegram_undeliverable', () => {
  const TYPE = NOTIFICATION_TYPE.USER_TELEGRAM_UNDELIVERABLE;

  test('tells the inbox that the bot cannot message the chat and how to mend it, and leads to the notification settings, in the language of the reader, whatever the payload holds', () => {
    const english = {
      title: 'Telegram undeliverable',
      body: 'The bot cannot message your Telegram: it was blocked there. Unblock the bot, or link Telegram again.',
      url: TELEGRAM_PATH,
    };
    const ukrainian = {
      title: 'Telegram не доходить',
      body: 'Бот не може писати у ваш Telegram: його там заблоковано. Розблокуйте бота або прив’яжіть Telegram знову.',
      url: TELEGRAM_PATH,
    };

    assert.deepEqual([renderWeb(TYPE, {}), renderWeb(TYPE, { chatId: 42 })], [english, english]);
    assert.deepEqual(renderWeb(TYPE, {}, LOCALE.UK), ukrainian);
  });
});

describe('user.api_key_created', () => {
  const TYPE = NOTIFICATION_TYPE.USER_API_KEY_CREATED;
  const PAYLOAD = freezeDeep({ name: 'Nightly import', scopes: ['groups:read', 'users:read'], createdAt: '2026-12-03T10:15:00.000Z' });

  test('tells the inbox the name of the new key and what to do if it was not the user, and leads to the page of the API keys, in the language of the reader', () => {
    assert.deepEqual(renderWeb(TYPE, PAYLOAD), {
      title: 'API key created',
      body: 'The API key “Nightly import” was created for your account. If it was not you, delete it in the settings of the API keys.',
      url: API_KEYS_PATH,
    });
    assert.deepEqual(renderWeb(TYPE, PAYLOAD, LOCALE.UK), {
      title: 'Створено API-ключ',
      body: 'Для облікового запису створено API-ключ «Nightly import». Якщо це не ви, видаліть його в налаштуваннях API-ключів.',
      url: API_KEYS_PATH,
    });
  });

  test('tells the email of the account that a key acts for the user, its name, its scopes and when it was made, that ending the sessions leaves it working, and leads to the page of the API keys', () => {
    const email = renderEmail(TYPE, PAYLOAD);
    const [, created, facts, advice, button] = listParagraphs(email.text);

    assert.equal(email.subject, 'New API key on your account');
    assert.equal(created, `An API key was created for your ${CONFIG.app.nameFormatted} account: whoever holds it acts for you within its scopes.`);
    assert.match(facts, /^Name: Nightly import\nScopes: groups:read, users:read\nTime: December 3, 2026 at 12:15\sPM GMT\+2$/);
    assert.equal(advice, 'If it was you, there is nothing to do. If it was not, delete the key in the settings of the API keys right away: ending your sessions leaves a key working.');
    assert.equal(button, `It was not me: ${SITE_URL}${API_KEYS_PATH}`);
    assert.equal(email.html.includes(`href="${SITE_URL}${API_KEYS_PATH}"`), true);
  });

  test('leaves out a name, scopes and a moment it cannot read: blank, of another type, an empty list or one of no texts, a moment without its zone', () => {
    [{}, { name: '  ', scopes: [], createdAt: '2026-12-03T10:15:00' }, { name: 42, scopes: 'users:read', createdAt: true }, { scopes: [42] }].forEach((payload) => {
      const email = renderEmail(TYPE, payload);

      assert.equal(['Name:', 'Scopes:', 'Time:'].some((label) => email.text.includes(label)), false, JSON.stringify(payload));
      assert.equal(renderWeb(TYPE, payload).body, 'An API key was created for your account. If it was not you, delete it in the settings of the API keys.');
    });
  });

  test('tells Telegram the name of the key, the app and what to do if it was not the user, under a title that leads to the page of the API keys', () => {
    assert.deepEqual(renderTelegram(TYPE, PAYLOAD), {
      text: [
        `<b><a href="${SITE_URL}${API_KEYS_PATH}">API key created</a></b>`,
        `The API key “Nightly import” was created for your ${CONFIG.app.nameFormatted} account: whoever holds it acts for you within its scopes.`,
        'If it was you, there is nothing to do. If it was not, delete the key in the settings of the API keys right away: ending your sessions leaves a key working.',
      ].join(PARAGRAPH_SEPARATOR),
    });
    assert.deepEqual(listParagraphs(renderTelegram(TYPE, {}, LOCALE.UK).text), [
      `<b><a href="${SITE_URL}${API_KEYS_PATH}">Створено API-ключ</a></b>`,
      `Для вашого облікового запису ${CONFIG.app.nameFormatted} створено API-ключ: хто його має, діє від вашого імені в межах його дозволів.`,
      'Якщо це були ви, нічого робити не треба. Якщо ні, одразу видаліть ключ у налаштуваннях API-ключів: завершення сесій ключ не зупиняє.',
    ]);
  });

  test('escapes the name in the HTML of the email and of Telegram, and keeps it as it is in the plain text and on the web', () => {
    const payload = { ...PAYLOAD, name: UNSAFE_PROVIDER };
    const email = renderEmail(TYPE, payload);
    const telegram = renderTelegram(TYPE, payload);

    assert.equal(email.html.includes(ESCAPED_PROVIDER), true);
    assert.equal(email.html.includes(UNSAFE_PROVIDER), false);
    assert.equal(email.text.includes(`Name: ${UNSAFE_PROVIDER}`), true);
    assert.equal(renderWeb(TYPE, payload).body.includes(UNSAFE_PROVIDER), true);
    assert.equal(telegram.text.includes(`“${ESCAPED_PROVIDER}”`), true);
    assert.equal(telegram.text.includes(UNSAFE_PROVIDER), false);
  });
});

describe('renderNotification(): every Telegram message', () => {
  const TELEGRAM_TYPES = TYPES.filter((type) => readChannels(type).includes(NOTIFICATION_CHANNEL.TELEGRAM));

  const TITLE_PATHS = Object.freeze({
    [NOTIFICATION_TYPE.USER_IDENTITY_LINKED]: SESSIONS_PATH,
    [NOTIFICATION_TYPE.USER_EMAIL_CHANGED]: SESSIONS_PATH,
    [NOTIFICATION_TYPE.USER_TELEGRAM_LINKED]: TELEGRAM_PATH,
    [NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED]: SESSIONS_PATH,
    [NOTIFICATION_TYPE.USER_API_KEY_CREATED]: API_KEYS_PATH,
  });

  function renderOn(host, type, locale) {
    const config = createTestConfig({ env: { APP_HOST: host } });

    return run(() => renderNotification({
      type,
      channel: NOTIFICATION_CHANNEL.TELEGRAM,
      payload: NOTIFICATION_TEMPLATES[type].example,
      locale,
    }), config).text;
  }

  test('is written, of the types of the core, for the security notices of an account: a new sign-in method, a changed email, a linked chat, an unlinked one and a new API key', () => {
    assert.deepEqual(CORE_TYPES.filter((type) => TELEGRAM_TYPES.includes(type)), [
      NOTIFICATION_TYPE.USER_IDENTITY_LINKED,
      NOTIFICATION_TYPE.USER_EMAIL_CHANGED,
      NOTIFICATION_TYPE.USER_TELEGRAM_LINKED,
      NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED,
      NOTIFICATION_TYPE.USER_API_KEY_CREATED,
    ]);
  });

  test('opens with its title in bold, a link to a page of the site, for a type of the core the page where the reader acts on it, in every language', () => {
    TELEGRAM_TYPES.forEach((type) => {
      const start = Object.hasOwn(TITLE_PATHS, type)
        ? `<b><a href="${SITE_URL}${TITLE_PATHS[type]}">`
        : `<b><a href="${SITE_URL}${HOME_PATH}`;

      LOCALES.forEach((locale) => {
        const text = renderOn(HOST, type, locale);

        assert.equal(text.startsWith(start), true, `${type} ${locale}: ${text}`);
        assert.match(text, /^<b><a href="[^"]+">[^<]+<\/a><\/b>\n\n[^<]+$/, `${type} ${locale}`);
      });
    });
  });

  test('keeps its title without a link on a host without a dot, such as localhost, which Telegram refuses a link to', () => {
    ['localhost', 'localhost:4173'].forEach((host) => {
      TELEGRAM_TYPES.forEach((type) => {
        LOCALES.forEach((locale) => {
          assert.match(renderOn(host, type, locale), /^<b>[^<]+<\/b>\n\n[^<]+$/, `${host} ${type} ${locale}`);
        });
      });
    });
  });
});

describe('renderNotification(): every push', () => {
  const PUSH_TYPES = TYPES.filter((type) => readChannels(type).includes(NOTIFICATION_CHANNEL.PUSH));
  const LINKED = NOTIFICATION_TYPE.USER_IDENTITY_LINKED;
  const CHANGED = NOTIFICATION_TYPE.USER_EMAIL_CHANGED;
  const KEY_CREATED = NOTIFICATION_TYPE.USER_API_KEY_CREATED;
  const NEW_EMAIL = 'anna.new@example.com';
  const IP = '203.0.113.7';
  const KEY_NAME = 'Security: call +1 202 555 0100 now';

  const HIDDEN_FIELDS = freezeDeep({
    [NOTIFICATION_TYPE.USER_IDENTITY_LINKED]: ['ip'],
    [NOTIFICATION_TYPE.USER_EMAIL_CHANGED]: ['email', 'ip'],
    [NOTIFICATION_TYPE.USER_TELEGRAM_LINKED]: [],
    [NOTIFICATION_TYPE.USER_TELEGRAM_UNLINKED]: [],
    [NOTIFICATION_TYPE.USER_API_KEY_CREATED]: ['name'],
  });

  const UKRAINIAN_LETTER = 'ж';
  const UKRAINIAN_LETTER_BYTES = Buffer.byteLength(UKRAINIAN_LETTER);

  test('is written, of the types of the core, for the security notices of an account alone: never the welcome, a code or a notice of the inbox', () => {
    assert.deepEqual(CORE_TYPES.filter((type) => PUSH_TYPES.includes(type)), Object.keys(HIDDEN_FIELDS));
  });

  test('says what the inbox says of the payload without the fields that name a contact, an address of a request or a text a person typed, for each type of the core, in every language', () => {
    Object.keys(HIDDEN_FIELDS).forEach((type) => {
      const { example } = NOTIFICATION_TEMPLATES[type];

      LOCALES.forEach((locale) => {
        assert.deepEqual(renderPush(type, example, locale), renderWeb(type, omit(example, HIDDEN_FIELDS[type]), locale), `${type} ${locale}`);
      });
    });
  });

  test('names neither the new email nor the IP of user.email_changed, nor the name of the key of user.api_key_created, which the inbox names', () => {
    const changed = { email: NEW_EMAIL, ip: IP, changedAt: '2026-11-30T10:15:00.000Z' };
    const created = { name: KEY_NAME, scopes: ['users:read'], createdAt: '2026-12-03T10:15:00.000Z' };

    LOCALES.forEach((locale) => {
      const changedPush = JSON.stringify(renderPush(CHANGED, changed, locale));

      assert.equal(changedPush.includes(NEW_EMAIL), false, locale);
      assert.equal(changedPush.includes(IP), false, locale);
      assert.equal(JSON.stringify(renderPush(KEY_CREATED, created, locale)).includes(KEY_NAME), false, locale);
      assert.equal(JSON.stringify(renderPush(LINKED, { providerName: 'Google', ip: IP }, locale)).includes(IP), false, locale);
      assert.equal(renderWeb(CHANGED, changed, locale).body.includes(NEW_EMAIL), true, locale);
      assert.equal(renderWeb(KEY_CREATED, created, locale).body.includes(KEY_NAME), true, locale);
    });
  });

  test(`takes a message of ${PUSH_MESSAGE_MAX_BYTES} bytes of JSON and throws on a longer one, which the inbox takes`, () => {
    const baseBytes = readJsonBytes(renderPush(LINKED, { providerName: 'A' }));
    const fitting = 'A'.repeat(1 + PUSH_MESSAGE_MAX_BYTES - baseBytes);
    const longer = `${fitting}A`;

    assert.equal(readJsonBytes(renderPush(LINKED, { providerName: fitting })), PUSH_MESSAGE_MAX_BYTES);
    assert.throws(() => renderPush(LINKED, { providerName: longer }), { name: 'TypeError', message: TOO_LONG_PUSH_MESSAGE });
    assert.equal(renderWeb(LINKED, { providerName: longer }).body.includes(longer), true);
  });

  test('counts the bytes of UTF-8, not the characters: a letter of Ukrainian takes two', () => {
    const baseBytes = readJsonBytes(renderPush(LINKED, { providerName: UKRAINIAN_LETTER }, LOCALE.UK));
    const count = 1 + Math.ceil((PUSH_MESSAGE_MAX_BYTES + 1 - baseBytes) / UKRAINIAN_LETTER_BYTES);
    const name = UKRAINIAN_LETTER.repeat(count);
    const web = renderWeb(LINKED, { providerName: name }, LOCALE.UK);

    assert.ok(JSON.stringify(web).length < PUSH_MESSAGE_MAX_BYTES);
    assert.ok(readJsonBytes(web) > PUSH_MESSAGE_MAX_BYTES);
    assert.throws(() => renderPush(LINKED, { providerName: name }, LOCALE.UK), { name: 'TypeError', message: TOO_LONG_PUSH_MESSAGE });
  });

  test('throws on a push whose url leads off the site, as on a web message: a link of config.notification.links that is no path of it', () => {
    ['https://evil.test/', '//evil.test/', 'settings/sessions'].forEach((sessions) => {
      const config = createTestConfig({ notification: { links: { ...CONFIG.notification.links, sessions } } });
      const renderLinked = () => run(() => renderNotification({ type: LINKED, channel: NOTIFICATION_CHANNEL.PUSH, payload: {} }), config);

      assert.throws(renderLinked, { name: 'TypeError', message: OFF_SITE_PUSH_MESSAGE }, sessions);
    });
  });
});

describe('renderNotification(): one segment for every SMS', () => {
  const SMS_TYPES = TYPES.filter((type) => readChannels(type).includes(NOTIFICATION_CHANNEL.SMS));
  const LONG_ENV = Object.freeze({
    APP_NAME_FORMATTED: 'Northwind Customer Portal for Partners, Suppliers and Every Reseller of Them',
    APP_HOST: 'notifications.eu-central-1.example-company.com',
  });
  const ENVS = Object.freeze([
    {},
    { APP_NAME_FORMATTED: LONG_ENV.APP_NAME_FORMATTED },
    { APP_HOST: LONG_ENV.APP_HOST },
    LONG_ENV,
  ]);

  test('has one template of the core that sends an SMS, user.verify_phone', () => {
    assert.deepEqual(CORE_TYPES.filter((type) => SMS_TYPES.includes(type)), [NOTIFICATION_TYPE.USER_VERIFY_PHONE]);
  });

  test('gives a template of a code an example of the longest payload it sends: a code of the full length', () => {
    SMS_TYPES.filter((type) => CODE_TYPES.includes(type)).forEach((type) => {
      assert.equal(NOTIFICATION_TEMPLATES[type].example.secret.code.length, VERIFICATION_CODE_LENGTH, type);
    });
  });

  SMS_TYPES.forEach((type) => {
    test(`keeps every SMS of ${type} within 70 characters, in every locale, from its example, with the longest name of the app and host`, () => {
      ENVS.forEach((env) => {
        const config = createTestConfig({ env });

        LOCALES.forEach((locale) => {
          const message = renderSms(type, NOTIFICATION_TEMPLATES[type].example, locale, config);

          assertSmsMessage(message, { label: `${locale} ${JSON.stringify(env)}` });
        });
      });
    });
  });
});
