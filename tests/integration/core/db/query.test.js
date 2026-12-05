import { readCursorOrders } from '#core/db/cursor.js';
import { DbError } from '#core/db/error.js';
import { createQuery } from '#core/db/query.js';
import { withTransaction } from '#core/db/transaction.js';
import { createSchema } from '#core/schema/create-schema.js';
import { FILTER_TYPE } from '#enums/filter-type.js';
import { HTTP_STATUS } from '#enums/http-status.js';
import { USER_STATUS } from '#enums/user-status.js';
import { readRequestId } from '#root/tests/helper/app.js';
import { rejectionOf, timeIt } from '#root/tests/helper/async.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { createLogSink, findLogLines } from '#root/tests/helper/log.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { dateTimeUtc, uuid } from '#schemas/common/field.js';
import * as paginationSchema from '#schemas/common/pagination.js';
import * as groupSchema from '#schemas/entity/group.js';
import * as userSchema from '#schemas/entity/user.js';
import { mapSeries } from '#utils/async.js';
import { convertStringToMs, toDate } from '#utils/date.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { uuidv7 } from '#utils/id.js';
import { freezeDeep } from '#utils/object.js';
import { serializeValue } from '#utils/serialize.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { inspect } from 'node:util';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);
const { run } = testDb;

const PUBLIC = Object.freeze({ auth: false });
const QUERY_VALUES_MESSAGE = 'Database query with its values';
const BAD_FIELD_CODE = 'ER_BAD_FIELD_ERROR';

// Well below the wait for a table of the pool: a statement that ends by then was cut by its signal.
const ABORT_AFTER = '0.2s';
const PROMPT_MS = 2500;
const HANG_TIMEOUT_MS = 10000;

const LIST_SQL = 'SELECT id, first_name, status, created_at FROM users';
const GROUPED_SQL = 'SELECT status, COUNT(*) AS user_count FROM users GROUP BY status ORDER BY user_count DESC';
const INSERT_USER_SQL = 'INSERT INTO users (id, first_name, last_name, status, created_at) VALUES (:id, :firstName, :lastName, :status, :createdAt)';
const INSERT_GROUP_SQL = 'INSERT INTO groups (slug, name) VALUES (:slug, :name)';

// The last name of Oksana ends with a backslash: in SQL its literal is 'Back\\', the first backslash escaping the second.
const BACKSLASH = '\\';
const BACKSLASH_NAME = `Back${BACKSLASH}`;
const BACKSLASH_LITERAL = `'Back${BACKSLASH}${BACKSLASH}'`;

const USERS = Object.freeze([
  {
    firstName: 'Anna',
    lastName: 'Kovalenko',
    status: USER_STATUS.ACTIVE,
    createdAt: '2026-11-01T10:00:00.000Z',
  },
  {
    firstName: 'Andrii',
    lastName: 'Melnyk',
    status: USER_STATUS.BLOCKED,
    createdAt: '2026-11-05T10:00:00.000Z',
  },
  {
    firstName: 'Ivan',
    lastName: 'Shevchenko',
    status: USER_STATUS.ACTIVE,
    createdAt: '2026-11-10T10:00:00.000Z',
  },
  {
    firstName: 'Olha',
    lastName: 'Bondar',
    status: USER_STATUS.ACTIVE,
    createdAt: '2026-11-12T10:00:00.000Z',
  },
  {
    firstName: 'Oksana',
    lastName: BACKSLASH_NAME,
    status: USER_STATUS.ACTIVE,
    createdAt: '2026-11-15T10:00:00.000Z',
  },
  {
    firstName: 'Bohdan',
    lastName: 'Lysenko',
    status: USER_STATUS.ACTIVE,
    createdAt: '2026-11-20T10:00:00.000Z',
  },
]);
const GROUPS = Object.freeze([{ slug: 'editors', name: 'Editors' }, { slug: 'managers', name: 'Managers' }]);

// A filter of the last name, which the entity schema does not offer: a text filter that takes a backslash.
const LAST_NAME_SCHEMA = Object.freeze({
  properties: { lastName: userSchema.properties.lastName },
  filters: { lastName: { type: FILTER_TYPE.TEXT } },
});

// Ivan, Oksana and Bohdan: active, "an" in the first name, created from November 5 on.
const THREE_FILTERS = Object.freeze({ firstName: 'an', status: USER_STATUS.ACTIVE, createdAtFrom: '2026-11-05T00:00:00.000Z' });

const LIST_SCHEMA = createSchema(userSchema, paginationSchema)
  .query(['limit', 'offset', 'sort', 'firstName', 'status', 'createdAt'])
  .response(HTTP_STATUS.OK, { data: ['id', 'firstName', 'status', 'createdAt'], format: 'array' })
  .defaultResponses()
  .build();

async function execute(query, pool = testDb) {
  await pool.run(() => query.execute());

  return query;
}

async function readFirstNames(query) {
  return (await execute(query)).fetchAll().map((row) => row.firstName);
}

function insertUser(user) {
  return testDb.readRows(INSERT_USER_SQL, { ...user, id: uuidv7(), createdAt: toDate(user.createdAt) });
}

describe('createQuery on MariaDB', { skip: testDb.skip }, () => {
  before(async () => {
    await up();
    await Promise.all(USERS.map((user) => insertUser(user)));
    await Promise.all(GROUPS.map((group) => testDb.readRows(INSERT_GROUP_SQL, group)));
  });

  test('pagination, sort and three filters work together: the page, its total, filters[] and sort[]', async () => {
    function listPage(offset) {
      return execute(createQuery(LIST_SQL)
        .filter(userSchema, THREE_FILTERS)
        .sort(userSchema, { sort: 'name' })
        .paginate({ limit: 2, offset }));
    }

    const [first, second] = await Promise.all([listPage(0), listPage(2)]);

    assert.deepEqual(first.fetchAll().map((row) => row.firstName), ['Bohdan', 'Ivan']);
    assert.deepEqual(second.fetchAll().map((row) => row.firstName), ['Oksana']);
    assert.deepEqual(first.getPagination(), {
      total: 3,
      limit: 2,
      offset: 0,
      totalPages: 2,
      currentPage: 1,
      canLoadMore: true,
    });
    assert.deepEqual([second.getPagination().currentPage, second.getPagination().canLoadMore], [2, false]);
    assert.deepEqual(first.getFilters().map((filter) => [filter.name, filter.value]), [
      ['firstName', 'an'],
      ['status', [USER_STATUS.ACTIVE]],
      ['createdAt', [THREE_FILTERS.createdAtFrom, null]],
    ]);
    assert.deepEqual(first.getSort().map((entry) => [entry.value, entry.isChecked]), [['newest', false], ['name', true]]);
    assert.ok(first.fetch().createdAt instanceof Date);
  });

  test('a filter on a statement with WHERE a OR b applies to both branches', async () => {
    const sql = "SELECT first_name FROM users WHERE first_name = 'Andrii' OR status = 'active'";
    const [all, filtered] = await Promise.all([
      readFirstNames(createQuery(sql)),
      readFirstNames(createQuery(sql).filter(userSchema, { status: USER_STATUS.ACTIVE })),
    ]);

    assert.equal(all.length, USERS.length);
    assert.deepEqual(filtered.toSorted(), ['Anna', 'Bohdan', 'Ivan', 'Oksana', 'Olha']);
  });

  test('the total of a page is right on GROUP BY, DISTINCT, UNION and a CTE, also with a filter on the columns of the result', async () => {
    const cases = [
      { sql: 'SELECT status, COUNT(*) AS user_count FROM users GROUP BY status', total: 2 },
      {
        sql: 'SELECT status, COUNT(*) AS user_count FROM users GROUP BY status',
        filter: [userSchema, { status: USER_STATUS.ACTIVE }],
        total: 1,
      },
      { sql: 'SELECT DISTINCT status FROM users', total: 2 },
      { sql: 'SELECT DISTINCT status FROM users', filter: [userSchema, { status: USER_STATUS.BLOCKED }], total: 1 },
      { sql: 'SELECT first_name AS name FROM users UNION ALL SELECT name FROM groups', total: USERS.length + GROUPS.length },
      { sql: 'SELECT first_name AS name FROM users UNION ALL SELECT name FROM groups', filter: [groupSchema, { name: 'an' }], total: 6 },
      { sql: "WITH active AS (SELECT id, first_name FROM users WHERE status = 'active') SELECT id, first_name FROM active", total: 5 },
      {
        sql: "WITH active AS (SELECT id, first_name FROM users WHERE status = 'active') SELECT id, first_name FROM active",
        filter: [userSchema, { firstName: 'an' }],
        total: 4,
      },
    ];

    await Promise.all(cases.map(async ({ sql, filter, total }) => {
      const page = createQuery(sql);
      const all = createQuery(sql);

      if (filter) {
        page.filter(...filter);
        all.filter(...filter);
      }

      await Promise.all([execute(page.paginate({ limit: 1 })), execute(all)]);

      assert.equal(page.getPagination().total, total, sql);
      assert.equal(all.fetchAll().length, total, sql);
      assert.equal(page.fetchAll().length, 1, sql);
    }));
  });

  test('filter() puts a grouping into a derived table also without a value in effect: the rows, their order and the total are those of a value that keeps every row', async () => {
    const byCount = {
      sort: [{
        value: 'count',
        label: 'Count',
        orderBy: 'user_count DESC, status ASC',
        isDefault: true,
      }],
    };
    const queries = [{}, { status: `${USER_STATUS.ACTIVE},${USER_STATUS.BLOCKED}` }].flatMap((payload) => [
      createQuery(GROUPED_SQL).filter(userSchema, payload).paginate({}),
      createQuery(GROUPED_SQL).filter(userSchema, payload).sort(byCount, {}).paginate({}),
    ]);
    const pages = await Promise.all(queries.map((query) => execute(query)));

    pages.forEach((page) => {
      assert.deepEqual(page.fetchAll(), [{ status: USER_STATUS.ACTIVE, userCount: 5 }, { status: USER_STATUS.BLOCKED, userCount: 1 }]);
      assert.equal(page.getPagination().total, 2);
    });
  });

  test('a string literal that ends with a backslash does not break the filter, nor does a filter value that ends with one', async () => {
    const sql = `SELECT first_name FROM users WHERE last_name <> ${BACKSLASH_LITERAL}`;
    const [all, filtered, byLastName] = await Promise.all([
      readFirstNames(createQuery(sql)),
      readFirstNames(createQuery(sql).filter(userSchema, { status: USER_STATUS.ACTIVE }).sort(userSchema, { sort: 'name' }).paginate({})),
      readFirstNames(createQuery('SELECT first_name FROM users').filter(LAST_NAME_SCHEMA, { lastName: `k${BACKSLASH}` })),
    ]);

    assert.equal(all.length, USERS.length - 1);
    assert.equal(all.includes('Oksana'), false);
    assert.deepEqual(filtered, ['Anna', 'Bohdan', 'Ivan', 'Olha']);
    assert.deepEqual(byLastName, ['Oksana']);
  });

  test('paginate() and filter() on a query with FOR UPDATE or LOCK IN SHARE MODE are an error before anything runs; sort() is not', async () => {
    const locking = ['SELECT id FROM users FOR UPDATE', 'SELECT id FROM users LOCK IN SHARE MODE'];

    locking.forEach((sql) => {
      assert.throws(() => createQuery(sql).paginate({}), /\.paginate\(\) cannot take a locking read/, sql);
      assert.throws(() => createQuery(sql).filter(userSchema, { status: USER_STATUS.ACTIVE }), /\.filter\(\) cannot take a locking read/, sql);
    });

    const rows = await run(() => withTransaction(async () => {
      const query = createQuery('SELECT first_name FROM users WHERE status = :status FOR UPDATE', { status: USER_STATUS.BLOCKED })
        .sort(userSchema, { sort: 'name' });

      await query.execute();

      return query.fetchAll();
    }));

    assert.deepEqual(rows, [{ firstName: 'Andrii' }]);
  });

  test('inside withTransaction a page whose statement fails waits for its count: the caller catches the error and the transaction commits', async (t) => {
    const group = { slug: 'kept-after-failed-page', name: 'Kept' };
    const byMembers = { sort: [{ value: 'members', label: 'Members', orderBy: 'member_count DESC' }] };

    t.after(() => testDb.readRows('DELETE FROM groups WHERE slug = :slug', group));

    const code = await run(() => withTransaction(async () => {
      await createQuery(INSERT_GROUP_SQL, group).execute();

      const error = await rejectionOf(createQuery('SELECT slug FROM groups').sort(byMembers, { sort: 'members' }).paginate({}).execute());

      return error.code;
    }));

    assert.equal(code, BAD_FIELD_CODE);
    assert.deepEqual(await testDb.readRows('SELECT name FROM groups WHERE slug = :slug', group), [{ name: group.name }]);
  });

  test('a signal that aborts cuts the statement of a page and its count, each with its connection, while both wait for a table another session holds', { timeout: HANG_TIMEOUT_MS }, async (t) => {
    const keeper = await testDb.openKeeper(t);
    const pool = testDb.open({}, t);

    await keeper.lockTables(['users'], 'WRITE');

    const signal = AbortSignal.timeout(convertStringToMs(ABORT_AFTER));
    const { result: error, durationMs } = await timeIt(() => rejectionOf(pool.run(() => createQuery(LIST_SQL, {}, { signal }).paginate({}).execute())));
    const { activeCount } = pool.db.getStats();

    await keeper.release();

    assert.ok(error instanceof DbError);
    assert.deepEqual({ message: error.message, isFatal: error.isFatal }, { message: 'The connection was closed with a statement in flight', isFatal: true });
    assert.ok(durationMs < PROMPT_MS, `${Math.round(durationMs)} ms`);
    assert.equal(activeCount, 0);
    assert.equal((await pool.run(() => createQuery(LIST_SQL).paginate({}).execute())).getPagination().total, USERS.length);
  });

  test('a total in the payload of the client is ignored: the server counts the rows', async () => {
    const query = await execute(createQuery(LIST_SQL).paginate({ limit: 2, offset: 0, total: 999 }));

    assert.equal(query.getPagination().total, USERS.length);
    assert.equal(query.fetchAll().length, 2);
  });

  test('request.query goes straight in: the filters, the sort and the page of a route act, an empty value is no filter, and a total is dropped', async (t) => {
    const fastify = await testDb.buildApp();

    t.after(() => fastify.close());
    fastify.get('/api/v1/query-probe/users', { schema: LIST_SCHEMA, security: PUBLIC }, async (request, reply) => {
      const query = createQuery(LIST_SQL).filter(userSchema, request.query).sort(userSchema, request.query).paginate(request.query);

      await query.execute();

      return reply.list(query.getAll());
    });

    const response = await fastify.inject({
      url: '/api/v1/query-probe/users',
      query: {
        ...THREE_FILTERS,
        sort: 'name',
        limit: '2',
        total: '999',
      },
    });
    const empty = await fastify.inject({ url: '/api/v1/query-probe/users', query: { firstName: '', status: '', createdAtTo: '' } });
    const body = response.json();

    assert.equal(response.statusCode, HTTP_STATUS.OK, response.body);
    assert.deepEqual(body.data.map((row) => [row.firstName, row.status]), [['Bohdan', USER_STATUS.ACTIVE], ['Ivan', USER_STATUS.ACTIVE]]);
    assert.equal(body.data[0].createdAt, '2026-11-20T10:00:00.000Z');
    assert.deepEqual(body.pagination, {
      total: 3,
      limit: 2,
      offset: 0,
      totalPages: 2,
      currentPage: 1,
      canLoadMore: true,
    });
    assert.deepEqual(body.filters.map((filter) => [filter.name, filter.value]), [
      ['firstName', 'an'],
      ['status', [USER_STATUS.ACTIVE]],
      ['createdAt', [THREE_FILTERS.createdAtFrom, null]],
    ]);
    assert.equal(body.filters[2].operator, 'range');
    assert.deepEqual(body.meta, { requestId: readRequestId(response) });

    assert.equal(empty.statusCode, HTTP_STATUS.OK, empty.body);
    assert.equal(empty.json().data.length, USERS.length);
    assert.ok(empty.json().filters.every((filter) => filter.value === null));
    assert.equal(empty.json().sort.find((entry) => entry.isChecked).value, 'newest');
  });

  test('the value of a disabled filter or option never reaches SQL, and filters[] returns it with isDisabled: true', async (t) => {
    const sink = createLogSink();
    const pool = testDb.open({ logger: { level: 'debug', stream: sink.stream } }, t);
    const statuses = [{ value: USER_STATUS.ACTIVE, label: 'Active' }, { value: USER_STATUS.BLOCKED, label: 'Blocked', isDisabled: true }];
    const disabledInSchema = {
      ...userSchema,
      filters: { ...userSchema.filters, status: { ...userSchema.filters.status, isDisabled: true } },
    };
    const [runtime, schema] = await Promise.all([
      execute(createQuery(LIST_SQL).filter(userSchema, { firstName: 'Andrii', status: USER_STATUS.BLOCKED }, { options: { status: statuses }, disabled: ['firstName'] }), pool),
      execute(createQuery(LIST_SQL).filter(disabledInSchema, { status: USER_STATUS.ACTIVE }), pool),
    ]);
    const [firstName, status] = runtime.getFilters();

    assert.deepEqual(findLogLines(sink, QUERY_VALUES_MESSAGE).map((line) => line.sql), [LIST_SQL, LIST_SQL]);
    assert.deepEqual([runtime.fetchAll().length, schema.fetchAll().length], [USERS.length, USERS.length]);
    assert.deepEqual(firstName, {
      type: FILTER_TYPE.TEXT,
      name: 'firstName',
      label: 'First name',
      isDisabled: true,
      value: null,
    });
    assert.deepEqual([status.isDisabled, status.value], [false, null]);
    assert.deepEqual(status.options[1], {
      label: 'Blocked',
      value: USER_STATUS.BLOCKED,
      isChecked: false,
      isDisabled: true,
    });
    assert.deepEqual(schema.getFilters()[1].isDisabled, true);
    assert.deepEqual(schema.getFilters()[1].value, null);
  });

  test('fetch() and fetchAll() give the right thing in any order, and changing what they give changes nothing kept', async () => {
    const sql = 'SELECT first_name, created_at FROM users ORDER BY first_name';
    const [allFirst, oneFirst] = await Promise.all([execute(createQuery(sql)), execute(createQuery(sql))]);
    const all = allFirst.fetchAll();
    const one = oneFirst.fetch();

    assert.deepEqual(allFirst.fetch(), all[0]);
    assert.deepEqual(oneFirst.fetchAll()[0], one);
    assert.deepEqual(all.map((row) => row.firstName), USERS.map((user) => user.firstName).toSorted());

    all[0].firstName = 'changed';
    all.reverse();
    one.createdAt = null;

    assert.equal(allFirst.fetch().firstName, 'Andrii');
    assert.equal(allFirst.fetchAll()[0].firstName, 'Andrii');
    assert.ok(oneFirst.fetch().createdAt instanceof Date);
    assert.deepEqual(oneFirst.fetchColumn(1), oneFirst.fetch().createdAt);
  });
});

// A table of the test alone: its rows tie on a moment or on text of a collation that takes a2 and A2 for one value.
const PROBE_TABLE_SQL = `
  CREATE TABLE cursor_probe (
    id UUID NOT NULL,
    batch VARCHAR(16) NOT NULL,
    name VARCHAR(32) COLLATE utf8mb4_uca1400_ai_ci NOT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
`;
const INSERT_PROBE_SQL = 'INSERT INTO cursor_probe (id, batch, name, created_at) VALUES (:id, :batch, :name, :createdAt)';
const PROBE_SQL = 'SELECT id, name, created_at FROM cursor_probe WHERE batch = :batch';

const PROBE_SCHEMA = freezeDeep({
  properties: {
    id: uuid('Id'),
    name: { type: 'string', maxLength: 32 },
    createdAt: dateTimeUtc('Created'),
  },
  sort: [
    {
      value: 'newest',
      label: 'Newest first',
      orderBy: 'created_at DESC, id DESC',
      isDefault: true,
    },
    { value: 'name', label: 'Name', orderBy: 'name ASC, id ASC' },
    { value: 'mixed', label: 'Name, newest first', orderBy: 'name ASC, created_at DESC, id ASC' },
  ],
});
const NEWEST_ORDER = readCursorOrders(PROBE_SCHEMA.sort, PROBE_SCHEMA.properties, 'probe').get('newest');

const TIE_MOMENT = '2026-12-01T10:00:00.000Z';

function insertProbes(batch, rows) {
  return mapSeries(rows, ({ name = 'probe', createdAt }) => testDb.readRows(INSERT_PROBE_SQL, {
    id: uuidv7(),
    batch,
    name,
    createdAt: toDate(createdAt),
  }));
}

function readProbePage(batch, { sort, limit, cursor = null }) {
  return execute(createQuery(PROBE_SQL, { batch }).sort(PROBE_SCHEMA, { sort }).paginate({ limit, cursor }, { isCursor: true }));
}

// A cursor that does not move on would walk for ever: past this many pages the walk fails instead.
const WALK_MAX_PAGES = 20;

async function walkProbes(batch, page, cursor = null, pages = []) {
  assert.ok(pages.length < WALK_MAX_PAGES, `the walk of ${batch} has not ended after ${WALK_MAX_PAGES} pages`);

  const read = await readProbePage(batch, { ...page, cursor });
  const walked = [...pages, read];
  const { nextCursor } = read.getPagination();

  return nextCursor === null
    ? walked
    : walkProbes(batch, page, nextCursor, walked);
}

function readIds(pages) {
  return pages.flatMap((page) => page.fetchAll().map((row) => row.id));
}

async function readOrderedIds(batch, orderBy) {
  return (await testDb.readRows(`${PROBE_SQL} ORDER BY ${orderBy}`, { batch })).map((row) => row.id);
}

describe('createQuery: a page read by a cursor on MariaDB', { skip: testDb.skip }, () => {
  before(() => testDb.readRows(PROBE_TABLE_SQL));

  test('walks rows made in one millisecond by their id: each row once, in the order of a read of them all, with the total on every page', async () => {
    await insertProbes('tied', [
      { createdAt: '2026-12-01T09:59:59.999Z' },
      ...Array.from({ length: 5 }, () => ({ createdAt: TIE_MOMENT })),
      { createdAt: '2026-12-01T10:00:00.001Z' },
    ]);

    const pages = await walkProbes('tied', { sort: 'newest', limit: 2 });

    assert.deepEqual(readIds(pages), await readOrderedIds('tied', 'created_at DESC, id DESC'));
    assert.deepEqual(pages.map((page) => page.fetchAll().length), [2, 2, 2, 1]);
    assert.deepEqual(pages.map((page) => [page.getPagination().total, page.getPagination().canLoadMore]), [[7, true], [7, true], [7, true], [7, false]]);
  });

  test('walks text that its collation takes for one value, a2, A2 and á2, as the server orders it, at any limit', async () => {
    await insertProbes('ci', ['a2', 'B1', 'A2', 'a1', 'á2', 'b1', 'A1', 'a2'].map((name, index) => ({ name, createdAt: `2026-12-01T10:00:0${index}.000Z` })));

    const ordered = await readOrderedIds('ci', 'name ASC, id ASC');
    const walks = await Promise.all([1, 2, 3].map((limit) => walkProbes('ci', { sort: 'name', limit })));

    walks.forEach((pages, index) => assert.deepEqual(readIds(pages), ordered, `limit ${index + 1}`));
    assert.equal(new Set(ordered).size, 8);
  });

  test('walks an order of mixed directions, its rows tied on the text and on the moment, as the server orders it, at any limit', async () => {
    await insertProbes('mixed', [
      ['a', TIE_MOMENT],
      ['A', TIE_MOMENT],
      ['á', '2026-12-01T09:00:00.000Z'],
      ['b', TIE_MOMENT],
      ['a', '2026-12-01T11:00:00.000Z'],
      ['B', '2026-12-01T09:00:00.000Z'],
      ['b', TIE_MOMENT],
    ].map(([name, createdAt]) => ({ name, createdAt })));

    const ordered = await readOrderedIds('mixed', 'name ASC, created_at DESC, id ASC');
    const walks = await Promise.all([1, 2, 3].map((limit) => walkProbes('mixed', { sort: 'mixed', limit })));

    walks.forEach((pages, index) => assert.deepEqual(readIds(pages), ordered, `limit ${index + 1}`));
    assert.equal(new Set(ordered).size, 7);
  });

  test('a row made between two pages does not come on a later one, and an older one does: the cursor marks a place, not a count', async () => {
    await insertProbes('moving', [1, 2, 3, 4].map((second) => ({ name: `row ${second}`, createdAt: `2026-12-01T10:00:0${second}.000Z` })));

    const first = await readProbePage('moving', { sort: 'newest', limit: 2 });

    await insertProbes('moving', [{ name: 'newer', createdAt: '2026-12-01T10:00:09.000Z' }, { name: 'older', createdAt: '2026-12-01T10:00:00.000Z' }]);

    const rest = await walkProbes('moving', { sort: 'newest', limit: 2 }, first.getPagination().nextCursor);
    const names = [first, ...rest].map((page) => page.fetchAll().map((row) => row.name));

    assert.deepEqual(names, [['row 4', 'row 3'], ['row 2', 'row 1'], ['older']]);
    assert.deepEqual([first.getPagination().total, rest[0].getPagination().total], [4, 6]);
  });

  test('a cursor with text where an id is due fails no statement: the server takes it for no id, and no row past it ties on the moment', async () => {
    await insertProbes('forged', [{ createdAt: TIE_MOMENT }, { createdAt: TIE_MOMENT }, { createdAt: '2026-12-01T09:00:00.000Z' }]);
    await insertProbes('other', [{ createdAt: '2026-12-01T08:00:00.000Z' }]);

    const forged = encodeBase64Url(serializeValue([NEWEST_ORDER.tag, toDate(TIE_MOMENT), 'not-an-id']));
    const page = await readProbePage('forged', { sort: 'newest', limit: 5, cursor: forged });
    const [older] = await readOrderedIds('forged', 'created_at ASC');

    assert.deepEqual(page.fetchAll().map((row) => row.id), [older], inspect(page.fetchAll()));
    assert.deepEqual(page.getPagination(), {
      total: 3,
      limit: 5,
      nextCursor: null,
      canLoadMore: false,
    });
  });
});
