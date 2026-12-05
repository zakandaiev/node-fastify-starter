import { PAGINATION } from '#config/pagination.js';
import { DATETIME_MAX_MS, DATETIME_MIN_MS } from '#core/db/binding.js';
import { CURSOR_PARAMETER } from '#core/db/pagination.js';
import { readOrderKeys } from '#core/db/sql.js';
import { AppError } from '#core/error/index.js';
import { ERROR_CODE } from '#enums/error-code.js';
import { SCHEMA_FORMAT } from '#enums/schema-format.js';
import { snakeToCamelKey } from '#utils/case.js';
import { decodeBase64Url, encodeBase64Url } from '#utils/encoding.js';
import { sha256 } from '#utils/hash.js';
import { hasOnlyTypes, isNullableSchema } from '#utils/schema.js';
import { deserializeValue, SERIALIZED_FORMAT, serializeValue } from '#utils/serialize.js';
import {
  isArray,
  isNonEmptyArray,
  isNonNegativeInteger,
  isNumberInRange,
  isObject,
  isString,
} from '#utils/type.js';
import { isDate } from 'node:util/types';

export const CURSOR_BINDING_PREFIX = 'pagination_cursor_';

// Goes into the tag of every cursor: a cursor written in another layout is refused, not misread.
const CURSOR_FORMAT = 1;
const TAG_LENGTH = 8;

const BASE64URL = 'base64url';
const UTF8 = 'utf8';

const KIND = Object.freeze({
  MOMENT: 'moment',
  TEXT: 'text',
});

const MOMENT_FORMATS = Object.freeze([SCHEMA_FORMAT.DATE_TIME_UTC, SCHEMA_FORMAT.DATE]);
const TEXT_TYPES = Object.freeze(['string']);

// A control character takes a six-character escape in the JSON of a cursor, the most any character of a text takes.
const WIDEST_CHARACTER = String.fromCharCode(1);

const COMPARISON = Object.freeze({
  EQUAL: '=',
  BEFORE: '<',
  AFTER: '>',
});
const AND_SEPARATOR = ' AND ';
const OR_SEPARATOR = ' OR ';

const REFUSAL_OPERATOR = 'format';

function isKindOf(kind, value) {
  return kind === KIND.MOMENT
    ? isDate(value) && isNumberInRange(value.getTime(), DATETIME_MIN_MS, DATETIME_MAX_MS)
    : isString(value);
}

// The enum first: a row of the column holds one of its values, whatever maxLength says.
function readTextLength({ maxLength, enum: values }) {
  if (isNonEmptyArray(values)) {
    return Math.max(...values.map((value) => Array.from(String(value)).length));
  }

  return isNonNegativeInteger(maxLength)
    ? maxLength
    : null;
}

// A NULL has no place in the order a comparison walks, and the driver gives a DATE and a DATETIME as a Date.
function readKey({ column, isDescending }, properties, describe) {
  const field = snakeToCamelKey(column);
  const property = Object.hasOwn(properties, field)
    ? properties[field]
    : undefined;

  if (!isObject(property) || isNullableSchema(property) || !hasOnlyTypes(property, TEXT_TYPES)) {
    throw new TypeError(`${describe} orders by "${column}", and the cursor needs a field "${field}" of the schema that is a string and never null: text or a moment`);
  }

  const kind = MOMENT_FORMATS.includes(property.format)
    ? KIND.MOMENT
    : KIND.TEXT;

  if (kind === KIND.TEXT && readTextLength(property) === null) {
    throw new TypeError(`${describe} orders by "${column}", and the cursor needs a maxLength or an enum on the field "${field}": the longest text of each column must fit a cursor`);
  }

  return {
    column,
    field,
    isDescending,
    kind,
  };
}

function toTag(keys) {
  const layout = [CURSOR_FORMAT, SERIALIZED_FORMAT, ...keys.map(({ column, isDescending }) => [column, isDescending])];

  return sha256(JSON.stringify(layout), BASE64URL).slice(0, TAG_LENGTH);
}

function writeCursor(tag, values) {
  return encodeBase64Url(serializeValue([tag, ...values]));
}

function toWidestValue({ field, kind }, properties) {
  return kind === KIND.MOMENT
    ? new Date(DATETIME_MAX_MS)
    : WIDEST_CHARACTER.repeat(readTextLength(properties[field]));
}

// Checked against the longest text each column may hold, not the rows: a row past the bound would end the walk of
// every reader at its page.
function readOrder(entry, properties, signature) {
  const describe = `${signature}: the sort entry "${entry.value}"`;
  const keys = readOrderKeys(entry.orderBy);

  if (keys === null) {
    throw new TypeError(`${describe} orders by more than bare columns of the result, each with ASC or DESC at most: a cursor holds the value of each column`);
  }

  const read = keys.map((key) => readKey(key, properties, describe));
  const tag = toTag(read);
  const widest = writeCursor(tag, read.map((key) => toWidestValue(key, properties))).length;

  if (widest > PAGINATION.maxCursorLength) {
    throw new TypeError(`${describe} can make a cursor of ${widest} characters, over PAGINATION.maxCursorLength of #config/pagination.js: give its text columns a smaller maxLength or shorter enum values`);
  }

  return { keys: read, tag };
}

// Each entry is read, not only the one a payload picks: a broken one fails with any payload. The last column of an
// entry must be unique, or the rows that tie on every column fall between two pages.
export function readCursorOrders(entries, properties, signature) {
  if (!isArray(entries) || !isObject(properties)) {
    throw new TypeError(`${signature} requires the sort entries and the "properties" of a schema: a cursor holds a field of each column it orders by`);
  }

  if (!entries.some((entry) => entry.isDefault === true)) {
    throw new TypeError(`${signature} requires a sort entry with isDefault: a page that names no "sort" walks that order`);
  }

  return new Map(entries.map((entry) => [entry.value, readOrder(entry, properties, signature)]));
}

function readRowValue({ field, kind }, row) {
  const value = row[field];

  if (!isKindOf(kind, value)) {
    throw new TypeError(`encodeCursor(order, row) requires "${field}" of the row to be ${kind === KIND.MOMENT ? 'a Date' : 'a string'}: select the column the order names, never null`);
  }

  return value;
}

export function encodeCursor(order, row) {
  if (!isObject(row)) {
    throw new TypeError('encodeCursor(order, row) requires the row the page ends with');
  }

  const cursor = writeCursor(order.tag, order.keys.map((key) => readRowValue(key, row)));

  if (cursor.length > PAGINATION.maxCursorLength) {
    throw new TypeError(`encodeCursor(order, row) made a cursor of ${cursor.length} characters, over PAGINATION.maxCursorLength of #config/pagination.js: a column of the row holds a text longer than its field allows`);
  }

  return cursor;
}

function parseCursor(text) {
  const bytes = decodeBase64Url(text);

  if (bytes === null) {
    return null;
  }

  try {
    return deserializeValue(bytes.toString(UTF8));
  } catch {
    return null;
  }
}

// A client may send any text: what encodeCursor() would not write for this order is refused, its tag included,
// so that a cursor of another sort is not read as one of this.
export function decodeCursor(text, order) {
  const parsed = parseCursor(text);
  const isReadable = isArray(parsed)
    && parsed.length === order.keys.length + 1
    && parsed[0] === order.tag
    && order.keys.every((key, index) => isKindOf(key.kind, parsed[index + 1]));

  if (!isReadable) {
    throw new AppError(ERROR_CODE.VALIDATION_ERROR, {
      validation: [{
        column: CURSOR_PARAMETER,
        columnValue: text,
        operator: REFUSAL_OPERATOR,
        operatorValue: CURSOR_PARAMETER,
      }],
    });
  }

  return parsed.slice(1);
}

function toComparison(key, index) {
  const comparison = key.isDescending
    ? COMPARISON.BEFORE
    : COMPARISON.AFTER;

  return `${key.column} ${comparison} :${CURSOR_BINDING_PREFIX}${index}`;
}

function toBranch(keys, index) {
  const ties = keys.slice(0, index).map((key, tieIndex) => `${key.column} ${COMPARISON.EQUAL} :${CURSOR_BINDING_PREFIX}${tieIndex}`);
  const comparison = toComparison(keys[index], index);

  return ties.length
    ? `(${[...ties, comparison].join(AND_SEPARATOR)})`
    : comparison;
}

// The expanded OR, not a row constructor: (a, b) < (x, y) holds one direction for every column.
export function buildKeysetCondition(order, values) {
  if (!isArray(values) || values.length !== order.keys.length) {
    throw new TypeError('buildKeysetCondition(order, values) requires a value for each column of the order, as decodeCursor() gives them');
  }

  return {
    condition: order.keys.map((key, index) => toBranch(order.keys, index)).join(OR_SEPARATOR),
    binding: Object.fromEntries(values.map((value, index) => [`${CURSOR_BINDING_PREFIX}${index}`, value])),
  };
}
