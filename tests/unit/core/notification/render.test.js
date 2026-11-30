import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { renderNotification } from '#core/notification/render.js';
import { findNotificationTemplate, NOTIFICATION_TEMPLATES } from '#core/notification/templates/index.js';
import { LOCALE } from '#enums/locale.js';
import { NOTIFICATION_CHANNEL } from '#enums/notification-channel.js';
import { NOTIFICATION_TYPE } from '#enums/notification-type.js';
import { createTestConfig } from '#root/tests/helper/config.js';
import { isNonEmptyString, isObject } from '#utils/type.js';
import { isSafeRedirectPath } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CONFIG = createTestConfig();
const SITE_URL = 'https://app.test';
const HOME_PATH = '/';
const SESSIONS_PATH = '/settings/sessions';

const TYPES = Object.freeze(Object.values(NOTIFICATION_TYPE));
const CHANNELS = Object.freeze(Object.values(NOTIFICATION_CHANNEL));
const LOCALES = Object.freeze(Object.values(LOCALE));
const KYIV = 'Europe/Kyiv';

const LINKED_AT = '2026-11-28T10:15:00.000Z';
const UNSAFE_PROVIDER = '<b>Acme & "Co"</b>';
const ESCAPED_PROVIDER = '&lt;b&gt;Acme &amp; &quot;Co&quot;&lt;/b&gt;';

// What a value left out of a payload would print if a template wrote it as it is.
const LEAKED_VALUES = Object.freeze(['undefined', 'null', 'NaN', '[object Object]', 'Invalid Date']);

const SIGNATURE_DELIMITER = '\n-- \n';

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

function assertNoLeak(text, label) {
  LEAKED_VALUES.forEach((value) => assert.equal(text.includes(value), false, `${label} holds "${value}"`));
}

function assertWebMessage(message, label) {
  assert.equal(isObject(message), true, label);
  assert.equal(isNonEmptyString(message.title) && isNonEmptyString(message.body), true, label);
  assert.equal(message.url === null || isSafeRedirectPath(message.url), true, label);
  assertNoLeak(`${message.title} ${message.body}`, label);
}

function assertEmailMessage(message, { locale, label }) {
  const [, href] = /<a [^>]*href="([^"]+)"/.exec(message.html) ?? [];

  assert.equal(isObject(message), true, label);
  assert.equal([message.subject, message.text, message.html].every(isNonEmptyString), true, label);
  assert.match(message.html, new RegExp(`^<!DOCTYPE html>\n<html lang="${locale}">`), label);
  assert.equal(message.text.startsWith(message.subject), true, label);
  assert.equal(message.text.includes(SIGNATURE_DELIMITER), true, label);
  assert.equal(href.startsWith(`${SITE_URL}/`), true, label);
  assert.equal(message.text.includes(href.replaceAll('&amp;', '&')), true, label);
  assertNoLeak(`${message.subject} ${message.text} ${message.html}`, label);
}

describe('NOTIFICATION_TEMPLATES', () => {
  test('has a template for every NOTIFICATION_TYPE, and nothing else', () => {
    assert.deepEqual(Object.keys(NOTIFICATION_TEMPLATES).sort(), [...TYPES].sort());
  });

  test('gives each template an example payload and a function for every channel', () => {
    Object.entries(NOTIFICATION_TEMPLATES).forEach(([type, template]) => {
      assert.equal(isObject(template.example), true, type);
      CHANNELS.forEach((channel) => assert.equal(typeof template[channel], 'function', `${type} ${channel}`));
    });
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
      test(`renders ${type} in "${locale}" for every channel from its example and from an empty payload`, () => {
        [NOTIFICATION_TEMPLATES[type].example, {}].forEach((payload, index) => {
          const label = `${type} ${locale} ${index === 0 ? 'example' : 'empty'}`;

          assertWebMessage(renderWeb(type, payload, locale), label);
          assertEmailMessage(renderEmail(type, payload, locale), { locale, label });
        });
      });
    });

    test(`writes ${type} in a language of its own for each locale`, () => {
      const subjects = LOCALES.map((locale) => renderEmail(type, NOTIFICATION_TEMPLATES[type].example, locale).subject);
      const titles = LOCALES.map((locale) => renderWeb(type, {}, locale).title);

      assert.equal(new Set(subjects).size, LOCALES.length);
      assert.equal(new Set(titles).size, LOCALES.length);
    });

    test(`renders ${type} from a payload of any shape without throwing`, () => {
      const misshapen = {
        firstName: 42,
        providerName: {},
        ip: [],
        linkedAt: true,
      };
      const payloads = [null, undefined, 'payload', [], misshapen];

      payloads.forEach((payload) => {
        assertWebMessage(renderWeb(type, payload), String(payload));
        assertEmailMessage(renderEmail(type, payload), { locale: LOCALE.EN, label: String(payload) });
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
