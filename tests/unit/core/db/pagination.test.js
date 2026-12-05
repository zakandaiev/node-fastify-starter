import { PAGINATION } from '#config/pagination.js';
import { buildCursorPagination, buildPagination, readPage } from '#core/db/pagination.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const LIMIT_REFUSAL = /readPage\(payload\) requires limit to be an integer from 1 to 100: give the route the query fields of #schemas\/common\/pagination\.js/;
const OFFSET_REFUSAL = /readPage\(payload\) requires offset to be an integer from 0 to 10000/;
const TOTAL_REFUSAL = /buildPagination\(\{ limit, offset, total \}\) requires total to be an integer that is not negative/;

const CURSOR_REFUSAL = 'readPage(payload) requires cursor to be a string of 2048 characters at most: give the route the query fields of #schemas/common/cursor-pagination.js, which keep a client inside these bounds';
const CURSOR_LIMIT_REFUSAL = 'readPage(payload) requires limit to be an integer from 1 to 100: give the route the query fields of #schemas/common/cursor-pagination.js, which keep a client inside these bounds';
const CURSOR_SIGNATURE = 'buildCursorPagination({ limit, total, nextCursor })';

const CURSOR = 'WyJhYmNkZWZnaCJd';
const MANY_ROWS = 1_000_000;

describe('readPage', () => {
  test('reads the bounds this test is written for', () => {
    assert.deepEqual(PAGINATION, {
      defaultLimit: 20,
      maxLimit: 100,
      maxOffset: 10_000,
      maxCursorLength: 2048,
    });
  });

  test('gives the default limit and the first row without a limit and an offset', () => {
    assert.deepEqual(readPage(), { limit: 20, offset: 0 });
    assert.deepEqual(readPage({}), { limit: 20, offset: 0 });
    assert.deepEqual(readPage({ limit: 5 }), { limit: 5, offset: 0 });
    assert.deepEqual(readPage({ offset: 40 }), { limit: 20, offset: 40 });
  });

  test('takes every limit from 1 to maxLimit and every offset from 0 to maxOffset', () => {
    assert.deepEqual(readPage({ limit: 1, offset: 0 }), { limit: 1, offset: 0 });
    assert.deepEqual(readPage({ limit: 100, offset: 10_000 }), { limit: 100, offset: 10_000 });
  });

  test('reads limit and offset only: a total a client sends is ignored', () => {
    const payload = {
      limit: 10,
      offset: 20,
      total: 5,
      sort: 'newest',
    };

    assert.deepEqual(readPage(payload), { limit: 10, offset: 20 });
  });

  test('takes request.query as it is, an object without a prototype', () => {
    assert.deepEqual(readPage(Object.assign(Object.create(null), { limit: 3, offset: 6 })), { limit: 3, offset: 6 });
  });

  test('refuses a limit or an offset outside the bounds or not an integer: the query schema of the list keeps a client inside them', () => {
    [0, 101, 1.5, -1, '20', null, Number.NaN, Infinity, 2 ** 53].forEach((limit) => {
      assert.throws(() => readPage({ limit }), LIMIT_REFUSAL, String(limit));
    });
    [-1, 10_001, 0.5, '0', null, Number.NaN].forEach((offset) => {
      assert.throws(() => readPage({ offset }), OFFSET_REFUSAL, String(offset));
    });
  });

  test('requires a plain object', () => {
    [null, 'limit=1', [], new Map()].forEach((payload) => {
      assert.throws(() => readPage(payload), /readPage\(payload\) requires a plain object, such as request\.query/);
    });
  });

  test('with isCursor reads a limit and a cursor and no offset: no cursor, an empty one or null is the first page', () => {
    const isCursor = true;

    assert.deepEqual(readPage({}, { isCursor }), { limit: 20, cursor: null });
    assert.deepEqual(readPage({ limit: 5, offset: 40, total: 3 }, { isCursor }), { limit: 5, cursor: null });
    assert.deepEqual(readPage({ cursor: '' }, { isCursor }), { limit: 20, cursor: null });
    assert.deepEqual(readPage({ cursor: null }, { isCursor }), { limit: 20, cursor: null });
    assert.deepEqual(readPage({ limit: 100, cursor: CURSOR }, { isCursor }), { limit: 100, cursor: CURSOR });
    assert.deepEqual(readPage({ cursor: 'a'.repeat(2048) }, { isCursor }), { limit: 20, cursor: 'a'.repeat(2048) });
    assert.deepEqual(readPage({ cursor: CURSOR, offset: 20 }, { isCursor: false }), { limit: 20, offset: 20 });
  });

  test('with isCursor refuses a cursor that is no string or is longer than the query field takes, and a limit out of its bounds', () => {
    ['a'.repeat(2049), 7, ['a'], { cursor: 'a' }, false].forEach((cursor) => {
      assert.throws(() => readPage({ cursor }, { isCursor: true }), { name: 'TypeError', message: CURSOR_REFUSAL }, String(cursor));
    });
    assert.throws(() => readPage({ limit: 101, cursor: CURSOR }, { isCursor: true }), { name: 'TypeError', message: CURSOR_LIMIT_REFUSAL });
  });

  test('requires isCursor to be a boolean', () => {
    ['true', 1, null].forEach((isCursor) => {
      assert.throws(() => readPage({}, { isCursor }), { name: 'TypeError', message: 'readPage(payload, { isCursor }) requires isCursor to be a boolean' }, String(isCursor));
    });
  });
});

describe('buildPagination', () => {
  test('tells the page and whether another one follows', () => {
    assert.deepEqual(buildPagination({ limit: 20, offset: 0, total: 45 }), {
      total: 45,
      limit: 20,
      offset: 0,
      totalPages: 3,
      currentPage: 1,
      canLoadMore: true,
    });
    assert.deepEqual(buildPagination({ limit: 20, offset: 40, total: 45 }), {
      total: 45,
      limit: 20,
      offset: 40,
      totalPages: 3,
      currentPage: 3,
      canLoadMore: false,
    });
  });

  test('loads no more when the next page would start at the total, and counts no page for no rows', () => {
    assert.equal(buildPagination({ limit: 20, offset: 20, total: 40 }).canLoadMore, false);
    assert.deepEqual(buildPagination({ limit: 20, offset: 0, total: 0 }), {
      total: 0,
      limit: 20,
      offset: 0,
      totalPages: 0,
      currentPage: 1,
      canLoadMore: false,
    });
  });

  test('puts an offset between pages on the page it falls in', () => {
    const pagination = buildPagination({ limit: 20, offset: 30, total: 100 });

    assert.equal(pagination.currentPage, 2);
    assert.equal(pagination.canLoadMore, true);
  });

  test('counts only the pages a client can still ask for: the last has an offset readPage takes, the one after it has none', () => {
    [1, 7, 20, 30, 100].forEach((limit) => {
      const { totalPages } = buildPagination({ limit, offset: 0, total: MANY_ROWS });
      const lastOffset = (totalPages - 1) * limit;
      const last = buildPagination({ limit, offset: lastOffset, total: MANY_ROWS });
      const beforeLast = buildPagination({ limit, offset: lastOffset - limit, total: MANY_ROWS });

      assert.ok(totalPages < MANY_ROWS / limit, String(limit));
      assert.deepEqual(readPage({ limit, offset: lastOffset }), { limit, offset: lastOffset });
      assert.throws(() => readPage({ limit, offset: lastOffset + limit }), OFFSET_REFUSAL);
      assert.deepEqual([last.currentPage, last.canLoadMore], [totalPages, false], String(limit));
      assert.equal(beforeLast.canLoadMore, true, String(limit));
    });
  });

  test('counts every page while they all fit under maxOffset', () => {
    assert.equal(buildPagination({ limit: 100, offset: 0, total: 10_100 }).totalPages, 101);
    assert.equal(buildPagination({ limit: 100, offset: 0, total: 10_101 }).totalPages, 101);
    assert.equal(buildPagination({ limit: 100, offset: 0, total: 9_950 }).totalPages, 100);
  });

  test('refuses a total that is not an integer of zero or more', () => {
    [-1, 1.5, '10', null, undefined, Number.NaN, 10n].forEach((total) => {
      assert.throws(() => buildPagination({ limit: 20, offset: 0, total }), TOTAL_REFUSAL, String(total));
    });
  });

  test('refuses a limit and an offset that readPage would not give', () => {
    assert.throws(() => buildPagination({ limit: 0, offset: 0, total: 1 }), /buildPagination\(\{ limit, offset, total \}\) requires limit to be an integer from 1 to 100/);
    assert.throws(() => buildPagination({ limit: 20, offset: 10_001, total: 1 }), /requires offset to be an integer from 0 to 10000/);
    assert.throws(() => buildPagination({ total: 1 }), TypeError);
    assert.throws(() => buildPagination(), TypeError);
  });
});

describe('buildCursorPagination', () => {
  test('tells the total, the limit and where the next page starts, and loads more only with a cursor', () => {
    assert.deepEqual(buildCursorPagination({ limit: 20, total: 45, nextCursor: CURSOR }), {
      total: 45,
      limit: 20,
      nextCursor: CURSOR,
      canLoadMore: true,
    });
    assert.deepEqual(buildCursorPagination({ limit: 20, total: 45, nextCursor: null }), {
      total: 45,
      limit: 20,
      nextCursor: null,
      canLoadMore: false,
    });
  });

  test('refuses a limit readPage would not give, a total that is not an integer of zero or more and a cursor that is neither text nor null', () => {
    assert.throws(() => buildCursorPagination({ limit: 101, total: 1, nextCursor: null }), {
      name: 'TypeError',
      message: `${CURSOR_SIGNATURE} requires limit to be an integer from 1 to 100: give the route the query fields of #schemas/common/cursor-pagination.js, which keep a client inside these bounds`,
    });
    [-1, 1.5, null, undefined].forEach((total) => {
      assert.throws(() => buildCursorPagination({ limit: 20, total, nextCursor: null }), { name: 'TypeError', message: `${CURSOR_SIGNATURE} requires total to be an integer that is not negative` }, String(total));
    });
    ['', 7, undefined, ['a']].forEach((nextCursor) => {
      assert.throws(() => buildCursorPagination({ limit: 20, total: 1, nextCursor }), { name: 'TypeError', message: `${CURSOR_SIGNATURE} requires nextCursor to be a cursor or null` }, String(nextCursor));
    });
    assert.throws(() => buildCursorPagination(), TypeError);
  });
});
