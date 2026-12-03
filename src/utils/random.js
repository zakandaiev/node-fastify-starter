import {
  isArray,
  isNonNegativeInteger,
  isNumber,
  isString,
} from '#utils/type.js';
import { randomBytes, randomInt as cryptoRandomInt } from 'node:crypto';

const BYTE_VALUES = 256;
const RANDOM_INT_MAX_RANGE = 2 ** 48 - 2;
const SPREAD_STEPS = RANDOM_INT_MAX_RANGE / 2;
const STRING_LENGTH = 16;
const TOKEN_BYTES = 32;
const TOKEN_MIN_BYTES = 16;

// The text of randomToken() of its default length, and of any 32 bytes in base64url, a SHA-256 among them: the last of
// its 43 characters carries two bits that are always zero, so a text of another last character decodes to the same bytes.
export const TOKEN_LENGTH = 43;
export const TOKEN_REGEXP = new RegExp(`^[A-Za-z0-9_-]{${TOKEN_LENGTH - 1}}[AEIMQUYcgkosw048]$`);

export const ALPHABET = Object.freeze({
  ALPHANUMERIC: '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  DIGITS: '0123456789',
});

export function randomInt(min, max) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max || max - min > RANDOM_INT_MAX_RANGE) {
    throw new RangeError('randomInt(min, max) requires safe integers, min <= max and a range below 2 ** 48');
  }

  return min + cryptoRandomInt(max - min + 1);
}

// The share of a value spread() may move it by, either way: at least 0 and below 1, so the result keeps its sign.
export function isSpreadRatio(ratio) {
  return isNumber(ratio) && ratio >= 0 && ratio < 1;
}

export function spread(value, ratio) {
  if (!isNumber(value) || !isSpreadRatio(ratio)) {
    throw new RangeError('spread(value, ratio) requires a finite value and a ratio of at least 0 and below 1');
  }

  return value * (1 + (ratio * randomInt(-SPREAD_STEPS, SPREAD_STEPS)) / SPREAD_STEPS);
}

function toSymbols(alphabet) {
  const symbols = isString(alphabet)
    ? Array.from(alphabet)
    : [];

  if (symbols.length < 2 || symbols.length > BYTE_VALUES || new Set(symbols).size !== symbols.length) {
    throw new TypeError(`randomString(length, alphabet) requires an alphabet of 2 to ${BYTE_VALUES} unique characters`);
  }

  return symbols;
}

// A byte past the last full run of the alphabet is thrown away: "byte % size" alone would favour the first symbols.
function randomIndexes(count, size) {
  const limit = BYTE_VALUES - (BYTE_VALUES % size);
  const indexes = [];

  while (indexes.length < count) {
    const missing = count - indexes.length;

    randomBytes(Math.ceil((missing * BYTE_VALUES) / limit)).forEach((byte) => {
      if (byte < limit && indexes.length < count) {
        indexes.push(byte % size);
      }
    });
  }

  return indexes;
}

export function randomString(length = STRING_LENGTH, alphabet = ALPHABET.ALPHANUMERIC) {
  if (!isNonNegativeInteger(length)) {
    throw new RangeError('randomString(length, alphabet) requires a non-negative integer length');
  }

  const symbols = toSymbols(alphabet);

  return randomIndexes(length, symbols.length)
    .map((index) => symbols[index])
    .join('');
}

export function randomToken(byteLength = TOKEN_BYTES) {
  if (!Number.isSafeInteger(byteLength) || byteLength < TOKEN_MIN_BYTES) {
    throw new RangeError(`randomToken(byteLength) requires an integer of at least ${TOKEN_MIN_BYTES} bytes`);
  }

  return randomBytes(byteLength).toString('base64url');
}

export function isToken(value) {
  return isString(value) && TOKEN_REGEXP.test(value);
}

export function pick(items) {
  if (!isArray(items)) {
    throw new TypeError('pick(items) requires an array');
  }

  return items.length
    ? items[cryptoRandomInt(items.length)]
    : null;
}
