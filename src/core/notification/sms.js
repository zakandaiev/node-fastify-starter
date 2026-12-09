import { truncate } from '#utils/string.js';
import {
  isFunction,
  isNonEmptyArray,
  isNonNegativeInteger,
  isString,
} from '#utils/type.js';

// One segment holds 160 characters of GSM-7 and 70 of UCS-2, which one letter outside GSM-7 brings in for the whole text:
// at most 70 UTF-16 units goes as one segment, one bill, in any language. An emoji takes two of them, as in UCS-2.
export const SMS_MAX_LENGTH = 70;

function readRoom(compose) {
  return SMS_MAX_LENGTH - compose('').length;
}

export function composeSms(variants, part, { minPartLength = 0 } = {}) {
  if (!isNonEmptyArray(variants) || !variants.every((variant) => isFunction(variant)) || !isString(part)) {
    throw new TypeError('composeSms(variants, part, { minPartLength }) requires a non-empty list of functions of the part and the part, a string');
  }

  if (!isNonNegativeInteger(minPartLength)) {
    throw new TypeError('composeSms(variants, part, { minPartLength }) requires minPartLength to be a non-negative integer');
  }

  const wanted = Math.min(part.length, minPartLength);
  const compose = variants.find((variant) => readRoom(variant) >= wanted) ?? variants.at(-1);
  const room = readRoom(compose);

  if (room < 0) {
    throw new TypeError(`composeSms(variants, part): the barest text is longer than ${SMS_MAX_LENGTH} characters without the part`);
  }

  return compose(truncate(part, room));
}
