import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { renderNotification } from '#core/notification/render.js';
import { findNotificationTemplate, NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { freezeDeep } from '#utils/object.js';
import { isFunction, isNonEmptyString, isObject } from '#utils/type.js';
import { isSafeRedirectPath } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CONFIG = createTestConfig();
const SITE_URL = 'https://app.test';
const HOME_PATH = '/';
const SESSIONS_PATH = '/settings/sessions';
const EMAIL_PATH = '/settings/email';

const TYPES = Object.freeze(Object.values(NOTIFICATION_TYPE));
const CHANNELS = Object.freeze(Object.values(NOTIFICATION_CHANNEL));
const LOCALES = Object.freeze(Object.values(LOCALE));
const KYIV = 'Europe/Kyiv';

// The channels each type is written for: another one gives null, and notify() writes no row of it.
const TYPE_CHANNELS = freezeDeep({
  [NOTIFICATION_TYPE.USER_WELCOME]: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
  [NOTIFICATION_TYPE.USER_IDENTITY_LINKED]: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
  [NOTIFICATION_TYPE.USER_VERIFY_EMAIL]: [NOTIFICATION_CHANNEL.EMAIL],
  [NOTIFICATION_TYPE.USER_EMAIL_CHANGED]: [NOTIFICATION_CHANNEL.WEB, NOTIFICATION_CHANNEL.EMAIL],
  [NOTIFICATION_TYPE.USER_EMAIL_UNDELIVERABLE]: [NOTIFICATION_CHANNEL.WEB],
});

// A message of these is a code: a payload without it, such as that of a row past its final status, has nothing to send.
const CODE_TYPES = Object.freeze([NOTIFICATION_TYPE.USER_VERIFY_EMAIL]);
const ADDRESSABLE_TYPES = Object.freeze([NOTIFICATION_TYPE.USER_VERIFY_EMAIL, NOTIFICATION_TYPE.USER_EMAIL_CHANGED]);

const LINKED_AT = '2026-11-28T10:15:00.000Z';
const UNSAFE_PROVIDER = '<b>Acme & "Co"</b>';
const ESCAPED_PROVIDER = '&lt;b&gt;Acme &amp; &quot;Co&quot;&lt;/b&gt;';

const CODE = '048213';

// What a value left out of a payload would print if a template wrote it as it is.
const LEAKED_VALUES = Object.freeze(['undefined', 'null', 'NaN', '[object Object]', 'Invalid Date']);

// Every field a template reads, each of a type it does not expect; the second also carries a code a type of a code sends.
const MISSHAPEN = freezeDeep({
  firstName: 42,
  providerName: {},
  ip: [],
  linkedAt: true,
  email: 42,
  changedAt: {},
  ttlMinutes: 'ten',
  secret: { code: 48213 },
});
const MISSHAPEN_WITH_CODE = freezeDeep({ ...MISSHAPEN, secret: { code: CODE } });

const SIGNATURE_DELIMITER = '\n-- \n';
const PARAGRAPH_SEPARATOR = '\n\n';
const LINK_REGEXP = /<a [^>]*href="([^"]+)"/g;

const OFF_SITE_MESSAGE = /: the web message of 'user\.welcome' requires a "url" that is a path of the site or null$/;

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

function hasCode(payload) {
  return isNonEmptyString(payload?.secret?.code);
}

function listRendered(type, payload) {
  return CODE_TYPES.includes(type) && !hasCode(payload)
    ? []
    : TYPE_CHANNELS[type];
}

function readHeadline(message) {
  return message.title ?? message.subject;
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

const MESSAGE_CHECKS = Object.freeze({
  [NOTIFICATION_CHANNEL.WEB]: assertWebMessage,
  [NOTIFICATION_CHANNEL.EMAIL]: assertEmailMessage,
});

function renderEach(type, payload, locale) {
  return {
    [NOTIFICATION_CHANNEL.WEB]: renderWeb(type, payload, locale),
    [NOTIFICATION_CHANNEL.EMAIL]: renderEmail(type, payload, locale),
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
  test('has a template for every NOTIFICATION_TYPE, and nothing else', () => {
    assert.deepEqual(Object.keys(NOTIFICATION_TEMPLATES).sort(), [...TYPES].sort());
    assert.deepEqual(Object.keys(TYPE_CHANNELS).sort(), [...TYPES].sort());
  });

  test('gives each template an example payload and a function for each channel it is written for, and none for another: user.verify_email is an email alone, user.email_undeliverable a notice of the inbox alone', () => {
    Object.entries(NOTIFICATION_TEMPLATES).forEach(([type, template]) => {
      assert.equal(isObject(template.example), true, type);
      assert.deepEqual(CHANNELS.filter((channel) => isFunction(template[channel])), TYPE_CHANNELS[type], type);
    });
  });

  test('gives a template whose message is a code an example that carries one', () => {
    CODE_TYPES.forEach((type) => assert.equal(hasCode(NOTIFICATION_TEMPLATES[type].example), true, type));
  });

  test('lets only the code of an address and the change of an address go to an address of their own: isAddressable is true for user.verify_email and user.email_changed alone', () => {
    assert.deepEqual(TYPES.filter((type) => NOTIFICATION_TEMPLATES[type].isAddressable === true), ADDRESSABLE_TYPES);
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
        assertRendered(type, NOTIFICATION_TEMPLATES[type].example, { channels: TYPE_CHANNELS[type], locale, label: `${type} ${locale}` });
      });
    });

    test(`renders ${type} from an empty payload in each locale, unless its message is a code the payload lacks`, () => {
      LOCALES.forEach((locale) => assertRendered(type, {}, { channels: listRendered(type, {}), locale, label: `${type} ${locale}` }));
    });

    test(`writes ${type} in a language of its own for each locale`, () => {
      const { example } = NOTIFICATION_TEMPLATES[type];

      TYPE_CHANNELS[type].forEach((channel) => {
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
    assert.deepEqual(renderEmail(NOTIFICATION_TYPE.USER_WELCOME, payload, 'de-DE'), english);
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
    ['sms', 'example', 'constructor', null, undefined].forEach((channel) => {
      assert.throws(() => render({ type: NOTIFICATION_TYPE.USER_WELCOME, channel, payload: {} }), TypeError, String(channel));
    });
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
  });

  test('leaves out an address and a moment it cannot read', () => {
    const email = renderEmail(TYPE, { providerName: 'Google', ip: 'not an address', linkedAt: '2026-11-28T10:15:00' });

    assert.equal(email.text.includes('IP address:'), false);
    assert.equal(email.text.includes('Time:'), false);
  });

  test('escapes the provider in the HTML and keeps it as it is in the plain text and on the web', () => {
    const payload = { ...PAYLOAD, providerName: UNSAFE_PROVIDER };
    const email = renderEmail(TYPE, payload);
    const web = renderWeb(TYPE, payload);

    assert.equal(email.html.includes(ESCAPED_PROVIDER), true);
    assert.equal(email.html.includes(UNSAFE_PROVIDER), false);
    assert.equal(email.text.includes(`Sign-in method: ${UNSAFE_PROVIDER}`), true);
    assert.equal(web.body.includes(UNSAFE_PROVIDER), true);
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

  test('masks the new address in the email, which goes to the address the change left, and names it whole in the inbox', () => {
    LOCALES.forEach((locale) => {
      const email = renderEmail(TYPE, PAYLOAD, locale);
      const web = renderWeb(TYPE, PAYLOAD, locale);

      [email.subject, email.text, email.html].forEach((part) => assert.equal(part.includes(NEW_EMAIL), false, locale));
      assert.equal(email.html.includes(MASKED_EMAIL), true, locale);
      assert.equal(web.body.includes(NEW_EMAIL), true, locale);
    });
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

  test('leaves out an address, an IP address and a moment it cannot read, on either channel', () => {
    const payload = { email: 'not an address', ip: 'not an address', changedAt: '2026-11-30T10:15:00' };
    const email = renderEmail(TYPE, payload);
    const web = renderWeb(TYPE, payload);

    assert.equal(email.text.includes(`The email of your ${CONFIG.app.nameFormatted} account was changed. Mail of the account goes to the new address now.`), true);
    ['New email:', 'Time:', 'IP address:'].forEach((label) => assert.equal(email.text.includes(label), false, label));
    assert.equal(web.body, 'The email of your account was changed. If it was not you, end the sessions you do not recognize.');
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
