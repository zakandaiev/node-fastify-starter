import { PAGINATION } from '#config/pagination.js';
import {
  isBoolean,
  isNonEmptyString,
  isNonNegativeInteger,
  isNumberInRange,
  isObject,
  isString,
} from '#utils/type.js';

export const CURSOR_PARAMETER = 'cursor';
export const NEXT_CURSOR_FIELD = 'nextCursor';

const FIRST_PAGE = 1;

const OFFSET_SCHEMA = '#schemas/common/pagination.js';
const CURSOR_SCHEMA = '#schemas/common/cursor-pagination.js';

const LIMIT = Object.freeze({
  name: 'limit',
  min: 1,
  max: PAGINATION.maxLimit,
  fallback: PAGINATION.defaultLimit,
});
const OFFSET = Object.freeze({
  name: 'offset',
  min: 0,
  max: PAGINATION.maxOffset,
  fallback: 0,
});

function assertBound(value, bound, signature, schema) {
  if (!Number.isSafeInteger(value) || !isNumberInRange(value, bound.min, bound.max)) {
    throw new TypeError(`${signature} requires ${bound.name} to be an integer from ${bound.min} to ${bound.max}: give the route the query fields of ${schema}, which keep a client inside these bounds`);
  }

  return value;
}

function readBound(value, bound, signature, schema) {
  return value === undefined
    ? bound.fallback
    : assertBound(value, bound, signature, schema);
}

function assertTotal(total, signature) {
  if (!isNonNegativeInteger(total)) {
    throw new TypeError(`${signature} requires total to be an integer that is not negative`);
  }

  return total;
}

// No cursor is the first page. What it holds is read against the order of the query, not here.
function readCursor(value, signature) {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  if (!isString(value) || value.length > PAGINATION.maxCursorLength) {
    throw new TypeError(`${signature} requires ${CURSOR_PARAMETER} to be a string of ${PAGINATION.maxCursorLength} characters at most: give the route the query fields of ${CURSOR_SCHEMA}, which keep a client inside these bounds`);
  }

  return value;
}

// Only limit and an offset or a cursor: the total is counted by the server, a client never gives it.
export function readPage(payload = {}, { isCursor = false } = {}) {
  const signature = 'readPage(payload)';

  if (!isObject(payload)) {
    throw new TypeError(`${signature} requires a plain object, such as request.query`);
  }

  if (!isBoolean(isCursor)) {
    throw new TypeError('readPage(payload, { isCursor }) requires isCursor to be a boolean');
  }

  if (isCursor) {
    return {
      limit: readBound(payload.limit, LIMIT, signature, CURSOR_SCHEMA),
      cursor: readCursor(payload[CURSOR_PARAMETER], signature),
    };
  }

  return {
    limit: readBound(payload.limit, LIMIT, signature, OFFSET_SCHEMA),
    offset: readBound(payload.offset, OFFSET, signature, OFFSET_SCHEMA),
  };
}

// Pages past maxOffset are not counted: a client cannot ask for them.
export function buildPagination({ limit, offset, total } = {}) {
  const signature = 'buildPagination({ limit, offset, total })';

  assertBound(limit, LIMIT, signature, OFFSET_SCHEMA);
  assertBound(offset, OFFSET, signature, OFFSET_SCHEMA);
  assertTotal(total, signature);

  const nextOffset = offset + limit;

  return {
    total,
    limit,
    offset,
    totalPages: Math.min(Math.ceil(total / limit), Math.floor(PAGINATION.maxOffset / limit) + FIRST_PAGE),
    currentPage: Math.floor(offset / limit) + FIRST_PAGE,
    canLoadMore: nextOffset < total && nextOffset <= PAGINATION.maxOffset,
  };
}

// A page read by a cursor has no number: the next one starts where nextCursor points, and none follows without it.
export function buildCursorPagination({ limit, total, nextCursor } = {}) {
  const signature = 'buildCursorPagination({ limit, total, nextCursor })';

  assertBound(limit, LIMIT, signature, CURSOR_SCHEMA);
  assertTotal(total, signature);

  if (nextCursor !== null && !isNonEmptyString(nextCursor)) {
    throw new TypeError(`${signature} requires ${NEXT_CURSOR_FIELD} to be a cursor or null`);
  }

  return {
    total,
    limit,
    [NEXT_CURSOR_FIELD]: nextCursor,
    canLoadMore: nextCursor !== null,
  };
}
