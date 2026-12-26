import {
  PHONE_E164_MAX_LENGTH,
  PHONE_RAW_MAX_LENGTH,
  capitalize,
  convertStringToBytes,
  cutAddressTail,
  cutAddressTails,
  decodeXmlEntities,
  escapeHtml,
  escapeLikePattern,
  escapeRegExp,
  fillTemplate,
  formatBytes,
  mask,
  maskEmail,
  normalizeEmail,
  normalizeEmailDomain,
  normalizePhone,
  stripHtml,
  toMailbox,
  toPunycodeEmail,
  toTrimmedText,
  truncate,
} from '#utils/string.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const HOSTILE_REPEATS = 100000;
const TIME_LIMIT_MS = 1000;
const MICROSECONDS_IN_MS = 1000;

const INTERNATIONAL = Object.freeze({ isInternational: true });
const E164_PHONE = '+380671234567';
const PHONE_COLUMN_LENGTH = 16;
const OPTIONS_MESSAGE = 'normalizePhone(value, options) requires options to be a plain object';

const GRIN = '\u{1F600}';
const FAMILY = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}';
const FLAG = '\u{1F1FA}\u{1F1E6}';
const TONED_THUMB = '\u{1F44D}\u{1F3FD}';
const KEYCAP = '1\u{FE0F}\u{20E3}';
const E_ACUTE_DECOMPOSED = 'e\u{301}';

const REGEXP_SYNTAX_CHARACTERS = Object.freeze(['\\', '^', '$', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/']);

const LITERAL_PATTERNS = Object.freeze([
  ['a.b', 'axb'],
  ['(x)', 'x'],
  ['[a-z]+', 'abc'],
  ['^start$', 'start'],
  ['a|b', 'a'],
  ['x{1,2}', 'xx'],
  ['a+', 'aa'],
  ['colou?r', 'color'],
  ['C:\\path\\file.txt', 'C:\\path\\fileXtxt'],
  ['https://example.com/a?b=1', 'https://example.com/b=1'],
  ['user-name_1', 'user-name_2'],
  [`Привіт.${GRIN}`, `Привіт!${GRIN}`],
  [REGEXP_SYNTAX_CHARACTERS.join(''), ''],
]);

const EMAIL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <style>
    @media (max-width: 600px) { .card > td { padding: 16px !important; } }
  </style>
</head>
<body>
  <!--[if mso]><table role="presentation"><tr><td><![endif]-->
  <table class="card">
    <tr>
      <td>
        <h1>Confirm your email</h1>
        <p>Hello, <b>Anna</b>!</p>
        <p>Your code:&nbsp;<strong>123456</strong>.<br>It expires in 10&nbsp;minutes.</p>
        <p><a href="https://example.com/verify?a=1&amp;b=2" title="Open &gt; confirm">Confirm</a></p>
      </td>
    </tr>
  </table>
  <!--[if mso]></td></tr></table><![endif]-->
  <p class="footer">This is an automatic email, please do not reply.</p>
</body>
</html>`;

const HOSTILE_HTML = [
  ['an unclosed "<script" repeated', '<script'.repeat(HOSTILE_REPEATS), ''],
  ['an opening "<script>" repeated', '<script>'.repeat(HOSTILE_REPEATS), ''],
  ['a script with closing tags that never end', `<script>${'</script '.repeat(HOSTILE_REPEATS)}`, ''],
  ['a script with almost closing tags', `<script>${'</scrip'.repeat(HOSTILE_REPEATS)}`, ''],
  ['a style with almost closing tags', `<style>${'</styl'.repeat(HOSTILE_REPEATS)}`, ''],
  ['a lone "<" repeated', '<'.repeat(HOSTILE_REPEATS), '<'.repeat(HOSTILE_REPEATS)],
  ['"<<<<" repeated', '<<<<'.repeat(HOSTILE_REPEATS), '<<<<'.repeat(HOSTILE_REPEATS)],
  ['an unclosed comment', `<!--${'x'.repeat(HOSTILE_REPEATS)}`, ''],
  ['an opening "<!--" repeated', '<!--'.repeat(HOSTILE_REPEATS), ''],
  ['an unclosed tag repeated', '<a '.repeat(HOSTILE_REPEATS), ''],
  ['an unclosed attribute quote repeated', '<a title="'.repeat(HOSTILE_REPEATS), ''],
  ['an unclosed end tag repeated', '</'.repeat(HOSTILE_REPEATS), ''],
  ['a tag with a huge number of attributes', `<a ${'a=">" '.repeat(HOSTILE_REPEATS)}>text`, 'text'],
  ['a huge number of tags', '<p>a</p>'.repeat(HOSTILE_REPEATS), Array(HOSTILE_REPEATS).fill('a').join(' ')],
  ['deeply nested tags', `${'<div>'.repeat(HOSTILE_REPEATS)}text${'</div>'.repeat(HOSTILE_REPEATS)}`, 'text'],
  ['an unfinished entity repeated', '&amp'.repeat(HOSTILE_REPEATS), '&amp'.repeat(HOSTILE_REPEATS)],
  ['whitespace only', ' \n'.repeat(HOSTILE_REPEATS), ''],
];

const SIZE_FORMAT_REFUSAL = 'convertStringToBytes(value) requires a non-negative number with a unit B, KB, MB, GB or TB, such as "5MB" or "1.5 GB"';
const SIZE_RANGE_REFUSAL = 'convertStringToBytes(value) requires a size of at most Number.MAX_SAFE_INTEGER bytes';

const LIKE_TOKEN_REGEXP = /\\(.)|[%_]|[^\\%_]+/gsu;
const LIKE_WILDCARDS = new Map([['%', '.*'], ['_', '.']]);

function measure(fn) {
  const startedAt = performance.now();
  const result = fn();

  return { result, elapsedMs: performance.now() - startedAt };
}

function likeToRegExp(pattern) {
  const source = pattern.replace(LIKE_TOKEN_REGEXP, (match, escaped) => LIKE_WILDCARDS.get(match) ?? escapeRegExp(escaped ?? match));

  return new RegExp(`^${source}$`, 'su');
}

function assertSizeRefused(values, refusal = SIZE_FORMAT_REFUSAL) {
  values.forEach((value) => {
    assert.throws(() => convertStringToBytes(value), { name: 'TypeError', message: `${refusal}: received ${inspect(value)}` }, inspect(value));
  });
}

describe('escapeHtml', () => {
  test('replaces the five characters that are markup in text and in a quoted attribute value', () => {
    assert.equal(escapeHtml('&'), '&amp;');
    assert.equal(escapeHtml('<'), '&lt;');
    assert.equal(escapeHtml('>'), '&gt;');
    assert.equal(escapeHtml('"'), '&quot;');
    assert.equal(escapeHtml("'"), '&#39;');
    assert.equal(
      escapeHtml('<a href="/?a=1&b=2">Tom & Jerry\'s</a>'),
      '&lt;a href=&quot;/?a=1&amp;b=2&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;',
    );
  });

  test('leaves no markup character in the result, so it cannot open a tag or close an attribute', () => {
    const escaped = escapeHtml('"><script>alert(\'x\')</script><img src=x onerror="y">');

    assert.doesNotMatch(escaped, /[<>"']/);
    assert.match(escaped, /^(?:[^&]|&(?:amp|lt|gt|quot|#39);)*$/);
  });

  test('escapes an ampersand that already starts an entity: escaping twice shows the entity as text', () => {
    assert.equal(escapeHtml('&amp;'), '&amp;amp;');
    assert.equal(escapeHtml(escapeHtml('<')), '&amp;lt;');
  });

  test('leaves every other character as is', () => {
    const text = 'Привіт, 世界! 😀 `a=b` /path\\ \n\t {x} [y] (z) #$%*+,-.:;?@^_|~';

    assert.equal(escapeHtml(text), text);
    assert.equal(escapeHtml(''), '');
  });

  test('turns null and undefined into an empty string and converts other values', () => {
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
    assert.equal(escapeHtml(0), '0');
    assert.equal(escapeHtml(false), 'false');
    assert.equal(escapeHtml(['<b>']), '[&quot;&lt;b&gt;&quot;]');
    assert.equal(escapeHtml({ name: "O'Neil" }), '{&quot;name&quot;:&quot;O&#39;Neil&quot;}');
  });

  test('escapes a huge hostile string in linear time', () => {
    const { result, elapsedMs } = measure(() => escapeHtml('<&>"\''.repeat(HOSTILE_REPEATS * 2)));

    assert.equal(result, '&lt;&amp;&gt;&quot;&#39;'.repeat(HOSTILE_REPEATS * 2));
    assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
  });
});

describe('escapeRegExp', () => {
  test('escapes every syntax character of a regular expression with a backslash', () => {
    REGEXP_SYNTAX_CHARACTERS.forEach((char) => {
      assert.equal(escapeRegExp(char), `\\${char}`, char);
    });

    assert.equal(escapeRegExp(REGEXP_SYNTAX_CHARACTERS.join('')), REGEXP_SYNTAX_CHARACTERS.map((char) => `\\${char}`).join(''));
  });

  test('gives a pattern that, compiled with the "u" flag, matches its input literally and nothing else', () => {
    LITERAL_PATTERNS.forEach(([input, nearMiss]) => {
      const pattern = new RegExp(`^${escapeRegExp(input)}$`, 'u');

      assert.equal(pattern.test(input), true, input);
      assert.equal(pattern.test(nearMiss), false, nearMiss);
    });
  });

  test('leaves letters, digits and every other character readable, a leading letter or digit included', () => {
    const text = `Hello World 123 Привіт 世界 ${GRIN} -_,:;=!#@%&~\`'"<>`;

    assert.equal(escapeRegExp(text), text);
    assert.equal(escapeRegExp('abc'), 'abc');
    assert.equal(escapeRegExp('1st'), '1st');
    assert.equal(escapeRegExp(''), '');
    assert.equal(escapeRegExp('a.b'), 'a\\.b');
  });

  test('turns null and undefined into an empty string and converts other values', () => {
    assert.equal(escapeRegExp(null), '');
    assert.equal(escapeRegExp(undefined), '');
    assert.equal(escapeRegExp(1.5), '1\\.5');
    assert.equal(escapeRegExp(['a.b']), '\\["a\\.b"\\]');
  });

  test('escapes a huge hostile string in linear time', () => {
    const { result, elapsedMs } = measure(() => escapeRegExp('.*+?'.repeat(HOSTILE_REPEATS)));

    assert.equal(result, '\\.\\*\\+\\?'.repeat(HOSTILE_REPEATS));
    assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
  });
});

describe('escapeLikePattern', () => {
  test('puts a backslash before the backslash, the percent sign and the underscore', () => {
    assert.equal(escapeLikePattern('\\'), '\\\\');
    assert.equal(escapeLikePattern('%'), '\\%');
    assert.equal(escapeLikePattern('_'), '\\_');
    assert.equal(escapeLikePattern('50%_off\\now'), '50\\%\\_off\\\\now');
    assert.equal(escapeLikePattern('\\%'), '\\\\\\%');
  });

  test('gives a pattern that, read as LIKE reads it, matches its input literally and nothing else', () => {
    [['100%', '1000'], ['a_b', 'axb'], ['C:\\dir', 'C:dir'], ['\\%_', '\\x_'], [`Привіт ${GRIN}`, 'Привіт']].forEach(([input, nearMiss]) => {
      const pattern = likeToRegExp(escapeLikePattern(input));

      assert.equal(pattern.test(input), true, input);
      assert.equal(pattern.test(nearMiss), false, nearMiss);
    });
  });

  test('leaves every other character as is, quotes and the regexp syntax among them', () => {
    const text = `Привіт, 世界! ${GRIN} 'quoted' "double" \`tick\` [a-z]* ^$.+?(){}|/ #-:;=@~`;

    assert.equal(escapeLikePattern(text), text);
    assert.equal(escapeLikePattern(''), '');
  });

  test('requires a string: a filter value of another type is a bug of the route', () => {
    [null, undefined, 5, true, ['%'], {}].forEach((value) => {
      assert.throws(() => escapeLikePattern(value), { name: 'TypeError', message: /^escapeLikePattern\(value\) requires a string/ });
    });
  });

  test('escapes a huge hostile string in linear time', () => {
    const { result, elapsedMs } = measure(() => escapeLikePattern('\\%_'.repeat(HOSTILE_REPEATS)));

    assert.equal(result, '\\\\\\%\\_'.repeat(HOSTILE_REPEATS));
    assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
  });
});

describe('stripHtml', () => {
  test('drops tags and keeps their text', () => {
    assert.equal(stripHtml('<p>Hello <b>world</b>!</p>'), 'Hello world!');
    assert.equal(stripHtml('<DIV CLASS="x"><IMG SRC="a.png"/>Text</DIV>'), 'Text');
    assert.equal(stripHtml('<p\n  class="lead"\n>multi\nline</p\n>'), 'multi line');
    assert.equal(stripHtml('plain text'), 'plain text');
    assert.equal(stripHtml(''), '');
  });

  test('leaves a space where a block ended, so the words of neighbouring blocks do not merge', () => {
    assert.equal(stripHtml('<p>one</p><p>two</p>'), 'one two');
    assert.equal(stripHtml('line one<br>line two<br/>line three'), 'line one line two line three');
    assert.equal(stripHtml('<ul><li>one</li><li>two</li></ul>'), 'one two');
    assert.equal(stripHtml('<tr><td>a</td><td>b</td></tr>'), 'a b');
    assert.equal(stripHtml('<h1>Title</h1>Text<my-card>custom</my-card>'), 'Title Text custom');
  });

  test('joins the text around an inline tag, so a word and its punctuation stay together', () => {
    assert.equal(stripHtml('<b>Hello</b>, <a href="/world">world</a>.'), 'Hello, world.');
    assert.equal(stripHtml('H<sub>2</sub>O'), 'H2O');
    assert.equal(stripHtml('<span>un</span><EM>break</EM>able'), 'unbreakable');
    assert.equal(stripHtml('super<wbr/>cali<wbr>fragilistic'), 'supercalifragilistic');
    assert.equal(stripHtml('<i>one</i> <i>two</i>'), 'one two');
  });

  test('drops script and style blocks together with their content', () => {
    assert.equal(stripHtml('before<script>if (a < b) { html = "</div>"; }</script>after'), 'before after');
    assert.equal(stripHtml('<style>p > a { color: red; }</style>text'), 'text');
    assert.equal(stripHtml('<SCRIPT type="text/javascript">alert(1)</SCRIPT >text'), 'text');
    assert.equal(stripHtml('<style media="screen">a{}</STYLE\n>text'), 'text');
    assert.equal(stripHtml('<script data-end="</script>">alert(1)</script>text'), 'text');
    assert.equal(stripHtml('<script src="a.js"/>alert(1)</script>text'), 'text');
  });

  test('ends a script or a style only at its own closing tag', () => {
    assert.equal(stripHtml('<script>a</scriptx>b</style>c</script>text'), 'text');
    assert.equal(stripHtml('<style>a</script>b</ style>c</style>text'), 'text');
  });

  test('takes a closing tag without its opening one for a tag, not for the start of a block', () => {
    assert.equal(stripHtml('one</script>two</style>three'), 'one two three');
  });

  test('reads a tag name to its end: a custom element is not the tag its name starts with', () => {
    assert.equal(stripHtml('<script-loader>text</script-loader>'), 'text');
    assert.equal(stripHtml('one<b-card>two</b-card>three'), 'one two three');
  });

  test('drops comments, conditional ones included', () => {
    assert.equal(stripHtml('one<!-- <b>two</b> > three -->four'), 'onefour');
    assert.equal(stripHtml('<!--[if mso]><table><tr><td>mso</td></tr></table><![endif]-->text'), 'text');
    assert.equal(stripHtml('<!--[if !mso]><!-->text<!--<![endif]-->'), 'text');
    assert.equal(stripHtml('<!---->one<!-->two<!--->three'), 'onetwothree');
  });

  test('drops a doctype, a processing instruction and an empty end tag', () => {
    assert.equal(stripHtml('<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN"><?xml version="1.0"?>text</>'), 'text');
  });

  test('reads ">" inside a quoted attribute value as a part of the value', () => {
    assert.equal(stripHtml('<a title="1 > 0">link</a>'), 'link');
    assert.equal(stripHtml("<a title='1 > 0' href=/x>link</a>"), 'link');
    assert.equal(stripHtml('<a title = "Settings -> Profile">link</a>'), 'link');
    assert.equal(stripHtml('<img alt="a > b" src="a.png">text'), 'text');
    assert.equal(stripHtml('<a title="it\'s > that">link</a>'), 'link');
  });

  test('takes a quote for the start of a value only after "="', () => {
    assert.equal(stripHtml('<a href=/x title=don\'t>link</a> and it\'s fine'), "link and it's fine");
    assert.equal(stripHtml('<p class="a"">one "two" three</p>'), 'one "two" three');
  });

  test('keeps "<" that does not open a tag', () => {
    assert.equal(stripHtml('a < b and c > d'), 'a < b and c > d');
    assert.equal(stripHtml('I <3 you'), 'I <3 you');
    assert.equal(stripHtml('1<2, x <= y, <<'), '1<2, x <= y, <<');
    assert.equal(stripHtml('<\u{17F}cript>'), '<\u{17F}cript>');
  });

  test('drops whatever follows an unclosed tag, comment or script, as a browser does', () => {
    assert.equal(stripHtml('text <b'), 'text');
    assert.equal(stripHtml('text<!-- never closed <p>more</p>'), 'text');
    assert.equal(stripHtml('text<script>alert(1)'), 'text');
    assert.equal(stripHtml('text<style>a{}</style'), 'text');
    assert.equal(stripHtml('text<a title="never closed>more</a> more'), 'text');
  });

  test('decodes the entities of escapeHtml and a no-break space', () => {
    assert.equal(stripHtml('5 &gt; 3 &amp;&amp; 1 &lt; 2'), '5 > 3 && 1 < 2');
    assert.equal(stripHtml('&quot;quoted&quot; &#39;single&#39;'), '"quoted" \'single\'');
    assert.equal(stripHtml('10&nbsp;minutes'), '10 minutes');
  });

  test('decodes an entity once', () => {
    assert.equal(stripHtml('&amp;lt;'), '&lt;');
    assert.equal(stripHtml('&amp;amp;'), '&amp;');
    assert.equal(stripHtml('&amp;nbsp;'), '&nbsp;');
  });

  test('leaves any other entity, an unfinished one and one in another case as text', () => {
    const text = '&copy; &mdash; &#169; &#x27; &#039; &amp &AMP; &';

    assert.equal(stripHtml(text), text);
  });

  test('does not build an entity out of pieces that a tag separated', () => {
    assert.equal(stripHtml('&am<b></b>p;'), '&amp;');
  });

  test('restores what escapeHtml escaped', () => {
    const text = '<a href="/?a=1&b=2">Tom & Jerry\'s</a>';

    assert.equal(stripHtml(escapeHtml(text)), text);
  });

  test('collapses runs of whitespace, no-break spaces included, and trims', () => {
    assert.equal(stripHtml('  one \n\n\t two &nbsp;&nbsp; three\u{A0}\u{A0}four  '), 'one two three four');
    assert.equal(stripHtml('<p>  </p>\n<p>\t</p>'), '');
  });

  test('is not a sanitizer: an escaped tag comes back as a tag and has to be escaped again before it goes into HTML', () => {
    const text = stripHtml('<p>&lt;img src=x onerror=alert(1)&gt;</p>');

    assert.equal(text, '<img src=x onerror=alert(1)>');
    assert.equal(escapeHtml(text), '&lt;img src=x onerror=alert(1)&gt;');
  });

  test('is not a sanitizer: the text around a dropped tag can form a tag', () => {
    assert.equal(stripHtml('<<b>script>alert(1)<</b>/script>'), '<script>alert(1)</script>');
  });

  test('turns the HTML of an email into its text alternative', () => {
    assert.equal(
      stripHtml(EMAIL_HTML),
      'Confirm your email Hello, Anna! Your code: 123456. It expires in 10 minutes. Confirm This is an automatic email, please do not reply.',
    );
  });

  test('turns null and undefined into an empty string and converts other values', () => {
    assert.equal(stripHtml(null), '');
    assert.equal(stripHtml(undefined), '');
    assert.equal(stripHtml(5), '5');
    assert.equal(stripHtml(['<b>bold</b>']), '["bold"]');
  });

  HOSTILE_HTML.forEach(([title, html, expected]) => {
    test(`reads ${title} in linear time`, () => {
      const { result, elapsedMs } = measure(() => stripHtml(html));

      assert.equal(result, expected);
      assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
    });
  });
});

describe('decodeXmlEntities', () => {
  test('decodes the five entities XML predefines', () => {
    assert.equal(decodeXmlEntities('&amp; &lt; &gt; &quot; &apos;'), '& < > " \'');
    assert.equal(decodeXmlEntities('<Key>a&amp;b&lt;c&gt;.png</Key>'), '<Key>a&b<c>.png</Key>');
  });

  test('decodes a reference to a character, decimal or hex in either case of its digits, as S3 and MinIO write them', () => {
    assert.equal(decodeXmlEntities('&#34;9b2cf535f27731c974343645a3985328&#34;'), '"9b2cf535f27731c974343645a3985328"');
    assert.equal(decodeXmlEntities('&#39;&#x9;&#xA;&#xD;&#13;&#10;'), '\'\t\n\r\r\n');
    assert.equal(decodeXmlEntities('&#x22;&#x2a;&#x2A;&#0034;&#x0022;'), '"**""');
  });

  test('decodes a character outside the basic plane into its surrogate pair', () => {
    assert.equal(decodeXmlEntities('&#x1F600; &#128512;'), `${GRIN} ${GRIN}`);
    assert.equal(decodeXmlEntities('&#x10FFFF;'), String.fromCodePoint(0x10FFFF));
  });

  test('leaves a reference to what XML 1.0 does not call a character as written: NUL, a control, a surrogate, U+FFFE, U+FFFF, past U+10FFFF', () => {
    const text = '&#0; &#x0; &#1; &#x1F; &#xD800; &#xDFFF; &#55296; &#xFFFE; &#xFFFF; &#x110000; &#1114112; &#99999999999999999999;';

    assert.equal(decodeXmlEntities(text), text);
  });

  test('leaves any other entity, one in another case, an unfinished one and a malformed reference as written', () => {
    const text = '&nbsp; &copy; &AMP; &Quot; &amp &lt &#34 &#; &#x; &#X22; &#xG; &#-1; &#+34; &# 34; &#12a; & &&';

    assert.equal(decodeXmlEntities(text), text);
  });

  test('decodes once: an escaped entity becomes the entity, not the character', () => {
    assert.equal(decodeXmlEntities('&amp;lt; &amp;#34; &amp;amp;'), '&lt; &#34; &amp;');
    assert.equal(decodeXmlEntities('&#38;lt;'), '&lt;');
  });

  test('leaves a text without entities as it is', () => {
    assert.equal(decodeXmlEntities(''), '');
    assert.equal(decodeXmlEntities('0194c3a2-7b1e-7f00-8000-0123456789ab.webp'), '0194c3a2-7b1e-7f00-8000-0123456789ab.webp');
  });

  test('requires a string', () => {
    [null, undefined, 34, ['&amp;'], Buffer.from('&amp;'), { toString: () => '&amp;' }].forEach((value) => {
      assert.throws(() => decodeXmlEntities(value), { name: 'TypeError', message: 'decodeXmlEntities(text) requires a string' }, inspect(value));
    });
  });

  test('reads a hostile text in linear time: unfinished references and long runs of digits', () => {
    [`&#${'1'.repeat(HOSTILE_REPEATS)}`, '&#1'.repeat(HOSTILE_REPEATS), '&amp'.repeat(HOSTILE_REPEATS), `&#x${'f'.repeat(HOSTILE_REPEATS)};`].forEach((text) => {
      const { result, elapsedMs } = measure(() => decodeXmlEntities(text));

      assert.equal(result, text);
      assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
    });
  });
});

describe('cutAddressTail', () => {
  test('drops the query and the fragment, which carry OAuth codes, tokens and the initData of a Mini App', () => {
    assert.equal(cutAddressTail('https://app.test/oauth/callback?code=abc&state=xyz'), 'https://app.test/oauth/callback');
    assert.equal(cutAddressTail('https://app.test/mini-app#tgWebAppData=user%3D1'), 'https://app.test/mini-app');
    assert.equal(cutAddressTail('https://app.test/page#section?token=abc'), 'https://app.test/page');
    assert.equal(cutAddressTail('/orders/7?token=abc'), '/orders/7');
  });

  test('puts the mark it is given where the tail was', () => {
    assert.equal(cutAddressTail("'/orders?token=abc' is not a valid url component", '…'), "'/orders…");
  });

  test('leaves an address without a query or a fragment as it is, and reads nothing as an empty text', () => {
    assert.equal(cutAddressTail('https://app.test/orders/7'), 'https://app.test/orders/7');
    assert.equal(cutAddressTail(undefined), '');
    assert.equal(cutAddressTail(null), '');
  });
});

describe('cutAddressTails', () => {
  test('cuts the query and the fragment of every address in a text and keeps the line and the column of a frame', () => {
    const stack = [
      'TypeError: boom at https://app.test/oauth/callback?code=OAUTH-CODE&state=xyz',
      '    at render (https://app.test/oauth/callback?code=OAUTH-CODE&state=xyz:12:7)',
      '    at main@https://app.test/assets/app.js?v=TOKEN#FRAGMENT:3:19',
      '    at https://app.test/mini-app#tgWebAppData=user%3D1:1:5',
    ].join('\n');

    assert.equal(cutAddressTails(stack), [
      'TypeError: boom at https://app.test/oauth/callback',
      '    at render (https://app.test/oauth/callback:12:7)',
      '    at main@https://app.test/assets/app.js:3:19',
      '    at https://app.test/mini-app:1:5',
    ].join('\n'));
  });

  test('leaves an address without a tail and any other text as they are', () => {
    const text = 'Failed to fetch https://api.test/orders/7 from (anonymous) at line 3';

    assert.equal(cutAddressTails(text), text);
    assert.equal(cutAddressTails(''), '');
  });

  test('keeps the quote or the bracket that closes an address, as a stack or a message writes it', () => {
    assert.equal(cutAddressTails('"https://app.test/a?token=1" (https://app.test/b?token=2) <https://app.test/c?token=3>'), '"https://app.test/a" (https://app.test/b) <https://app.test/c>');
  });

  test('cuts up to the next space: a browser leaves ( ) \' and ` raw in an address, and its query goes on past them', () => {
    assert.equal(
      cutAddressTails('Failed to load https://app.test/oauth/callback?state=%2Finbox(popup%3Acompose)&code=OAUTH-CODE&scope=email'),
      'Failed to load https://app.test/oauth/callback',
    );
    assert.equal(
      cutAddressTails('    at render (https://app.test/inbox(popup:compose)?code=OAUTH-CODE:12:7)'),
      '    at render (https://app.test/inbox(popup:compose):12:7)',
    );
    assert.equal(cutAddressTails("Failed at https://app.test/app#a=it's&tgWebAppData=FRAGMENT"), 'Failed at https://app.test/app');
    assert.equal(cutAddressTails('Failed at `https://app.test/a?q=a`b&code=OAUTH-CODE`'), 'Failed at `https://app.test/a`');
  });

  test('cuts a ws, a wss and a file address, a scheme in upper case and an address glued to the text before it', () => {
    assert.equal(cutAddressTails("WebSocket connection to 'wss://app.test/ws?token=TOKEN' failed"), "WebSocket connection to 'wss://app.test/ws' failed");
    assert.equal(cutAddressTails('ws://app.test/ws#TOKEN'), 'ws://app.test/ws');
    assert.equal(cutAddressTails('at render (file:///C:/app/index.html?code=OAUTH-CODE:10:5)'), 'at render (file:///C:/app/index.html:10:5)');
    assert.equal(cutAddressTails('HTTPS://APP.TEST/cb?code=OAUTH-CODE'), 'HTTPS://APP.TEST/cb');
    assert.equal(cutAddressTails('at position 0https://app.test/a?code=OAUTH-CODE'), 'at position 0https://app.test/a');
  });

  test('cuts an address after any other "scheme://": an app in a web view and an extension have schemes of their own', () => {
    assert.equal(cutAddressTails('at render (capacitor://localhost/cb?code=OAUTH-CODE:1:5)'), 'at render (capacitor://localhost/cb:1:5)');
    assert.equal(cutAddressTails('at chrome-extension://abc/x.js?t=TOKEN:3:9'), 'at chrome-extension://abc/x.js:3:9');
    assert.equal(cutAddressTails('blob:https://app.test/uuid?t=TOKEN'), 'blob:https://app.test/uuid');
    assert.equal(cutAddressTails('at s3://bucket/k?X-Amz-Signature=SIGNATURE:1:5'), 'at s3://bucket/k:1:5');
  });

  test('cuts a path in quotes up to the next space, as a router and ofetch write one, and leaves one without quotes', () => {
    assert.equal(cutAddressTails('[GET] "/api/v1/auth/google/callback?code=OAUTH-CODE": 400 Bad Request'), '[GET] "/api/v1/auth/google/callback": 400 Bad Request');
    assert.equal(cutAddressTails('[GET] "/api/v1/callback?code=OAUTH-CODE&scope=email openid": 400'), '[GET] "/api/v1/callback openid": 400');
    assert.equal(cutAddressTails("No match for path '/cb?code=it's-OAUTH-CODE#frag'"), "No match for path '/cb'");
    assert.equal(cutAddressTails('at `/cb#FRAGMENT`, next'), 'at `/cb`, next');
    assert.equal(cutAddressTails('Cannot GET "/cb?code=OAUTH-CODE'), 'Cannot GET "/cb');
    assert.equal(cutAddressTails('No match for "/o\'brien?code=OAUTH-CODE"'), 'No match for "/o\'brien"');
    assert.equal(cutAddressTails('Cannot GET /cb?code=OAUTH-CODE'), 'Cannot GET /cb?code=OAUTH-CODE');
  });

  test('cuts an address that stands right after a path in quotes, its own raw quotes included', () => {
    assert.equal(cutAddressTails("'/inbox'->https://app.test/o'brien?code=OAUTH-CODE"), "'/inbox'->https://app.test/o'brien");
    assert.equal(
      cutAddressTails("path='/inbox',page='https://app.test/app#tgWebAppData=first_name=O'Brien&hash=HASH'"),
      "path='/inbox',page='https://app.test/app'",
    );
  });

  test('leaves what only looks like a path in quotes: a pattern, a lone slash, code and JSON with a "?" outside of it', () => {
    [
      'why and/or? yes',
      'Invalid regular expression: /a?b/: nothing',
      '"/" and "/a" end?',
      "Unexpected token '?'",
      "undefined is not an object (evaluating 'location.pathname.split('/')[2]?.id.name')",
      'phone must match the following: "/^\\+?[1-9]\\d{1,14}$/"',
      'e.split("/").pop().split("?")[0].id',
      'e.routes["/orders"]?.handler.name',
      '{"path":"/orders","error":"what?","code":5}',
    ].forEach((text) => assert.equal(cutAddressTails(text), text));
  });

  test('keeps the marks that close an address with the punctuation after them, as an eval frame of a browser needs', () => {
    assert.equal(
      cutAddressTails('at evaluated (eval at call (https://app.test/cb?code=OAUTH-CODE:1:19), <anonymous>:1:31)'),
      'at evaluated (eval at call (https://app.test/cb:1:19), <anonymous>:1:31)',
    );
    assert.equal(cutAddressTails("Failed ('https://app.test/cb?code=OAUTH-CODE')."), "Failed ('https://app.test/cb').");
    assert.equal(cutAddressTails('[GET] "https://app.test/cb?code=OAUTH-CODE": 400'), '[GET] "https://app.test/cb": 400');
    assert.equal(cutAddressTails('at f (https://app.test/cb?code=OAUTH-CODE:1:5); next'), 'at f (https://app.test/cb:1:5); next');
    assert.equal(cutAddressTails('{"at":"https://app.test/cb?code=OAUTH-CODE:1:5"}'), '{"at":"https://app.test/cb:1:5"}');
  });

  test('reads a hostile text in linear time: letters that begin no address, quotes that close none', () => {
    const letters = 'a'.repeat(HOSTILE_REPEATS);
    const texts = [
      letters,
      'a.'.repeat(HOSTILE_REPEATS),
      '"/'.repeat(HOSTILE_REPEATS),
      `"/${letters}`,
      '"/x '.repeat(HOSTILE_REPEATS),
      `"/'/\`/${letters}${String.fromCharCode(0x4E2D)}`,
    ];
    const startedAt = performance.now();

    texts.forEach((text) => assert.equal(cutAddressTails(text), text));
    assert.ok(performance.now() - startedAt < TIME_LIMIT_MS);
  });

  test('costs a hostile text of 64 KiB no more than two milliseconds of the processor', () => {
    const letters = 'a'.repeat(64 * 1024);
    const texts = [letters, `"/'/\`/${letters}${String.fromCharCode(0x4E2D)}`, '"/x '.repeat(16 * 1024)];
    const rounds = 50;
    const startedAt = process.threadCpuUsage();

    texts.forEach((text) => Array.from({ length: rounds }).forEach(() => cutAddressTails(text)));

    const { user, system } = process.threadCpuUsage(startedAt);
    const averageMs = (user + system) / MICROSECONDS_IN_MS / (rounds * texts.length);

    assert.ok(averageMs < 2, `${averageMs} ms`);
  });

  test('keeps a long run of closing marks in linear time', () => {
    const marks = ')'.repeat(HOSTILE_REPEATS);
    const startedAt = performance.now();

    assert.equal(cutAddressTails(`https://app.test/a?${marks}x`), 'https://app.test/a');
    assert.equal(cutAddressTails(`https://app.test/a?x${marks}`), `https://app.test/a${marks}`);
    assert.ok(performance.now() - startedAt < TIME_LIMIT_MS);
  });

  test('cuts a long text of many addresses in linear time', () => {
    const text = 'https://app.test/a?x=1:2:3 '.repeat(HOSTILE_REPEATS);
    const startedAt = performance.now();

    assert.equal(cutAddressTails(text), 'https://app.test/a:2:3 '.repeat(HOSTILE_REPEATS));
    assert.ok(performance.now() - startedAt < TIME_LIMIT_MS);
  });
});

describe('capitalize', () => {
  test('makes the first letter upper case and leaves the rest as it is', () => {
    assert.equal(capitalize('invoice items'), 'Invoice items');
    assert.equal(capitalize('iPhone apps'), 'IPhone apps');
    assert.equal(capitalize('Already'), 'Already');
    assert.equal(capitalize('їжак'), 'Їжак');
    assert.equal(capitalize('1st place'), '1st place');
  });

  test('takes the first code point whole: a letter outside the basic plane is not cut in two', () => {
    const lower = String.fromCodePoint(0x10428);
    const upper = String.fromCodePoint(0x10400);

    assert.equal(capitalize(`${lower}x`), `${upper}x`);
    assert.equal(capitalize(`${GRIN}a`), `${GRIN}a`);
  });

  test('turns null and undefined into an empty string and converts other values', () => {
    assert.equal(capitalize(''), '');
    assert.equal(capitalize(null), '');
    assert.equal(capitalize(undefined), '');
    assert.equal(capitalize(true), 'True');
  });
});

describe('toTrimmedText', () => {
  test('gives a text without the blanks around it, those inside it kept', () => {
    assert.equal(toTrimmedText('Nightly import'), 'Nightly import');
    assert.equal(toTrimmedText(' \t Google\n'), 'Google');
    assert.equal(toTrimmedText('a  b'), 'a  b');
  });

  test('gives null for a text of blanks alone, an empty one and what is no text', () => {
    ['', '   ', '\n\t', null, undefined, 42, {}, ['Google'], true].forEach((value) => assert.equal(toTrimmedText(value), null, inspect(value)));
  });
});

describe('fillTemplate', () => {
  test('puts the value of each placeholder in its place, as often as it occurs', () => {
    assert.equal(
      fillTemplate('export function list{{Plural}}() {\n  return find{{Plural}}(\'{{table}}\');\n}', { Plural: 'Invoices', table: 'invoices' }),
      'export function listInvoices() {\n  return findInvoices(\'invoices\');\n}',
    );
    assert.equal(fillTemplate('{{a}}{{b}}', { a: '1', b: '' }), '1');
  });

  test('takes a value as it is: the replacement syntax of String.replace means nothing in it', () => {
    assert.equal(fillTemplate('[{{value}}]', { value: '$& $\' $` $$ $1' }), '[$& $\' $` $$ $1]');
    assert.equal(fillTemplate('{{outer}}', { outer: '{{inner}}', inner: 'x' }), '{{inner}}');
  });

  test('leaves a text without placeholders and single braces as they are, a value never used too', () => {
    const code = ['const { id } = { id: `$', '{key}` };'].join('');

    assert.equal(fillTemplate(code, { unused: 'x' }), code);
    assert.equal(fillTemplate('', {}), '');
  });

  test('refuses a placeholder without a string value: a spelling of the template that matches no value is its mistake', () => {
    [
      ['{{missing}}', {}],
      ['{{ table }}', { table: 'invoices' }],
      ['{{}}', {}],
      ['{{count}}', { count: 1 }],
      ['{{toString}}', {}],
    ].forEach(([template, values]) => {
      assert.throws(() => fillTemplate(template, values), { name: 'TypeError', message: `fillTemplate(template, values) has no string value for ${template}` }, template);
    });
  });

  test('requires a string template and an object of values', () => {
    [[null, {}], [['{{a}}'], {}], ['{{a}}', null], ['{{a}}', ['x']]].forEach(([template, values]) => {
      assert.throws(() => fillTemplate(template, values), { name: 'TypeError', message: 'fillTemplate(template, values) requires a string template and an object of values' });
    });
  });

  test('reads a hostile template in linear time', () => {
    const template = '{{'.repeat(HOSTILE_REPEATS);
    const { result, elapsedMs } = measure(() => fillTemplate(template, {}));

    assert.equal(result, template);
    assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
  });
});

describe('truncate', () => {
  test('returns a value within the limit as is', () => {
    assert.equal(truncate('Hello', 5), 'Hello');
    assert.equal(truncate('Hello', 100), 'Hello');
    assert.equal(truncate('Hello  ', 7), 'Hello  ');
    assert.equal(truncate(GRIN.repeat(2), 4), GRIN.repeat(2));
    assert.equal(truncate('', 0), '');
  });

  test('cuts a longer value so that the result, suffix included, fits the limit', () => {
    assert.equal(truncate('Hello world', 8), 'Hello w…');
    assert.equal(truncate('Hello world', 10), 'Hello wor…');
    assert.equal(truncate('Hello world', 2), 'H…');
  });

  test('drops trailing whitespace before the suffix and keeps the leading one', () => {
    assert.equal(truncate('Hello world', 7), 'Hello…');
    assert.equal(truncate('Hello \n\t world', 9), 'Hello…');
    assert.equal(truncate('  Hello world', 9), '  Hello…');
    assert.equal(truncate('   world', 3), '…');
  });

  test('takes another suffix, an empty one included', () => {
    assert.equal(truncate('Hello world', 8, '...'), 'Hello...');
    assert.equal(truncate('Hello world', 9, ' [more]'), 'He [more]');
    assert.equal(truncate('Hello world', 5, ''), 'Hello');
  });

  test('returns the suffix alone when nothing else fits', () => {
    assert.equal(truncate('Hello world', 1), '…');
    assert.equal(truncate('Hello world', 3, '...'), '...');
  });

  test('cuts the value without the suffix when the suffix alone is longer than the limit', () => {
    assert.equal(truncate('Hello world', 2, '...'), 'He');
    assert.equal(truncate('Hello world', 6, ' [more]'), 'Hello');
    assert.equal(truncate('Hello world', 0), '');
    assert.equal(truncate(GRIN.repeat(2), 1, '...'), '');
  });

  test('counts the limit in UTF-16 code units, so the result also fits a limit counted in code points', () => {
    const result = truncate(GRIN.repeat(4), 5);

    assert.equal(result, `${GRIN.repeat(2)}…`);
    assert.equal(result.length, 5);
    assert.equal(Array.from(result).length, 3);
  });

  test('never cuts a surrogate pair in half', () => {
    assert.equal(truncate(GRIN.repeat(4), 4), `${GRIN}…`);
    assert.equal(truncate(`a${GRIN}bc`, 3), 'a…');
    assert.equal(truncate(`a${GRIN}bc`, 4), `a${GRIN}…`);
  });

  test('never cuts an emoji sequence apart: a family, a flag, a skin tone and a keycap stay whole or go whole', () => {
    assert.deepEqual([FAMILY.length, FLAG.length, TONED_THUMB.length, KEYCAP.length], [8, 4, 4, 3]);

    assert.equal(truncate(`ab${FAMILY}cd`, 10), 'ab…');
    assert.equal(truncate(`ab${FAMILY}cd`, 11), `ab${FAMILY}…`);
    assert.equal(truncate(FLAG.repeat(3), 8), `${FLAG}…`);
    assert.equal(truncate(FLAG.repeat(3), 9), `${FLAG.repeat(2)}…`);
    assert.equal(truncate(TONED_THUMB.repeat(2), 4), '…');
    assert.equal(truncate(TONED_THUMB.repeat(2), 5), `${TONED_THUMB}…`);
    assert.equal(truncate(KEYCAP.repeat(3), 6), `${KEYCAP}…`);
    assert.equal(truncate(KEYCAP.repeat(3), 7), `${KEYCAP.repeat(2)}…`);
  });

  test('keeps a letter together with its combining marks', () => {
    assert.equal(truncate(E_ACUTE_DECOMPOSED.repeat(3), 4), `${E_ACUTE_DECOMPOSED}…`);
    assert.equal(truncate(E_ACUTE_DECOMPOSED.repeat(3), 5), `${E_ACUTE_DECOMPOSED.repeat(2)}…`);
  });

  test('cuts only between graphemes and stays well formed, whatever the limit', () => {
    const text = `Hi ${FAMILY} and ${FLAG}${FLAG}, ${TONED_THUMB}! ${E_ACUTE_DECOMPOSED} ${KEYCAP} ${GRIN}${GRIN} end\r\nok`;
    const segments = new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text);
    const boundaries = new Set(Array.from(segments, ({ index }) => index));

    Array.from({ length: text.length }, (unused, maxLength) => maxLength).forEach((maxLength) => {
      const result = truncate(text, maxLength);
      const head = result.replace(/…$/, '');

      assert.ok(result.isWellFormed(), `truncate(text, ${maxLength}) is well formed`);
      assert.ok(result.length <= maxLength, `truncate(text, ${maxLength}) fits the limit`);
      assert.ok(text.startsWith(head), `truncate(text, ${maxLength}) starts the value`);
      assert.ok(boundaries.has(head.length), `truncate(text, ${maxLength}) ends between graphemes`);
      assert.equal(result.endsWith('…'), maxLength > 0, `truncate(text, ${maxLength}) ends with the suffix`);
    });

    assert.equal(truncate(text, text.length), text);
  });

  test('replaces a lone surrogate, so the result is well formed whatever the value', () => {
    assert.equal(truncate('ab\u{D83D}', 5), 'ab\u{FFFD}');
    assert.equal(truncate('\u{DE00}abcdef', 3), '\u{FFFD}a…');
    assert.equal(truncate('a\u{D83D}bcdef', 3), 'a\u{FFFD}…');
  });

  test('reads a value through toString', () => {
    assert.equal(truncate(1234567, 4), '123…');
    assert.equal(truncate(null, 3), '');
    assert.equal(truncate(undefined, 3), '');
  });

  test('cuts a huge value without reading it whole', () => {
    const text = `a${'\u{301}'.repeat(HOSTILE_REPEATS * 10)}`;
    const { result, elapsedMs } = measure(() => Array.from({ length: 2000 }, () => truncate(text, 100)));

    assert.equal(result[0], '…');
    assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
  });

  test('rejects a limit that is not a non-negative integer', () => {
    [-1, 1.5, Number.NaN, Infinity, 2 ** 53, '5', null, undefined].forEach((maxLength) => {
      assert.throws(() => truncate('Hello', maxLength), { name: 'RangeError', message: /^truncate\(/ });
    });
  });

  test('rejects a suffix that is not a string', () => {
    [null, 3, {}, ['…']].forEach((suffix) => {
      assert.throws(() => truncate('Hello', 3, suffix), { name: 'TypeError', message: /^truncate\(/ });
    });
  });
});

describe('mask', () => {
  test('keeps the first and the last character and hides the middle', () => {
    assert.equal(mask('secret'), 's****t');
    assert.equal(mask('anna@example.com'), 'a**************m');
    assert.equal(mask('380671234567'), '3**********7');
    assert.equal(mask('019a2b3c-4d5e-7f60-8a1b-2c3d4e5f6071'), '0**********************************1');
  });

  test('keeps as many characters at each end as asked', () => {
    assert.equal(mask('380671234567', { start: 3, end: 2 }), '380*******67');
    assert.equal(mask('secret', { start: 2 }), 'se***t');
    assert.equal(mask('secret', { end: 3 }), 's**ret');
  });

  test('hides a whole end when asked to keep nothing of it', () => {
    assert.equal(mask('secret', { start: 0 }), '*****t');
    assert.equal(mask('secret', { end: 0 }), 's*****');
    assert.equal(mask('secret', { start: 3, end: 0 }), 'sec***');
    assert.equal(mask('secret', { start: 0, end: 0 }), '******');
  });

  test('hides with another character', () => {
    assert.equal(mask('secret', { char: '•' }), 's••••t');
    assert.equal(mask('secret', { char: GRIN }), `s${GRIN.repeat(4)}t`);
  });

  test('masks a short value entirely when the kept ends would leave nothing hidden', () => {
    assert.equal(mask('a'), '*');
    assert.equal(mask('ab'), '**');
    assert.equal(mask('abc'), 'a*c');
    assert.equal(mask('abcd', { start: 2, end: 2 }), '****');
    assert.equal(mask('abcde', { start: 2, end: 2 }), 'ab*de');
    assert.equal(mask('abc', { start: 5, end: 5 }), '***');
    assert.equal(mask('secret', { start: 6, end: 0 }), '******');
  });

  test('returns an empty string for an empty value', () => {
    assert.equal(mask(''), '');
    assert.equal(mask(null), '');
    assert.equal(mask(undefined), '');
    assert.equal(mask('', { start: 0, end: 0 }), '');
  });

  test('counts characters in code points, so an emoji is never split', () => {
    assert.equal(mask(GRIN.repeat(4)), `${GRIN}**${GRIN}`);
    assert.equal(mask(`${GRIN}a`), '**');
    assert.equal(mask(`a${GRIN}${GRIN}b`, { start: 2, end: 0 }), `a${GRIN}**`);
    assert.ok(mask(`${GRIN}secret${GRIN}`).isWellFormed());
  });

  test('reads a value through toString', () => {
    assert.equal(mask(1234567), '1*****7');
  });

  test('rejects a start or an end that is not a non-negative integer', () => {
    [-1, 1.5, Number.NaN, Infinity, '1', null].forEach((count) => {
      assert.throws(() => mask('secret', { start: count }), { name: 'RangeError', message: /^mask\(/ });
      assert.throws(() => mask('secret', { end: count }), { name: 'RangeError', message: /^mask\(/ });
    });
  });

  test('rejects a char that is not exactly one character', () => {
    ['', '**', '\u{2764}\u{FE0F}', 5, null].forEach((char) => {
      assert.throws(() => mask('secret', { char }), { name: 'TypeError', message: /^mask\(/ });
    });
  });

  test('rejects options that are not a plain object', () => {
    [null, 2, 'ab', [1, 1], new Map()].forEach((options) => {
      assert.throws(() => mask('secret', options), { name: 'TypeError', message: /^mask\(/ });
    });
  });
});

describe('formatBytes', () => {
  test('formats a size in 1024-based units', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1), '1 B');
    assert.equal(formatBytes(1023), '1023 B');
    assert.equal(formatBytes(1024), '1 KB');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(5242880), '5 MB');
    assert.equal(formatBytes(1024 ** 3), '1 GB');
    assert.equal(formatBytes(1024 ** 4), '1 TB');
  });

  test('counts everything above the largest unit in that unit', () => {
    assert.equal(formatBytes(1024 ** 5), '1024 TB');
    assert.equal(formatBytes(Number.MAX_SAFE_INTEGER), '8192 TB');
  });

  test('rounds to one decimal by default and to the given number of decimals', () => {
    assert.equal(formatBytes(1234567), '1.2 MB');
    assert.equal(formatBytes(1234567, 0), '1 MB');
    assert.equal(formatBytes(1234567, 2), '1.18 MB');
    assert.equal(formatBytes(1234567, 3), '1.177 MB');
    assert.equal(formatBytes(1536, 0), '2 KB');
  });

  test('prints no trailing zeros', () => {
    assert.equal(formatBytes(1536, 3), '1.5 KB');
    assert.equal(formatBytes(2048, 2), '2 KB');
    assert.equal(formatBytes(100, 2), '100 B');
    assert.equal(formatBytes(1536, 100), '1.5 KB');
  });

  test('moves to the next unit when rounding reaches 1024', () => {
    assert.equal(formatBytes(1024 ** 2 - 1), '1 MB');
    assert.equal(formatBytes(1024 ** 3 - 1), '1 GB');
    assert.equal(formatBytes(1023.99), '1 KB');
  });

  test('accepts a numeric string and a fractional size', () => {
    assert.equal(formatBytes('0'), '0 B');
    assert.equal(formatBytes('1536'), '1.5 KB');
    assert.equal(formatBytes(0.5), '0.5 B');
    assert.equal(formatBytes(-0), '0 B');
  });

  test('returns null for a negative, non-finite or non-numeric value', () => {
    [-1, '-1', Number.NaN, Infinity, -Infinity, '', ' 5', '1e3', '1,5', 'abc', null, undefined, true, 10n, [], {}].forEach((bytes) => {
      assert.equal(formatBytes(bytes), null, `formatBytes(${String(bytes)})`);
    });
  });

  test('rejects decimals that are not an integer from 0 to 100', () => {
    [-1, 1.5, 101, Number.NaN, Infinity, '1', null].forEach((decimals) => {
      assert.throws(() => formatBytes(1536, decimals), { name: 'RangeError', message: /^formatBytes\(/ });
    });
  });
});

describe('convertStringToBytes', () => {
  test('converts a number with a unit into bytes, in the 1024-based units of formatBytes()', () => {
    [
      ['0B', 0],
      ['100B', 100],
      ['512KB', 512 * 1024],
      ['5MB', 5 * 1024 ** 2],
      ['1GB', 1024 ** 3],
      ['2TB', 2 * 1024 ** 4],
    ].forEach(([value, bytes]) => assert.equal(convertStringToBytes(value), bytes, value));
  });

  test('takes one space between the number and the unit, as formatBytes() writes it', () => {
    assert.equal(convertStringToBytes('5 MB'), 5 * 1024 ** 2);
    assert.equal(convertStringToBytes('1.5 GB'), 1.5 * 1024 ** 3);
  });

  test('takes a fraction and rounds the size down to whole bytes', () => {
    [['1.5MB', 1572864], ['0.5KB', 512], ['1.5B', 1], ['0.1KB', 102], ['0.3MB', 314572], ['0.0009765625KB', 1]].forEach(([value, bytes]) => {
      assert.equal(convertStringToBytes(value), bytes, value);
    });
  });

  test('reads a size up to Number.MAX_SAFE_INTEGER bytes', () => {
    assert.equal(convertStringToBytes('9007199254740991B'), Number.MAX_SAFE_INTEGER);
    assert.equal(convertStringToBytes('8191 TB'), 8191 * 1024 ** 4);
  });

  test('reads back what formatBytes() writes, and formatBytes() writes back what it reads', () => {
    [0, 1, 1023, 1024, 1536, 5 * 1024 ** 2, 1.5 * 1024 ** 3, 1024 ** 4, 1024 ** 5].forEach((bytes) => {
      assert.equal(convertStringToBytes(formatBytes(bytes)), bytes, String(bytes));
    });
    [['5MB', '5 MB'], ['0B', '0 B'], ['1023B', '1023 B'], ['1.5KB', '1.5 KB'], ['1GB', '1 GB'], ['1 TB', '1 TB']].forEach(([value, formatted]) => {
      assert.equal(formatBytes(convertStringToBytes(value)), formatted, value);
    });
  });

  test('takes the units exactly as formatBytes() writes them, and nothing around the number and the unit', () => {
    assertSizeRefused(['5mb', '5Mb', '5kB', '5kb', '5K', '5KiB', '5PB', '5', 'MB', '5 MB ', ' 5MB', '5  MB', '5\tMB', '5\u{A0}MB', '5 M B']);
  });

  test('takes a non-negative decimal number only', () => {
    assertSizeRefused(['-5MB', '-0B', '+5MB', '.5MB', '5.MB', '1e3B', '1,5MB', '1_000B', '0x10B', 'NaNMB', 'Infinity MB']);
  });

  test('takes a string only: a list with a size in it is no size', () => {
    assertSizeRefused(['', 5, 5242880, Number.NaN, Infinity, null, undefined, true, 10n, ['5MB'], { size: '5MB' }]);
  });

  test('refuses a size past Number.MAX_SAFE_INTEGER bytes, the largest one formatBytes() writes among them', () => {
    assert.equal(formatBytes(Number.MAX_SAFE_INTEGER), '8192 TB');
    assertSizeRefused(['9007199254740992B', '8192TB', '8192 TB', `${'9'.repeat(400)}B`], SIZE_RANGE_REFUSAL);
  });
});

describe('normalizeEmail', () => {
  test('trims and lower-cases an address', () => {
    assert.equal(normalizeEmail('  Anna@Example.COM '), 'anna@example.com');
    assert.equal(normalizeEmail('\tanna@example.com\n'), 'anna@example.com');
    assert.equal(normalizeEmail('anna@example.com'), 'anna@example.com');
  });

  test('returns an empty string for an empty value', () => {
    assert.equal(normalizeEmail(''), '');
    assert.equal(normalizeEmail('   '), '');
    assert.equal(normalizeEmail(null), '');
    assert.equal(normalizeEmail(undefined), '');
  });

  test('keeps dots, plus-tags and accents: they make a different address', () => {
    assert.equal(normalizeEmail('First.Last+Tag@Gmail.com'), 'first.last+tag@gmail.com');
    assert.notEqual(normalizeEmail('josé@example.com'), normalizeEmail('jose@example.com'));
    assert.notEqual(normalizeEmail('straße@example.com'), normalizeEmail('strasse@example.com'));
  });

  test('makes the precomposed and the decomposed spelling of an address equal', () => {
    assert.equal(normalizeEmail('jos\u{E9}@example.com'), 'jos\u{E9}@example.com');
    assert.equal(normalizeEmail('jose\u{301}@example.com'), 'jos\u{E9}@example.com');
    assert.equal(normalizeEmail('JOSE\u{301}@EXAMPLE.COM'), 'jos\u{E9}@example.com');
  });

  test('merges canonical equivalents only in the local part: a full-width letter and a ligature stay what they are', () => {
    assert.equal(normalizeEmail('\u{FF21}nna@example.com'), '\u{FF41}nna@example.com');
    assert.equal(normalizeEmail('\u{FB01}x@example.com'), '\u{FB01}x@example.com');
  });

  test('lower-cases without a locale: a Turkish dotted İ and a plain I give the same result everywhere', () => {
    assert.equal(normalizeEmail('I@EXAMPLE.COM'), 'i@example.com');
    assert.equal(normalizeEmail('\u{130}STANBUL@example.com'), 'i\u{307}stanbul@example.com');
    assert.equal(normalizeEmail('I\u{307}STANBUL@example.com'), 'i\u{307}stanbul@example.com');
    assert.equal(normalizeEmail('\u{131}@example.com'), '\u{131}@example.com');
  });

  test('gives a result in NFC that normalizes to itself', () => {
    ['\u{130}\u{325}@example.com', 'i\u{325}\u{307}@example.com', 'JOSE\u{301}@example.com', '\u{1E9E}\u{3A3}@example.com'].forEach((email) => {
      const normalized = normalizeEmail(email);

      assert.equal(normalized, normalized.normalize('NFC'), `normalizeEmail(${JSON.stringify(email)}) is in NFC`);
      assert.equal(normalizeEmail(normalized), normalized, `normalizeEmail(${JSON.stringify(email)}) is stable`);
    });

    assert.equal(normalizeEmail('\u{130}\u{325}@example.com'), normalizeEmail('i\u{325}\u{307}@example.com'));
  });

  test('writes a domain as normalizeEmailDomain() does: its punycode in Unicode', () => {
    assert.equal(normalizeEmail('Anna@XN--80AIKIFVH.XN--J1AMH'), 'anna@приклад.укр');
    assert.equal(normalizeEmail('ΑΝΝΑΣ@ΚΟΣ1.gr'), 'αννας@κοσ1.gr');
  });

  test('does not validate: whatever is not an address is normalized the same way, and a domain that reads as another one never becomes it', () => {
    assert.equal(normalizeEmail('Not An Email'), 'not an email');
    assert.equal(normalizeEmail(5), '5');
    assert.equal(normalizeEmail('Victim@\u{FF25}xample.COM'), 'victim@\u{FF45}xample.com');
  });

  test('normalizes a value of 320 characters, the ceiling: a local part of 64, "@" and a domain of 255', () => {
    const email = `${'A'.repeat(308)}@example.com`;

    assert.equal(email.length, 320);
    assert.equal(normalizeEmail(` ${email} `), email.toLowerCase());
  });

  test('returns an empty string for a longer value without normalizing it: NFC of a hostile string is quadratic', () => {
    const hostile = `a${'\u{301}'.repeat(HOSTILE_REPEATS / 2)}${'\u{323}'.repeat(HOSTILE_REPEATS / 2)}@example.com`;
    const { result, elapsedMs } = measure(() => normalizeEmail(hostile));

    assert.equal(result, '');
    assert.equal(normalizeEmail(`${'a'.repeat(309)}@example.com`), '');
    assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
  });
});

describe('normalizeEmailDomain', () => {
  test('gives the Unicode of a domain for its Unicode and for its punycode, in any letter case and normalization form', () => {
    ['приклад.укр', 'Приклад.УКР', 'xn--80aikifvh.xn--j1amh', 'Xn--80AIKIFVH.xn--J1AMH'].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), 'приклад.укр', domain);
    });

    assert.equal(normalizeEmailDomain('e\u{301}cole.example'), '\u{E9}cole.example');
    assert.equal(normalizeEmailDomain('xn--cole-9oa.example'), '\u{E9}cole.example');
  });

  test('reads the spellings of one text as one domain: a Vietnamese letter typed in two keys, a Hangul syllable before its final consonant, a Greek iota below a letter with an accent', () => {
    assert.equal(normalizeEmailDomain('vi\u{EA}\u{323}t.example'), 'vi\u{1EC7}t.example');
    assert.equal(normalizeEmailDomain('\u{D558}\u{11AB}\u{AD6C}\u{11A8}.example'), '\u{D55C}\u{AD6D}.example');
    ['\u{1FB2}.gr', '\u{1FB3}\u{300}.gr', '\u{1F70}\u{345}.gr'].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), '\u{1F70}\u{3B9}.gr', domain);
    });
  });

  test('takes a domain of which one label is in Unicode and another in punycode', () => {
    ['приклад.xn--j1amh', 'xn--80aikifvh.укр', 'Приклад.XN--J1AMH'].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), 'приклад.укр', domain);
    });

    assert.equal(normalizeEmailDomain('mail.xn--80aikifvh.укр'), 'mail.приклад.укр');
  });

  test('gives a domain of ASCII in lower case, with the underscores and the hyphens a host may hold', () => {
    assert.equal(normalizeEmailDomain('Mail_Relay.Example.COM'), 'mail_relay.example.com');
    assert.equal(normalizeEmailDomain('ab--cd.example.com'), 'ab--cd.example.com');
    assert.equal(normalizeEmailDomain('192.0.2.1'), '192.0.2.1');
  });

  test('writes the letters as UTS-46 does, not as toLowerCase(): a final sigma, Cherokee, and the letters of a keyboard that it writes as two', () => {
    assert.equal(normalizeEmailDomain('ΚΟΣ1.gr'), 'κοσ1.gr');
    assert.equal(normalizeEmailDomain('κος1.gr'), 'κος1.gr');
    assert.equal(normalizeEmailDomain('\u{13A0}\u{13C2}.COM'), '\u{13A0}\u{13C2}.com');
    assert.equal(normalizeEmailDomain('\u{AB70}\u{AB92}.com'), '\u{13A0}\u{13C2}.com');
    assert.equal(normalizeEmailDomain('\u{E01}\u{E33}.ไทย'), '\u{E01}\u{E4D}\u{E32}.ไทย');
    assert.equal(normalizeEmailDomain('\u{587}.հայ'), '\u{565}\u{582}.հայ');
    assert.equal(normalizeEmailDomain('\u{130}stanbul.example'), 'i\u{307}stanbul.example');
    assert.equal(normalizeEmailDomain('\u{212A}iev.example'), 'kiev.example');
  });

  test('keeps the punycode of a domain whose Unicode it does not take: an emoji, a zero-width non-joiner, a middle dot', () => {
    ['xn--qei.example', 'xn--mgba3gch31f060k.example', 'xn--parallel-koa.example'].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), domain);
    });

    assert.equal(normalizeEmailDomain('\u{2764}.example'), null);
  });

  test('keeps punycode that Node cannot read beside labels of ASCII: its Unicode is not in NFC, or it has a hyphen to spare', () => {
    ['xn--vit-gma95z.example', 'xn---80aikifvh.example'].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), domain);
    });
  });

  test('gives null for punycode that Node cannot read beside a label that it can: the Unicode of such a domain has no punycode to mail to', () => {
    ['xn---80aikifvh.xn--j1amh', 'xn--80aikifvh.xn---j1amh', 'xn--80aikifvh.xn--a'].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), null, domain);
    });
  });

  test('gives null for a domain that reads as another one: a character read as ASCII, one that is skipped, a short form of an IPv4 address', () => {
    [
      '\u{FF45}xample.com',
      'example.co\u{1D5C6}',
      '\u{FB01}eld.com',
      'a\u{B2}.com',
      '\u{2170}.com',
      'exam\u{34F}ple.com',
      'exam\u{FE0F}ple.com',
      'exam\u{E0100}ple.com',
      'приклад\u{FE0F}.укр',
      '127.1',
      '1.0',
      '0x7f.0.0.1',
    ].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), null, JSON.stringify(domain));
    });
  });

  test('gives null for what is no domain of an email: a single label, an empty one, another character, a label that mixes the directions of writing', () => {
    ['', 'localhost', '.example.com', 'example.com.', 'example..com', 'exam ple.com', 'mail+news.example.com', '[127.0.0.1]', 'relay\u{5D0}.test', 'example.123', null, undefined].forEach((domain) => {
      assert.equal(normalizeEmailDomain(domain), null, JSON.stringify(domain));
    });
  });

  test('gives a result that it gives back as it is', () => {
    ['ПРИКЛАД.УКР', 'ΚΟΣ1.gr', '\u{AB70}.com', '\u{E01}\u{E33}.ไทย', 'xn--qei.example', 'vi\u{EA}\u{323}t.example', '\u{130}stanbul.example'].forEach((domain) => {
      const normalized = normalizeEmailDomain(domain);

      assert.notEqual(normalized, null, domain);
      assert.equal(normalizeEmailDomain(normalized), normalized, domain);
    });
  });

  test('gives null for a value above 320 characters without normalizing it: NFC of a hostile string is quadratic', () => {
    const hostile = `a${'\u{301}'.repeat(HOSTILE_REPEATS / 2)}${'\u{323}'.repeat(HOSTILE_REPEATS / 2)}.com`;
    const { result, elapsedMs } = measure(() => normalizeEmailDomain(hostile));
    const longest = `${'a'.repeat(316)}.com`;

    assert.equal(result, null);
    assert.ok(elapsedMs < TIME_LIMIT_MS, `took ${elapsedMs} ms`);
    assert.equal(normalizeEmailDomain(longest), longest);
    assert.equal(normalizeEmailDomain(`a${longest}`), null);
  });
});

describe('maskEmail', () => {
  test('keeps the first character of the local part and the whole domain, and hides the rest of the local part', () => {
    assert.equal(maskEmail('anna.smith@example.com'), 'a*********@example.com');
    assert.equal(maskEmail('anna+news@mail.example.com'), 'a********@mail.example.com');
    assert.equal(maskEmail('ab@example.com'), 'a*@example.com');
  });

  test('masks the address in the form it is stored in: trimmed, in lower case and in NFC', () => {
    assert.equal(maskEmail('  Anna@Example.COM '), 'a***@example.com');
    assert.equal(maskEmail('E\u{301}va@example.com'), '\u{E9}**@example.com');
  });

  test('hides the whole local part of one character: its first character is all of it', () => {
    assert.equal(maskEmail('a@example.com'), '*@example.com');
    assert.equal(maskEmail(`${GRIN}@example.com`), '*@example.com');
  });

  test('counts the local part in code points, so an emoji is never split', () => {
    assert.equal(maskEmail(`${GRIN}anna@example.com`), `${GRIN}****@example.com`);
    assert.ok(maskEmail(`${GRIN}${GRIN}@example.com`).isWellFormed());
  });

  test('hides the whole value when no local part comes before an "@"', () => {
    assert.equal(maskEmail('annasmith'), '*********');
    assert.equal(maskEmail('@example.com'), '************');
  });

  test('returns an empty string for an empty value and for one longer than an address may be, as normalizeEmail does', () => {
    assert.equal(maskEmail(''), '');
    assert.equal(maskEmail(null), '');
    assert.equal(maskEmail(undefined), '');
    assert.equal(maskEmail(`${'a'.repeat(309)}@example.com`), '');
  });
});

describe('toMailbox', () => {
  test('cuts the tag from the first "+" of the local part: the mail of "anna+news@" reaches the mailbox of "anna@"', () => {
    assert.equal(toMailbox('anna+news@example.com'), 'anna@example.com');
    assert.equal(toMailbox('anna+news+2026@example.com'), 'anna@example.com');
    assert.equal(toMailbox('anna+@example.com'), 'anna@example.com');
    assert.equal(toMailbox('anna@example.com'), 'anna@example.com');
  });

  test('gives one mailbox for every spelling of it: trimmed, in lower case and in NFC', () => {
    assert.equal(toMailbox('  Anna+News@Example.COM '), 'anna@example.com');
    assert.equal(toMailbox('Jose\u{301}+promo@example.com'), 'jos\u{E9}@example.com');
    assert.equal(toMailbox('ANNA@EXAMPLE.COM'), toMailbox('anna+promo@example.com'));
    assert.equal(toMailbox('anna+news@xn--80aikifvh.xn--j1amh'), 'anna@приклад.укр');
  });

  test('keeps a local part that begins with "+": it has no tag', () => {
    assert.equal(toMailbox('+anna@example.com'), '+anna@example.com');
    assert.equal(toMailbox('+@example.com'), '+@example.com');
  });

  test('cuts a tag of the local part alone: a "+" after the "@" stays', () => {
    assert.equal(toMailbox('anna@mail+news.example.com'), 'anna@mail+news.example.com');
    assert.equal(toMailbox('an+na@mail+news.example.com'), 'an@mail+news.example.com');
  });

  test('keeps the dots of a local part: only some providers ignore them', () => {
    assert.equal(toMailbox('anna.smith@gmail.com'), 'anna.smith@gmail.com');
    assert.notEqual(toMailbox('anna.smith@gmail.com'), toMailbox('annasmith@gmail.com'));
  });

  test('gives what has no local part to cut as normalizeEmail gives it: a value with no "@", an empty one, one longer than an address may be', () => {
    assert.equal(toMailbox('Anna+News'), 'anna+news');
    assert.equal(toMailbox(''), '');
    assert.equal(toMailbox(null), '');
    assert.equal(toMailbox(`${'a'.repeat(309)}+news@example.com`), '');
  });
});

describe('toPunycodeEmail', () => {
  test('gives the normal form of an address with its domain in punycode', () => {
    assert.equal(toPunycodeEmail(' Anna@ПРИКЛАД.укр '), 'anna@xn--80aikifvh.xn--j1amh');
    assert.equal(toPunycodeEmail('anna@xn--80aikifvh.xn--j1amh'), 'anna@xn--80aikifvh.xn--j1amh');
    assert.equal(toPunycodeEmail('Anna+News@Example.COM'), 'anna+news@example.com');
    assert.equal(toPunycodeEmail('anna@xn--qei.example'), 'anna@xn--qei.example');
  });

  test('gives an empty string for a refused domain, never the domain it passes for', () => {
    ['victim@\u{FF45}xample.com', 'victim@exam\u{FE0F}ple.com', 'anna@relay\u{5D0}.test', 'anna'].forEach((email) => {
      assert.equal(toPunycodeEmail(email), '', email);
    });
  });
});

describe('normalizePhone', () => {
  test('returns the digits of a phone in the formats people type', () => {
    assert.equal(normalizePhone('+380 (67) 123-45-67'), '380671234567');
    assert.equal(normalizePhone('+1 (555) 123-4567'), '15551234567');
    assert.equal(normalizePhone('(+44) 20 7946 0958'), '442079460958');
    assert.equal(normalizePhone('067 123 45 67'), '0671234567');
    assert.equal(normalizePhone('555.123.4567'), '5551234567');
    assert.equal(normalizePhone('00380671234567'), '00380671234567');
    assert.equal(normalizePhone('380671234567'), '380671234567');
  });

  test('drops any whitespace around and inside: a number is often pasted from a formatted page', () => {
    assert.equal(normalizePhone('  +380 67 123 45 67\n'), '380671234567');
    assert.equal(normalizePhone('+380\u{A0}67\u{202F}123\t45 67'), '380671234567');
  });

  test('accepts 7 to 15 digits', () => {
    assert.equal(normalizePhone('123456'), null);
    assert.equal(normalizePhone('1234567'), '1234567');
    assert.equal(normalizePhone('123456789012345'), '123456789012345');
    assert.equal(normalizePhone('1234567890123456'), null);
    assert.equal(normalizePhone('+1 2 3 4 5 6 7 8 9 0 1 2 3 4 5'), '123456789012345');
  });

  test('returns null when a letter or any other character is left', () => {
    [
      '+380 67 123 45 67 ext 5',
      '380-67-CALL-NOW',
      '0671234567#',
      '067/123-45-67',
      '380671234567n',
      '+380\u{2013}67\u{2013}123\u{2013}45\u{2013}67',
      '\u{661}\u{662}\u{663}\u{664}\u{665}\u{666}\u{667}',
      '\u{FF10}\u{FF16}\u{FF17}\u{FF11}\u{FF12}\u{FF13}\u{FF14}\u{FF15}\u{FF16}\u{FF17}',
      '0x1234567',
      '1234567e2',
    ].forEach((phone) => {
      assert.equal(normalizePhone(phone), null, `normalizePhone(${JSON.stringify(phone)})`);
    });
  });

  test('returns null for an empty value and for separators alone', () => {
    ['', '   ', '+', '()-', '+ (  ) - .', null, undefined].forEach((phone) => {
      assert.equal(normalizePhone(phone), null);
    });
  });

  test('reads a value through toString', () => {
    assert.equal(normalizePhone(380671234567), '380671234567');
    assert.equal(normalizePhone(true), null);
    assert.equal(normalizePhone(['380671234567']), null);
  });

  test('rejects a raw value longer than 32 characters, even when the rest of it is separators', () => {
    const phone = '+380 67 123 45 67';

    assert.equal(normalizePhone(phone.padEnd(32)), '380671234567');
    assert.equal(normalizePhone(phone.padEnd(33)), null);
    assert.equal(normalizePhone(`${'-'.repeat(HOSTILE_REPEATS)}1234567`), null);
  });

  test('with isInternational gives the number in E.164, "+" and its digits: the form a provider takes and the one stored', () => {
    assert.equal(normalizePhone(E164_PHONE, INTERNATIONAL), E164_PHONE);
    assert.equal(normalizePhone('+1 (415) 555-2671', INTERNATIONAL), '+14155552671');
    assert.equal(normalizePhone('+44 20 7946 0958', INTERNATIONAL), '+442079460958');
  });

  test('with isInternational takes the spaces, dots, hyphens and brackets people type, and whitespace around the "+"', () => {
    [
      '+380 67 123 45 67',
      '+380 (67) 123-45-67',
      '+38 (067) 123 45 67',
      '+380.67.123.45.67',
      '+ 380 67 123 45 67',
      '  +380671234567\n',
      '\u{A0}+380\u{A0}67\u{202F}123\t45 67\u{A0}',
    ].forEach((phone) => {
      assert.equal(normalizePhone(phone, INTERNATIONAL), E164_PHONE, `normalizePhone(${JSON.stringify(phone)})`);
    });
  });

  test('with isInternational refuses a number whose text does not open with "+": a national one, one with the 00 prefix, bare digits and one with "+" inside a bracket', () => {
    ['067 123 45 67', '0671234567', '00380671234567', '380671234567', '(+44) 20 7946 0958', 380671234567].forEach((phone) => {
      assert.equal(normalizePhone(phone, INTERNATIONAL), null, `normalizePhone(${JSON.stringify(phone)})`);
    });
  });

  test('with isInternational refuses digits that open with 0 after the "+": no country code does', () => {
    ['+0671234567', '+00380671234567', '+ 0 67 123 45 67', '+(0) 67 123 45 67'].forEach((phone) => {
      assert.equal(normalizePhone(phone, INTERNATIONAL), null, `normalizePhone(${JSON.stringify(phone)})`);
    });
  });

  test('with isInternational accepts 7 to 15 digits after the "+", and refuses what the plain form refuses', () => {
    assert.equal(normalizePhone('+123456', INTERNATIONAL), null);
    assert.equal(normalizePhone('+1234567', INTERNATIONAL), '+1234567');
    assert.equal(normalizePhone('+123456789012345', INTERNATIONAL), '+123456789012345');
    assert.equal(normalizePhone('+1234567890123456', INTERNATIONAL), null);
    ['+380 67 123 45 67 ext 5', '+380671234567n', '+380\u{2013}67\u{2013}1234567', '', '   ', '+', '+ (  ) - .', null, undefined].forEach((phone) => {
      assert.equal(normalizePhone(phone, INTERNATIONAL), null, `normalizePhone(${JSON.stringify(phone)})`);
    });
  });

  test('with isInternational gives a stored number back as it is: E.164 normalizes to itself', () => {
    const stored = normalizePhone(' +380 (67) 123-45-67 ', INTERNATIONAL);

    assert.equal(normalizePhone(stored, INTERNATIONAL), stored);
  });

  test('without isInternational, or with it false, gives the digits alone as before, a national number among them', () => {
    [undefined, {}, { isInternational: false }].forEach((options) => {
      assert.equal(normalizePhone('+380 67 123 45 67', options), '380671234567', inspect(options));
      assert.equal(normalizePhone('067 123 45 67', options), '0671234567', inspect(options));
    });
  });

  test('requires the options to be a plain object', () => {
    [null, true, 1, 'international', [], [INTERNATIONAL], new Map([['isInternational', true]])].forEach((options) => {
      assert.throws(() => normalizePhone(E164_PHONE, options), { name: 'TypeError', message: OPTIONS_MESSAGE }, inspect(options));
    });
  });
});

describe('PHONE_RAW_MAX_LENGTH', () => {
  test('is the length of the longest text normalizePhone() reads, its separators counted, with isInternational too: one character more is refused unread', () => {
    const padded = ` ${E164_PHONE}`.padEnd(PHONE_RAW_MAX_LENGTH);

    assert.equal(normalizePhone(padded, INTERNATIONAL), E164_PHONE);
    assert.equal(normalizePhone(padded), E164_PHONE.slice(1));
    assert.equal(normalizePhone(`${padded} `, INTERNATIONAL), null);
    assert.equal(normalizePhone(`${padded} `), null);
  });
});

describe('PHONE_E164_MAX_LENGTH', () => {
  test('is the length of the longest number normalizePhone() gives with isInternational, "+" and 15 digits, which users.phone holds', () => {
    const longest = normalizePhone('+1 234 567 890 123 45', INTERNATIONAL);

    assert.equal(longest, '+123456789012345');
    assert.equal(longest.length, PHONE_E164_MAX_LENGTH);
    assert.equal(normalizePhone(`${longest}6`, INTERNATIONAL), null);
    assert.ok(PHONE_E164_MAX_LENGTH <= PHONE_COLUMN_LENGTH);
  });
});
