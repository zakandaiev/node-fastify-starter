import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import { composeTelegram } from '#core/notification/telegram.js';
import { TELEGRAM_MAX_LENGTH } from '#core/telegram/bot-api.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const CONFIG = createTestConfig();
const SITE_URL = 'https://app.test';
const SESSIONS_PATH = '/settings/sessions';

const FRONTEND_CONFIG = createTestConfig({ env: SITE_TEST_ENV });
const FRONTEND_URL = 'https://www.app.test';

const TITLE = 'New sign-in method linked';
const FIRST = 'Google was linked to your account.';
const SECOND = 'If it was not you, end the sessions you do not recognize.';
const COMPOSED = `<b>${TITLE}</b>\n\n${FIRST}\n\n${SECOND}`;

const UNSAFE_TEXT = '<b>Acme & "Co"</b> isn\'t <script>';
const ESCAPED_TEXT = '&lt;b&gt;Acme &amp; &quot;Co&quot;&lt;/b&gt; isn&#39;t &lt;script&gt;';

const ARGUMENTS_MESSAGE = 'composeTelegram(title, paragraphs, { url }) requires a title that is not blank and a list of paragraphs, each a string, null or undefined';
const PATH_MESSAGE = /^toSiteUrl\(path\) requires a path of the site/;

const OWN_TAG_REGEXP = /<\/?b>|<a href="[^"<>]*">|<\/a>/g;
const BARE_AMPERSAND_REGEXP = /&(?!(?:amp|lt|gt|quot|#39);)/;

function run(fn, config = CONFIG) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

function compose(...args) {
  return run(() => composeTelegram(...args));
}

function composeOn(host, ...args) {
  return run(() => composeTelegram(...args), createTestConfig({ env: { APP_HOST: host } }));
}

function assertNoStrayMarkup(text) {
  const plain = text.replace(OWN_TAG_REGEXP, '');

  assert.equal(/[<>]/.test(plain), false, text);
  assert.equal(BARE_AMPERSAND_REGEXP.test(plain), false, text);
}

describe('composeTelegram(): the text', () => {
  test('writes the title in bold and every paragraph after it, an empty line between them, as the one field "text"', () => {
    assert.deepEqual(compose(TITLE, [FIRST, SECOND]), { text: COMPOSED });
  });

  test('writes the title alone when there is no paragraph', () => {
    assert.deepEqual(compose(TITLE, []), { text: `<b>${TITLE}</b>` });
  });

  test('leaves out a paragraph that is null, undefined, empty or blank: a value a payload lacks', () => {
    assert.deepEqual(compose(TITLE, [null, FIRST, '', undefined, ' \n\t ', SECOND, null]), { text: COMPOSED });
  });

  test('keeps a paragraph as it is written, its lines and its spaces among it', () => {
    const facts = '  Time: November 28, 2026 at 12:15\nIP address: 203.0.113.7';

    assert.deepEqual(compose(TITLE, [facts]), { text: `<b>${TITLE}</b>\n\n${facts}` });
  });
});

describe('composeTelegram(): the escapes', () => {
  test('escapes the ampersand, the angle brackets and the quotes of the title and of every paragraph, which the HTML of Telegram reads as entities', () => {
    const { text } = compose(UNSAFE_TEXT, [UNSAFE_TEXT, FIRST]);

    assert.equal(text, `<b>${ESCAPED_TEXT}</b>\n\n${ESCAPED_TEXT}\n\n${FIRST}`);
    assertNoStrayMarkup(text);
  });

  test('escapes an entity written in a text, which then reads as it was written', () => {
    assert.equal(compose('&amp; &lt;', ['&#39;']).text, '<b>&amp;amp; &amp;lt;</b>\n\n&amp;#39;');
  });

  test('leaves no markup but its own in any text, with a link or without one', () => {
    const texts = [UNSAFE_TEXT, '<a href="https://evil.test">x</a>', '</b><b>', '&', 'a < b > c', '"\'&<>'];

    texts.forEach((value) => {
      [{}, { url: SESSIONS_PATH }].forEach((options) => assertNoStrayMarkup(compose(value, [value, value], options).text));
    });
  });
});

describe('composeTelegram(): the link', () => {
  test('makes the title a link to the page of the site at "url", the ampersand of its query escaped', () => {
    assert.deepEqual(compose(TITLE, [FIRST, SECOND], { url: SESSIONS_PATH }), {
      text: `<b><a href="${SITE_URL}${SESSIONS_PATH}">${TITLE}</a></b>\n\n${FIRST}\n\n${SECOND}`,
    });
    assert.equal(compose(TITLE, [], { url: '/search?q=a&page=2' }).text, `<b><a href="${SITE_URL}/search?q=a&amp;page=2">${TITLE}</a></b>`);
  });

  test('links the title to the page on the host of the frontend under APP_SITE_HOST, not on that of the API', () => {
    const { text } = run(() => composeTelegram(TITLE, [], { url: SESSIONS_PATH }), FRONTEND_CONFIG);

    assert.equal(text, `<b><a href="${FRONTEND_URL}${SESSIONS_PATH}">${TITLE}</a></b>`);
  });

  test('links to a host with a dot in its name, an IP address among them, with its port and its protocol', () => {
    const hosts = [['example.com', 'https://example.com'], ['example.com:8443', 'https://example.com:8443'], ['127.0.0.1:4173', 'https://127.0.0.1:4173']];

    hosts.forEach(([host, origin]) => {
      assert.equal(composeOn(host, TITLE, [], { url: SESSIONS_PATH }).text, `<b><a href="${origin}${SESSIONS_PATH}">${TITLE}</a></b>`, host);
    });
  });

  test('writes the title without a link for a host without a dot, such as localhost, which Telegram refuses a link to', () => {
    ['localhost', 'localhost:4173', 'intranet:8080'].forEach((host) => {
      assert.deepEqual(composeOn(host, TITLE, [FIRST, SECOND], { url: SESSIONS_PATH }), { text: COMPOSED }, host);
    });
  });

  test('writes the title without a link when "url" is null or left out', () => {
    [[], [{}], [{ url: null }], [{ url: undefined }]].forEach((options) => {
      assert.deepEqual(compose(TITLE, [FIRST, SECOND], ...options), { text: COMPOSED }, inspect(options));
    });
  });

  test('refuses a "url" that is no path of the site, also where it would write no link', () => {
    ['https://evil.test/', '//evil.test', 'settings/sessions', '', '/../admin', 42, {}].forEach((url) => {
      assert.throws(() => compose(TITLE, [], { url }), { name: 'TypeError', message: PATH_MESSAGE }, inspect(url));
      assert.throws(() => composeOn('localhost', TITLE, [], { url }), { name: 'TypeError', message: PATH_MESSAGE }, inspect(url));
    });
  });
});

describe('composeTelegram(): the length', () => {
  test('cuts nothing: a text past TELEGRAM_MAX_LENGTH comes back whole, and renderNotification refuses it', () => {
    const paragraph = 'a'.repeat(TELEGRAM_MAX_LENGTH);
    const { text } = compose(TITLE, [paragraph]);

    assert.equal(text, `<b>${TITLE}</b>\n\n${paragraph}`);
    assert.ok(text.length > TELEGRAM_MAX_LENGTH);
  });
});

describe('composeTelegram(): arguments', () => {
  test('requires a title that is not blank and a list of paragraphs, each a string, null or undefined', () => {
    const calls = [
      [],
      ['', []],
      ['  ', []],
      [null, []],
      [42, []],
      [TITLE],
      [TITLE, null],
      [TITLE, FIRST],
      [TITLE, { 0: FIRST }],
      [TITLE, [FIRST, 42]],
      [TITLE, [FIRST, {}]],
      [TITLE, [[FIRST]]],
    ];

    calls.forEach((args) => assert.throws(() => compose(...args), { name: 'TypeError', message: ARGUMENTS_MESSAGE }, inspect(args)));
  });
});
