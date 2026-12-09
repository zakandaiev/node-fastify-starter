import { PAGINATION } from '#config/pagination.js';
import { COLLATION } from '#enums/collation.js';
import { TABLE } from '#enums/table.js';
import { USER_STATUS } from '#enums/user-status.js';
import {
  create{{Singular}},
  list{{Plural}},
  read{{Singular}},
  remove{{Singular}},
  update{{Singular}},
} from '#modules/{{module}}/{{module}}.service.js';
import { rejectionOf } from '#root/tests/helper/async.js';
import { createDownDb, createTestDb, REFUSED_CONNECTION_CODE } from '#root/tests/helper/db.js';
import { assertDescribesTable } from '#root/tests/helper/entity.js';
import { assertAppError, assertTypeError, REFUSAL } from '#root/tests/helper/error.js';
import { bindMigrator, readTableStructure, readTextCollations } from '#root/tests/helper/migration.js';
import { createUser } from '#root/tests/helper/session.js';
import { properties as {{singular}}Properties } from '#schemas/entity/{{entity}}.js';
import { mapSeries } from '#utils/async.js';
import { toDate } from '#utils/date.js';
import { uuidv7, uuidVersion } from '#utils/id.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { inspect } from 'node:util';

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const {{SINGULAR}}_UNTOLD_COLUMNS = Object.freeze(['user_id']);
const {{SINGULAR}}_TEXT_COLLATIONS = Object.freeze({ title: COLLATION.HUMAN });

const SIGNATURE = Object.freeze({
  LIST: 'list{{Plural}}({ userId, payload })',
  READ: 'read{{Singular}}({ userId, id })',
  CREATE: 'create{{Singular}}({ userId, input })',
  UPDATE: 'update{{Singular}}({ userId, id, input })',
  REMOVE: 'remove{{Singular}}({ userId, id })',
});

const A_USER = 'a user';
const THE_ROW = 'the {{noun}}';

const UUID_V7 = 7;
const TITLE = 'First title';
const NEW_TITLE = 'Second title';

// A moment for each row, written by hand: DEFAULT CURRENT_TIMESTAMP(3) reads the clock of the database, which steps
// back, so a row made later could come out older.
const MOMENTS = Object.freeze(['2026-11-20T08:00:00.000Z', '2026-11-21T08:00:00.000Z', '2026-11-22T08:00:00.000Z']);

const INSERT_SQL = 'INSERT INTO {{table}} (id, user_id, title, created_at, updated_at) VALUES (:id, :userId, :title, :at, :at)';
const USER_ROWS_SQL = 'SELECT * FROM {{table}} WHERE user_id = :userId ORDER BY id';

async function insertRow(userId, { title = TITLE, at = MOMENTS[0] } = {}) {
  const id = uuidv7();
  const moment = toDate(at);

  await testDb.readRows(INSERT_SQL, {
    id,
    userId,
    title,
    at: moment,
  });

  return {
    id,
    title,
    createdAt: moment,
    updatedAt: moment,
  };
}

function readUserRows(userId) {
  return testDb.readRows(USER_ROWS_SQL, { userId });
}

function idRefusal(signature, what) {
  return `${signature} requires the UUID of ${what}`;
}

function listWrongCalls({ userId, id }) {
  const wrongIds = [undefined, null, '', 'user-1', 42, id.toUpperCase(), { id }, [id]];
  const input = { title: TITLE };

  return [
    [() => list{{Plural}}(), idRefusal(SIGNATURE.LIST, A_USER)],
    [() => read{{Singular}}(), idRefusal(SIGNATURE.READ, A_USER)],
    [() => create{{Singular}}(), idRefusal(SIGNATURE.CREATE, A_USER)],
    [() => update{{Singular}}(), idRefusal(SIGNATURE.UPDATE, A_USER)],
    [() => remove{{Singular}}(), idRefusal(SIGNATURE.REMOVE, A_USER)],
    ...wrongIds.flatMap((wrong) => [
      [() => list{{Plural}}({ userId: wrong, payload: {} }), idRefusal(SIGNATURE.LIST, A_USER)],
      [() => read{{Singular}}({ userId: wrong, id }), idRefusal(SIGNATURE.READ, A_USER)],
      [() => read{{Singular}}({ userId, id: wrong }), idRefusal(SIGNATURE.READ, THE_ROW)],
      [() => create{{Singular}}({ userId: wrong, input }), idRefusal(SIGNATURE.CREATE, A_USER)],
      [() => update{{Singular}}({ userId: wrong, id, input }), idRefusal(SIGNATURE.UPDATE, A_USER)],
      [() => update{{Singular}}({ userId, id: wrong, input }), idRefusal(SIGNATURE.UPDATE, THE_ROW)],
      [() => remove{{Singular}}({ userId: wrong, id }), idRefusal(SIGNATURE.REMOVE, A_USER)],
      [() => remove{{Singular}}({ userId, id: wrong }), idRefusal(SIGNATURE.REMOVE, THE_ROW)],
    ]),
  ];
}

function listWrites(userId, id) {
  return [
    () => create{{Singular}}({ userId, input: { title: TITLE } }),
    () => update{{Singular}}({ userId, id, input: { title: NEW_TITLE } }),
    () => remove{{Singular}}({ userId, id }),
  ];
}

describe('the table of {{nouns}}', { skip: testDb.skip }, () => {
  let table;

  before(async () => {
    await up();

    table = await readTableStructure(testDb, TABLE.{{TABLE}});
  });

  test('is told by its entity schema: a property for every column, in its order, with its type, its NULL and its length, but for its user, told not at all', () => {
    assertDescribesTable({{singular}}Properties, table, {{SINGULAR}}_UNTOLD_COLUMNS);
  });

  test('gives each text column the collation its migration names: a text for a person or a machine string', () => {
    assert.deepEqual(readTextCollations(table), {{SINGULAR}}_TEXT_COLLATIONS);
  });
});

describe('the service of {{nouns}}', { skip: testDb.skip }, () => {
  before(() => up());

  test('refuses with a TypeError an id of a user or of the {{noun}} that is no UUID in every call, before any statement: with the database down as with it up, where nothing is written', async (t) => {
    const down = await createDownDb(t);
    const userId = await createUser(testDb);
    const { id } = await insertRow(userId);
    const calls = listWrongCalls({ userId, id });
    const rowsBefore = await readUserRows(userId);
    const downErrors = await mapSeries(calls, ([call]) => rejectionOf(down.run(call)));
    const upErrors = await mapSeries(calls, ([call]) => rejectionOf(testDb.run(call)));
    const reached = await rejectionOf(down.run(() => read{{Singular}}({ userId, id })));

    [downErrors, upErrors].forEach((errors) => errors.forEach((error, index) => assertTypeError(error, calls[index][1])));
    assert.equal(reached.code, REFUSED_CONNECTION_CODE, inspect(reached));
    assert.deepEqual(await readUserRows(userId), rowsBefore);
  });

  test('refuses with a TypeError an input that is no object, before any statement: with the database down as with it up, where nothing is written', async (t) => {
    const down = await createDownDb(t);
    const userId = await createUser(testDb);
    const inputs = [undefined, null, TITLE, [TITLE]];
    const errors = await mapSeries([down, testDb], (target) => mapSeries(inputs, (input) => rejectionOf(target.run(() => create{{Singular}}({ userId, input })))));

    errors.flat().forEach((error) => assertTypeError(error, `${SIGNATURE.CREATE} requires the fields of the {{noun}}`));
    assert.deepEqual(await readUserRows(userId), []);
  });

  test('creates one {{noun}} of the user from the fields of its input alone: an id, an owner and moments a caller passes are left alone', async () => {
    const [userId, otherId] = await mapSeries([1, 2], () => createUser(testDb));
    const givenId = uuidv7();
    const created = await testDb.run(() => create{{Singular}}({
      userId,
      input: {
        id: givenId,
        userId: otherId,
        title: TITLE,
        createdAt: MOMENTS[0],
      },
    }));
    const [row] = await readUserRows(userId);

    assert.deepEqual(created, {
      id: row.id,
      title: TITLE,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
    assert.notEqual(created.id, givenId);
    assert.equal(uuidVersion(created.id), UUID_V7);
    assert.notEqual(created.createdAt.toISOString(), MOMENTS[0]);
    assert.deepEqual(await readUserRows(otherId), []);
  });

  test('refuses every write with 401 AUTHENTICATION_ERROR for a user who is there no more and with 403 AUTHORIZATION_ERROR for a blocked one, before it looks for the {{noun}}, and writes nothing', async () => {
    const goneId = uuidv7();
    const blockedId = await createUser(testDb, { status: USER_STATUS.BLOCKED });
    const blocked = await insertRow(blockedId);
    const rowsBefore = await readUserRows(blockedId);
    const goneErrors = await mapSeries(listWrites(goneId, uuidv7()), (write) => rejectionOf(testDb.run(write)));
    const blockedErrors = await mapSeries(listWrites(blockedId, blocked.id), (write) => rejectionOf(testDb.run(write)));

    goneErrors.forEach((error) => assertAppError(error, REFUSAL.UNAUTHENTICATED));
    blockedErrors.forEach((error) => assertAppError(error, REFUSAL.FORBIDDEN));
    assert.deepEqual(await mapSeries([goneId, blockedId], (userId) => readUserRows(userId)), [[], rowsBefore]);
  });

  test('lists the {{nouns}} of the user alone, the newest first, with the page of the list', async () => {
    const [userId, strangerId] = await mapSeries([1, 2], () => createUser(testDb));
    const rows = await mapSeries(MOMENTS, (at) => insertRow(userId, { at }));

    await insertRow(strangerId);

    const { data, pagination } = await testDb.run(() => list{{Plural}}({ userId, payload: {} }));

    assert.deepEqual(data, rows.toReversed());
    assert.deepEqual(pagination, {
      total: MOMENTS.length,
      limit: PAGINATION.defaultLimit,
      offset: 0,
      totalPages: 1,
      currentPage: 1,
      canLoadMore: false,
    });
  });

  test('reads the {{noun}} of the user, changes its title with a later updatedAt, and removes it', async () => {
    const userId = await createUser(testDb);
    const own = await insertRow(userId);
    const read = await testDb.run(() => read{{Singular}}({ userId, id: own.id }));
    const updated = await testDb.run(() => update{{Singular}}({ userId, id: own.id, input: { title: NEW_TITLE } }));
    const isRemoved = await testDb.run(() => remove{{Singular}}({ userId, id: own.id }));

    assert.deepEqual(read, own);
    assert.deepEqual(updated, { ...own, title: NEW_TITLE, updatedAt: updated.updatedAt });
    assert.ok(updated.updatedAt > own.updatedAt, inspect(updated.updatedAt));
    assert.equal(isRemoved, true);
    assert.deepEqual(await readUserRows(userId), []);
  });

  test('refuses with 404 NOT_FOUND_ERROR the {{noun}} of another user and an id of none in every call on one, and writes nothing', async () => {
    const [userId, strangerId] = await mapSeries([1, 2], () => createUser(testDb));
    const foreign = await insertRow(strangerId);
    const rowsBefore = await readUserRows(strangerId);
    const calls = [foreign.id, uuidv7()].flatMap((id) => [
      () => read{{Singular}}({ userId, id }),
      () => update{{Singular}}({ userId, id, input: { title: NEW_TITLE } }),
      () => remove{{Singular}}({ userId, id }),
    ]);
    const errors = await mapSeries(calls, (call) => rejectionOf(testDb.run(call)));

    errors.forEach((error) => assertAppError(error, REFUSAL.NOT_FOUND));
    assert.deepEqual(await readUserRows(strangerId), rowsBefore);
  });

  test('refuses with 409 NO_CHANGES an input that names no field it changes, before any statement, and gives the {{noun}} as it is for the title it has already, writing nothing', async (t) => {
    const down = await createDownDb(t);
    const userId = await createUser(testDb);
    const own = await insertRow(userId);
    const rowsBefore = await readUserRows(userId);
    const inputs = [{}, { id: uuidv7(), userId: uuidv7() }];
    const errors = await mapSeries([down, testDb], (target) => mapSeries(inputs, (input) => rejectionOf(target.run(() => update{{Singular}}({ userId, id: own.id, input })))));
    const same = await testDb.run(() => update{{Singular}}({ userId, id: own.id, input: { title: TITLE } }));

    errors.flat().forEach((error) => assertAppError(error, REFUSAL.NO_CHANGES));
    assert.deepEqual(same, own);
    assert.deepEqual(await readUserRows(userId), rowsBefore);
  });
});
