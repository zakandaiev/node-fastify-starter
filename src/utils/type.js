const NUMERIC_REGEXP = /^-?\d+(\.\d+)?$/;

const PROTO_KEY = '__proto__';
const CONSTRUCTOR_KEY = 'constructor';
const PROTOTYPE_KEY = 'prototype';
const PROTOTYPE_KEY_MESSAGE = 'The JSON holds a key that names a prototype';

export function isArray(value) {
  return Array.isArray(value);
}

// By prototype, not by value.constructor: a parsed body {"constructor": 1} is still an object.
// One link to null is allowed, not Object.prototype by identity: request.query and request.params of Fastify
// are built on a prototype of their own that has no prototype itself.
export function isObject(value) {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export function isString(value) {
  return typeof value === 'string';
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value !== '';
}

export function isBlankString(value) {
  return isString(value) && value.trim() === '';
}

export function isNonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0;
}

export function isNonEmptyObject(value) {
  return isObject(value) && Object.keys(value).length > 0;
}

export function isNumber(value) {
  return Number.isFinite(value);
}

export function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function isBoolean(value) {
  return typeof value === 'boolean';
}

export function isStringBoolean(value) {
  return value === 'true' || value === 'false';
}

export function isFunction(value) {
  return typeof value === 'function';
}

export function isNumberInRange(value, min, max) {
  return isNumber(value) && value >= min && value <= max;
}

export function toNumber(value) {
  if (isNumber(value)) {
    return value;
  }

  if (!isString(value) || !NUMERIC_REGEXP.test(value)) {
    return null;
  }

  const number = Number(value);

  return isNumber(number)
    ? number
    : null;
}

export function isNumeric(value) {
  return toNumber(value) !== null;
}

export function isStringValidJson(value) {
  if (!isString(value)) {
    return false;
  }

  try {
    const parsed = JSON.parse(value);

    return isArray(parsed) || isObject(parsed);
  } catch {
    return false;
  }
}

// The keys the JSON body parser of a route refuses: Object.assign() or a merge of the result would take them for the
// prototype. A reviver sees each key decoded, "\u005f_proto__" as "__proto__", and its throw ends the parse.
function refusePrototypeKey(key, value) {
  if (key === PROTO_KEY || (key === CONSTRUCTOR_KEY && isObject(value) && Object.hasOwn(value, PROTOTYPE_KEY))) {
    throw new SyntaxError(PROTOTYPE_KEY_MESSAGE);
  }

  return value;
}

// The object a JSON text holds, or null: for an answer that may be anything. The error of the parse is not passed on:
// it quotes the text around the place it failed.
export function parseJsonObject(value, { isPrototypeKeyRefused = false } = {}) {
  if (!isString(value)) {
    return null;
  }

  try {
    const parsed = JSON.parse(value, isPrototypeKeyRefused ? refusePrototypeKey : undefined);

    return isObject(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function toString(value) {
  if (isString(value)) {
    return value;
  }

  if (value === null || value === undefined) {
    return '';
  }

  try {
    return isArray(value) || isObject(value)
      ? JSON.stringify(value) ?? ''
      : String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}
