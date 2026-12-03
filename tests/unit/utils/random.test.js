import { sha256 } from '#utils/hash.js';
import {
  ALPHABET,
  isSpreadRatio,
  isToken,
  pick,
  randomInt,
  randomString,
  randomToken,
  spread,
  TOKEN_LENGTH,
  TOKEN_REGEXP,
} from '#utils/random.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const DRAWS = 2000;

// In the order of the values the characters stand for: one of four of them ends 32 bytes.
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// The mean of DRAWS draws of 1000 moved by a uniform share of ±20 % has a standard error of 1000 × 0.2 / √3 / √DRAWS,
// about 2.6: a mean 15 away is six of them.
const SPREAD_VALUE = 1000;
const SPREAD_RATIO = 0.2;
const SPREAD_MEAN_TOLERANCE = 15;

function encodeBytes(bytes) {
  return bytes.toString('base64url');
}

function draw(count, fn) {
  return Array.from({ length: count }, () => fn());
}

describe('ALPHABET', () => {
  test('is frozen and holds unique characters', () => {
    assert.ok(Object.isFrozen(ALPHABET));
    assert.equal(ALPHABET.ALPHANUMERIC.length, 62);
    assert.equal(new Set(ALPHABET.ALPHANUMERIC).size, 62);
    assert.equal(ALPHABET.DIGITS, '0123456789');
  });
});

describe('randomInt', () => {
  test('returns integers from the whole range, both bounds included', () => {
    const values = draw(DRAWS, () => randomInt(1, 3));

    assert.deepEqual([...new Set(values)].sort(), [1, 2, 3]);
  });

  test('supports negative bounds and a range of one value', () => {
    const values = draw(DRAWS, () => randomInt(-2, 0));

    assert.deepEqual([...new Set(values)].sort((a, b) => a - b), [-2, -1, 0]);
    assert.equal(randomInt(5, 5), 5);
    assert.equal(randomInt(-7, -7), -7);
  });

  test('works at the edges of the safe integers and of the widest range', () => {
    const top = randomInt(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER);
    const wide = randomInt(0, 2 ** 48 - 2);

    assert.ok(top === Number.MAX_SAFE_INTEGER - 1 || top === Number.MAX_SAFE_INTEGER);
    assert.ok(Number.isSafeInteger(wide) && wide >= 0 && wide <= 2 ** 48 - 2);
  });

  test('rejects bounds that are not safe integers, reversed bounds and a range that is too wide', () => {
    [[1.5, 3], [1, '3'], [Number.NaN, 3], [0, Infinity], [0, 2 ** 53], [undefined, 3], [3, 1], [0, 2 ** 48 - 1]].forEach(([min, max]) => {
      assert.throws(() => randomInt(min, max), { name: 'RangeError', message: /^randomInt\(/ });
    });
  });
});

describe('spread', () => {
  test('moves a value by up to the ratio of it either way, never further', () => {
    const values = draw(DRAWS, () => spread(SPREAD_VALUE, SPREAD_RATIO));

    values.forEach((value) => {
      assert.ok(value >= SPREAD_VALUE * (1 - SPREAD_RATIO) && value <= SPREAD_VALUE * (1 + SPREAD_RATIO), String(value));
    });
  });

  test('takes every share of the range alike: draws land near both ends, and on average on the value itself', () => {
    const values = draw(DRAWS, () => spread(SPREAD_VALUE, SPREAD_RATIO));
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;

    assert.ok(Math.min(...values) < SPREAD_VALUE * (1 - SPREAD_RATIO / 2));
    assert.ok(Math.max(...values) > SPREAD_VALUE * (1 + SPREAD_RATIO / 2));
    assert.ok(Math.abs(mean - SPREAD_VALUE) < SPREAD_MEAN_TOLERANCE, `the mean is ${mean}`);
  });

  test('does not repeat itself: the steps of the range are far finer than whole numbers', () => {
    assert.equal(new Set(draw(DRAWS, () => spread(SPREAD_VALUE, SPREAD_RATIO))).size, DRAWS);
  });

  test('gives the value as it is for a ratio of 0, zero for zero, and keeps the sign of a negative value', () => {
    assert.equal(spread(SPREAD_VALUE, 0), SPREAD_VALUE);
    assert.equal(spread(0, SPREAD_RATIO), 0);
    draw(DRAWS, () => spread(-SPREAD_VALUE, SPREAD_RATIO)).forEach((value) => {
      assert.ok(value >= -SPREAD_VALUE * (1 + SPREAD_RATIO) && value <= -SPREAD_VALUE * (1 - SPREAD_RATIO), String(value));
    });
  });

  test('takes a ratio just below 1: the value moves up to almost all of itself and never crosses zero', () => {
    const ratio = 1 - Number.EPSILON;

    draw(DRAWS, () => spread(SPREAD_VALUE, ratio)).forEach((value) => {
      assert.ok(value > 0 && value < SPREAD_VALUE * 2, String(value));
    });
  });

  test('rejects a value that is not a finite number', () => {
    [Number.NaN, Infinity, -Infinity, '1000', 1000n, null, undefined, {}, [1000]].forEach((value) => {
      assert.throws(() => spread(value, SPREAD_RATIO), { name: 'RangeError', message: /^spread\(/ }, inspect(value));
    });
  });

  test('rejects a ratio below 0, of 1 or more, and one that is not a finite number', () => {
    [-0.1, -1, 1, 1.5, Number.NaN, Infinity, '0.2', null, undefined].forEach((ratio) => {
      assert.throws(() => spread(SPREAD_VALUE, ratio), { name: 'RangeError', message: /^spread\(/ }, inspect(ratio));
    });
  });
});

describe('isSpreadRatio', () => {
  test('takes what spread() takes for a ratio: at least 0 and below 1', () => {
    assert.deepEqual([0, 0.2, 0.99, 1 - Number.EPSILON].map((ratio) => isSpreadRatio(ratio)), [true, true, true, true]);
    [-0.1, 1, 1.5, Number.NaN, Infinity, '0.5', null, undefined].forEach((ratio) => {
      assert.equal(isSpreadRatio(ratio), false, inspect(ratio));
    });
  });
});

describe('randomString', () => {
  test('returns 16 alphanumeric characters by default', () => {
    assert.match(randomString(), /^[0-9a-zA-Z]{16}$/);
  });

  test('returns the requested length from the given alphabet', () => {
    assert.equal(randomString(0), '');
    assert.match(randomString(1), /^[0-9a-zA-Z]$/);
    assert.match(randomString(6, ALPHABET.DIGITS), /^[0-9]{6}$/);
    assert.match(randomString(500, 'ab'), /^[ab]{500}$/);
  });

  test('does not repeat itself', () => {
    assert.equal(new Set(draw(DRAWS, () => randomString())).size, DRAWS);
  });

  test('uses every character of the alphabet', () => {
    assert.equal(new Set(randomString(5000, ALPHABET.ALPHANUMERIC)).size, 62);
  });

  test('treats a character outside the basic plane as one symbol', () => {
    const symbols = Array.from(randomString(200, '😀😎🤖'));

    assert.equal(symbols.length, 200);
    assert.deepEqual([...new Set(symbols)].sort(), ['😀', '😎', '🤖'].sort());
  });

  // With "byte % 200" the bytes 200..255 land on the first 56 symbols again: their share would be 44 %, not 28 %.
  test('has no modulo bias on an alphabet that does not divide 256', () => {
    const size = 200;
    const length = 200000;
    const alphabet = Array.from({ length: size }, (unused, index) => String.fromCodePoint(0x100 + index));
    const firstSymbols = new Set(alphabet.slice(0, 256 - size));
    const hits = Array.from(randomString(length, alphabet.join(''))).filter((symbol) => firstSymbols.has(symbol)).length;
    const share = hits / length;

    assert.ok(share > 0.26 && share < 0.30, `the share of the first symbols is ${share}`);
  });

  test('rejects an invalid length', () => {
    [-1, 1.5, Number.NaN, Infinity, '16', null].forEach((length) => {
      assert.throws(() => randomString(length), { name: 'RangeError', message: /^randomString\(/ });
    });
  });

  test('rejects an alphabet that is too short, too long, repeats a character or is not a string', () => {
    const tooLong = Array.from({ length: 257 }, (unused, index) => String.fromCodePoint(0x100 + index)).join('');

    ['', 'a', 'aa', 'abca', tooLong, null, 123, ['a', 'b']].forEach((alphabet) => {
      assert.throws(() => randomString(8, alphabet), { name: 'TypeError', message: /^randomString\(/ });
    });
  });
});

describe('randomToken', () => {
  test('returns 32 random bytes as base64url by default', () => {
    assert.match(randomToken(), /^[A-Za-z0-9_-]{43}$/);
  });

  test('returns the requested number of bytes', () => {
    assert.match(randomToken(16), /^[A-Za-z0-9_-]{22}$/);
    assert.match(randomToken(48), /^[A-Za-z0-9_-]{64}$/);
  });

  test('does not repeat itself', () => {
    assert.equal(new Set(draw(DRAWS, () => randomToken())).size, DRAWS);
  });

  test('rejects a length that is not an integer or is too short to be a secret', () => {
    [0, 1, 15, -32, 16.5, Number.NaN, Infinity, '32', null].forEach((byteLength) => {
      assert.throws(() => randomToken(byteLength), { name: 'RangeError', message: /^randomToken\(/ });
    });
  });
});

describe('isToken', () => {
  test('takes what randomToken() gives by default and a SHA-256 in base64url: 43 characters, TOKEN_LENGTH', () => {
    const tokens = [...draw(DRAWS, () => randomToken()), ...draw(DRAWS, () => sha256(randomToken(), 'base64url'))];

    assert.equal(TOKEN_LENGTH, 43);
    tokens.forEach((token) => assert.equal(isToken(token), true, token));
    tokens.forEach((token) => assert.equal(TOKEN_REGEXP.test(token), true, token));
  });

  test('refuses a last character whose two low bits are not zero, which no encoder writes: B, C and D in place of A decode to the same bytes', () => {
    const token = encodeBytes(Buffer.alloc(32));
    const lasts = BASE64URL_ALPHABET.split('').filter((last) => BASE64URL_ALPHABET.indexOf(last) % 4 !== 0);
    const spellings = lasts.map((last) => `${token.slice(0, -1)}${last}`);

    assert.equal(token.at(-1), 'A');
    assert.equal(isToken(token), true);
    assert.equal(lasts.length, 48);
    ['B', 'C', 'D'].forEach((last) => assert.deepEqual(Buffer.from(`${token.slice(0, -1)}${last}`, 'base64url'), Buffer.alloc(32), last));
    spellings.forEach((spelling) => assert.equal(isToken(spelling), false, spelling));
  });

  test('refuses another length, padding, another alphabet and what is no text', () => {
    const token = randomToken();
    const values = [
      token.slice(1),
      `${token}A`,
      randomToken(16),
      randomToken(48),
      `${token.slice(0, -1)}=`,
      `${token.slice(0, -2)}+A`,
      `${token.slice(0, -2)}/A`,
      ` ${token.slice(1)}`,
      '',
      null,
      undefined,
      43,
      [token],
      { toString: () => token },
    ];

    values.forEach((value) => assert.equal(isToken(value), false, inspect(value)));
  });
});

describe('pick', () => {
  test('returns an item of the array, and every item sooner or later', () => {
    const items = ['a', 'b', 'c'];
    const picked = draw(DRAWS, () => pick(items));

    assert.deepEqual([...new Set(picked)].sort(), items);
  });

  test('returns the only item of a one-item array and null for an empty one', () => {
    assert.equal(pick(['only']), 'only');
    assert.equal(pick([]), null);
  });

  test('rejects what is not an array', () => {
    ['abc', null, undefined, { length: 1 }, new Set([1])].forEach((items) => {
      assert.throws(() => pick(items), { name: 'TypeError', message: /^pick\(/ });
    });
  });
});
