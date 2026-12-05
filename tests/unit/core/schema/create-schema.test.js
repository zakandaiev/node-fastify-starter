import { PAGINATION } from '#config/pagination.js';
import { SCHEMA_LIMITS } from '#config/schema.js';
import { AppError } from '#core/error/index.js';
import { addErrorCodes, addErrorResponses, createSchema } from '#core/schema/create-schema.js';
import { ERROR_CATALOG, ERROR_CODE } from '#enums/error-code.js';
import { FILTER_OPERATOR, FILTER_TYPE } from '#enums/filter-type.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { MEDIA_TYPE } from '#enums/media-type.js';
import { buildTestApp, errorBody } from '#root/tests/helper/app.js';
import { createHoled, isDeepFrozen } from '#root/tests/helper/object.js';
import {
  errorDataEnvelope,
  errorEnvelope,
  listEnvelope,
  successEnvelope,
} from '#schemas/common/envelope.js';
import {
  dateTimeUtc,
  email,
  enumOf,
  isoDate,
  json,
  nullable,
  text,
  uuid,
} from '#schemas/common/field.js';
import * as cursorPaginationSchema from '#schemas/common/cursor-pagination.js';
import * as paginationSchema from '#schemas/common/pagination.js';
import * as groupSchema from '#schemas/entity/group.js';
import * as userSchema from '#schemas/entity/user.js';
import { UUID_LENGTH } from '#utils/id.js';
import { freezeDeep, omit, pick } from '#utils/object.js';
import { EMAIL_MAX_LENGTH } from '#utils/validate.js';
import assert from 'node:assert/strict';
import { STATUS_CODES } from 'node:http';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

const PUBLIC = Object.freeze({ auth: false });

// A path no route of src/routes takes: the same path there would fail these tests on a duplicate route.
const PROBE_URL = '/api/v1/schema-probe';
const USERS_URL = `${PROBE_URL}/users`;
const GROUPS_URL = `${PROBE_URL}/groups`;
const ITEMS_URL = `${PROBE_URL}/items`;

const CONFLICT_DESCRIPTION = 'Conflict: NO_CHANGES, CONTACT_TAKEN, IDENTITY_TAKEN, GROUP_PROTECTED, CODE_INVALID, CODE_EXPIRED, REQUEST_IN_PROGRESS, IDEMPOTENCY_KEY_REUSED, API_KEY_LIMIT, PUSH_KEY_MISMATCH';
const ERROR_STATUSES = Object.freeze([...new Set(Object.values(ERROR_CATALOG).map((entry) => entry.statusCode))]);

const RESPONSE_SIGNATURE = 'createSchema(...sources).response(409)';
const CONFLICT_CODES_REFUSAL = 'takes "codes" as distinct codes of src/enums/error-code.js that answer with this status: NO_CHANGES, CONTACT_TAKEN, IDENTITY_TAKEN, GROUP_PROTECTED, CODE_INVALID, CODE_EXPIRED, REQUEST_IN_PROGRESS, IDEMPOTENCY_KEY_REUSED, API_KEY_LIMIT, PUSH_KEY_MISMATCH';
const PROTECTED_DESCRIPTION = 'Conflict: GROUP_PROTECTED, NO_CHANGES';
const NO_CODE_REFUSAL = 'no code of src/enums/error-code.js answers with this status';

const ADD_SIGNATURE = 'addErrorResponses(response, statusCodes)';
const ADD_REFUSAL = `${ADD_SIGNATURE} requires the response map of a route and a list of HTTP statuses`;

const UNAUTHORIZED_DESCRIPTION = 'Unauthorized: AUTHENTICATION_ERROR, SESSION_REVOKED';

const DEFAULT_ERROR_STATUSES = Object.freeze([400, 401, 403, 404, 413, 415, 422, 429, 500, 503]);

const NOT_CONFLICT_CODES = Object.freeze([
  [ERROR_CODE.AUTHORIZATION_ERROR],
  [ERROR_CODE.GROUP_PROTECTED, ERROR_CODE.NOT_FOUND_ERROR],
  ['GROUP_LOCKED'],
  ['group_protected'],
  [ERROR_CATALOG.GROUP_PROTECTED],
  [],
  ERROR_CODE.GROUP_PROTECTED,
  { 0: ERROR_CODE.GROUP_PROTECTED, length: 1 },
  new Set([ERROR_CODE.GROUP_PROTECTED]),
  [null],
  [undefined],
  [ERROR_CODE.GROUP_PROTECTED, undefined],
  1,
]);

const REPEATED_CODES = Object.freeze([
  [ERROR_CODE.GROUP_PROTECTED, ERROR_CODE.GROUP_PROTECTED],
  [ERROR_CODE.NO_CHANGES, ERROR_CODE.GROUP_PROTECTED, ERROR_CODE.NO_CHANGES],
  [ERROR_CODE.NO_CHANGES, ERROR_CODE.CONTACT_TAKEN, ERROR_CODE.IDENTITY_TAKEN, ERROR_CODE.GROUP_PROTECTED, ERROR_CODE.CONTACT_TAKEN],
]);

const NOT_OPTIONS = Object.freeze(['Refused', null, [], [ERROR_CODE.GROUP_PROTECTED], 1, true]);

const NOT_RESPONSE_MAPS = Object.freeze([undefined, null, [], [{}], 'response', 401, true, new Map([[401, errorEnvelope]])]);

const NOT_STATUS_LISTS = Object.freeze([
  undefined,
  null,
  [],
  HTTP_STATUS.UNAUTHORIZED,
  '401',
  ['401'],
  [401.5],
  [NaN],
  [Infinity],
  [HTTP_STATUS.UNAUTHORIZED, null],
  [HTTP_STATUS.UNAUTHORIZED, undefined],
  [Object(HTTP_STATUS.UNAUTHORIZED)],
  new Set([HTTP_STATUS.UNAUTHORIZED]),
  { 0: HTTP_STATUS.UNAUTHORIZED, length: 1 },
  HTTP_STATUS,
]);

const USER_ID = userSchema.example.id;
const OTHER_ID = '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2d';

const STATUS_LIST_PATTERN = '^(?:active|blocked)(?:,(?:active|blocked)){0,1}$';
const STATUS_LIST_MAX_LENGTH = 'active,blocked'.length;
const SORT_DESCRIPTION = 'Order of the rows';

const FEED_SOURCE = freezeDeep({
  properties: pick(userSchema.properties, ['id', 'firstName', 'createdAt']),
  sort: [
    {
      value: 'newest',
      label: 'Newest first',
      orderBy: 'created_at DESC, id DESC',
      isDefault: true,
    },
    { value: 'oldest', label: 'Oldest first', orderBy: 'created_at ASC, id ASC' },
  ],
});

const LEAK = /row-secret/;

// A row as the table gives it: every column of the entity and one the API never shows.
const USER_ROW = Object.freeze({ ...userSchema.example, passwordHash: 'row-secret' });

const LIST_FIELDS = Object.freeze(['id', 'firstName', 'status', 'createdAt']);
const ITEM_FIELDS = Object.freeze(['id', 'firstName', 'status']);

// The fields an error of a code may carry, with an example of attemptsLeft alone: resendIn has none to show.
const ATTEMPTS_LEFT = 2;
const ATTEMPTS_SOURCE = freezeDeep({
  properties: {
    attemptsLeft: { type: 'integer', minimum: 0, description: 'Wrong codes the code still takes' },
    resendIn: { type: 'integer', minimum: 0, description: 'Seconds until another code may be sent' },
  },
  example: { attemptsLeft: ATTEMPTS_LEFT },
});
const CODES_URL = `${PROBE_URL}/codes`;

const LIST_USERS_SCHEMA = createSchema(userSchema, paginationSchema)
  .query(['limit', 'offset', 'sort', 'firstName', 'status', 'createdAt'])
  .response(HTTP_STATUS.OK, { data: LIST_FIELDS, format: 'array' })
  .defaultResponses()
  .meta({ tags: ['Users'], summary: 'List users' })
  .build();

const GET_USER_SCHEMA = createSchema(userSchema)
  .params(['id'])
  .response(HTTP_STATUS.OK, { data: ITEM_FIELDS })
  .defaultResponses()
  .build();

const FIELDS = freezeDeep({
  id: uuid('Item id'),
  ownerId: nullable(uuid('Owner id')),
  email: nullable(email('Email')),
  title: nullable(text('Title', { maxLength: 50 })),
  kind: nullable(enumOf(['book', 'film'], 'Kind')),
  level: { type: 'integer', enum: [1, 2, 3], description: 'Level' },
  rating: {
    type: ['integer', 'null'],
    minimum: 0,
    maximum: 10,
    default: 5,
    description: 'Rating',
  },
  price: {
    type: 'number',
    exclusiveMinimum: 0,
    exclusiveMaximum: 1000,
    multipleOf: 0.01,
    examples: [9.99],
    description: 'Price',
  },
  isPublic: { type: 'boolean', description: 'Shown to everyone' },
  releasedOn: isoDate('Released on'),
  seenAt: dateTimeUtc('Seen at'),
});

// build() requires a success response: 204 adds nothing else to the schema.
function buildWithSuccess(builder) {
  return builder.response(HTTP_STATUS.NO_CONTENT).build();
}

function readQuery(keys, ...sources) {
  return buildWithSuccess(createSchema(...sources).query(keys)).querystring;
}

function expandFilter(key, filter, properties = pick(FIELDS, [key])) {
  return readQuery([key], { properties, filters: { [key]: filter } }).properties;
}

function readBody(keys, options, ...sources) {
  return buildWithSuccess(createSchema(...sources).body(keys, options)).body;
}

function readResponse(statusCode, options, ...sources) {
  return createSchema(...sources).response(statusCode, options).build().response[statusCode];
}

function readErrorResponse(statusCode, options) {
  return buildWithSuccess(createSchema(userSchema).response(statusCode, options)).response[statusCode];
}

function readErrorDataResponse(options) {
  return buildWithSuccess(createSchema(ATTEMPTS_SOURCE).response(HTTP_STATUS.CONFLICT, options)).response[HTTP_STATUS.CONFLICT];
}

function assertRefused(run, reason, name) {
  assert.throws(run, { name: 'TypeError', message: reason }, name);
}

function listStatusCodes(statusCode) {
  return Object.keys(ERROR_CATALOG).filter((code) => ERROR_CATALOG[code].statusCode === statusCode);
}

function createErrorExample(code) {
  return { status: 'error', code, message: ERROR_CATALOG[code].message };
}

// No literal holds a hole: the linter refuses a sparse array.
// AJV compiles a pattern with the "u" flag.
function toRegExp(schema) {
  return new RegExp(schema.pattern, 'u');
}

function repeatIds(count) {
  return Array.from({ length: count }, () => USER_ID).join(',');
}

async function createApp(t) {
  const fastify = await buildTestApp();

  t.after(() => fastify.close());

  return fastify;
}

function createEntry(column, columnValue, operator, operatorValue) {
  return {
    column,
    columnValue,
    operator,
    operatorValue,
  };
}

describe('createSchema: sources', () => {
  test('requires schema modules: one or more objects that export "properties"', () => {
    const invalid = [[], [null], ['users'], [{}], [{ properties: null }], [{ properties: [] }], [userSchema, { example: {} }]];

    invalid.forEach((sources, index) => {
      assertRefused(() => createSchema(...sources), /requires schema modules: objects that export "properties"/, String(index));
    });
  });

  test('merges the properties and the examples of every source', () => {
    assert.deepEqual(readBody(['firstName', 'limit'], undefined, userSchema, paginationSchema), {
      type: 'object',
      properties: { firstName: userSchema.properties.firstName, limit: paginationSchema.properties.limit },
      additionalProperties: false,
      examples: [{ firstName: userSchema.example.firstName, limit: PAGINATION.defaultLimit }],
    });
  });

  test('merges the filters of every source: a filter of one source reads the field of another', () => {
    const searchSchema = { properties: {}, filters: { lastName: { type: FILTER_TYPE.TEXT, label: 'Last name' } } };

    assert.deepEqual(readQuery(['status', 'lastName'], userSchema, searchSchema).properties, {
      status: {
        type: 'string',
        maxLength: STATUS_LIST_MAX_LENGTH,
        pattern: STATUS_LIST_PATTERN,
        description: 'Status',
      },
      lastName: { type: 'string', maxLength: userSchema.properties.lastName.maxLength, description: 'Last name' },
    });
  });

  test('merges the sort of every source in the order of the sources', () => {
    const first = { properties: {}, sort: [{ value: 'title', orderBy: 'title ASC, id ASC' }] };
    const second = {
      properties: {},
      sort: [
        { value: 'newest', orderBy: 'created_at DESC, id DESC', isDefault: true },
        { value: 'oldest', orderBy: 'created_at ASC, id ASC' },
      ],
    };

    assert.deepEqual(readQuery(['sort'], first, second).properties.sort, {
      type: 'string',
      enum: ['title', 'newest', 'oldest'],
      default: 'newest',
      description: SORT_DESCRIPTION,
    });
  });

  test('refuses a name that two sources give in the same map', () => {
    const titleSchema = { properties: { title: text('Title') }, filters: { q: { type: FILTER_TYPE.TEXT } } };
    const bodySchema = { properties: { body: text('Body') }, filters: { q: { type: FILTER_TYPE.TEXT } } };

    assertRefused(() => createSchema(userSchema, groupSchema), /"id" is in the "properties" of two sources/);
    assertRefused(() => createSchema(titleSchema, bodySchema), /"q" is in the "filters" of two sources/);
    assertRefused(() => createSchema(userSchema, { properties: {}, example: { firstName: 'Olha' } }), /"firstName" is in the "example" of two sources/);
  });

  test('refuses filters or an example that is not a map', () => {
    assertRefused(() => createSchema({ properties: {}, filters: [] }), /requires "filters" of a source to be a map/);
    assertRefused(() => createSchema({ properties: {}, example: 'Anna' }), /requires "example" of a source to be a map/);
  });

  test('requires a value of its own for every entry of sort, across the sources', () => {
    const invalid = [
      [{ properties: {}, sort: [{ label: 'Newest first', orderBy: 'created_at DESC, id DESC' }] }],
      [{ properties: {}, sort: [{ value: '', orderBy: 'created_at DESC, id DESC' }] }],
      [{ properties: {}, sort: ['newest'] }],
      [{ properties: {}, sort: [{ value: 'name', orderBy: 'name ASC, id ASC' }, { value: 'name', orderBy: 'name DESC, id DESC' }] }],
      [userSchema, { properties: {}, sort: [{ value: 'newest', orderBy: 'id DESC' }] }],
    ];

    invalid.forEach((sources, index) => {
      assertRefused(() => createSchema(...sources), /requires every entry of "sort" to have a "value" of its own/, String(index));
    });
  });

  test('refuses more than one default entry of sort, also when two sources give one each', () => {
    const twoDefaults = { properties: {}, sort: [{ value: 'name', isDefault: true }, { value: 'newest', isDefault: true }] };
    const oldestFirst = { properties: {}, sort: [{ value: 'oldest', orderBy: 'created_at ASC, id ASC', isDefault: true }] };

    assertRefused(() => createSchema(twoDefaults), /"sort" has more than one entry with isDefault/);
    assertRefused(() => createSchema(userSchema, oldestFirst), /"sort" has more than one entry with isDefault/);
  });

  test('takes the "pagination" of a source as the block of its lists, and the block of offsets when no source gives one', () => {
    const list = { data: ['id'], format: 'array' };

    assert.deepEqual(readResponse(200, list, userSchema).properties.pagination, paginationSchema.pagination);
    assert.deepEqual(readResponse(200, list, userSchema, paginationSchema).properties.pagination, paginationSchema.pagination);
    assert.deepEqual(readResponse(200, { ...list, data: ['id', 'createdAt'] }, FEED_SOURCE, cursorPaginationSchema).properties.pagination, cursorPaginationSchema.pagination);
    assert.equal(Object.hasOwn(readResponse(200, { data: ['id'] }, FEED_SOURCE, cursorPaginationSchema).properties, 'pagination'), false);
  });

  test('refuses "pagination" from two sources, and one that is not a schema: a list pages one way', () => {
    const refusal = 'createSchema(...sources) takes "pagination" as the schema of one source: a list pages one way';

    assertRefused(() => createSchema(userSchema, paginationSchema, cursorPaginationSchema), /"limit" is in the "properties" of two sources/);
    assertRefused(() => createSchema(userSchema, paginationSchema, { properties: {}, pagination: cursorPaginationSchema.pagination }), refusal);
    assertRefused(() => createSchema(userSchema, { properties: {}, pagination: 'offset' }), refusal);
  });
});

describe('createSchema: a list read by a cursor', () => {
  test('takes a limit and a cursor in the query, and gives the list the block of cursor-pagination.js', () => {
    const schema = createSchema(FEED_SOURCE, cursorPaginationSchema)
      .query(['sort', 'limit', 'cursor'])
      .response(200, { data: ['id', 'createdAt'], format: 'array' })
      .build();

    assert.deepEqual(Object.keys(schema.querystring.properties), ['sort', 'limit', 'cursor']);
    assert.deepEqual(schema.querystring.properties.cursor, cursorPaginationSchema.properties.cursor);
    assert.deepEqual(schema.response[200].properties.pagination.properties.nextCursor, { type: ['string', 'null'] });
  });

  test('refuses at build() a query of a cursor with no list to send its next cursor in, and with a list whose block has none', () => {
    const refusal = 'createSchema(...sources).query() names "cursor", and no success response is a list that answers "nextCursor": give one with .response(200, { data, format: "array" }) and the source #schemas/common/cursor-pagination.js';
    const builder = createSchema(FEED_SOURCE, cursorPaginationSchema).query(['limit', 'cursor']);
    const list = { data: ['id', 'createdAt'], format: 'array' };
    const cursorField = { properties: { cursor: cursorPaginationSchema.properties.cursor } };

    assertRefused(() => builder.response(200, { data: ['id'] }).build(), refusal);
    assertRefused(() => createSchema(FEED_SOURCE, cursorPaginationSchema).query(['cursor']).response(204).build(), refusal);
    assertRefused(() => createSchema(FEED_SOURCE, paginationSchema, cursorField).query(['limit', 'cursor']).response(200, list).build(), refusal);
    assertRefused(() => createSchema(FEED_SOURCE, cursorField).query(['cursor']).response(200, list).build(), refusal);
  });

  test('refuses at build() a column of the order that the rows do not send, whichever entry orders by it: the client would read it in the cursor', () => {
    const slugged = {
      properties: { ...FEED_SOURCE.properties, slug: text('Slug', { maxLength: 50 }) },
      sort: [...FEED_SOURCE.sort, { value: 'slug', label: 'Slug', orderBy: 'slug ASC, id ASC' }],
    };

    assertRefused(
      () => createSchema(FEED_SOURCE, cursorPaginationSchema).query(['cursor']).response(200, { data: ['id', 'firstName'], format: 'array' }).build(),
      'createSchema(...sources): the cursor of the list holds "createdAt", which is no field of its "data": the client would read it in the cursor',
    );
    assertRefused(
      () => createSchema(slugged, cursorPaginationSchema).query(['cursor']).response(200, { data: ['id', 'createdAt'], format: 'array' }).build(),
      'createSchema(...sources): the cursor of the list holds "slug", which is no field of its "data": the client would read it in the cursor',
    );
  });

  test('checks a list that answers a next cursor though its query takes none, and leaves alone a source of cursors with no list', () => {
    assertRefused(
      () => createSchema(FEED_SOURCE, cursorPaginationSchema).query(['limit']).response(200, { data: ['id'], format: 'array' }).build(),
      'createSchema(...sources): the cursor of the list holds "createdAt", which is no field of its "data": the client would read it in the cursor',
    );
    assertRefused(
      () => createSchema(FEED_SOURCE, cursorPaginationSchema).response(200, { data: ['id'], format: 'array' }).build(),
      'createSchema(...sources): the cursor of the list holds "createdAt", which is no field of its "data": the client would read it in the cursor',
    );
    assert.doesNotThrow(() => createSchema(userSchema, cursorPaginationSchema).query(['limit']).response(200, { data: ['id'] }).build());
  });

  test('refuses at build() an entry the cursor cannot walk, and a sort without a default', () => {
    const list = { data: ['id', 'firstName', 'createdAt'], format: 'array' };

    assertRefused(
      () => createSchema(userSchema, cursorPaginationSchema).query(['cursor']).response(200, list).build(),
      'createSchema(...sources): the sort entry "name" orders by "first_name", and the cursor needs a field "firstName" of the schema that is a string and never null: text or a moment',
    );
    assertRefused(
      () => createSchema({ properties: FEED_SOURCE.properties }, cursorPaginationSchema).query(['cursor']).response(200, list).build(),
      'createSchema(...sources) requires a sort entry with isDefault: a page that names no "sort" walks that order',
    );
    assert.doesNotThrow(() => createSchema(userSchema, paginationSchema).query(['limit', 'offset']).response(200, list).build());
  });
});

describe('createSchema: query', () => {
  test('expands the list query of the users: a closed object of the pagination, the sort and the filters', () => {
    assert.deepEqual(LIST_USERS_SCHEMA.querystring, {
      type: 'object',
      properties: {
        limit: paginationSchema.properties.limit,
        offset: paginationSchema.properties.offset,
        sort: {
          type: 'string',
          enum: ['newest', 'name'],
          default: 'newest',
          description: SORT_DESCRIPTION,
        },
        firstName: { type: 'string', maxLength: userSchema.properties.firstName.maxLength, description: 'First name' },
        status: {
          type: 'string',
          maxLength: STATUS_LIST_MAX_LENGTH,
          pattern: STATUS_LIST_PATTERN,
          description: 'Status',
        },
        createdAtFrom: dateTimeUtc('Created'),
        createdAtTo: dateTimeUtc('Created'),
      },
      additionalProperties: false,
    });
  });

  test('gives a text filter a plain string with the maxLength of its field: a fragment would fail its pattern, its format and its minLength', () => {
    assert.deepEqual(expandFilter('title', { type: FILTER_TYPE.TEXT }), { title: { type: 'string', maxLength: 50, description: 'Title' } });
    assert.deepEqual(expandFilter('id', { type: FILTER_TYPE.TEXT }), { id: { type: 'string', maxLength: UUID_LENGTH, description: 'Item id' } });
    assert.deepEqual(expandFilter('email', { type: FILTER_TYPE.TEXT }), { email: { type: 'string', maxLength: EMAIL_MAX_LENGTH, description: 'Email' } });
  });

  test('gives a text filter without a field, or on a field without a length, the default length of a text', () => {
    assert.deepEqual(expandFilter('search', { type: FILTER_TYPE.TEXT, label: 'Search' }), {
      search: { type: 'string', maxLength: SCHEMA_LIMITS.textMaxLength, description: 'Search' },
    });
    assert.deepEqual(expandFilter('note', { type: FILTER_TYPE.TEXT }, { note: { type: 'string' } }), {
      note: { type: 'string', maxLength: SCHEMA_LIMITS.textMaxLength },
    });
  });

  test('gives an exact text filter its field as it is, without null, and a plain string without a field', () => {
    assert.deepEqual(expandFilter('title', { type: FILTER_TYPE.TEXT, isExact: true }), { title: text('Title', { maxLength: 50 }) });
    assert.deepEqual(expandFilter('ownerId', { type: FILTER_TYPE.TEXT, isExact: true }), { ownerId: uuid('Owner id') });
    assert.deepEqual(expandFilter('search', { type: FILTER_TYPE.TEXT, isExact: true }), {
      search: { type: 'string', maxLength: SCHEMA_LIMITS.textMaxLength },
    });
  });

  test('refuses an exact text filter on a field that is not text: the query would give it a number, a boolean or an object', () => {
    const fields = {
      rating: FIELDS.rating,
      isPublic: FIELDS.isPublic,
      code: { type: ['string', 'integer'], maxLength: 8 },
      meta: json('Meta'),
    };

    Object.keys(fields).forEach((key) => {
      assertRefused(
        () => expandFilter(key, { type: FILTER_TYPE.TEXT, isExact: true }, fields),
        new RegExp(`the exact text filter "${key}" is on a field that is not text: its type, null aside, must be string$`),
        key,
      );
    });
    assert.deepEqual(expandFilter('rating', { type: FILTER_TYPE.TEXT }, fields), { rating: { type: 'string', maxLength: SCHEMA_LIMITS.textMaxLength, description: 'Rating' } });
  });

  test('refuses an exact text filter on a field that names no type but null: the query would take any value for it', () => {
    const fields = {
      code: {},
      kind: { enum: ['a', 'b'] },
      gone: { type: 'null' },
    };

    Object.keys(fields).forEach((key) => {
      assertRefused(
        () => expandFilter(key, { type: FILTER_TYPE.TEXT, isExact: true }, fields),
        new RegExp(`the exact text filter "${key}" is on a field that is not text: its type, null aside, must be string$`),
        key,
      );
    });
  });

  test('gives a boolean filter a boolean', () => {
    assert.deepEqual(expandFilter('isPublic', { type: FILTER_TYPE.BOOLEAN }), { isPublic: { type: 'boolean', description: 'Shown to everyone' } });
    assert.deepEqual(expandFilter('isArchived', { type: FILTER_TYPE.BOOLEAN }), { isArchived: { type: 'boolean' } });
  });

  test('gives a number filter the type and the bounds of its field without null, its default and the rest, and a plain number without a field', () => {
    assert.deepEqual(expandFilter('rating', { type: FILTER_TYPE.NUMBER }), {
      rating: {
        type: 'integer',
        minimum: 0,
        maximum: 10,
        description: 'Rating',
      },
    });
    assert.deepEqual(expandFilter('price', { type: FILTER_TYPE.NUMBER, label: 'Price, UAH' }), {
      price: {
        type: 'number',
        exclusiveMinimum: 0,
        exclusiveMaximum: 1000,
        multipleOf: 0.01,
        description: 'Price, UAH',
      },
    });
    assert.deepEqual(expandFilter('amount', { type: FILTER_TYPE.NUMBER }), { amount: { type: 'number' } });
  });

  test('refuses a number filter on a field that is not a number', () => {
    assertRefused(() => expandFilter('title', { type: FILTER_TYPE.NUMBER }), /the number filter "title" is on a field that is not a number/);
    [{ enum: [1, 2, 3] }, {}, { type: 'null' }].forEach((level, index) => {
      assertRefused(() => expandFilter('level', { type: FILTER_TYPE.NUMBER }, { level }), /the number filter "level" is on a field that is not a number/, String(index));
    });
  });

  test('refuses a number filter on a field that takes another type next to a number: the query would leave a value text', () => {
    const fields = {
      code: { type: ['integer', 'string'] },
      score: { type: ['number', 'boolean', 'null'] },
    };

    Object.keys(fields).forEach((key) => {
      [{ type: FILTER_TYPE.NUMBER }, { type: FILTER_TYPE.NUMBER, operator: FILTER_OPERATOR.RANGE }].forEach((filter) => {
        assertRefused(
          () => expandFilter(key, filter, fields),
          new RegExp(`the number filter "${key}" is on a field that is not a number: its types, null aside, must be number or integer$`),
          `${key} ${filter.operator}`,
        );
      });
    });
    assert.deepEqual(expandFilter('amount', { type: FILTER_TYPE.NUMBER }, { amount: { type: ['integer', 'number', 'null'] } }), { amount: { type: ['integer', 'number'] } });
  });

  test('gives a date filter an ISO date and a datetime filter a UTC date-time, whatever its field is', () => {
    assert.deepEqual(expandFilter('releasedOn', { type: FILTER_TYPE.DATE }), { releasedOn: isoDate('Released on') });
    assert.deepEqual(expandFilter('seenAt', { type: FILTER_TYPE.DATETIME }), { seenAt: dateTimeUtc('Seen at') });
    assert.deepEqual(expandFilter('seenAt', { type: FILTER_TYPE.DATE, label: 'Seen on' }), { seenAt: isoDate('Seen on') });
    assert.deepEqual(expandFilter('publishedAt', { type: FILTER_TYPE.DATETIME }), { publishedAt: dateTimeUtc() });
  });

  test('splits a range into <key>From and <key>To, each optional and each the value of the filter', () => {
    const query = readQuery(['rating', 'releasedOn', 'seenAt'], {
      properties: FIELDS,
      filters: {
        rating: { type: FILTER_TYPE.NUMBER, operator: FILTER_OPERATOR.RANGE },
        releasedOn: { type: FILTER_TYPE.DATE, operator: FILTER_OPERATOR.RANGE },
        seenAt: { type: FILTER_TYPE.DATETIME, label: 'Seen', operator: FILTER_OPERATOR.RANGE },
      },
    });
    const rating = {
      type: 'integer',
      minimum: 0,
      maximum: 10,
      description: 'Rating',
    };

    assert.deepEqual(query.properties, {
      ratingFrom: rating,
      ratingTo: rating,
      releasedOnFrom: isoDate('Released on'),
      releasedOnTo: isoDate('Released on'),
      seenAtFrom: dateTimeUtc('Seen'),
      seenAtTo: dateTimeUtc('Seen'),
    });
    assert.equal(Object.hasOwn(query, 'required'), false);
  });

  test('gives an options filter of one value the enum of its options, or of its field without null', () => {
    const options = [{ value: 'book', label: 'Book' }, { value: 'film', label: 'Film' }];

    assert.deepEqual(expandFilter('kind', { type: FILTER_TYPE.OPTIONS, options }), { kind: { type: 'string', enum: ['book', 'film'], description: 'Kind' } });
    assert.deepEqual(expandFilter('kind', { type: FILTER_TYPE.OPTIONS, options: [options[0]] }), { kind: { type: 'string', enum: ['book'], description: 'Kind' } });
    assert.deepEqual(expandFilter('kind', { type: FILTER_TYPE.OPTIONS }), { kind: { type: 'string', enum: ['book', 'film'], description: 'Kind' } });
    assert.deepEqual(expandFilter('level', { type: FILTER_TYPE.OPTIONS, isMultiple: false }), { level: { type: 'string', enum: ['1', '2', '3'], description: 'Level' } });
  });

  test('takes options of a string, a number or a boolean and lists them as text: a query parameter is text', () => {
    const options = [{ value: 1, label: 'One' }, { value: true, label: 'Yes' }, { value: 'none', label: 'None' }];

    assert.deepEqual(expandFilter('flag', { type: FILTER_TYPE.OPTIONS, options }), { flag: { type: 'string', enum: ['1', 'true', 'none'] } });
  });

  test('gives an options filter of one value without options or an enum its field without null: its options come from the database', () => {
    assert.deepEqual(expandFilter('ownerId', { type: FILTER_TYPE.OPTIONS, label: 'Owner' }), { ownerId: uuid('Owner') });
    assert.deepEqual(expandFilter('rating', { type: FILTER_TYPE.OPTIONS }), {
      rating: {
        type: 'integer',
        minimum: 0,
        maximum: 10,
        default: 5,
        description: 'Rating',
      },
    });
    assert.deepEqual(expandFilter('isPublic', { type: FILTER_TYPE.OPTIONS }), { isPublic: FIELDS.isPublic });
  });

  test('refuses an options filter of one value that reads it from a field of another type than a string, a number or a boolean', () => {
    const fields = {
      ownerIds: { type: 'array', items: uuid('Owner id'), maxItems: 5 },
      meta: json('Meta'),
      code: { type: ['string', 'object'] },
    };

    Object.keys(fields).forEach((key) => {
      assertRefused(
        () => expandFilter(key, { type: FILTER_TYPE.OPTIONS }, fields),
        new RegExp(`the options filter "${key}" reads its value from a field that is not a string, a number or a boolean$`),
        key,
      );
    });
  });

  test('refuses an options filter of one value that reads it from a field that names no type but null', () => {
    const fields = {
      code: {},
      level: { const: 5 },
      gone: { type: 'null' },
    };

    Object.keys(fields).forEach((key) => {
      assertRefused(
        () => expandFilter(key, { type: FILTER_TYPE.OPTIONS }, fields),
        new RegExp(`the options filter "${key}" reads its value from a field that is not a string, a number or a boolean$`),
        key,
      );
    });
  });

  test('gives an options filter of several values a comma list of its options, as long as each option once', () => {
    const { status } = readQuery(['status'], userSchema).properties;
    const pattern = toRegExp(status);

    assert.deepEqual(status, {
      type: 'string',
      maxLength: STATUS_LIST_MAX_LENGTH,
      pattern: STATUS_LIST_PATTERN,
      description: 'Status',
    });
    ['active', 'blocked', 'active,blocked', 'blocked,active'].forEach((value) => assert.match(value, pattern));
    ['', 'evil', 'ACTIVE', 'active,', ',active', 'active,,blocked', 'active blocked', 'active;blocked', 'activeblocked'].forEach((value) => {
      assert.doesNotMatch(value, pattern);
    });
  });

  test('builds the comma list from the enum of the field when the filter has no options', () => {
    assert.deepEqual(expandFilter('kind', { type: FILTER_TYPE.OPTIONS, isMultiple: true }), {
      kind: {
        type: 'string',
        maxLength: 'book,film'.length,
        pattern: '^(?:book|film)(?:,(?:book|film)){0,1}$',
        description: 'Kind',
      },
    });
    assert.deepEqual(expandFilter('level', { type: FILTER_TYPE.OPTIONS, isMultiple: true }), {
      level: {
        type: 'string',
        maxLength: '1,2,3'.length,
        pattern: '^(?:1|2|3)(?:,(?:1|2|3)){0,2}$',
        description: 'Level',
      },
    });
  });

  test('escapes the options in the pattern of the comma list', () => {
    const options = [{ value: 'a.b', label: 'A' }, { value: 'c++', label: 'C' }, { value: '(x)|y', label: 'X' }];
    const { code } = expandFilter('code', { type: FILTER_TYPE.OPTIONS, isMultiple: true, options });
    const pattern = toRegExp(code);

    ['a.b', 'c++', '(x)|y', 'a.b,c++,(x)|y'].forEach((value) => assert.match(value, pattern));
    ['axb', 'c', 'ccc', 'x', 'y', '(x)'].forEach((value) => assert.doesNotMatch(value, pattern));
  });

  test('builds the comma list from a uuid() field when its options come from the database, with listMaxValues ids at most', () => {
    const { ownerId } = expandFilter('ownerId', { type: FILTER_TYPE.OPTIONS, isMultiple: true });
    const pattern = toRegExp(ownerId);
    const { listMaxValues } = SCHEMA_LIMITS;

    assert.deepEqual(omit(ownerId, ['pattern']), { type: 'string', maxLength: UUID_LENGTH * listMaxValues + listMaxValues - 1, description: 'Owner id' });
    assert.equal(repeatIds(listMaxValues).length, ownerId.maxLength);
    assert.ok(repeatIds(listMaxValues + 1).length > ownerId.maxLength);
    [USER_ID, `${USER_ID},${OTHER_ID}`, repeatIds(listMaxValues)].forEach((value) => assert.match(value, pattern));
    assert.doesNotMatch(repeatIds(listMaxValues + 1), pattern);
    ['', `${USER_ID},`, `,${USER_ID}`, USER_ID.toUpperCase(), USER_ID.replaceAll('-', ''), `${USER_ID};${OTHER_ID}`].forEach((value) => {
      assert.doesNotMatch(value, pattern);
    });
  });

  test('refuses options that are not a list of { value, label } with a string, a number or a boolean value', () => {
    const invalid = [[], 'book', {}, [null], [{ label: 'Book' }], [{ value: null, label: 'None' }], [{ value: {}, label: 'Object' }], [{ value: ['book'], label: 'List' }], [{ value: Infinity, label: 'All' }]];

    invalid.forEach((options, index) => {
      assertRefused(() => expandFilter('kind', { type: FILTER_TYPE.OPTIONS, options }), /the options of the filter "kind" must be a list of \{ value, label \}/, String(index));
    });
  });

  test('refuses an option outside the enum of the field and an option given twice', () => {
    const outside = [{ value: 'music', label: 'Music' }];
    const twice = [{ value: 'book', label: 'Book' }, { value: 'book', label: 'Novel' }];
    const twiceAsText = [{ value: 1, label: 'One' }, { value: '1', label: 'Uno' }];

    assertRefused(() => expandFilter('kind', { type: FILTER_TYPE.OPTIONS, options: outside }), /the options of the filter "kind" must be values of the enum of its field: "music" is not one$/);
    assertRefused(() => expandFilter('level', { type: FILTER_TYPE.OPTIONS, options: [{ value: 1 }, { value: 4 }] }), /the options of the filter "level" must be values of the enum of its field: "4" is not one$/);
    assertRefused(() => expandFilter('kind', { type: FILTER_TYPE.OPTIONS, options: twice }), /the options of the filter "kind" must be distinct values/);
    assertRefused(() => expandFilter('code', { type: FILTER_TYPE.OPTIONS, options: twiceAsText }), /the options of the filter "code" must be distinct values/);
  });

  test('refuses an option that holds the comma in a list of several values, and takes it in a filter of one', () => {
    const options = [{ value: 'a,b', label: 'A and B' }];

    assertRefused(() => expandFilter('code', { type: FILTER_TYPE.OPTIONS, isMultiple: true, options }), /an option of the filter "code" holds ",", which separates the values of the list/);
    assert.deepEqual(expandFilter('code', { type: FILTER_TYPE.OPTIONS, options }), { code: { type: 'string', enum: ['a,b'] } });
  });

  test('refuses an options filter that has nothing to read its values from', () => {
    const fields = [
      undefined,
      text('Code'),
      { type: 'string', maxLength: 10, pattern: '[a-z]+' },
      { type: 'string', pattern: '^[a-z]+$' },
      { type: 'string', maxLength: 8, pattern: '^[0-9]{1,8}$' },
      { type: 'string', maxLength: 64, pattern: '^\\S+$' },
    ];

    assertRefused(() => expandFilter('code', { type: FILTER_TYPE.OPTIONS }), /the filter "code" needs options, an enum or a field to read its value from/);
    fields.forEach((field, index) => {
      const properties = field === undefined
        ? {}
        : { code: field };

      assertRefused(
        () => expandFilter('code', { type: FILTER_TYPE.OPTIONS, isMultiple: true }, properties),
        /the filter "code" of several values needs options, an enum or a uuid\(\) field for the ids of its rows/,
        String(index),
      );
    });
  });

  test('refuses a filter that is not an object or has a type outside FILTER_TYPE', () => {
    [null, 'text', [], [{ type: FILTER_TYPE.TEXT }]].forEach((filter, index) => {
      assertRefused(() => expandFilter('title', filter), /the filter "title" must be an object/, String(index));
    });
    assertRefused(() => expandFilter('title', { type: 'fuzzy' }), /the filter "title" has the type "fuzzy", which is not one of text, boolean, number, date, datetime, options/);
    assertRefused(() => expandFilter('title', { label: 'Title' }), /the filter "title" has the type "undefined"/);
  });

  test('takes the operator "range" only on a number, a date or a datetime filter', () => {
    [FILTER_TYPE.TEXT, FILTER_TYPE.BOOLEAN, FILTER_TYPE.OPTIONS].forEach((type) => {
      assertRefused(
        () => expandFilter('kind', { type, operator: FILTER_OPERATOR.RANGE }),
        /the filter "kind" may take the operator "range" only as a number, date, datetime filter/,
        type,
      );
    });
    assertRefused(() => expandFilter('rating', { type: FILTER_TYPE.NUMBER, operator: 'between' }), /the filter "rating" may take the operator "range" only/);
  });

  test('takes isMultiple only on an options filter, and only as a boolean', () => {
    assertRefused(() => expandFilter('title', { type: FILTER_TYPE.TEXT, isMultiple: true }), /the filter "title" takes isMultiple only as an options filter, and as a boolean/);
    assertRefused(() => expandFilter('kind', { type: FILTER_TYPE.OPTIONS, isMultiple: 'yes' }), /the filter "kind" takes isMultiple only as an options filter/);
  });

  test('describes a parameter by the label of its filter, then by the description of its field', () => {
    assert.equal(expandFilter('title', { type: FILTER_TYPE.TEXT, label: 'Search' }).title.description, 'Search');
    assert.equal(expandFilter('title', { type: FILTER_TYPE.TEXT }).title.description, 'Title');
    assert.equal(Object.hasOwn(expandFilter('search', { type: FILTER_TYPE.TEXT }).search, 'description'), false);
  });

  test('gives sort the enum of its codes with the default entry, and no default when no entry has isDefault', () => {
    const nameOnly = { properties: {}, sort: [{ value: 'name', orderBy: 'name ASC, id ASC' }] };

    assert.deepEqual(readQuery(['sort'], userSchema).properties.sort, {
      type: 'string',
      enum: ['newest', 'name'],
      default: 'newest',
      description: SORT_DESCRIPTION,
    });
    assert.deepEqual(readQuery(['sort'], nameOnly).properties.sort, { type: 'string', enum: ['name'], description: SORT_DESCRIPTION });
  });

  test('refuses sort when no source has one', () => {
    assertRefused(() => createSchema(paginationSchema).query(['limit', 'sort']), /the query asks for "sort", and no source has a "sort"/);
  });

  test('takes a field that is not a filter as it is', () => {
    assert.deepEqual(readQuery(['limit', 'offset'], paginationSchema).properties, paginationSchema.properties);
  });

  test('drops null from the types of a field that is not a filter, as it does for a filter: a query parameter is text', () => {
    assert.deepEqual(readQuery(['rating', 'kind'], { properties: FIELDS }).properties, {
      rating: {
        type: 'integer',
        minimum: 0,
        maximum: 10,
        default: 5,
        description: 'Rating',
      },
      kind: enumOf(['book', 'film'], 'Kind'),
    });
  });

  test('refuses a name that is neither a field, a filter nor sort, the halves of a range among them', () => {
    assertRefused(() => createSchema(userSchema).query(['passwordHash']), /the query names "passwordHash", which is neither a field, a filter nor "sort"/);
    assertRefused(() => createSchema(userSchema).query(['createdAtFrom']), /the query names "createdAtFrom"/);
  });

  test('requires a list of names, and refuses a parameter given twice', () => {
    [undefined, [], 'status', [1], ['status', null]].forEach((keys, index) => {
      assertRefused(() => createSchema(userSchema).query(keys), /\.query\(keys\) requires a list of names/, String(index));
    });
    assertRefused(() => createSchema(userSchema, paginationSchema).query(['limit', 'status', 'limit']), /\.query\(keys\) gives the parameter "limit" twice/);
    assertRefused(
      () => createSchema(userSchema, { properties: { createdAtFrom: dateTimeUtc('Since') } }).query(['createdAt', 'createdAtFrom']),
      /\.query\(keys\) gives the parameter "createdAtFrom" twice/,
    );
  });
});

describe('createSchema: body and params', () => {
  test('builds a closed body of the named fields, none of them required, with their example', () => {
    const keys = ['firstName', 'status'];

    assert.deepEqual(readBody(keys, undefined, userSchema), {
      type: 'object',
      properties: pick(userSchema.properties, keys),
      additionalProperties: false,
      examples: [pick(userSchema.example, keys)],
    });
  });

  test('lists the required fields of a body', () => {
    assert.deepEqual(readBody(['email', 'firstName'], { required: ['email'] }, userSchema).required, ['email']);
    assert.equal(Object.hasOwn(readBody(['email', 'firstName'], { required: [] }, userSchema), 'required'), false);
  });

  test('refuses required that is not a list of the keys of the body', () => {
    [['status'], 'email', [1], null].forEach((required, index) => {
      assertRefused(
        () => createSchema(userSchema).body(['email', 'firstName'], { required }),
        /\.body\(keys, \{ required \}\) requires "required" to be a list of the keys of the body/,
        String(index),
      );
    });
  });

  test('refuses a body that names a field not in the sources, a field twice or no list of names', () => {
    assertRefused(() => createSchema(userSchema).body(['firstName', 'passwordHash']), /names a field that is not there: "passwordHash"/);
    assertRefused(() => createSchema(userSchema).body(['firstName', 'firstName']), /names a field twice/);
    assertRefused(() => createSchema(userSchema).body('firstName'), /requires a map of fields and a list of their names/);
  });

  test('builds a PATCH body: every field optional and without its default, closed, with its example', () => {
    assert.deepEqual(readBody(['firstName', 'limit'], { isPatch: true }, userSchema, paginationSchema), {
      type: 'object',
      properties: { firstName: userSchema.properties.firstName, limit: omit(paginationSchema.properties.limit, ['default']) },
      additionalProperties: false,
      examples: [{ firstName: userSchema.example.firstName, limit: PAGINATION.defaultLimit }],
    });
    assert.deepEqual(readBody(['firstName'], { isPatch: true, required: [] }, userSchema), readBody(['firstName'], { isPatch: true }, userSchema));
  });

  test('refuses required next to isPatch: every field of a PATCH is optional', () => {
    [['firstName'], 'firstName'].forEach((required, index) => {
      assertRefused(
        () => createSchema(userSchema).body(['firstName'], { isPatch: true, required }),
        /\.body\(keys, \{ isPatch: true \}\) takes no "required"/,
        String(index),
      );
    });
  });

  test('leaves out the example of a body when no source gives one for its fields', () => {
    const noteSchema = { properties: { note: text('Note') } };

    assert.deepEqual(readBody(['note'], undefined, noteSchema), {
      type: 'object',
      properties: noteSchema.properties,
      additionalProperties: false,
    });
  });

  test('builds closed params of the named fields, every one of them required', () => {
    assert.deepEqual(GET_USER_SCHEMA.params, {
      type: 'object',
      properties: { id: userSchema.properties.id },
      required: ['id'],
      additionalProperties: false,
    });
  });

  test('refuses params that name a field not in the sources', () => {
    assertRefused(() => createSchema(userSchema).params(['userId']), /names a field that is not there: "userId"/);
  });
});

describe('createSchema: response', () => {
  test('puts the named fields in the success envelope, with an example from the same list of keys', () => {
    const keys = ['id', 'firstName'];

    assert.deepEqual(readResponse(HTTP_STATUS.OK, { data: keys }, userSchema), {
      ...successEnvelope({ type: 'object', properties: pick(userSchema.properties, keys) }),
      description: 'OK',
      examples: [{ status: 'success', data: pick(userSchema.example, keys) }],
    });
  });

  test('puts them in the list envelope for the array format, with an example row', () => {
    const keys = ['id', 'firstName'];

    assert.deepEqual(readResponse(HTTP_STATUS.OK, { data: keys, format: 'array' }, userSchema), {
      ...listEnvelope({ type: 'object', properties: pick(userSchema.properties, keys) }),
      description: 'OK',
      examples: [{ status: 'success', data: [pick(userSchema.example, keys)] }],
    });
  });

  test('answers data: null when no data is named', () => {
    [undefined, {}, { format: 'object' }].forEach((options, index) => {
      assert.deepEqual(readResponse(HTTP_STATUS.OK, options, userSchema), {
        ...successEnvelope({ type: 'null' }),
        description: 'OK',
        examples: [{ status: 'success', data: null }],
      }, String(index));
    });
  });

  test('describes a success by its status, unless a description is given', () => {
    assert.equal(readResponse(HTTP_STATUS.CREATED, { data: ['id'] }, userSchema).description, 'Created');
    assert.equal(readResponse(HTTP_STATUS.CREATED, { data: ['id'], description: 'The new user' }, userSchema).description, 'The new user');
  });

  test('takes the example only from the fields that have one, and leaves it out when none has', () => {
    const scoreSchema = { properties: { score: { type: 'integer', description: 'Score' } } };

    assert.deepEqual(readResponse(HTTP_STATUS.OK, { data: ['id', 'score'] }, userSchema, scoreSchema).examples, [{ status: 'success', data: { id: USER_ID } }]);
    assert.deepEqual(readResponse(HTTP_STATUS.OK, { data: ['score'] }, scoreSchema), {
      ...successEnvelope({ type: 'object', properties: scoreSchema.properties }),
      description: 'OK',
    });
  });

  test('describes 204 and a redirect as a response without a body', () => {
    const descriptions = {
      204: 'No Content',
      301: 'Moved Permanently',
      302: 'Found',
      303: 'See Other',
      304: 'Not Modified',
      307: 'Temporary Redirect',
      308: 'Permanent Redirect',
    };

    Object.entries(descriptions).forEach(([statusCode, description]) => {
      assert.deepEqual(readResponse(Number(statusCode), undefined, userSchema), { type: 'null', description }, statusCode);
    });
    assert.deepEqual(readResponse(HTTP_STATUS.NO_CONTENT, { description: 'Signed out' }, userSchema), { type: 'null', description: 'Signed out' });
  });

  test('refuses data, a format or a media type on a status without a body', () => {
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.NO_CONTENT, { data: ['id'] }), /\.response\(204\) has no body: it takes no "data", "format" or "mediaType"/);
    assertRefused(() => createSchema(userSchema).response(302, { format: 'object' }), /\.response\(302\) has no body/);
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.NO_CONTENT, { mediaType: MEDIA_TYPE.HTML }), /\.response\(204\) has no body/);
  });

  test('describes a success of a media type of its own as its text, with no envelope: a page or a stream of events', () => {
    assert.deepEqual(readResponse(HTTP_STATUS.OK, { mediaType: MEDIA_TYPE.HTML }, userSchema), {
      description: 'OK',
      content: { [MEDIA_TYPE.HTML]: { schema: { type: 'string' } } },
    });
    assert.deepEqual(readResponse(HTTP_STATUS.OK, { mediaType: MEDIA_TYPE.EVENT_STREAM, description: 'Events' }, userSchema), {
      description: 'Events',
      content: { [MEDIA_TYPE.EVENT_STREAM]: { schema: { type: 'string' } } },
    });
  });

  test('refuses a media type of JSON, which goes in the envelope, and data, a format or codes beside a media type', () => {
    [MEDIA_TYPE.JSON, MEDIA_TYPE.JSON_UTF8, 'application/problem+json', MEDIA_TYPE.ANY, '', 1].forEach((mediaType) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { mediaType }), /requires a media type other than JSON/, inspect(mediaType));
    });
    [{ data: ['id'] }, { format: 'object' }, { codes: [ERROR_CODE.NOT_FOUND_ERROR] }].forEach((options) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { mediaType: MEDIA_TYPE.HTML, ...options }), /is a text of its own: it takes no "data", "format" or "codes"/, inspect(options));
    });
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.NOT_FOUND, { mediaType: MEDIA_TYPE.HTML }), /is an error: its body is the error envelope/);
  });

  test('describes an error status by the error envelope, with its codes and an example of the first one', () => {
    assert.deepEqual(readErrorResponse(HTTP_STATUS.NOT_FOUND), {
      ...errorEnvelope,
      description: 'Not Found: NOT_FOUND_ERROR',
      examples: [{ status: 'error', code: ERROR_CODE.NOT_FOUND_ERROR, message: ERROR_CATALOG.NOT_FOUND_ERROR.message }],
    });
    assert.deepEqual(readErrorResponse(HTTP_STATUS.UNAUTHORIZED), {
      ...errorEnvelope,
      description: 'Unauthorized: AUTHENTICATION_ERROR, SESSION_REVOKED',
      examples: [{ status: 'error', code: ERROR_CODE.AUTHENTICATION_ERROR, message: ERROR_CATALOG.AUTHENTICATION_ERROR.message }],
    });
    assert.equal(readErrorResponse(HTTP_STATUS.CONFLICT).description, CONFLICT_DESCRIPTION);
    assert.equal(readErrorResponse(HTTP_STATUS.BAD_GATEWAY).description, 'Bad Gateway: UPSTREAM_ERROR');
    assert.equal(readErrorResponse(HTTP_STATUS.NOT_FOUND, { description: 'No such user' }).description, 'No such user');
  });

  test('gives the example of 422 an entry of validation', () => {
    assert.deepEqual(readErrorResponse(HTTP_STATUS.UNPROCESSABLE_ENTITY).examples, [{
      status: 'error',
      code: ERROR_CODE.VALIDATION_ERROR,
      message: ERROR_CATALOG.VALIDATION_ERROR.message,
      validation: [createEntry('email', 'anna.example.com', 'format', 'email')],
    }]);
  });

  test('refuses a format on an error status, with data or without: its body is the error envelope, with data as an object if any', () => {
    [
      [HTTP_STATUS.NOT_FOUND, { format: 'object' }],
      [HTTP_STATUS.UNPROCESSABLE_ENTITY, { format: 'object' }],
      [HTTP_STATUS.CONFLICT, { format: 'array', data: ['attemptsLeft'] }],
      [HTTP_STATUS.CONFLICT, { format: 'object', data: ['attemptsLeft'], codes: [ERROR_CODE.CODE_INVALID] }],
    ].forEach(([statusCode, options]) => {
      assertRefused(
        () => createSchema(ATTEMPTS_SOURCE).response(statusCode, options),
        `createSchema(...sources).response(${statusCode}) is an error: its body is the error envelope, with "data" as an object if any`,
        `${statusCode} ${inspect(options)}`,
      );
    });
  });

  test('describes an error with data by the error envelope with the fields it names as its data, and an example of the first code that carries their example', () => {
    assert.deepEqual(readErrorDataResponse({ codes: [ERROR_CODE.CODE_INVALID, ERROR_CODE.CODE_EXPIRED], data: ['attemptsLeft'] }), {
      ...errorDataEnvelope({ type: 'object', properties: pick(ATTEMPTS_SOURCE.properties, ['attemptsLeft']) }),
      description: 'Conflict: CODE_INVALID, CODE_EXPIRED',
      examples: [{ ...createErrorExample(ERROR_CODE.CODE_INVALID), data: pick(ATTEMPTS_SOURCE.example, ['attemptsLeft']) }],
    });
  });

  test('describes an error with data alike when it names every code of its status and when it names none, and keeps a description of its own', () => {
    const described = readErrorDataResponse({ data: ['attemptsLeft'] });

    assert.deepEqual(readErrorDataResponse({ codes: listStatusCodes(HTTP_STATUS.CONFLICT), data: ['attemptsLeft'] }), described);
    assert.equal(described.description, CONFLICT_DESCRIPTION);
    assert.deepEqual(described.examples, [{ ...createErrorExample(ERROR_CODE.NO_CHANGES), data: { attemptsLeft: ATTEMPTS_LEFT } }]);
    assert.deepEqual(readErrorDataResponse({ data: ['attemptsLeft'], description: 'A wrong code' }), { ...described, description: 'A wrong code' });
  });

  test('leaves the data out of the example of an error when the sources give no example of its fields', () => {
    const response = readErrorDataResponse({ codes: [ERROR_CODE.CODE_INVALID], data: ['resendIn'] });

    assert.deepEqual(response.properties.data, { type: 'object', properties: pick(ATTEMPTS_SOURCE.properties, ['resendIn']) });
    assert.deepEqual(response.examples, [createErrorExample(ERROR_CODE.CODE_INVALID)]);
  });

  test('refuses data of an error that is not a list of field names, or names a field not in the sources, as it refuses that of a success', () => {
    [null, [], 'attemptsLeft', {}].forEach((data) => {
      assertRefused(
        () => createSchema(ATTEMPTS_SOURCE).response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_INVALID], data }),
        /\.response\(code, \{ data \}\) requires "data" to be a list of field names/,
        inspect(data),
      );
    });
    assertRefused(() => createSchema(ATTEMPTS_SOURCE).response(HTTP_STATUS.CONFLICT, { data: ['attemptsLeft', 'codeHash'] }), /names a field that is not there: "codeHash"/);
  });

  test('refuses the codes of another status beside data as it refuses them alone', () => {
    assertRefused(
      () => createSchema(ATTEMPTS_SOURCE).response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.NOT_FOUND_ERROR], data: ['attemptsLeft'] }),
      `${RESPONSE_SIGNATURE} ${CONFLICT_CODES_REFUSAL}`,
    );
  });

  test('describes an error status by the codes a route names of it, in the order given, with an example of the first one', () => {
    assert.deepEqual(readErrorResponse(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.GROUP_PROTECTED] }), {
      ...errorEnvelope,
      description: 'Conflict: GROUP_PROTECTED',
      examples: [createErrorExample(ERROR_CODE.GROUP_PROTECTED)],
    });
    assert.deepEqual(readErrorResponse(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.GROUP_PROTECTED, ERROR_CODE.NO_CHANGES] }), {
      ...errorEnvelope,
      description: PROTECTED_DESCRIPTION,
      examples: [createErrorExample(ERROR_CODE.GROUP_PROTECTED)],
    });
    assert.deepEqual(readErrorResponse(HTTP_STATUS.UNAUTHORIZED, { codes: [ERROR_CODE.SESSION_REVOKED] }).examples, [createErrorExample(ERROR_CODE.SESSION_REVOKED)]);
  });

  test('takes a description of its own next to the codes and keeps the example of the first one', () => {
    const response = readErrorResponse(HTTP_STATUS.CONFLICT, { description: 'A group of the system', codes: [ERROR_CODE.GROUP_PROTECTED] });

    assert.equal(response.description, 'A group of the system');
    assert.deepEqual(response.examples, [createErrorExample(ERROR_CODE.GROUP_PROTECTED)]);
  });

  test('describes a status alike when a route names every code of it in the order of the catalog and when it names none, 422 with its entry of validation', () => {
    ERROR_STATUSES.forEach((statusCode) => {
      const described = readErrorResponse(statusCode);

      [{ codes: listStatusCodes(statusCode) }, { codes: undefined }, {}].forEach((options) => {
        assert.deepEqual(readErrorResponse(statusCode, options), described, `${statusCode} ${inspect(options)}`);
      });
    });
  });

  test('describes each error status of the catalog by the codes given in their order, with the error envelope and an example of the first one, also next to a description of its own', () => {
    ERROR_STATUSES.forEach((statusCode) => {
      const codes = listStatusCodes(statusCode).toReversed();
      const response = readErrorResponse(statusCode, { codes });

      assert.deepEqual(omit(response, ['description', 'examples']), errorEnvelope, String(statusCode));
      assert.equal(response.description, `${STATUS_CODES[statusCode]}: ${codes.join(', ')}`, String(statusCode));
      assert.deepEqual(omit(response.examples[0], ['validation']), createErrorExample(codes[0]), String(statusCode));
      assert.deepEqual(readErrorResponse(statusCode, { codes, description: 'Refused' }), { ...response, description: 'Refused' }, String(statusCode));
    });
  });

  test('refuses codes of another status, an unknown code, an empty list and what is not a list of codes, naming the status and the codes it takes', () => {
    NOT_CONFLICT_CODES.forEach((codes) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.CONFLICT, { codes }), `${RESPONSE_SIGNATURE} ${CONFLICT_CODES_REFUSAL}`, inspect(codes));
    });
    assertRefused(
      () => createSchema(userSchema).response(HTTP_STATUS.FORBIDDEN, { codes: [ERROR_CODE.GROUP_PROTECTED] }),
      'createSchema(...sources).response(403) takes "codes" as distinct codes of src/enums/error-code.js that answer with this status: AUTHORIZATION_ERROR, ORIGIN_ERROR',
    );
  });

  test('refuses a code given twice, every code of the status given and one of them again among them, naming the status and the codes it takes', () => {
    REPEATED_CODES.forEach((codes) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.CONFLICT, { codes }), `${RESPONSE_SIGNATURE} ${CONFLICT_CODES_REFUSAL}`, inspect(codes));
    });
  });

  // every() skips a hole: the description would name an empty code, or the example none.
  test('refuses a hole among the codes as it refuses undefined there', () => {
    [new Array(1), createHoled(2, { 0: ERROR_CODE.GROUP_PROTECTED }), createHoled(2, { 1: ERROR_CODE.GROUP_PROTECTED })].forEach((codes) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.CONFLICT, { codes }), `${RESPONSE_SIGNATURE} ${CONFLICT_CODES_REFUSAL}`, inspect(codes));
    });
  });

  // undefined alone is no list given, as for "data" and "required": null is a value, and not a list.
  test('refuses codes: null as it refuses data: null, and does not read it as every code of the status', () => {
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.CONFLICT, { codes: null }), `${RESPONSE_SIGNATURE} ${CONFLICT_CODES_REFUSAL}`);
    assertRefused(
      () => createSchema(userSchema).response(HTTP_STATUS.UNAUTHORIZED, { description: 'Sign in first', codes: null }),
      'createSchema(...sources).response(401) takes "codes" as distinct codes of src/enums/error-code.js that answer with this status: AUTHENTICATION_ERROR, SESSION_REVOKED',
    );
  });

  test('refuses codes on a success, on 204 and on a redirect, an empty list and null among them: only an error answers with a code', () => {
    [HTTP_STATUS.OK, HTTP_STATUS.CREATED, HTTP_STATUS.NO_CONTENT, HTTP_STATUS.FOUND, HTTP_STATUS.PERMANENT_REDIRECT].forEach((statusCode) => {
      [[ERROR_CODE.NOT_FOUND_ERROR], [], null].forEach((codes) => {
        assertRefused(
          () => createSchema(userSchema).response(statusCode, { codes }),
          `createSchema(...sources).response(${statusCode}) is no error: it takes no "codes"`,
          `${statusCode} ${inspect(codes)}`,
        );
      });
    });
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id'], codes: [ERROR_CODE.NOT_FOUND_ERROR] }), /\.response\(200\) is no error: it takes no "codes"$/);
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.CREATED, { data: ['id'], format: 'array', codes: [] }), /\.response\(201\) is no error: it takes no "codes"$/);
  });

  test('takes codes: undefined on a success, on 204 and on a redirect as no codes given', () => {
    assert.deepEqual(
      readResponse(HTTP_STATUS.OK, { data: ['id'], codes: undefined }, userSchema),
      readResponse(HTTP_STATUS.OK, { data: ['id'] }, userSchema),
    );
    [HTTP_STATUS.NO_CONTENT, HTTP_STATUS.FOUND].forEach((statusCode) => {
      assert.deepEqual(readResponse(statusCode, { codes: undefined }, userSchema), readResponse(statusCode, undefined, userSchema), String(statusCode));
    });
  });

  test('refuses options of an error status that are not an object, a description or a list of codes given in their place among them', () => {
    NOT_OPTIONS.forEach((options) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.CONFLICT, options), /\.response\(code, options\) requires options to be an object$/, inspect(options));
    });
  });

  test('refuses an error status that no code of the catalog answers with, codes given or not', () => {
    [405, 408, 418, 501, 504].forEach((statusCode) => {
      [undefined, { codes: [ERROR_CODE.NOT_FOUND_ERROR] }].forEach((options) => {
        assertRefused(
          () => createSchema(userSchema).response(statusCode, options),
          `createSchema(...sources).response(${statusCode}): ${NO_CODE_REFUSAL}`,
          `${statusCode} ${inspect(options)}`,
        );
      });
    });
  });

  test('refuses a status outside 200 to 599 and options that are not an object', () => {
    ['200', 100, 199, 600, 200.5, NaN, null, undefined].forEach((statusCode) => {
      assertRefused(() => createSchema(userSchema).response(statusCode), /\.response\(code\) requires an HTTP status from 200 to 599/, String(statusCode));
    });
    [null, [], 'id', ['id']].forEach((options, index) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, options), /\.response\(code, options\) requires options to be an object/, String(index));
    });
  });

  test('refuses an unknown format, the array format without data, data that is not a list of names and a field not in the sources', () => {
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id'], format: 'list' }), /requires the format "object" or "array"/);
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { format: 'array' }), /\{ format: "array" \}\) requires "data": the fields of a row/);
    [null, [], 'id', {}].forEach((data, index) => {
      assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { data }), /\.response\(code, \{ data \}\) requires "data" to be a list of field names/, String(index));
    });
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id', 'passwordHash'] }), /names a field that is not there: "passwordHash"/);
  });
});

describe('addErrorResponses', () => {
  test('adds each status the map lacks with the error envelope, every code of the catalog that answers with it in their order and an example of the first one', () => {
    assert.deepEqual(addErrorResponses({}, [HTTP_STATUS.UNAUTHORIZED, HTTP_STATUS.CONFLICT]), {
      401: {
        ...errorEnvelope,
        description: UNAUTHORIZED_DESCRIPTION,
        examples: [createErrorExample(ERROR_CODE.AUTHENTICATION_ERROR)],
      },
      409: {
        ...errorEnvelope,
        description: CONFLICT_DESCRIPTION,
        examples: [createErrorExample(ERROR_CODE.NO_CHANGES)],
      },
    });
  });

  test('adds each error status of the catalog as .response() declares it without codes, an entry of validation in the example of 422 alone', () => {
    const added = addErrorResponses({}, ERROR_STATUSES);

    assert.deepEqual(Object.keys(added), ERROR_STATUSES.toSorted((left, right) => left - right).map(String));
    ERROR_STATUSES.forEach((statusCode) => {
      assert.deepEqual(added[statusCode], readErrorResponse(statusCode), String(statusCode));
    });
    assert.deepEqual(ERROR_STATUSES.filter((statusCode) => Object.hasOwn(added[statusCode].examples[0], 'validation')), [HTTP_STATUS.UNPROCESSABLE_ENTITY]);
  });

  test('keeps each status the map has as it is, the same object, and the statuses it is not asked for too', () => {
    const own = { ...errorEnvelope, description: 'Sign in first' };
    const success = successEnvelope({ type: 'object', properties: { id: userSchema.properties.id } });
    const conflict = { type: 'null' };
    const added = addErrorResponses({ 200: success, 401: own, 409: conflict }, [HTTP_STATUS.UNAUTHORIZED, HTTP_STATUS.FORBIDDEN]);

    assert.deepEqual(Object.keys(added), ['200', '401', '403', '409']);
    assert.equal(added[HTTP_STATUS.OK], success);
    assert.equal(added[HTTP_STATUS.UNAUTHORIZED], own);
    assert.equal(added[HTTP_STATUS.CONFLICT], conflict);
    assert.deepEqual(added[HTTP_STATUS.FORBIDDEN], readErrorResponse(HTTP_STATUS.FORBIDDEN));
  });

  test('gives a new map and leaves the one it is given as it was, a frozen one too', () => {
    const response = {
      200: successEnvelope({ type: 'object', properties: { id: userSchema.properties.id } }),
      404: { ...errorEnvelope, description: 'No such user' },
    };
    const snapshot = structuredClone(response);
    const frozen = freezeDeep(structuredClone(response));
    const complete = addErrorResponses(response, [HTTP_STATUS.NOT_FOUND]);

    assert.notEqual(complete, response);
    assert.deepEqual(complete, response);
    assert.deepEqual(Object.keys(addErrorResponses(response, [HTTP_STATUS.NOT_FOUND, HTTP_STATUS.CONFLICT])), ['200', '404', '409']);
    assert.deepEqual(Object.keys(addErrorResponses(frozen, [HTTP_STATUS.UNAUTHORIZED])), ['200', '401', '404']);
    assert.deepEqual(response, snapshot);
    assert.deepEqual(frozen, snapshot);
  });

  test('is what .defaultResponses() adds: the statuses any route can answer with, the ones a route declares kept', () => {
    function declareUser() {
      return createSchema(userSchema)
        .response(HTTP_STATUS.OK, { data: ['id'] })
        .response(HTTP_STATUS.NOT_FOUND, { description: 'No such user' })
        .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CONTACT_TAKEN] });
    }

    const { response } = declareUser().defaultResponses().build();

    assert.deepEqual(response, addErrorResponses(declareUser().build().response, DEFAULT_ERROR_STATUSES));
    assert.equal(response[HTTP_STATUS.NOT_FOUND].description, 'No such user');
  });

  test('refuses a response that is not a map and statuses that are not a non-empty list of integers, naming its signature', () => {
    class Responses {}

    [...NOT_RESPONSE_MAPS, new Responses()].forEach((response) => {
      assertRefused(() => addErrorResponses(response, [HTTP_STATUS.UNAUTHORIZED]), ADD_REFUSAL, inspect(response));
    });
    NOT_STATUS_LISTS.forEach((statusCodes) => {
      assertRefused(() => addErrorResponses({}, statusCodes), ADD_REFUSAL, inspect(statusCodes));
    });
  });

  // every() and filter() skip a hole: a list of holes alone would add nothing and refuse nothing.
  test('refuses statuses with a hole as it refuses undefined there', () => {
    [new Array(1), new Array(2), createHoled(2, { 0: HTTP_STATUS.UNAUTHORIZED }), createHoled(2, { 1: HTTP_STATUS.FORBIDDEN })].forEach((statusCodes) => {
      assertRefused(() => addErrorResponses({}, statusCodes), ADD_REFUSAL, inspect(statusCodes));
    });
  });

  test('refuses a status it has to add that no code of the catalog answers with, naming its signature and the status: a success, a redirect, an error of no code', () => {
    [HTTP_STATUS.OK, HTTP_STATUS.NO_CONTENT, HTTP_STATUS.FOUND, 405, 418, 504, 600].forEach((statusCode) => {
      assertRefused(
        () => addErrorResponses({}, [HTTP_STATUS.UNAUTHORIZED, statusCode]),
        `${ADD_SIGNATURE} for ${statusCode}: ${NO_CODE_REFUSAL}`,
        String(statusCode),
      );
    });
  });
});

describe('addErrorCodes', () => {
  const GUARD_CODES = Object.freeze([ERROR_CODE.REQUEST_IN_PROGRESS, ERROR_CODE.IDEMPOTENCY_KEY_REUSED]);
  const CODES_SIGNATURE = 'addErrorCodes(response, statusCode, codes)';

  test('adds a status the map lacks with the codes it is given alone, as .response() declares them', () => {
    assert.deepEqual(addErrorCodes({}, HTTP_STATUS.CONFLICT, GUARD_CODES), {
      409: readErrorResponse(HTTP_STATUS.CONFLICT, { codes: GUARD_CODES }),
    });
  });

  test('names the codes after those the route declares for the status, keeps its schema and its examples and adds the example of the first new code', () => {
    const { response } = buildWithSuccess(createSchema(ATTEMPTS_SOURCE).response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_INVALID], data: ['attemptsLeft'] }));
    const declared = response[HTTP_STATUS.CONFLICT];
    const added = addErrorCodes(response, HTTP_STATUS.CONFLICT, GUARD_CODES);

    assert.deepEqual(added[HTTP_STATUS.CONFLICT], {
      ...declared,
      description: 'Conflict: CODE_INVALID, REQUEST_IN_PROGRESS, IDEMPOTENCY_KEY_REUSED',
      examples: [...declared.examples, createErrorExample(ERROR_CODE.REQUEST_IN_PROGRESS)],
    });
    assert.equal(added[HTTP_STATUS.NO_CONTENT], response[HTTP_STATUS.NO_CONTENT]);
    assert.deepEqual(declared.description, 'Conflict: CODE_INVALID');
  });

  test('describes a declared status that carries no description of its own by the codes it adds', () => {
    const declared = { ...errorEnvelope };
    const added = addErrorCodes({ 409: declared }, HTTP_STATUS.CONFLICT, GUARD_CODES);

    assert.equal(added[HTTP_STATUS.CONFLICT].description, 'Conflict: REQUEST_IN_PROGRESS, IDEMPOTENCY_KEY_REUSED');
    assert.deepEqual(added[HTTP_STATUS.CONFLICT].examples, [createErrorExample(ERROR_CODE.REQUEST_IN_PROGRESS)]);
  });

  test('refuses what is not a response map, a status or a list of codes, and codes the status does not answer with', () => {
    [[null, HTTP_STATUS.CONFLICT, GUARD_CODES], [[], HTTP_STATUS.CONFLICT, GUARD_CODES], [{}, '409', GUARD_CODES], [{}, 409.5, GUARD_CODES], [{}, HTTP_STATUS.CONFLICT, []], [{}, HTTP_STATUS.CONFLICT, undefined]].forEach(([response, statusCode, codes]) => {
      assertRefused(() => addErrorCodes(response, statusCode, codes), `${CODES_SIGNATURE} requires the response map of a route, an HTTP status and the codes to add`, inspect([statusCode, codes]));
    });
    [[ERROR_CODE.NO_CHANGES, ERROR_CODE.NOT_FOUND_ERROR], [ERROR_CODE.CAPTCHA_ERROR]].forEach((codes) => {
      assert.throws(() => addErrorCodes({}, HTTP_STATUS.CONFLICT, codes), (error) => error instanceof TypeError && error.message.startsWith(`${CODES_SIGNATURE} takes "codes"`), inspect(codes));
    });
  });
});

describe('createSchema: defaultResponses, meta and build', () => {
  test('defaultResponses() adds the error statuses any route can answer with, each from the catalog', () => {
    const { response } = createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id'] }).defaultResponses().build();

    assert.deepEqual(Object.keys(response), ['200', '400', '401', '403', '404', '413', '415', '422', '429', '500', '503']);
    Object.entries(response).slice(1).forEach(([statusCode, schema]) => {
      assert.deepEqual(schema.properties, errorEnvelope.properties, statusCode);
      assert.equal(ERROR_CATALOG[schema.examples[0].code].statusCode, Number(statusCode), statusCode);
    });
  });

  test('defaultResponses() keeps a status declared before it', () => {
    const { response } = createSchema(userSchema)
      .response(HTTP_STATUS.OK, { data: ['id'] })
      .response(HTTP_STATUS.NOT_FOUND, { description: 'No such user' })
      .response(HTTP_STATUS.CONFLICT)
      .defaultResponses()
      .build();

    assert.equal(response[HTTP_STATUS.NOT_FOUND].description, 'No such user');
    assert.equal(response[HTTP_STATUS.CONFLICT].description, CONFLICT_DESCRIPTION);
  });

  test('defaultResponses() keeps a status declared after it: the steps of the chain come in any order', () => {
    const declaredFirst = createSchema(userSchema)
      .response(HTTP_STATUS.OK, { data: ['id'] })
      .response(HTTP_STATUS.NOT_FOUND, { description: 'No such user' })
      .defaultResponses()
      .build();
    const declaredLast = createSchema(userSchema)
      .response(HTTP_STATUS.OK, { data: ['id'] })
      .defaultResponses()
      .response(HTTP_STATUS.NOT_FOUND, { description: 'No such user' })
      .build();

    assert.deepEqual(declaredLast, declaredFirst);
  });

  test('meta() puts its fields on the route schema', () => {
    const fields = {
      tags: ['Users'],
      summary: 'Sign out',
      description: 'Ends the session of the caller',
      operationId: 'signOut',
    };
    const built = createSchema(userSchema).response(HTTP_STATUS.NO_CONTENT).meta(fields).build();

    assert.deepEqual(omit(built, ['response']), fields);
  });

  test('meta() refuses the request parts and the response', () => {
    ['body', 'querystring', 'query', 'params', 'headers', 'response'].forEach((key) => {
      assertRefused(() => createSchema(userSchema).meta({ summary: 'List users', [key]: {} }), new RegExp(`\\.meta\\(fields\\) cannot set "${key}"`), key);
    });
  });

  test('meta() refuses fields that are not an object', () => {
    [undefined, null, [], 'Users', ['Users']].forEach((fields, index) => {
      assertRefused(() => createSchema(userSchema).meta(fields), /\.meta\(fields\) requires an object/, String(index));
    });
  });

  test('build() freezes the route schema to its leaves', () => {
    const built = createSchema(userSchema, paginationSchema)
      .params(['id'])
      .query(['limit', 'status', 'createdAt'])
      .body(['firstName', 'lastName'], { required: ['firstName'] })
      .response(HTTP_STATUS.OK, { data: ['id', 'firstName'] })
      .defaultResponses()
      .meta({ tags: ['Users'] })
      .build();

    assert.ok(isDeepFrozen(built));
    assert.deepEqual(Object.keys(built).sort(), ['body', 'params', 'querystring', 'response', 'tags']);
  });

  test('build() gives the same schema whatever order the steps come in', () => {
    const forward = createSchema(userSchema, paginationSchema)
      .params(['id'])
      .query(['limit', 'status'])
      .body(['firstName'])
      .response(HTTP_STATUS.OK, { data: ['id'] })
      .response(HTTP_STATUS.NOT_FOUND)
      .meta({ tags: ['Users'] })
      .build();
    const backward = createSchema(userSchema, paginationSchema)
      .meta({ tags: ['Users'] })
      .response(HTTP_STATUS.NOT_FOUND)
      .response(HTTP_STATUS.OK, { data: ['id'] })
      .body(['firstName'])
      .query(['limit', 'status'])
      .params(['id'])
      .build();

    assert.deepEqual(backward, forward);
  });

  test('build() requires a success response: an error status or the defaults alone are not one', () => {
    const builders = [
      createSchema(userSchema),
      createSchema(userSchema).body(['firstName']),
      createSchema(userSchema).response(HTTP_STATUS.NOT_FOUND),
      createSchema(userSchema).defaultResponses(),
    ];

    builders.forEach((builder, index) => {
      assertRefused(() => builder.build(), /\.build\(\) requires a success response, such as \.response\(200, \{ data \}\)/, String(index));
    });
    [HTTP_STATUS.NO_CONTENT, 302].forEach((statusCode) => {
      assert.doesNotThrow(() => createSchema(userSchema).response(statusCode).build(), String(statusCode));
    });
  });

  test('refuses a step given twice, and a response given twice for one status', () => {
    assertRefused(() => createSchema(userSchema).body(['firstName']).body(['lastName']), /\.body\(\) is given twice/);
    assertRefused(() => createSchema(userSchema).query(['status']).query(['firstName']), /\.query\(\) is given twice/);
    assertRefused(() => createSchema(userSchema).params(['id']).params(['id']), /\.params\(\) is given twice/);
    assertRefused(() => createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id'] }).response(HTTP_STATUS.OK), /\.response\(200\) is given twice/);
    assertRefused(() => createSchema(userSchema).meta({ tags: ['Users'] }).meta({ summary: 'List users' }), /\.meta\(\) is given twice/);
    assertRefused(() => createSchema(userSchema).defaultResponses().defaultResponses(), /\.defaultResponses\(\) is given twice/);
    assert.doesNotThrow(() => createSchema(userSchema).response(HTTP_STATUS.OK, { data: ['id'] }).response(HTTP_STATUS.CREATED, { data: ['id'] }));
  });

  test('build() freezes a copy: the keys, the lists and the fields the caller passed stay as they were', () => {
    const keys = ['id'];
    const required = ['firstName'];
    const tags = ['Users'];
    const source = { properties: { id: { type: 'string', maxLength: 36 }, firstName: { type: 'string', maxLength: 100 } } };
    const built = createSchema(source)
      .params(keys)
      .body(['firstName'], { required })
      .response(HTTP_STATUS.OK, { data: keys })
      .meta({ tags })
      .build();

    [keys, required, tags, source.properties.id, source.properties.firstName].forEach((value, index) => {
      assert.equal(Object.isFrozen(value), false, String(index));
    });
    assert.ok(isDeepFrozen(built));
    assert.deepEqual(built.params.required, keys);
    assert.deepEqual(built.tags, tags);
  });
});

describe('createSchema in a route of the app', () => {
  test('lets out of reply.ok() and reply.list() only the fields that .response() names', async (t) => {
    const fastify = await createApp(t);

    fastify.get(USERS_URL, { schema: LIST_USERS_SCHEMA, security: PUBLIC }, (request, reply) => reply.list({ data: [USER_ROW, USER_ROW] }));
    fastify.get(`${USERS_URL}/:id`, { schema: GET_USER_SCHEMA, security: PUBLIC }, (request, reply) => reply.ok(USER_ROW));

    const [list, one] = await Promise.all([USERS_URL, `${USERS_URL}/${USER_ID}`].map((url) => fastify.inject(url)));

    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().data, [pick(USER_ROW, LIST_FIELDS), pick(USER_ROW, LIST_FIELDS)]);
    assert.equal(one.statusCode, 200);
    assert.deepEqual(one.json().data, pick(USER_ROW, ITEM_FIELDS));
    [list, one].forEach((response) => assert.doesNotMatch(response.body, LEAK));
  });

  test('takes status=active,blocked and answers status=evil with 422 and an entry of the pattern', async (t) => {
    const fastify = await createApp(t);
    const queries = [];

    fastify.get(USERS_URL, { schema: LIST_USERS_SCHEMA, security: PUBLIC }, (request, reply) => {
      queries.push({ ...request.query });

      return reply.list({ data: [] });
    });

    const statuses = ['evil', 'active,evil', 'ACTIVE', 'active,'];
    const accepted = await fastify.inject(`${USERS_URL}?status=active,blocked`);
    const refused = await Promise.all(statuses.map((status) => fastify.inject(`${USERS_URL}?status=${status}`)));

    assert.equal(accepted.statusCode, 200);
    assert.deepEqual(queries, [{
      status: 'active,blocked',
      limit: PAGINATION.defaultLimit,
      offset: 0,
      sort: 'newest',
    }]);
    refused.forEach((response, index) => {
      const status = statuses[index];

      assert.equal(response.statusCode, 422, status);
      assert.equal(response.json().code, ERROR_CODE.VALIDATION_ERROR, status);
      assert.deepEqual(response.json().validation, [createEntry('status', status, 'pattern', STATUS_LIST_PATTERN)], status);
    });
  });

  test('answers a list of options longer than each option once with an entry of maxLength alone', async (t) => {
    const fastify = await createApp(t);

    fastify.get(USERS_URL, { schema: LIST_USERS_SCHEMA, security: PUBLIC }, (request, reply) => reply.list({ data: [] }));

    const response = await fastify.inject(`${USERS_URL}?status=active,blocked,active`);

    assert.equal(response.statusCode, 422);
    assert.deepEqual(response.json().validation, [createEntry('status', 'active,blocked,active', 'maxLength', STATUS_LIST_MAX_LENGTH)]);
  });

  test('takes createdAtFrom and createdAtTo as a range, and checks each as a UTC date-time', async (t) => {
    const fastify = await createApp(t);
    const queries = [];

    fastify.get(USERS_URL, { schema: LIST_USERS_SCHEMA, security: PUBLIC }, (request, reply) => {
      queries.push({ ...request.query });

      return reply.list({ data: [] });
    });

    const accepted = await fastify.inject({
      url: USERS_URL,
      query: { createdAtFrom: '2026-11-01T00:00:00Z', createdAtTo: '2026-11-20T10:00:00.000+00:00', createdAt: '2026-11-01T00:00:00Z' },
    });
    const refused = await fastify.inject({
      url: USERS_URL,
      query: { createdAtFrom: '2026-11-01T00:00:00', createdAtTo: '2026-11-20T12:00:00+02:00' },
    });

    assert.equal(accepted.statusCode, 200);
    assert.deepEqual(queries, [{
      createdAtFrom: '2026-11-01T00:00:00Z',
      createdAtTo: '2026-11-20T10:00:00.000+00:00',
      limit: PAGINATION.defaultLimit,
      offset: 0,
      sort: 'newest',
    }]);
    assert.equal(refused.statusCode, 422);
    assert.deepEqual(refused.json().validation, [
      createEntry('createdAtFrom', '2026-11-01T00:00:00', 'format', 'date-time-utc'),
      createEntry('createdAtTo', '2026-11-20T12:00:00+02:00', 'format', 'date-time-utc'),
    ]);
  });

  test('answers an error with data as the docs of its status describe it: the AppError of a handler goes out with its code, its message and its data', async (t) => {
    const fastify = await createApp(t);
    const schema = createSchema(ATTEMPTS_SOURCE)
      .response(HTTP_STATUS.NO_CONTENT)
      .response(HTTP_STATUS.CONFLICT, { codes: [ERROR_CODE.CODE_INVALID], data: ['attemptsLeft'] })
      .defaultResponses()
      .build();

    fastify.get(CODES_URL, { schema, security: PUBLIC }, async () => {
      throw new AppError(ERROR_CODE.CODE_INVALID, { data: { attemptsLeft: ATTEMPTS_LEFT } });
    });

    const response = await fastify.inject(CODES_URL);

    assert.equal(response.statusCode, HTTP_STATUS.CONFLICT);
    assert.deepEqual(response.json(), errorBody(response, ERROR_CODE.CODE_INVALID, ERROR_CATALOG.CODE_INVALID.message, { attemptsLeft: ATTEMPTS_LEFT }));
    assert.deepEqual(schema.response[HTTP_STATUS.CONFLICT].examples, [omit(response.json(), ['meta'])]);
  });

  test('answers 404 for an id in upper case or without hyphens in the path', async (t) => {
    const fastify = await createApp(t);

    fastify.get(`${USERS_URL}/:id`, { schema: GET_USER_SCHEMA, security: PUBLIC }, (request, reply) => reply.ok(USER_ROW));

    const ids = [USER_ID, USER_ID.toUpperCase(), USER_ID.replaceAll('-', '')];
    const responses = await Promise.all(ids.map((id) => fastify.inject(`${USERS_URL}/${id}`)));

    assert.deepEqual(responses.map((response) => response.statusCode), [200, 404, 404]);
    assert.deepEqual(responses.slice(1).map((response) => response.json().code), [ERROR_CODE.NOT_FOUND_ERROR, ERROR_CODE.NOT_FOUND_ERROR]);
  });

  test('answers 422 with an entry of the format for a date-time of a JSON body without a zone or in a zone other than UTC', async (t) => {
    const fastify = await createApp(t);
    const schema = createSchema(userSchema).body(['emailVerifiedAt'], { isPatch: true }).response(HTTP_STATUS.NO_CONTENT).build();

    fastify.patch(`${USERS_URL}/me`, { schema, security: PUBLIC }, (request, reply) => reply.noContent());

    const send = (emailVerifiedAt) => fastify.inject({ method: 'PATCH', url: `${USERS_URL}/me`, payload: { emailVerifiedAt } });
    const refusedValues = ['2026-11-19T10:00:00', '2026-11-19T12:00:00+02:00'];
    const acceptedValues = ['2026-11-19T10:00:00Z', '2026-11-19T10:00:00.000+00:00', null];
    const refused = await Promise.all(refusedValues.map(send));
    const accepted = await Promise.all(acceptedValues.map(send));

    refused.forEach((response, index) => {
      assert.equal(response.statusCode, 422, refusedValues[index]);
      assert.deepEqual(response.json().validation, [createEntry('emailVerifiedAt', refusedValues[index], 'format', 'date-time-utc')]);
    });
    assert.deepEqual(accepted.map((response) => response.statusCode), [204, 204, 204]);
  });

  // After a UNION MariaDB no longer reports the column as TINYINT(1), and the driver gives its 1 and 0 as numbers.
  test('writes 1 and 0 of a boolean field as true and false', async (t) => {
    const fastify = await createApp(t);
    const fields = ['id', 'slug', 'isSuperadmin', 'isSystem'];
    const rows = [
      { ...groupSchema.example, isSuperadmin: 1, isSystem: 0 },
      {
        ...groupSchema.example,
        id: OTHER_ID,
        isSuperadmin: 0,
        isSystem: 1,
      },
    ];
    const listSchema = createSchema(groupSchema).response(HTTP_STATUS.OK, { data: fields, format: 'array' }).build();
    const itemSchema = createSchema(groupSchema).params(['id']).response(HTTP_STATUS.OK, { data: fields }).build();

    fastify.get(GROUPS_URL, { schema: listSchema, security: PUBLIC }, (request, reply) => reply.list({ data: rows }));
    fastify.get(`${GROUPS_URL}/:id`, { schema: itemSchema, security: PUBLIC }, (request, reply) => reply.ok(rows[0]));

    const [list, one] = await Promise.all([GROUPS_URL, `${GROUPS_URL}/${groupSchema.example.id}`].map((url) => fastify.inject(url)));
    const first = {
      ...pick(groupSchema.example, ['id', 'slug']),
      isSuperadmin: true,
      isSystem: false,
    };

    assert.deepEqual(list.json().data, [first, {
      ...first,
      id: OTHER_ID,
      isSuperadmin: false,
      isSystem: true,
    }]);
    assert.deepEqual(one.json().data, first);
  });

  test('refuses a number and null for a text field of a JSON body as a wrong type, and takes null for a nullable one', async (t) => {
    const fastify = await createApp(t);
    const schema = createSchema(groupSchema)
      .body(['slug', 'name', 'description'], { required: ['slug', 'name'] })
      .response(HTTP_STATUS.CREATED, { data: ['id', 'slug', 'name', 'description'] })
      .defaultResponses()
      .build();

    fastify.post(GROUPS_URL, { schema, security: PUBLIC }, (request, reply) => reply.created({ id: groupSchema.example.id, ...request.body }));

    const payloads = [
      { slug: 'admin', name: 42 },
      { slug: 'admin', name: null },
      { slug: 'admin', name: 'Administrators', description: null },
    ];
    const [number, nullName, nullDescription] = await Promise.all(payloads.map((payload) => fastify.inject({ method: 'POST', url: GROUPS_URL, payload })));

    assert.equal(number.statusCode, 422);
    assert.deepEqual(number.json().validation, [createEntry('name', 42, 'type', 'string')]);
    assert.equal(nullName.statusCode, 422);
    assert.deepEqual(nullName.json().validation, [createEntry('name', null, 'type', 'string')]);
    assert.equal(nullDescription.statusCode, 201);
    assert.deepEqual(nullDescription.json().data, {
      id: groupSchema.example.id,
      slug: 'admin',
      name: 'Administrators',
      description: null,
    });
  });

  // limit is the field of the real schema modules that carries a default.
  test('drops the unknown keys of a PATCH body and fills no default, where a plain body fills it', async (t) => {
    const fastify = await createApp(t);
    const bodies = {};
    const keys = ['firstName', 'limit'];
    const plainSchema = createSchema(userSchema, paginationSchema).body(keys).response(HTTP_STATUS.NO_CONTENT).build();
    const patchSchema = createSchema(userSchema, paginationSchema).body(keys, { isPatch: true }).response(HTTP_STATUS.NO_CONTENT).build();

    function readBodyOf(request, reply) {
      bodies[request.method] = { ...request.body };

      return reply.noContent();
    }

    fastify.post(ITEMS_URL, { schema: plainSchema, security: PUBLIC }, readBodyOf);
    fastify.patch(ITEMS_URL, { schema: patchSchema, security: PUBLIC }, readBodyOf);

    const payload = { firstName: 'Anna', passwordHash: 'row-secret', isAdmin: true };
    const responses = await Promise.all(['POST', 'PATCH'].map((method) => fastify.inject({ method, url: ITEMS_URL, payload })));

    assert.deepEqual(responses.map((response) => response.statusCode), [204, 204]);
    assert.deepEqual(bodies, {
      POST: { firstName: 'Anna', limit: PAGINATION.defaultLimit },
      PATCH: { firstName: 'Anna' },
    });
  });
});
