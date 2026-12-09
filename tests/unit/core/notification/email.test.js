import { createContext, runInContext } from '#core/context/index.js';
import { createLogger } from '#core/logger/index.js';
import {
  composeEmail,
  EMAIL_BLOCK,
  renderEmailButton,
  renderEmailCode,
  renderEmailFacts,
  renderEmailParagraph,
  wrapEmailHtml,
  wrapEmailText,
} from '#core/notification/email.js';
import { LOCALE } from '#enums/locale.js';
import { createTestConfig, SITE_TEST_ENV } from '#root/tests/helper/config.js';
import { UNKNOWN_REGIONAL_LOCALE } from '#root/tests/helper/notification.js';
import { escapeHtml } from '#utils/string.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const CONFIG = createTestConfig();
const SITE_URL = 'https://app.test';
const HOST = 'app.test';

const FRONTEND_HOST = 'www.app.test';
const FRONTEND_CONFIG = createTestConfig({ env: SITE_TEST_ENV });

const UNSAFE_TEXT = '<b>Acme & "Co"</b> isn\'t <script>';
const ESCAPED_TEXT = '&lt;b&gt;Acme &amp; &quot;Co&quot;&lt;/b&gt; isn&#39;t &lt;script&gt;';

const CODE = '048213';

function writeFooters(host) {
  return Object.freeze({
    [LOCALE.EN]: `This is an automatic email from ${host}, there is no need to reply to it.`,
    [LOCALE.UK]: `Це автоматичний лист від ${host}, відповідати на нього не потрібно.`,
  });
}

const FOOTERS = writeFooters(HOST);

const LINE_BREAK = '\n';

function run(fn, config = CONFIG) {
  return runInContext(createContext({ config, log: createLogger(config.logger) }), fn);
}

function readFooter(locale) {
  return FOOTERS[locale] ?? wrapEmailText('', '', { locale }).split(LINE_BREAK).at(-1);
}

function countOf(text, part) {
  return text.split(part).length - 1;
}

describe('renderEmailParagraph()', () => {
  test('escapes its text', () => {
    const html = renderEmailParagraph(UNSAFE_TEXT);

    assert.match(html, /^<p style="[^"]+">/);
    assert.equal(html.includes(ESCAPED_TEXT), true);
    assert.equal(html.includes('<script>'), false);
  });
});

describe('renderEmailButton()', () => {
  test('paints the cell with bgcolor and the link itself, and escapes the label and the address', () => {
    const html = renderEmailButton(UNSAFE_TEXT, `${SITE_URL}/search?q=a&page=2`);

    assert.match(html, /^<table role="presentation"/);
    assert.match(html, /<td align="center" bgcolor="#[0-9A-F]{6}" style="[^"]*background:#[0-9A-F]{6}/);
    assert.equal(html.includes(`href="${SITE_URL}/search?q=a&amp;page=2"`), true);
    assert.match(html, /<a [^>]*style="[^"]*color:#[0-9A-F]{6}/);
    assert.equal(html.includes(`>${ESCAPED_TEXT}</a>`), true);
  });

  test('refuses an address that is not an absolute web address', () => {
    // eslint-disable-next-line no-script-url -- the address of a script is what a button must refuse.
    ['/settings', 'javascript:alert(1)', 'mailto:anna@example.com', 'https://user:secret@app.test/', '', null].forEach((url) => {
      assert.throws(() => renderEmailButton('Open', url), TypeError, String(url));
    });
  });
});

describe('renderEmailCode()', () => {
  test('writes the code as one paragraph that holds it alone and unbroken, so that it is copied as it is typed', () => {
    assert.match(renderEmailCode(CODE), new RegExp(`^<p style="[^"]+">${CODE}</p>$`));
  });

  test('escapes the code', () => {
    const html = renderEmailCode(UNSAFE_TEXT);

    assert.equal(html.includes(`>${ESCAPED_TEXT}</p>`), true);
    assert.equal(html.includes('<script>'), false);
  });

  test('refuses a code that is no text or an empty one: a number would lose its leading zero', () => {
    [Number(CODE), '', null, undefined, [CODE], { code: CODE }].forEach((code) => {
      assert.throws(() => renderEmailCode(code), TypeError, String(code));
    });
  });
});

describe('renderEmailFacts()', () => {
  test('writes a row of a label and a value for each fact, both escaped', () => {
    const html = renderEmailFacts([
      { label: 'Method', value: UNSAFE_TEXT },
      { label: 'IP <address>', value: '203.0.113.7' },
    ]);

    assert.equal(countOf(html, '<tr>'), 2);
    assert.equal(html.includes(`>${ESCAPED_TEXT}</td>`), true);
    assert.equal(html.includes('>IP &lt;address&gt;</td>'), true);
  });

  test('leaves out a fact without a value, and writes nothing without any', () => {
    const html = renderEmailFacts([
      { label: 'Method', value: 'Google' },
      { label: 'Time', value: null },
      { label: 'IP address', value: undefined },
      { label: 'Place', value: '' },
    ]);

    assert.equal(countOf(html, '<tr>'), 1);
    assert.equal(html.includes('Time'), false);
    assert.equal(renderEmailFacts([{ label: 'Time', value: null }]), '');
    assert.equal(renderEmailFacts([]), '');
  });

  test('refuses what is no list of facts', () => {
    [null, undefined, 'facts', { label: 'Method', value: 'Google' }].forEach((rows) => {
      assert.throws(() => renderEmailFacts(rows), TypeError, String(rows));
    });
  });
});

describe('wrapEmailHtml()', () => {
  test('is a whole document in the language of the recipient, with its title and the body as it is given', () => {
    run(() => {
      const body = '<p>Body of the email</p>';
      const html = wrapEmailHtml('Welcome', body, { locale: LOCALE.UK });

      assert.match(html, /^<!DOCTYPE html>\n<html lang="uk">\n<head>\n<meta charset="utf-8">/);
      assert.match(html, /<\/body>\n<\/html>$/);
      assert.equal(html.includes('<title>Welcome</title>'), true);
      assert.equal(html.includes('>Welcome</h1>'), true);
      assert.equal(html.includes(body), true);
    });
  });

  test('escapes the title in <title> and in the heading', () => {
    run(() => {
      const html = wrapEmailHtml(UNSAFE_TEXT, '', { locale: LOCALE.EN });

      assert.equal(html.includes(`<title>${ESCAPED_TEXT}</title>`), true);
      assert.equal(html.includes(`>${ESCAPED_TEXT}</h1>`), true);
      assert.equal(html.includes('<script>'), false);
    });
  });

  test('lays out a light card of nested tables, at most 600 pixels wide, that a media query narrows', () => {
    run(() => {
      const html = wrapEmailHtml('Welcome', '', { locale: LOCALE.EN });
      const [, style] = /<style>([\s\S]*?)<\/style>/.exec(html);

      assert.equal(countOf(html, '<style>'), 1);
      assert.equal(countOf(html, '<table role="presentation"') >= 2, true);
      assert.match(html, /max-width:600px/);
      assert.match(html, /<!--\[if mso\]><table [^>]*width="600"/);
      assert.match(style, /@media only screen and \(max-width:600px\)\{/);
      assert.match(style, /!important/);
      assert.match(style, /color-scheme:light/);
      assert.match(html, /<meta name="color-scheme" content="light">/);
      assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    });
  });

  test('has the name of the app in its header and the footer of an automatic email in the locale, those of the core word for word', () => {
    run(() => {
      Object.values(LOCALE).forEach((locale) => {
        const html = wrapEmailHtml('Welcome', '', { locale });
        const footer = readFooter(locale);

        assert.equal(html.includes(`>${escapeHtml(CONFIG.app.nameFormatted)}</td>`), true, locale);
        assert.notEqual(footer.trim(), '', locale);
        assert.equal(html.includes(escapeHtml(footer)), true, locale);
      });
    });
  });

  test('takes the default locale for one the templates are not written in', () => {
    run(() => {
      const html = wrapEmailHtml('Welcome', '', { locale: UNKNOWN_REGIONAL_LOCALE });

      assert.match(html, /<html lang="en">/);
      assert.equal(html.includes(FOOTERS[LOCALE.EN]), true);
    });
  });

  test('holds nothing that clients of email drop: no SVG, image backgrounds, web fonts or scripts', () => {
    run(() => {
      const html = wrapEmailHtml('Welcome', '', { locale: LOCALE.EN });

      [/<svg/i, /background-image/i, /url\(/i, /@font-face/i, /<link/i, /<script/i].forEach((pattern) => {
        assert.doesNotMatch(html, pattern);
      });
    });
  });

  test('refuses a body that is no HTML text', () => {
    run(() => {
      [null, undefined, 42, ['<p>Body</p>']].forEach((body) => assert.throws(() => wrapEmailHtml('Welcome', body), TypeError));
    });
  });
});

describe('wrapEmailText()', () => {
  test('puts the title first and the footer last, a line below the delimiter of a signature, those of the core word for word', () => {
    run(() => {
      Object.values(LOCALE).forEach((locale) => {
        const footer = readFooter(locale);

        assert.notEqual(footer.trim(), '', locale);
        assert.equal(wrapEmailText('Welcome', 'Body of the email', { locale }), `Welcome\n\nBody of the email\n\n-- \n${footer}`, locale);
      });
    });
  });
});

describe('composeEmail()', () => {
  const BLOCKS = Object.freeze([
    { type: EMAIL_BLOCK.PARAGRAPH, text: UNSAFE_TEXT },
    {
      type: EMAIL_BLOCK.FACTS,
      rows: [
        { label: 'Method', value: 'Google' },
        { label: 'Time', value: null },
        { label: 'IP address', value: '203.0.113.7' },
      ],
    },
    { type: EMAIL_BLOCK.BUTTON, label: 'It was not me', url: `${SITE_URL}/settings/sessions?from=email&x=1` },
  ]);

  test('gives the subject, the plain text and the HTML of the same blocks', () => {
    run(() => {
      const email = composeEmail('New sign-in method', BLOCKS, { locale: LOCALE.EN });
      const url = `${SITE_URL}/settings/sessions?from=email&x=1`;

      assert.equal(email.subject, 'New sign-in method');
      assert.equal(email.text, [
        'New sign-in method',
        UNSAFE_TEXT,
        'Method: Google\nIP address: 203.0.113.7',
        `It was not me: ${url}`,
        `-- \n${FOOTERS[LOCALE.EN]}`,
      ].join('\n\n'));
      assert.equal(email.html.includes(ESCAPED_TEXT), true);
      assert.equal(email.html.includes(`href="${escapeHtml(url)}"`), true);
      assert.equal(email.html.includes('>Google</td>'), true);
      assert.equal(email.html.includes('Time'), false);
    });
  });

  test('writes a block of a code as a paragraph of its own in the plain text and as the element of renderEmailCode() in the HTML', () => {
    run(() => {
      const email = composeEmail('Confirm your email', [
        { type: EMAIL_BLOCK.PARAGRAPH, text: 'Type this code:' },
        { type: EMAIL_BLOCK.CODE, code: CODE },
        { type: EMAIL_BLOCK.PARAGRAPH, text: 'It expires soon.' },
      ], { locale: LOCALE.EN });

      assert.equal(email.text, [
        'Confirm your email',
        'Type this code:',
        CODE,
        'It expires soon.',
        `-- \n${FOOTERS[LOCALE.EN]}`,
      ].join('\n\n'));
      assert.equal(email.html.includes(`${renderEmailParagraph('Type this code:')}${renderEmailCode(CODE)}${renderEmailParagraph('It expires soon.')}`), true);
    });
  });

  test('refuses a block of a code without a code it can write', () => {
    run(() => {
      [{ type: EMAIL_BLOCK.CODE }, { type: EMAIL_BLOCK.CODE, code: Number(CODE) }, { type: EMAIL_BLOCK.CODE, code: '' }].forEach((block) => {
        assert.throws(() => composeEmail('Title', [block], { locale: LOCALE.EN }), TypeError, JSON.stringify(block));
      });
    });
  });

  test('leaves the plain text of a block without content out', () => {
    run(() => {
      const email = composeEmail('Title', [{ type: EMAIL_BLOCK.FACTS, rows: [{ label: 'Time', value: null }] }], { locale: LOCALE.EN });

      assert.equal(email.text, `Title\n\n-- \n${FOOTERS[LOCALE.EN]}`);
    });
  });

  test('names the host of the frontend under APP_SITE_HOST in the footer of the text and of the HTML, not that of the API', () => {
    run(() => {
      Object.entries(writeFooters(FRONTEND_HOST)).forEach(([locale, footer]) => {
        const email = composeEmail('Title', [], { locale });

        assert.equal(email.text, `Title\n\n-- \n${footer}`, locale);
        assert.equal(email.html.includes(escapeHtml(footer)), true, locale);
      });
    }, FRONTEND_CONFIG);
  });

  test('refuses a block of no known type and what is no list of blocks', () => {
    run(() => {
      [[{ type: 'image', url: `${SITE_URL}/logo.png` }], [{ type: 'constructor' }], [null], 'blocks', null].forEach((blocks) => {
        assert.throws(() => composeEmail('Title', blocks, { locale: LOCALE.EN }), TypeError, String(blocks));
      });
    });
  });
});
