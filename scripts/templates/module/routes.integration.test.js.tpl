import { PAGINATION } from '#config/pagination.js';
import { invalidateCacheTables } from '#core/cache/index.js';
import { TABLE } from '#enums/table.js';
import { successBody } from '#root/tests/helper/app.js';
import { createTestDb, waitForBlockedSessions } from '#root/tests/helper/db.js';
import { bindMigrator } from '#root/tests/helper/migration.js';
import { createTestRedis } from '#root/tests/helper/redis.js';
import {
  assertChallenged,
  assertNoChanges,
  assertNoContent,
  assertNotFound,
  assertOk,
  LONG_AGO,
  openRouteApp,
  readFailures,
  send,
} from '#root/tests/helper/route.js';
import {
  readAppRows,
  runInApp,
  signIn,
  toBearer,
} from '#root/tests/helper/session.js';
import * as {{singular}}Schema from '#schemas/entity/{{entity}}.js';
import { mapSeries } from '#utils/async.js';
import { toDate } from '#utils/date.js';
import { uuidv7, uuidVersion } from '#utils/id.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const testRedis = await createTestRedis();
const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

const LIST_URL = '{{url}}';
const UUID_V7 = 7;

const TITLE = 'First title';
const NEW_TITLE = 'Second title';
const HIDDEN_TITLE = 'Changed behind the back';
const LONG_TITLE = 'x'.repeat({{singular}}Schema.properties.title.maxLength + 1);

// A moment for each row, written by hand: DEFAULT CURRENT_TIMESTAMP(3) reads the clock of the database, which steps
// back, so a row made later could come out older.
const MOMENTS = Object.freeze(['2026-11-20T08:00:00.000Z', '2026-11-21T08:00:00.000Z', '2026-11-22T08:00:00.000Z']);

const INVALID_BODIES = Object.freeze([
  [{}, [['title', 'required']]],
  [{ title: '' }, [['title', 'minLength']]],
  [{ title: LONG_TITLE }, [['title', 'maxLength']]],
]);

const INSERT_SQL = 'INSERT INTO {{table}} (id, user_id, title, created_at, updated_at) VALUES (:id, :userId, :title, :at, :at)';
const USER_ROWS_SQL = 'SELECT * FROM {{table}} WHERE user_id = :userId ORDER BY id';
const RETITLE_SQL = 'UPDATE {{table}} SET title = :title WHERE id = :id';
const KEEPER_RETITLE_SQL = 'UPDATE {{table}} SET title = ? WHERE id = ?';

// The text of the locking read of a change, as the server lists the statement that waits in it.
const LOCK_MARK = 'FROM {{table}} WHERE user_id';

function listRequest(query = '') {
  return { method: 'GET', url: `${LIST_URL}${query}` };
}

function getRequest(id) {
  return { method: 'GET', url: `${LIST_URL}/${id}` };
}

function postRequest(payload) {
  return { method: 'POST', url: LIST_URL, payload };
}

function patchRequest(id, payload) {
  return { method: 'PATCH', url: `${LIST_URL}/${id}`, payload };
}

function deleteRequest(id) {
  return { method: 'DELETE', url: `${LIST_URL}/${id}` };
}

// Past the API no version of the cache moves: a read cached before the row would still be served, so a test writes its
// rows before its first read.
async function insertRow(fastify, userId, { title = TITLE, at = LONG_AGO } = {}) {
  const id = uuidv7();

  await readAppRows(fastify, INSERT_SQL, {
    id,
    userId,
    title,
    at: toDate(at),
  });

  return {
    id,
    title,
    createdAt: at,
    updatedAt: at,
  };
}

function readUserRows(fastify, userId) {
  return readAppRows(fastify, USER_ROWS_SQL, { userId });
}

function pageOf(total, { limit = PAGINATION.defaultLimit, offset = 0 } = {}) {
  return {
    total,
    limit,
    offset,
    totalPages: Math.ceil(total / limit),
    currentPage: Math.floor(offset / limit) + 1,
    canLoadMore: offset + limit < total,
  };
}

describe('the guard of {{url}}', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('answers 401 with the Bearer challenge on every route to a request without a token, with a token that is none and with a refresh token as a Bearer, before it looks for the {{noun}}, and writes nothing', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signIn(fastify);
    const { id } = await insertRow(fastify, owner.userId);
    const rowsBefore = await readUserRows(fastify, owner.userId);
    const requests = [listRequest(), getRequest(id), postRequest({ title: TITLE }), patchRequest(id, { title: NEW_TITLE }), deleteRequest(id)];
    const strangers = [null, { bearer: toBearer('not-a-token') }, { bearer: toBearer(owner.issued.refreshToken) }];
    const pairs = strangers.flatMap((stranger) => requests.map((request) => [stranger, request]));
    const responses = await mapSeries(pairs, ([stranger, request]) => send(fastify, stranger, request));

    responses.forEach((response) => assertChallenged(response));
    assert.deepEqual(await readUserRows(fastify, owner.userId), rowsBefore);
  });
});

describe('GET {{url}}', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('lists the {{nouns}} of the user alone, the newest first and the later id first at one moment, with the page of the list', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [owner, stranger] = await mapSeries([1, 2], () => signIn(fastify));
    const rows = await mapSeries([MOMENTS[0], MOMENTS[1], MOMENTS[1]], (at) => insertRow(fastify, owner.userId, { at }));

    await insertRow(fastify, stranger.userId);

    const response = await send(fastify, owner, listRequest());

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual([response.json().data, response.json().pagination], [rows.toReversed(), pageOf(rows.length)]);
  });

  test('finds the {{nouns}} of the user by a part of the title, orders them by title, and gives a page of them', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [owner, stranger] = await mapSeries([1, 2], () => signIn(fastify));
    const [gamma, alpha, beta] = await mapSeries([['Gamma report', MOMENTS[0]], ['Alpha report', MOMENTS[1]], ['Beta note', MOMENTS[2]]], ([title, at]) => insertRow(fastify, owner.userId, { title, at }));

    await insertRow(fastify, stranger.userId, { title: 'Alpha report' });

    const [found, ordered, paged] = await mapSeries(['?title=REPORT', '?sort=title', '?limit=1&offset=1'], (query) => send(fastify, owner, listRequest(query)));

    assert.deepEqual([found.json().data, found.json().pagination], [[alpha, gamma], pageOf(2)]);
    assert.deepEqual(ordered.json().data, [alpha, beta, gamma]);
    assert.deepEqual([paged.json().data, paged.json().pagination], [[alpha], pageOf(3, { limit: 1, offset: 1 })]);
  });

  test('answers an empty list to a user who has no {{noun}}', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const user = await signIn(fastify);
    const response = await send(fastify, user, listRequest());

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual([response.json().data, response.json().pagination], [[], pageOf(0)]);
  });
});

describe('GET {{url}}/:id', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('gives the {{noun}} of the user, and 404 to the id of one of another user, of none, in capitals and to what is no id', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [owner, stranger] = await mapSeries([1, 2], () => signIn(fastify));
    const own = await insertRow(fastify, owner.userId);
    const foreign = await insertRow(fastify, stranger.userId);
    const refused = await mapSeries([foreign.id, uuidv7(), own.id.toUpperCase(), 'not-a-uuid'], (id) => send(fastify, owner, getRequest(id)));

    assertOk(await send(fastify, owner, getRequest(own.id)), own);
    refused.forEach((response) => assertNotFound(response));
  });
});

describe('POST {{url}}', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('creates one {{noun}} of the user and answers 201 with it, which a read of it gives back', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signIn(fastify);
    const response = await send(fastify, owner, postRequest({ title: TITLE }));
    const [row] = await readUserRows(fastify, owner.userId);

    assert.equal(response.statusCode, 201, response.body);
    assert.deepEqual(response.json(), successBody(response, {
      id: row.id,
      title: TITLE,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));
    assert.equal(uuidVersion(row.id), UUID_V7);
    assertOk(await send(fastify, owner, getRequest(row.id)), response.json().data);
  });

  test('answers 422 to a body against the schema, naming the column and the operator, and writes nothing', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signIn(fastify);
    const responses = await mapSeries(INVALID_BODIES, ([payload]) => send(fastify, owner, postRequest(payload)));

    assert.deepEqual(
      responses.map((response) => [response.statusCode, response.json().code, readFailures(response)]),
      INVALID_BODIES.map(([, failures]) => [422, 'VALIDATION_ERROR', failures]),
    );
    assert.deepEqual(await readUserRows(fastify, owner.userId), []);
  });
});

describe('PATCH {{url}}/:id', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('changes the title of the {{noun}} of the user, answers 200 with it and moves updatedAt, which a read of it gives back', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signIn(fastify);
    const own = await insertRow(fastify, owner.userId);
    const response = await send(fastify, owner, patchRequest(own.id, { title: NEW_TITLE }));
    const { updatedAt } = response.json().data;

    assertOk(response, { ...own, title: NEW_TITLE, updatedAt });
    assert.ok(updatedAt > LONG_AGO, updatedAt);
    assertOk(await send(fastify, owner, getRequest(own.id)), response.json().data);
  });

  test('answers 200 with the {{noun}} as it is to the title it has already, and writes nothing', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signIn(fastify);
    const own = await insertRow(fastify, owner.userId);
    const rowsBefore = await readUserRows(fastify, owner.userId);

    assertOk(await send(fastify, owner, patchRequest(own.id, { title: TITLE })), own);
    assert.deepEqual(await readUserRows(fastify, owner.userId), rowsBefore);
  });

  test('waits for the lock of the row: a title another session writes meanwhile is the one it compares with, so a change back to the old title is made, not lost', async (t) => {
    const keeper = await testDb.openKeeper(t);
    const fastify = await openRouteApp(t, testDb);
    const owner = await signIn(fastify);
    const own = await insertRow(fastify, owner.userId);

    await keeper.holdRow(TABLE.{{TABLE}}, own.id);
    await keeper.query(KEEPER_RETITLE_SQL, [HIDDEN_TITLE, own.id]);

    const running = send(fastify, owner, patchRequest(own.id, { title: TITLE }));

    t.after(() => Promise.allSettled([running]));

    const waiting = await Promise.race([waitForBlockedSessions(testDb, LOCK_MARK, 1), running]);

    assert.ok(Array.isArray(waiting) && waiting.every((id) => Number.isInteger(id)), 'The change did not wait for the row');
    await keeper.query('COMMIT');

    const response = await running;

    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.title, TITLE);
    assert.deepEqual((await readUserRows(fastify, owner.userId)).map((row) => row.title), [TITLE]);
  });

  test('answers 409 NO_CHANGES to an empty body, 404 to the {{noun}} of another user and to an id of none, and 422 to a title that is null, and writes nothing', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [owner, stranger] = await mapSeries([1, 2], () => signIn(fastify));
    const own = await insertRow(fastify, owner.userId);
    const foreign = await insertRow(fastify, stranger.userId);
    const rowsBefore = await mapSeries([owner, stranger], ({ userId }) => readUserRows(fastify, userId));
    const invalid = await send(fastify, owner, patchRequest(own.id, { title: null }));

    assertNoChanges(await send(fastify, owner, patchRequest(own.id, {})));
    assertNotFound(await send(fastify, owner, patchRequest(foreign.id, { title: NEW_TITLE })));
    assertNotFound(await send(fastify, owner, patchRequest(uuidv7(), { title: NEW_TITLE })));
    assert.deepEqual([invalid.statusCode, readFailures(invalid)], [422, [['title', 'type']]]);
    assert.deepEqual(await mapSeries([owner, stranger], ({ userId }) => readUserRows(fastify, userId)), rowsBefore);
  });
});

describe('DELETE {{url}}/:id', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('deletes the {{noun}} of the user and answers 204; the same id once more is 404, and so is a read of it', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const owner = await signIn(fastify);
    const own = await insertRow(fastify, owner.userId);

    assertNoContent(await send(fastify, owner, deleteRequest(own.id)));
    assertNotFound(await send(fastify, owner, deleteRequest(own.id)));
    assertNotFound(await send(fastify, owner, getRequest(own.id)));
    assert.deepEqual(await readUserRows(fastify, owner.userId), []);
  });

  test('answers 404 to the {{noun}} of another user and to an id of none, and deletes nothing', async (t) => {
    const fastify = await openRouteApp(t, testDb);
    const [owner, stranger] = await mapSeries([1, 2], () => signIn(fastify));
    const foreign = await insertRow(fastify, stranger.userId);
    const rowsBefore = await readUserRows(fastify, stranger.userId);

    assertNotFound(await send(fastify, owner, deleteRequest(foreign.id)));
    assertNotFound(await send(fastify, owner, deleteRequest(uuidv7())));
    assert.deepEqual(await readUserRows(fastify, stranger.userId), rowsBefore);
  });
});

describe('the cache of the reads of {{nouns}}', { skip: testRedis.skip || testDb.skip }, () => {
  before(() => up());

  test('with Redis up serves a read again from the cache until a change through the API, which the next read shows: the list and the {{noun}}, then their delete', async (t) => {
    const fastify = await openRouteApp(t, testDb);

    // The first read of a table whose version is not there yet starts it and goes to the database, caching nothing.
    await runInApp(fastify, () => invalidateCacheTables([TABLE.{{TABLE}}]));

    const owner = await signIn(fastify);
    const own = await insertRow(fastify, owner.userId);

    async function readBoth() {
      const [listed, one] = await mapSeries([listRequest(), getRequest(own.id)], (request) => send(fastify, owner, request));

      return [listed.json().data, one.statusCode, one.json().data ?? null];
    }

    assert.deepEqual(await readBoth(), [[own], 200, own]);

    await readAppRows(fastify, RETITLE_SQL, { id: own.id, title: HIDDEN_TITLE });
    assert.deepEqual(await readBoth(), [[own], 200, own]);

    const changed = (await send(fastify, owner, patchRequest(own.id, { title: NEW_TITLE }))).json().data;

    assert.deepEqual(await readBoth(), [[changed], 200, changed]);
    assertNoContent(await send(fastify, owner, deleteRequest(own.id)));
    assert.deepEqual(await readBoth(), [[], 404, null]);
  });
});
