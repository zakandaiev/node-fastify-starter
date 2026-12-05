import { PAGINATION } from '#config/pagination.js';
import { nullable } from '#schemas/common/field.js';
import { properties as pageProperties } from '#schemas/common/pagination.js';
import { BASE64URL_REGEXP } from '#utils/encoding.js';
import { freezeDeep } from '#utils/object.js';

// The query fields of a list read by a cursor, a source of createSchema() in place of pagination.js: its
// "pagination" becomes the block of the list. The pattern keeps the cursor ASCII: AJV counts maxLength in code
// points, readPage() in UTF-16 units.
export const properties = freezeDeep({
  limit: pageProperties.limit,
  cursor: {
    type: 'string',
    maxLength: PAGINATION.maxCursorLength,
    pattern: BASE64URL_REGEXP.source,
    description: 'Where the page starts: nextCursor of the page before it; none for the first page',
  },
});

export const example = freezeDeep({
  limit: PAGINATION.defaultLimit,
});

export const pagination = freezeDeep({
  type: 'object',
  properties: {
    total: { type: 'integer' },
    limit: { type: 'integer' },
    nextCursor: nullable({ type: 'string' }),
    canLoadMore: { type: 'boolean' },
  },
});
