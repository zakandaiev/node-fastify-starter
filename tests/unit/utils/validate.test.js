import {
  EMAIL_MAX_LENGTH,
  REDIRECT_PATH_MAX_LENGTH,
  URL_MAX_LENGTH,
  findSharedDomain,
  ipInCidr,
  isAllowedHost,
  isBaseUrl,
  isCidr,
  isEmail,
  isHostname,
  isLoopbackAddress,
  isLoopbackHostname,
  isNativeRedirectUri,
  isPhone,
  isPrivateAddress,
  isS3Bucket,
  isS3Region,
  isSafeRedirectPath,
  isSecureWebUrl,
  isSerializedOrigin,
  isWebUrl,
  readHostname,
  toHostAddress,
  toIpAddress,
  toValidEmail,
} from '#utils/validate.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { domainToASCII } from 'node:url';
import { createTransport } from 'nodemailer';

const INSTANT_MS = 500;
const HOSTILE_LENGTH = 100000;
const SAMPLE_SIZE = 10;

const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(0x7F);
const TAB = String.fromCharCode(9);
const LINE_FEED = String.fromCharCode(10);
const CARRIAGE_RETURN = String.fromCharCode(13);
const NO_BREAK_SPACE = String.fromCharCode(0xA0);
const NEXT_LINE = String.fromCharCode(0x85);
const BACKSLASH = String.fromCharCode(0x5C);
const SOFT_HYPHEN = String.fromCharCode(0xAD);
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200B);
const ZERO_WIDTH_NON_JOINER = String.fromCharCode(0x200C);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCharCode(0x202E);
const GRAPHEME_JOINER = String.fromCharCode(0x34F);
const HANGUL_FILLER = String.fromCharCode(0x3164);
const VARIATION_SELECTOR = String.fromCharCode(0xFE0F);
const IDEOGRAPHIC_FULL_STOP = String.fromCharCode(0x3002);
const HEBREW_ALEF = String.fromCharCode(0x5D0);
const FULLWIDTH_E = String.fromCharCode(0xFF45);
const LIGATURE_FI = String.fromCharCode(0xFB01);
const SANS_SERIF_M = String.fromCodePoint(0x1D5C6);
const SCRIPT_URL = ['javascript', 'alert(1)'].join(':');

const NOT_STRINGS = [null, undefined, 0, 1, true, {}, [], ['127.0.0.1'], { toString: () => '127.0.0.1' }];

const MAPPED_RANGES = [
  [0x80, 0x33FF],
  [0xA640, 0xABFF],
  [0xF900, 0xFFFF],
  [0x10780, 0x107BA],
  [0x1CCF0, 0x1CCF9],
  [0x1D400, 0x1D7FF],
  [0x1F100, 0x1F10A],
  [0xE0100, 0xE01EF],
];

const NOT_CANONICAL_ADDRESSES = [
  '',
  'localhost',
  ' 127.0.0.1',
  '127.0.0.1 ',
  `127.0.0.1${LINE_FEED}`,
  '127.1',
  '2130706433',
  '0x7f.0.0.1',
  '0177.0.0.1',
  '010.0.0.1',
  '127.0.0.1:80',
  '127.0.0.256',
  '[::1]',
  '[::1]:80',
  '::1/128',
  '::g',
  '1:2:3:4:5:6:7:8:9',
];

function assertAll(predicate, values, expected) {
  values.forEach((value) => {
    assert.equal(predicate(value), expected, `${predicate.name}(${JSON.stringify(value)})`);
  });
}

function listCharacters(ranges) {
  return ranges.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (unused, index) => String.fromCodePoint(first + index)));
}

function toMailedForm(address) {
  const domainIndex = address.lastIndexOf('@') + 1;

  return `${address.slice(0, domainIndex)}${domainToASCII(address.slice(domainIndex).normalize('NFC'))}`;
}

function isInternationalPhone(value) {
  return isPhone(value, { isInternational: true });
}

function measure(fn) {
  const startedAt = performance.now();

  fn();

  return performance.now() - startedAt;
}

describe('isEmail', () => {
  test('accepts an address of the shape local@domain.tld', () => {
    assertAll(isEmail, [
      'john@example.com',
      'john.doe+tag@mail.example.co.uk',
      'user_name@example.io',
      "o'brien@example.com",
      'anna..maria@example.com',
      'anna.@example.com',
      'a@b.c',
      'josé@example.com',
      'іван@приклад.укр',
      `می${ZERO_WIDTH_NON_JOINER}خواهم@example.com`,
    ], true);
  });

  test('checks the normalized form: letter case and outer whitespace do not matter', () => {
    assertAll(isEmail, ['John@Example.COM', '  john@example.com  ', `john@example.com${LINE_FEED}`], true);
  });

  test('rejects an address without exactly one "@" or with an empty side', () => {
    assertAll(isEmail, ['', 'john', 'john.example.com', '@example.com', 'john@', 'john@@example.com', 'john@doe@example.com'], false);
  });

  test('rejects a domain without a dot or with an empty label', () => {
    assertAll(isEmail, ['john@localhost', 'john@.com', 'john@example.', 'john@example..com', 'john@.'], false);
  });

  test('takes in a domain the letters, digits, marks, hyphens and underscores a host takes, and nothing else', () => {
    assertAll(isEmail, ['john@mail-relay.example.com', 'john@mail_relay.example.com', 'john@1.2.3.4'], true);
    assertAll(isEmail, [
      'john@app#mail.test',
      'john@mail%relay.test',
      'john@[127.0.0.1].test',
      'john@a^b.test',
      'john@a/b.test',
      'john@a:b.test',
      'john@a!b.test',
      "john@o'brien.test",
    ], false);
  });

  test('takes a domain of any script in Unicode and in punycode, in any letter case', () => {
    assertAll(isEmail, [
      'john@приклад.укр',
      'john@ПРИКЛАД.УКР',
      'john@xn--80aikifvh.xn--j1amh',
      'john@XN--80AIKIFVH.XN--J1AMH',
      'john@приклад.xn--j1amh',
      'john@straße.de',
      'john@สำนักงาน.ไทย',
      'john@xn--qei.example',
    ], true);
  });

  test('rejects a domain that reads as another one or as none: a character UTS-46 reads as ASCII, one it skips, punycode it cannot read beside a label it can and a short form of an IPv4 address', () => {
    assertAll(isEmail, [
      `victim@${FULLWIDTH_E}xample.com`,
      `victim@example.co${SANS_SERIF_M}`,
      `victim@${LIGATURE_FI}eld.com`,
      `victim@example${IDEOGRAPHIC_FULL_STOP}com`,
      `victim@exam${VARIATION_SELECTOR}ple.com`,
      `victim@exam${GRAPHEME_JOINER}ple.com`,
      `victim@exam${HANGUL_FILLER}ple.com`,
      `victim@exam${SOFT_HYPHEN}ple.com`,
      `victim@приклад${VARIATION_SELECTOR}.укр`,
      'victim@xn---80aikifvh.xn--j1amh',
      'victim@127.1',
      'victim@0x7f.0.0.1',
    ], false);
  });

  test('rejects a domain that domainToASCII() refuses: Latin and Hebrew letters in one label, a number for the last label', () => {
    assertAll(isEmail, [`john@relay${HEBREW_ALEF}.test`, 'john@example.123'], false);
  });

  test('rejects a local part that a mail server may read as the one of another mailbox: quotes, comments, the other specials of RFC 5322, a dot before it and invisible characters', () => {
    assertAll(isEmail, [
      '"anna"@example.com',
      '"anna,maria"@example.com',
      'anna(1)@example.com',
      '(1)anna@example.com',
      'anna,maria@example.com',
      'anna;maria@example.com',
      'anna:maria@example.com',
      'anna<maria@example.com',
      'anna>maria@example.com',
      'anna[maria]@example.com',
      `anna${BACKSLASH}maria@example.com`,
      '.anna@example.com',
      `${ZERO_WIDTH_SPACE}anna@example.com`,
      `an${SOFT_HYPHEN}na@example.com`,
      `anna${RIGHT_TO_LEFT_OVERRIDE}@example.com`,
    ], false);
  });

  test('rejects whitespace and control characters inside the address', () => {
    assertAll(isEmail, [
      'john doe@example.com',
      'john@exa mple.com',
      `john${TAB}@example.com`,
      `john@example.com${LINE_FEED}bcc@example.com`,
      `john${NUL}@example.com`,
      `john@example${DEL}.com`,
    ], false);
  });

  test('accepts 254 characters and rejects 255', () => {
    const domain = '@example.com';

    assert.equal(isEmail(`${'a'.repeat(254 - domain.length)}${domain}`), true);
    assert.equal(isEmail(`${'a'.repeat(255 - domain.length)}${domain}`), false);
  });

  test('rejects what is not a string, even when its text form is an address', () => {
    assertAll(isEmail, [...NOT_STRINGS, ['john@example.com'], { toString: () => 'john@example.com' }], false);
  });

  test('answers instantly on a long hostile input', () => {
    const inputs = [
      'a'.repeat(HOSTILE_LENGTH),
      '@'.repeat(HOSTILE_LENGTH),
      `a@${'a.'.repeat(HOSTILE_LENGTH / 2)}`,
      `${'a'.repeat(HOSTILE_LENGTH / 2)}@${'.'.repeat(HOSTILE_LENGTH / 2)}`,
      `a@${'.a'.repeat(120)} `,
    ];

    assert.ok(measure(() => assertAll(isEmail, inputs, false)) < INSTANT_MS);
  });
});

describe('EMAIL_MAX_LENGTH', () => {
  test('is the length of the longest address isEmail accepts, whichever side of the "@" is long', () => {
    const longLocal = `${'a'.repeat(EMAIL_MAX_LENGTH - '@example.com'.length)}@example.com`;
    const longDomain = `a@${'b'.repeat(EMAIL_MAX_LENGTH - 'a@.com'.length)}.com`;

    [longLocal, longDomain].forEach((address) => {
      assert.equal(address.length, EMAIL_MAX_LENGTH);
      assert.equal(isEmail(address), true);
      assert.equal(isEmail(`a${address}`), false);
    });
  });

  test('is measured on the address isEmail checks: the outer whitespace it trims is not counted', () => {
    const address = `${'a'.repeat(EMAIL_MAX_LENGTH - '@example.com'.length)}@example.com`;

    assert.equal(isEmail(`  ${address}  `), true);
    assert.equal(isEmail(`  a${address}  `), false);
  });
});

describe('toValidEmail', () => {
  test('gives an email in the form it is stored and searched in: trimmed, in lower case and NFC', () => {
    assert.equal(toValidEmail('  Anna@Example.COM '), 'anna@example.com');
    assert.equal(toValidEmail('Ce\u0301line@example.com'), 'c\u00e9line@example.com');
  });

  test('gives one email for the Unicode and the punycode of a domain, the one in Unicode', () => {
    ['anna@приклад.укр', 'Anna@ПРИКЛАД.УКР', 'anna@xn--80aikifvh.xn--j1amh', 'ANNA@XN--80AIKIFVH.XN--J1AMH'].forEach((value) => {
      assert.equal(toValidEmail(value), 'anna@приклад.укр', value);
    });
  });

  test('gives an email in NFC that nodemailer mails to itself, whatever character its domain holds and whatever hyphen its punycode has to spare: no two share a mailbox', async () => {
    const characters = listCharacters(MAPPED_RANGES);
    const typed = characters.map((character) => `exam${character}ple.com`);
    const respelled = characters.map((character) => domainToASCII(`${character}.example`))
      .filter((domain) => domain.startsWith('xn--'))
      .map((domain) => domain.replace('xn--', 'xn---'));
    const domains = [...typed, ...respelled, `vi${String.fromCharCode(0xEA, 0x323)}t.example`, 'xn--vit-gma95z.example'];
    const emails = ['victim', 'віктим'].flatMap((name) => domains.map((domain) => toValidEmail(`${name}@${domain}`)));
    const stored = [...new Set(emails.filter((email) => email !== null))];
    const { envelope } = await createTransport({ streamTransport: true }).sendMail({
      from: 'noreply@app.test',
      to: stored.map((address) => ({ name: '', address })),
      text: 'Your code',
    });
    const mailed = stored.map((email) => toMailedForm(email));
    const uncomposed = stored.filter((email) => email !== email.normalize('NFC'));
    const strays = envelope.to.filter((address, index) => toMailedForm(address) !== mailed[index]);

    assert.ok(stored.length > characters.length / 2, `${stored.length} emails of ${characters.length} characters`);
    assert.equal(stored.includes('victim@example.com'), false);
    // A sample: the diff of two long lists that differ takes node:assert gigabytes of memory.
    assert.deepEqual(uncomposed.slice(0, SAMPLE_SIZE), []);
    assert.deepEqual(strays.slice(0, SAMPLE_SIZE), []);
    assert.equal(envelope.to.length, stored.length);
    assert.equal(new Set(mailed).size, mailed.length);
  });

  test('gives null for what is no email, a text that is not one included', () => {
    ['anna.example.com', '', ' ', null, undefined, 42, {}, `${'a'.repeat(EMAIL_MAX_LENGTH)}@example.com`].forEach((value) => {
      assert.equal(toValidEmail(value), null);
    });
  });
});

describe('isPhone', () => {
  test('accepts a number the way people type it', () => {
    assertAll(isPhone, ['+380501234567', '380 50 123 45 67', '+1 (415) 555-2671', '050.123.45.67', '1234567', '123456789012345'], true);
  });

  test('rejects letters, too few and too many digits', () => {
    assertAll(isPhone, ['', 'phone', '+38050123456x', '123456', '1234567890123456', '+', '()'], false);
  });

  test('rejects what is not a string, a number included', () => {
    assertAll(isPhone, [...NOT_STRINGS, 380501234567], false);
  });

  test('with isInternational accepts a number that opens with "+" and a country code, typed the way people type it', () => {
    assertAll(isInternationalPhone, ['+380501234567', '+380 50 123 45 67', '+1 (415) 555-2671', '+44.20.7946.0958', ' +380501234567 ', '+1234567', '+123456789012345'], true);
  });

  test('with isInternational rejects a number without its "+" and one whose country code would open with 0', () => {
    assertAll(isInternationalPhone, ['380501234567', '380 50 123 45 67', '050.123.45.67', '00380501234567', '+0501234567', '+00380501234567'], false);
  });

  test('with isInternational still rejects letters, too few and too many digits, and what is not a string', () => {
    assertAll(isInternationalPhone, ['', 'phone', '+38050123456x', '+123456', '+1234567890123456', '+', '()', ...NOT_STRINGS, 380501234567], false);
  });

  test('passes its options to normalizePhone(): isInternational false is the plain check, and a string with options that are no object throws', () => {
    assert.equal(isPhone('050.123.45.67', { isInternational: false }), true);
    assert.equal(isPhone('050.123.45.67', {}), true);
    [null, true, 'international', []].forEach((options) => {
      assert.throws(() => isPhone('+380501234567', options), { name: 'TypeError', message: /requires options to be a plain object/ }, JSON.stringify(options));
    });
  });
});

describe('isCidr', () => {
  test('accepts an IPv4 block', () => {
    assertAll(isCidr, ['10.0.0.0/8', '192.168.1.0/24', '0.0.0.0/0', '1.2.3.4/32', '172.16.0.0/12'], true);
  });

  test('accepts an IPv6 block', () => {
    assertAll(isCidr, ['::/0', '::1/128', 'fd00::/8', '2001:db8::/32', 'FE80::/10', '::ffff:10.0.0.0/104'], true);
  });

  test('accepts an address with host bits set: the prefix alone defines the block', () => {
    assertAll(isCidr, ['10.1.2.3/8', '2001:db8::1/32'], true);
  });

  test('rejects a prefix length that is missing or out of range', () => {
    assertAll(isCidr, ['10.0.0.0', '10.0.0.0/', '/8', '10.0.0.0/33', '::/129', '10.0.0.0/999', '::/1000'], false);
  });

  test('rejects a prefix length that is not a plain decimal integer', () => {
    assertAll(isCidr, ['10.0.0.0/+8', '10.0.0.0/-8', '10.0.0.0/08', '10.0.0.0/ 8', '10.0.0.0/8 ', '10.0.0.0/8.0', '10.0.0.0/0x8', '10.0.0.0/8/8', '10.0.0.0/a'], false);
  });

  test('rejects an address that is not canonical or carries a zone', () => {
    assertAll(isCidr, ['10.0.0/8', '010.0.0.0/8', ' 10.0.0.0/8', 'localhost/8', 'fe80::1%eth0/64', '[::1]/128'], false);
  });

  test('rejects what is not a string', () => {
    assertAll(isCidr, NOT_STRINGS, false);
  });

  test('answers instantly on a long hostile input', () => {
    const inputs = ['/'.repeat(HOSTILE_LENGTH), `10.0.0.0/${'1'.repeat(HOSTILE_LENGTH)}`, `${'1.'.repeat(HOSTILE_LENGTH)}/8`];

    assert.ok(measure(() => assertAll(isCidr, inputs, false)) < INSTANT_MS);
  });
});

describe('ipInCidr', () => {
  test('includes the first and the last address of an IPv4 block and nothing next to it', () => {
    assert.equal(ipInCidr('10.0.0.0', '10.0.0.0/8'), true);
    assert.equal(ipInCidr('10.255.255.255', '10.0.0.0/8'), true);
    assert.equal(ipInCidr('9.255.255.255', '10.0.0.0/8'), false);
    assert.equal(ipInCidr('11.0.0.0', '10.0.0.0/8'), false);
    assert.equal(ipInCidr('192.168.1.255', '192.168.1.0/24'), true);
    assert.equal(ipInCidr('192.168.2.0', '192.168.1.0/24'), false);
  });

  test('treats /32 as one address and /0 as all of them', () => {
    assert.equal(ipInCidr('1.2.3.4', '1.2.3.4/32'), true);
    assert.equal(ipInCidr('1.2.3.5', '1.2.3.4/32'), false);
    assert.equal(ipInCidr('203.0.113.7', '0.0.0.0/0'), true);
    assert.equal(ipInCidr('2001:db8::1', '::/0'), true);
  });

  test('includes the first and the last address of an IPv6 block and nothing next to it', () => {
    assert.equal(ipInCidr('fd00::', 'fd00::/8'), true);
    assert.equal(ipInCidr('fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fd00::/8'), true);
    assert.equal(ipInCidr('fcff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fd00::/8'), false);
    assert.equal(ipInCidr('fe00::', 'fd00::/8'), false);
    assert.equal(ipInCidr('::1', '::1/128'), true);
    assert.equal(ipInCidr('::2', '::1/128'), false);
  });

  test('reads letter case and the long form of an IPv6 address alike', () => {
    assert.equal(ipInCidr('FD00::1', 'fd00::/8'), true);
    assert.equal(ipInCidr('fd00:0:0:0:0:0:0:1', 'FD00::/8'), true);
  });

  test('matches an IPv4-mapped IPv6 address against an IPv4 block as the IPv4 address it carries', () => {
    assert.equal(ipInCidr('::ffff:10.0.0.1', '10.0.0.0/8'), true);
    assert.equal(ipInCidr('::ffff:a00:1', '10.0.0.0/8'), true);
    assert.equal(ipInCidr('::ffff:11.0.0.1', '10.0.0.0/8'), false);
  });

  test('does not match an IPv4 address against an IPv6 block, except the block of the mapped form', () => {
    assert.equal(ipInCidr('10.0.0.1', 'fd00::/8'), false);
    assert.equal(ipInCidr('10.0.0.1', '::ffff:0:0/96'), true);
  });

  test('ignores the zone of a link-local address', () => {
    assert.equal(ipInCidr('fe80::1%eth0', 'fe80::/10'), true);
  });

  test('ignores host bits of the block address', () => {
    assert.equal(ipInCidr('10.9.9.9', '10.1.2.3/8'), true);
  });

  test('returns false for an invalid address or block', () => {
    assert.equal(ipInCidr('10.0.0.1', '10.0.0.0'), false);
    assert.equal(ipInCidr('10.0.0.1', '10.0.0.0/33'), false);
    assert.equal(ipInCidr('10.0.0.1', 'fe80::1%eth0/64'), false);
    assert.equal(ipInCidr('10.0.0.1/8', '10.0.0.0/8'), false);

    NOT_CANONICAL_ADDRESSES.forEach((address) => {
      assert.equal(ipInCidr(address, '0.0.0.0/0'), false, `ipInCidr(${JSON.stringify(address)})`);
      assert.equal(ipInCidr(address, '::/0'), false, `ipInCidr(${JSON.stringify(address)})`);
    });
  });

  test('returns false for what is not a string', () => {
    NOT_STRINGS.forEach((value) => {
      assert.equal(ipInCidr(value, '0.0.0.0/0'), false);
      assert.equal(ipInCidr('10.0.0.1', value), false);
    });
  });
});

describe('toIpAddress', () => {
  test('gives an address of either family back as it is written, a zone included', () => {
    ['203.0.113.7', '2001:db8::1', 'FE80::1%eth0', '::ffff:203.0.113.7', '1111:2222:3333:4444:5555:6666:123.123.123.123'].forEach((address) => {
      assert.equal(toIpAddress(address), address);
    });
  });

  test('gives null for a text that is no address, for an address longer than a column of them and for what is not a string', () => {
    [...NOT_CANONICAL_ADDRESSES, 'unknown', '203.0.113.7, 10.0.0.1', `fe80::1%${'z'.repeat(60)}`].forEach((value) => {
      assert.equal(toIpAddress(value), null, JSON.stringify(value));
    });
    NOT_STRINGS.forEach((value) => assert.equal(toIpAddress(value), null));
  });
});

describe('isLoopbackAddress', () => {
  test('accepts the whole 127.0.0.0/8 and ::1', () => {
    assertAll(isLoopbackAddress, ['127.0.0.1', '127.0.0.0', '127.255.255.255', '127.1.2.3', '::1', '0:0:0:0:0:0:0:1'], true);
  });

  test('accepts the IPv4-mapped form of an IPv4 loopback address', () => {
    assertAll(isLoopbackAddress, ['::ffff:127.0.0.1', '::FFFF:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1'], true);
  });

  test('ignores the zone of ::1', () => {
    assert.equal(isLoopbackAddress('::1%lo'), true);
  });

  test('rejects the addresses next to the loopback blocks and other addresses', () => {
    assertAll(isLoopbackAddress, [
      '126.255.255.255',
      '128.0.0.0',
      '0.0.0.0',
      '10.0.0.1',
      '192.168.0.1',
      '::',
      '::2',
      '::ffff:126.255.255.255',
      '::ffff:128.0.0.0',
      '::127.0.0.1',
      'fe80::1',
    ], false);
  });

  test('rejects a host name and every spelling that is not the canonical text of an address', () => {
    assertAll(isLoopbackAddress, NOT_CANONICAL_ADDRESSES, false);
  });

  test('rejects what is not a string', () => {
    assertAll(isLoopbackAddress, NOT_STRINGS, false);
  });
});

describe('toHostAddress', () => {
  test('takes the brackets off an IPv6 hostname, as URL writes it, and leaves any other as it is', () => {
    assert.deepEqual(['[::1]', '[2001:db8::1]', '127.0.0.1', 'example.com', 'localhost'].map((hostname) => toHostAddress(hostname)), ['::1', '2001:db8::1', '127.0.0.1', 'example.com', 'localhost']);
  });

  test('leaves a bracket without its pair, and gives a text for what is no text', () => {
    assert.deepEqual(['[::1', '::1]', '[]'].map((hostname) => toHostAddress(hostname)), ['[::1', '::1]', '']);
    assert.deepEqual([null, undefined].map((hostname) => toHostAddress(hostname)), ['', '']);
  });
});

describe('isLoopbackHostname', () => {
  test('accepts localhost and a loopback address, an IPv6 one in brackets too', () => {
    assertAll(isLoopbackHostname, ['localhost', '127.0.0.1', '127.8.9.10', '[::1]', '::1', '[::ffff:7f00:1]'], true);
  });

  test('refuses a name any resolver may send elsewhere and every other address', () => {
    assertAll(isLoopbackHostname, ['app.localhost', 'localhost.example.com', 'LOCALHOST', '10.0.0.1', '[fe80::1]', '', null, undefined], false);
  });
});

describe('isHostname', () => {
  test('takes a host as the hostname of a URL writes it: a name in lower case and punycode, localhost and an IPv4 address', () => {
    assertAll(isHostname, ['googleusercontent.com', 't.me', 'cdn.example.com', 'xn--80ak6aa92e.example', 'localhost', '127.0.0.1'], true);
  });

  test('refuses what a URL would write otherwise or not take as a host: upper case, Unicode, a port, a path, credentials, a scheme, a space, a short IPv4 form, an IPv6 address', () => {
    assertAll(isHostname, [
      'Cdn.Example.com',
      'приклад.example',
      'cdn.example.com:443',
      'cdn.example.com/avatars',
      'anna@cdn.example.com',
      'https://cdn.example.com',
      'cdn example.com',
      '127.1',
      '[::1]',
      '::1',
      '',
    ], false);
  });

  test('refuses what is not a string, even when its text form is a host', () => {
    assertAll(isHostname, NOT_STRINGS, false);
  });
});

describe('isAllowedHost', () => {
  const PUSH_SERVICES = ['push.apple.com', 'fcm.googleapis.com', '::1'];

  function isPushService(hostname) {
    return isAllowedHost(hostname, PUSH_SERVICES);
  }

  test('takes a host of the list and any subdomain of one, an IPv6 address without its brackets among them', () => {
    assertAll(isPushService, ['push.apple.com', 'web.push.apple.com', 'a.b.push.apple.com', 'fcm.googleapis.com', '::1'], true);
  });

  test('refuses a host that merely ends with the letters of one, one that holds one, its parent domain, another case and the brackets of a URL', () => {
    assertAll(isPushService, ['xpush.apple.com', 'push.apple.com.example.com', 'apple.com', 'Push.Apple.com', '[::1]', 'googleapis.com', ''], false);
  });

  test('refuses a host that is no text and any host without a list', () => {
    assertAll(isPushService, NOT_STRINGS, false);
    [undefined, null, 'push.apple.com', []].forEach((allowedHosts) => assert.equal(isAllowedHost('push.apple.com', allowedHosts), false, String(allowedHosts)));
  });
});

describe('readHostname', () => {
  test('gives the hostname of a Host as a URL writes it: without the port, in lower case, an IPv6 address in its brackets', () => {
    assert.deepEqual(
      ['example.com:8443', 'App.Example.COM', 'APP.TEST:443', '[::1]:4173'].map((host) => readHostname(host)),
      ['example.com', 'app.example.com', 'app.test', '[::1]'],
    );
  });

  test('gives null for a Host with a userinfo, which a URL would read as the host after the "@"', () => {
    assertAll(readHostname, ['evil.com@localhost', 'user:secret@localhost'], null);
  });

  test('gives null for a Host a URL cannot parse and for what is not a string, even when its text form is a host', () => {
    assertAll(readHostname, ['local host', 'example.com:65536', '[::1', '', ...NOT_STRINGS], null);
  });
});

describe('findSharedDomain', () => {
  function findEach(pairs) {
    return pairs.map(([hostname, otherHostname]) => findSharedDomain(hostname, otherHostname));
  }

  function listSharing(pairs) {
    return pairs.filter(([hostname, otherHostname]) => findSharedDomain(hostname, otherHostname) !== null);
  }

  test('gives the parent of two sibling hosts', () => {
    assert.deepEqual(findEach([['api.app.test', 'www.app.test'], ['api.example.com', 'app.example.com']]), ['app.test', 'example.com']);
  });

  test('gives the apex for an apex and a subdomain of it, in either order', () => {
    assert.deepEqual(findEach([['example.com', 'api.example.com'], ['api.example.com', 'example.com']]), ['example.com', 'example.com']);
  });

  test('gives the closest parent both hosts are under, never a wider one', () => {
    assert.deepEqual(findEach([['app.eu.example.com', 'api.eu.example.com'], ['a.b.eu.example.com', 'c.eu.example.com']]), ['eu.example.com', 'eu.example.com']);
  });

  test('gives back a hostname paired with itself, localhost and an IP address among them', () => {
    const hostnames = ['app.test', 'localhost', '127.0.0.1'];

    assert.deepEqual(findEach(hostnames.map((hostname) => [hostname, hostname])), hostnames);
  });

  test('gives null for two hosts that share the top-level label alone, two names under localhost among them: labels are compared whole', () => {
    assert.deepEqual(listSharing([
      ['a.test', 'b.test'],
      ['test', 'app.test'],
      ['app.localhost', 'api.localhost'],
      ['localhost', 'app.localhost'],
      ['example.com', 'myexample.com'],
    ]), []);
  });

  test('gives null for an IP address beside a name, and for two addresses, even two that end in the same numbers', () => {
    assert.deepEqual(listSharing([['127.0.0.1', 'localhost'], ['localhost', '127.0.0.1'], ['192.168.0.1', '10.0.0.1']]), []);
  });

  test('gives null for a hostname with a label a cookie Domain does not take: empty, as of a trailing dot, with a hyphen at an end, or longer than 63 characters', () => {
    const longLabel = 'a'.repeat(64);

    assert.deepEqual(listSharing([
      ['app.test.', 'www.app.test.'],
      ['app.test.', 'www.app.test'],
      ['www.app.test', 'app.test.'],
      ['app.test', '.app.test'],
      ['app.test', 'www..app.test'],
      ['www..app.test', 'app.test'],
      ['a..b.app.test', 'c.app.test'],
      ['api.-x-.test', 'www.-x-.test'],
      ['api.app.test', 'www-.app.test'],
      [`api.${longLabel}.test`, `www.${longLabel}.test`],
    ]), []);
  });

  test('gives null for a value isHostname() refuses, even beside the same value or a sibling written alike: a port, upper case, what is not a string', () => {
    const refused = ['app.test:443', 'App.Test', ...NOT_STRINGS];
    const pairs = [
      ...refused.flatMap((value) => [[value, 'www.app.test'], ['www.app.test', value], [value, value]]),
      ['www.app.test:443', 'api.app.test:443'],
      ['WWW.App.Test', 'API.App.Test'],
    ];

    assert.deepEqual(listSharing(pairs), []);
  });
});

describe('isPrivateAddress', () => {
  const IPV4_BLOCKS = [
    ['0.0.0.0', '0.255.255.255', null, '1.0.0.0'],
    ['10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
    ['100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
    ['127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
    ['169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
    ['172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
    ['192.0.0.0', '192.0.0.255', '191.255.255.255', '192.0.1.0'],
    ['192.0.2.0', '192.0.2.255', '192.0.1.255', '192.0.3.0'],
    ['192.88.99.0', '192.88.99.255', '192.88.98.255', '192.88.100.0'],
    ['192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
    ['198.18.0.0', '198.19.255.255', '198.17.255.255', '198.20.0.0'],
    ['198.51.100.0', '198.51.100.255', '198.51.99.255', '198.51.101.0'],
    ['203.0.113.0', '203.0.113.255', '203.0.112.255', '203.0.114.0'],
    ['224.0.0.0', '239.255.255.255', '223.255.255.255', null],
    ['240.0.0.0', '255.255.255.255', null, null],
  ];

  const IPV6_BLOCKS = [
    ['::', '::ffff:ffff', null, '::1:0:0'],
    ['64:ff9b:1::', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff', '64:ff9b:0:ffff:ffff:ffff:ffff:ffff', '64:ff9b:2::'],
    ['100::', '100::ffff:ffff:ffff:ffff', 'ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '100:0:0:1::'],
    ['2001:2::', '2001:2:0:ffff:ffff:ffff:ffff:ffff', '2001:1:ffff:ffff:ffff:ffff:ffff:ffff', '2001:2:1::'],
    ['2001:10::', '2001:1f:ffff:ffff:ffff:ffff:ffff:ffff', '2001:f:ffff:ffff:ffff:ffff:ffff:ffff', '2001:20::'],
    ['2001:db8::', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db9::'],
    ['3fff::', '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff', '3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '3fff:1000::'],
    ['5f00::', '5f00:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '5eff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '5f01::'],
    ['fc00::', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe00::'],
    ['fe80::', 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff', null],
    ['fec0::', 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', null, null],
    ['ff00::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', null, null],
  ];

  function assertBlocks(blocks) {
    blocks.forEach(([first, last, before, after]) => {
      assertAll(isPrivateAddress, [first, last], true);
      assertAll(isPrivateAddress, [before, after].filter(Boolean), false);
    });
  }

  test('accepts the first and the last address of every special IPv4 block and rejects the neighbours', () => {
    assertBlocks(IPV4_BLOCKS);
  });

  test('accepts the first and the last address of every special IPv6 block and rejects the neighbours', () => {
    assertBlocks(IPV6_BLOCKS);
  });

  test('accepts the addresses an SSRF guard is there for', () => {
    assertAll(isPrivateAddress, ['127.0.0.1', '0.0.0.0', '169.254.169.254', '10.0.0.1', '172.17.0.1', '192.168.1.1', '100.100.100.200', '::1', '::', 'fd00:ec2::254', 'fe80::1'], true);
  });

  test('rejects public addresses', () => {
    assertAll(isPrivateAddress, [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '172.15.0.1',
      '192.167.0.1',
      '2001:4860:4860::8888',
      '2606:4700:4700::1111',
      '2a00:1450:4001:81b::200e',
    ], false);
  });

  test('judges an IPv4-mapped address by the IPv4 address it carries', () => {
    assertAll(isPrivateAddress, ['::ffff:10.0.0.1', '::ffff:a00:1', '::FFFF:127.0.0.1', '::ffff:169.254.169.254', '0:0:0:0:0:ffff:c0a8:101'], true);
    assertAll(isPrivateAddress, ['::ffff:8.8.8.8', '::ffff:808:808', '::ffff:11.0.0.0'], false);
  });

  test('judges a NAT64 address by the IPv4 address it carries', () => {
    assertAll(isPrivateAddress, ['64:ff9b::10.0.0.1', '64:ff9b::a00:1', '64:ff9b::127.0.0.1', '64:ff9b::169.254.169.254', '64:ff9b::', '64:ff9b::ffff:ffff'], true);
    assertAll(isPrivateAddress, ['64:ff9b::8.8.8.8', '64:ff9b::808:808', '64:ff9b::9.255.255.255', '64:ff9b::11.0.0.0'], false);
  });

  test('judges a 6to4 address by the IPv4 address it carries', () => {
    assertAll(isPrivateAddress, ['2002:a00:1::1', '2002:7f00:1::', '2002:c0a8:101::1', '2002:a9fe:a9fe::1', '2002::', '2002:ffff:ffff::1'], true);
    assertAll(isPrivateAddress, ['2002:808:808::1', '2002:9ff:ffff:ffff:ffff:ffff:ffff:ffff', '2002:b00::'], false);
  });

  test('treats the deprecated IPv4-compatible form as not public, whatever it carries', () => {
    assertAll(isPrivateAddress, ['::8.8.8.8', '::127.0.0.1', '::a00:1'], true);
  });

  test('leaves a Teredo address public: the IPv4 address inside it is obfuscated and no route leads inside', () => {
    assert.equal(isPrivateAddress('2001:0:4136:e378:8000:63bf:3fff:fdd2'), false);
  });

  test('ignores the zone and the letter case of an IPv6 address', () => {
    assertAll(isPrivateAddress, ['fe80::1%eth0', 'FE80::1', 'FC00::1', 'FD12:3456:789A::1'], true);
  });

  test('returns false for what is not the canonical text of an address: an SSRF guard checks validity on its own', () => {
    assertAll(isPrivateAddress, [...NOT_CANONICAL_ADDRESSES, '10.1', '167772161', '0xa.0.0.1', '012.0.0.1', '[fc00::1]', '10.0.0.1:80', '10.0.0.1/8'], false);
  });

  test('rejects what is not a string', () => {
    assertAll(isPrivateAddress, NOT_STRINGS, false);
  });
});

describe('isWebUrl', () => {
  test('takes an http or https address without credentials', () => {
    ['https://hooks.example.com/services/T/B/X', 'http://127.0.0.1:8080/hook?token=abc', 'https://EXAMPLE.com'].forEach((value) => {
      assert.equal(isWebUrl(value), true, value);
    });
  });

  test('refuses credentials, which fetch() refuses to send, another scheme, and what is not an address', () => {
    ['https://user:pass@hooks.example.com/x', 'https://user@hooks.example.com/x', 'https://:pass@hooks.example.com/x', 'ftp://example.com/x', 'mailto:anna@example.com', 'file:///etc/passwd', '//example.com/x', 'not a url', '', null, 42, new URL('https://example.com')].forEach((value) => {
      assert.equal(isWebUrl(value), false, String(value));
    });
  });
});

describe('isSecureWebUrl', () => {
  test('takes https anywhere and plain http on a loopback host alone', () => {
    [
      'https://www.google.com/recaptcha/api/siteverify',
      'https://EXAMPLE.com:8443/x?y=1',
      'http://127.0.0.1:4000/token',
      'http://127.8.9.10/token',
      'http://localhost/token',
      'http://[::1]:8080/token',
    ].forEach((value) => {
      assert.equal(isSecureWebUrl(value), true, value);
    });
  });

  test('refuses plain http to any other host, credentials, another scheme and what is not an address', () => {
    [
      'http://www.google.com/recaptcha/api/siteverify',
      'http://10.0.0.5/token',
      'http://localhost.example.com/token',
      'https://user:pass@www.google.com/x',
      'ftp://127.0.0.1/x',
      'not a url',
      '',
      null,
      42,
    ].forEach((value) => {
      assert.equal(isSecureWebUrl(value), false, String(value));
    });
  });
});

describe('isSerializedOrigin', () => {
  test('takes an origin as a browser writes it in Origin: the scheme and the host in lower case, the host in punycode, and a port only other than the default, over https or http', () => {
    assertAll(isSerializedOrigin, [
      'https://appleid.apple.com',
      'https://id.example.com:8443',
      'https://xn--e1afmkfd.xn--p1ai',
      'http://example.com',
      'http://localhost:5173',
      'http://127.0.0.1:4000',
      'http://[::1]:8080',
    ], true);
  });

  test('refuses a path, a closing slash, a query and a fragment, empty ones too, which no Origin carries', () => {
    assertAll(isSerializedOrigin, [
      'https://appleid.apple.com/auth/authorize',
      'https://appleid.apple.com/',
      'https://appleid.apple.com?',
      'https://appleid.apple.com?client_id=x',
      'https://appleid.apple.com#',
      'https://appleid.apple.com#x',
    ], false);
  });

  test('refuses what a browser would write otherwise: the default port written out, a scheme or a host in capitals, a host in Unicode, a short IPv4 form, and whitespace or a backslash URL drops or reads as a slash', () => {
    assertAll(isSerializedOrigin, [
      'https://appleid.apple.com:443',
      'http://localhost:80',
      'HTTPS://appleid.apple.com',
      'https://AppleID.apple.com',
      'https://пример.рф',
      'http://127.1:4000',
      ' https://appleid.apple.com',
      `https://appleid.apple.com${LINE_FEED}`,
      `https://apple${TAB}id.apple.com`,
      `https:${BACKSLASH}${BACKSLASH}appleid.apple.com`,
    ], false);
  });

  test('refuses credentials, another scheme, the "null" of an opaque origin, what is not an address and what is not a string, though its text would be an origin', () => {
    assertAll(isSerializedOrigin, [
      'https://user@appleid.apple.com',
      'https://user:pass@appleid.apple.com',
      'ftp://appleid.apple.com',
      'blob:https://appleid.apple.com/1f0e3dad',
      'file:///etc/passwd',
      'null',
      'appleid.apple.com',
      'not a url',
      '',
    ], false);
    assertAll(isSerializedOrigin, [...NOT_STRINGS, ['https://appleid.apple.com'], { toString: () => 'https://appleid.apple.com' }, new URL('https://appleid.apple.com')], false);
  });
});

describe('isBaseUrl', () => {
  test('takes an http or https address other paths are joined to, with a path or without one', () => {
    assertAll(isBaseUrl, [
      'https://s3.eu-central-1.amazonaws.com',
      'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      'http://127.0.0.1:9000',
      'https://storage.example.com/s3',
      'https://api-gateway.kyivstar.ua/sandbox/rest/v1',
    ], true);
  });

  test('refuses a query, a fragment and a closing slash, which would end up inside the joined path, empty ones too: search and hash read them empty', () => {
    assertAll(isBaseUrl, [
      'https://s3.test?x=1',
      'https://s3.test#x',
      'https://s3.test?',
      'https://s3.test#',
      'https://s3.test/?',
      'https://s3.test/#',
      'https://storage.example.com/s3?',
      'https://s3.test/',
      'https://storage.example.com/s3/',
    ], false);
    assert.deepEqual([new URL('https://s3.test?').search, new URL('https://s3.test#').hash], ['', '']);
  });

  test('refuses a backslash, which URL reads as a slash: a closing one would end up inside the joined path', () => {
    assertAll(isBaseUrl, ['https://s3.test\\', 'https://storage.example.com/s3\\', 'https://s3.test\\s3'], false);
    assert.equal(new URL('https://s3.test\\').href, 'https://s3.test/');
  });

  test('refuses whitespace and controls anywhere: URL drops them at the ends, and tabs and line breaks everywhere, so a closing slash would hide behind them', () => {
    assertAll(isBaseUrl, [
      'https://s3.test/ ',
      'https://s3.test ',
      ' https://s3.test',
      `https://s3.test/${TAB}`,
      `https://s3.test/${LINE_FEED}`,
      `https://s3.test/${CARRIAGE_RETURN}${LINE_FEED}`,
      `https://s3.test/s3${TAB}`,
      'https://s3.test/a b',
      `https://s3.test/s3${NUL}`,
      `${NUL}https://s3.test`,
      `https://s3.test/a${NUL}b`,
      `https://s3.test/s3${DEL}`,
      `https://s3.test/s3${NEXT_LINE}`,
      `https://s3.test/s3${NO_BREAK_SPACE}`,
    ], false);
    assert.deepEqual([new URL('https://s3.test/ ').href, new URL(`https://s3.test/${LINE_FEED}`).href], ['https://s3.test/', 'https://s3.test/']);
  });

  test('refuses credentials, another scheme, what is not an address and what is not a string, though its text would be one', () => {
    assertAll(isBaseUrl, ['https://user:pass@s3.test', 'https://user@s3.test', 'ftp://s3.test', 's3.test', 'not a url', ''], false);
    assertAll(isBaseUrl, [...NOT_STRINGS, ['https://s3.test'], { toString: () => 'https://s3.test' }, new URL('https://s3.test')], false);
  });
});

describe('isNativeRedirectUri', () => {
  test('takes an https app link and a URL of a private-use scheme named by a reverse domain, in the form URL writes them', () => {
    assertAll(isNativeRedirectUri, [
      'com.example.app:/oauth',
      'com.example.app:oauth',
      'com.example.app://callback/sign-in',
      'exp+my.app:/oauth',
      'my.app:',
      'https://link.example.com/native',
      'https://link.example.com/',
      'https://link.example.com:8443/native',
      'https://xn--80ak6aa92e.com/native',
      'https://127.0.0.1/native',
      `https://link.example.com/${'a'.repeat(URL_MAX_LENGTH - 'https://link.example.com/'.length)}`,
    ], true);
  });

  test('refuses what URL writes otherwise: the app gets back its own string, never another spelling of it', () => {
    assertAll(isNativeRedirectUri, [
      'Com.Example.App:/oauth',
      'https://link.example.com',
      'https://LINK.example.com/native',
      'https://link.example.com:443/native',
      'https://link.example.com/a/../native',
      'com.example.app:/o auth',
      ' com.example.app:/oauth',
      'com.example.app:/oauth ',
      'https://лінк.example.com/native',
    ], false);
  });

  test('refuses a scheme of the web or of the system and one with no domain in its name: plain http, javascript, data, file and the like', () => {
    assertAll(isNativeRedirectUri, [
      'http://link.example.com/native',
      'http://127.0.0.1/native',
      SCRIPT_URL,
      'data:text/html,native',
      'file:///etc/passwd',
      'ftp://link.example.com/native',
      'wss://link.example.com/native',
      'myapp:/oauth',
      'mailto:anna@example.com',
    ], false);
  });

  test('refuses credentials, a query and a fragment, empty ones too: the code is added to the query, and the link is compared whole', () => {
    assertAll(isNativeRedirectUri, [
      'https://user@link.example.com/native',
      'https://user:pass@link.example.com/native',
      'com.example.app://user@callback/sign-in',
      'https://link.example.com/native?app=1',
      'https://link.example.com/native?',
      'https://link.example.com/native#top',
      'https://link.example.com/native#',
      'com.example.app:/oauth?code=1',
      'com.example.app:/oauth#',
    ], false);
  });

  test('refuses an address longer than URL_MAX_LENGTH, what is no address and what is not a string', () => {
    assertAll(isNativeRedirectUri, [`https://link.example.com/${'a'.repeat(URL_MAX_LENGTH)}`, '', '/oauth', 'com.example.app', 'not a url'], false);
    assertAll(isNativeRedirectUri, [...NOT_STRINGS, new URL('https://link.example.com/native')], false);
  });
});

describe('URL_MAX_LENGTH', () => {
  test('is 2048, the longest address that browsers, proxies and CDNs all take', () => {
    assert.equal(URL_MAX_LENGTH, 2048);
  });
});

describe('isSafeRedirectPath', () => {
  test('accepts a local path with a query and a fragment', () => {
    assertAll(isSafeRedirectPath, ['/', '/dashboard', '/users/0198c0de-0000-7000-8000-000000000000', '/search?q=a%20b&page=2#results', "/~user/it's", '/@evil.com'], true);
  });

  test('rejects a segment of one or two dots, also spelled %2e in any case: URL parsing removes it, and "/.//evil.com" leaves the pathname "//evil.com"', () => {
    assertAll(isSafeRedirectPath, [
      '/.//evil.com',
      '/..//evil.com',
      '/%2e//evil.com',
      '/%2E%2e//evil.com',
      '/.%2E//evil.com',
      '/%2e.//evil.com',
      '/a/../b',
      '/a/./b',
      '/a/..',
      '/.',
      '/..',
      '/./?next=/',
      '/..#top',
    ], false);
    assert.equal(new URL('/.//evil.com', 'https://app.test').pathname, '//evil.com');
    assert.equal(new URL('/%2E%2e//evil.com', 'https://app.test').pathname, '//evil.com');
  });

  test('accepts dots that are not a whole segment, and dot segments of the query or the fragment', () => {
    assertAll(isSafeRedirectPath, ['/a.b', '/.well-known/x', '/...', '/%2e%2e%2e', '/a/..b', '/a/.%2e./b', '/%2ea', '/search?path=/../x', '/page#/./x'], true);
  });

  test('rejects a target on another host', () => {
    assertAll(isSafeRedirectPath, ['//evil.com', '//evil.com/path', '///evil.com', 'https://evil.com', 'http:/evil.com', SCRIPT_URL, 'evil.com', 'dashboard', ''], false);
  });

  test('rejects a backslash: browsers read it as a slash', () => {
    assertAll(isSafeRedirectPath, [`/${BACKSLASH}evil.com`, `/${BACKSLASH}/evil.com`, `/a${BACKSLASH}b`, `${BACKSLASH}/evil.com`], false);
  });

  test('rejects whitespace and control characters: browsers drop them and the path becomes "//evil.com"', () => {
    assertAll(isSafeRedirectPath, [`/${TAB}/evil.com`, `/${LINE_FEED}/evil.com`, '/ /evil.com', ' /dashboard', '/dashboard ', `/a${NUL}`, `/a${DEL}`], false);
  });

  test('rejects characters outside ASCII: a Location header cannot carry them, an encoded path can', () => {
    assert.equal(isSafeRedirectPath('/шлях'), false);
    assert.equal(isSafeRedirectPath('/café'), false);
    assert.equal(isSafeRedirectPath('/%D1%88%D0%BB%D1%8F%D1%85'), true);
  });

  test('accepts REDIRECT_PATH_MAX_LENGTH characters, 512, and rejects one more', () => {
    assert.equal(REDIRECT_PATH_MAX_LENGTH, 512);
    assert.equal(isSafeRedirectPath(`/${'a'.repeat(REDIRECT_PATH_MAX_LENGTH - 1)}`), true);
    assert.equal(isSafeRedirectPath(`/${'a'.repeat(REDIRECT_PATH_MAX_LENGTH)}`), false);
  });

  test('rejects what is not a string', () => {
    assertAll(isSafeRedirectPath, NOT_STRINGS, false);
  });

  test('answers instantly on a long hostile input', () => {
    const inputs = [`/${'a'.repeat(HOSTILE_LENGTH)}`, '/'.repeat(HOSTILE_LENGTH), `/${BACKSLASH.repeat(HOSTILE_LENGTH)}`];

    assert.ok(measure(() => assertAll(isSafeRedirectPath, inputs, false)) < INSTANT_MS);
  });
});

describe('isS3Region', () => {
  test('takes lower-case letters, digits and inner hyphens, as AWS, R2, MinIO and Garage name a region', () => {
    assertAll(isS3Region, ['eu-central-1', 'us-east-1', 'us-gov-west-1', 'auto', 'garage'], true);
  });

  test('refuses upper case, a hyphen first or last, any other character, a space or a line feed around it and an empty text', () => {
    assertAll(isS3Region, [
      '',
      'EU',
      'Eu-central-1',
      '-eu',
      'eu-',
      'eu_central_1',
      'eu central 1',
      'eu-central-1/s3',
      ' us-east-1',
      'us-east-1 ',
      `us-east-1${LINE_FEED}`,
      'eu-центр-1',
    ], false);
  });

  test('refuses what is not a string, though its text would be a region', () => {
    assertAll(isS3Region, [...NOT_STRINGS, 42, ['us-east-1'], { toString: () => 'us-east-1' }], false);
  });
});

describe('isS3Bucket', () => {
  test('takes 3 to 63 lower-case letters, digits, dots and hyphens, a letter or a digit first and last', () => {
    assertAll(isS3Bucket, ['abc', '123', 'my-bucket', 'a.b-c', '1.2.3', 'logs.example.com', 'nfs-test-0194d6a4-7c3e-7d5f-8a9b-0c1d2e3f4a5b', 'a'.repeat(63)], true);
  });

  test('refuses a name too short or too long, upper case, a dot or a hyphen first or last, "..", any other character and an IPv4 address', () => {
    assertAll(isS3Bucket, [
      '',
      'ab',
      'a'.repeat(64),
      'My-Bucket',
      'MYBUCKET',
      '-bucket',
      'bucket-',
      '.bucket',
      'bucket.',
      'a..b',
      'logs..example.com',
      'my_bucket',
      'my bucket',
      'bucket/uploads',
      `bucket${LINE_FEED}`,
      'bücket',
      '192.168.1.1',
      '10.0.0.1',
    ], false);
  });

  test('refuses what is not a string, though its text would be a name', () => {
    assertAll(isS3Bucket, [...NOT_STRINGS, 123456, ['my-bucket'], { toString: () => 'my-bucket' }], false);
  });
});
