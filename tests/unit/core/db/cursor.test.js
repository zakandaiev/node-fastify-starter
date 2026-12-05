import { PAGINATION } from '#config/pagination.js';
import {
  buildKeysetCondition,
  CURSOR_BINDING_PREFIX,
  decodeCursor,
  encodeCursor,
  readCursorOrders,
} from '#core/db/cursor.js';
import { AppError } from '#core/error/index.js';
import {
  dateTimeUtc,
  enumOf,
  isoDate,
  nullable,
  uuid,
} from '#schemas/common/field.js';
import { encodeBase64Url } from '#utils/encoding.js';
import { freezeDeep } from '#utils/object.js';
import { serializeValue } from '#utils/serialize.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const SIGNATURE = 'cursorProbe()';

const PROPERTIES = freezeDeep({
  id: uuid('Id'),
  createdAt: dateTimeUtc('Created'),
  birthDate: isoDate('Born'),
  name: { type: 'string', maxLength: 100 },
  status: enumOf(['active', 'blocked'], 'Status'),
  note: { type: 'string' },
  nickname: nullable({ type: 'string' }),
  score: { type: 'integer' },
  isActive: { type: 'boolean' },
  tags: { type: 'array', items: { type: 'string' } },
  anything: {},
});

const SORT = freezeDeep([
  {
    value: 'newest',
    label: 'Newest first',
    orderBy: 'created_at DESC, id DESC',
    isDefault: true,
  },
  { value: 'oldest', label: 'Oldest first', orderBy: 'created_at ASC, id ASC' },
  { value: 'name', label: 'Name', orderBy: 'name, birth_date DESC, id' },
  { value: 'spaced', label: 'Newest, spaced', orderBy: ' created_at\n DESC ,id  desc ' },
]);

const ROW = Object.freeze({
  id: '019a1b2c-3d4e-7f50-8a6b-7c8d9e0f1a2b',
  createdAt: new Date('2026-12-05T10:00:00.123Z'),
  birthDate: new Date('1990-01-02T00:00:00.000Z'),
  name: 'Anna',
});

const NEWEST_KEYS = Object.freeze([
  {
    column: 'created_at',
    field: 'createdAt',
    isDescending: true,
    kind: 'moment',
  },
  {
    column: 'id',
    field: 'id',
    isDescending: true,
    kind: 'text',
  },
]);

const TAG_REGEXP = /^[A-Za-z0-9_-]{8}$/;

// Its JSON escape is six characters, the most a character of a text takes in a cursor.
const CONTROL_CHARACTER = String.fromCharCode(1);
const BOUND_REFUSAL = /^cursorProbe\(\): the sort entry "probe" can make a cursor of \d+ characters, over PAGINATION\.maxCursorLength of #config\/pagination\.js: give its text columns a smaller maxLength or shorter enum values$/;
const BACKSTOP_REFUSAL = /^encodeCursor\(order, row\) made a cursor of \d+ characters, over PAGINATION\.maxCursorLength of #config\/pagination\.js: a column of the row holds a text longer than its field allows$/;

function readOrders(sort = SORT, properties = PROPERTIES) {
  return readCursorOrders(sort, properties, SIGNATURE);
}

function readOrder(value) {
  return readOrders().get(value);
}

function toEntry(orderBy, isDefault = true) {
  return {
    value: 'probe',
    orderBy,
    isDefault,
  };
}

function writeCursor(parts) {
  return encodeBase64Url(serializeValue(parts));
}

function isRefusal(text) {
  return (error) => {
    assert.ok(error instanceof AppError, String(error));
    assert.equal(error.code, 'VALIDATION_ERROR');
    assert.deepEqual(error.validation, [{
      column: 'cursor',
      columnValue: text,
      operator: 'format',
      operatorValue: 'cursor',
    }]);

    return true;
  };
}

describe('readCursorOrders', () => {
  test('reads each entry into its columns, each with the field it is read from, its direction and its kind', () => {
    const orders = readOrders();

    assert.deepEqual(Array.from(orders.keys()), ['newest', 'oldest', 'name', 'spaced']);
    assert.deepEqual(orders.get('newest').keys, NEWEST_KEYS);
    assert.deepEqual(orders.get('name').keys.map(({ field, isDescending, kind }) => [field, isDescending, kind]), [
      ['name', false, 'text'],
      ['birthDate', true, 'moment'],
      ['id', false, 'text'],
    ]);
  });

  test('tags an order by its columns and directions: another order has another tag, the same one written otherwise the same', () => {
    const orders = readOrders();
    const tags = Array.from(orders.values(), (order) => order.tag);

    tags.forEach((tag) => assert.match(tag, TAG_REGEXP));
    assert.equal(new Set([orders.get('newest').tag, orders.get('oldest').tag, orders.get('name').tag]).size, 3);
    assert.equal(orders.get('spaced').tag, orders.get('newest').tag);
    assert.deepEqual(orders.get('spaced').keys, NEWEST_KEYS);
  });

  test('requires a list of entries, the properties of a schema and an entry with isDefault', () => {
    [null, {}, 'newest'].forEach((entries) => {
      assert.throws(() => readOrders(entries), { name: 'TypeError', message: `${SIGNATURE} requires the sort entries and the "properties" of a schema: a cursor holds a field of each column it orders by` });
    });
    [undefined, null, []].forEach((properties) => {
      assert.throws(() => readCursorOrders(SORT, properties, SIGNATURE), /requires the sort entries and the "properties" of a schema/);
    });
    [[], [toEntry('id', false)]].forEach((entries) => {
      assert.throws(() => readOrders(entries), { name: 'TypeError', message: `${SIGNATURE} requires a sort entry with isDefault: a page that names no "sort" walks that order` });
    });
  });

  test('refuses an entry of more than bare columns, each with ASC or DESC at most, whichever entry it is', () => {
    ['COUNT(*) DESC', 'u.created_at', '`id`', '1', 'created_at + 1', 'name COLLATE utf8mb4_bin', 'id -- last', 'id,'].forEach((orderBy) => {
      assert.throws(() => readOrders([toEntry('id'), { value: 'broken', orderBy }]), {
        name: 'TypeError',
        message: `${SIGNATURE}: the sort entry "broken" orders by more than bare columns of the result, each with ASC or DESC at most: a cursor holds the value of each column`,
      }, orderBy);
    });
  });

  test('refuses a column of no field, of a field that may be null, and of one that is no string: a number, a boolean, a list or any value', () => {
    [
      ['updated_at', 'updatedAt'],
      ['nickname', 'nickname'],
      ['score', 'score'],
      ['is_active', 'isActive'],
      ['tags', 'tags'],
      ['anything', 'anything'],
    ].forEach(([column, field]) => {
      assert.throws(() => readOrders([toEntry(`${column} DESC, id`)]), {
        name: 'TypeError',
        message: `${SIGNATURE}: the sort entry "probe" orders by "${column}", and the cursor needs a field "${field}" of the schema that is a string and never null: text or a moment`,
      }, column);
    });
  });

  test('takes a column of an enum as text', () => {
    assert.deepEqual(readOrders([toEntry('status, id')]).get('probe').keys.map(({ kind }) => kind), ['text', 'text']);
  });

  test('refuses a text column whose field bounds its length neither by maxLength nor by an enum', () => {
    assert.throws(() => readOrders([toEntry('note, id')]), {
      name: 'TypeError',
      message: `${SIGNATURE}: the sort entry "probe" orders by "note", and the cursor needs a maxLength or an enum on the field "note": the longest text of each column must fit a cursor`,
    });
  });

  test('refuses an order whose longest texts could make a cursor past maxCursorLength: each character counted as a control character, an enum by its longest value whatever its maxLength', () => {
    function readTitled(title) {
      return readOrders([toEntry('title, id')], { ...PROPERTIES, title }).get('probe');
    }

    function isReadable(maxLength) {
      try {
        readTitled({ type: 'string', maxLength });

        return true;
      } catch (error) {
        assert.match(error.message, BOUND_REFUSAL);

        return false;
      }
    }

    function toWorstRow(titleLength) {
      return { ...ROW, id: CONTROL_CHARACTER.repeat(PROPERTIES.id.maxLength), title: CONTROL_CHARACTER.repeat(titleLength) };
    }

    const longest = Array.from({ length: 400 }, (unused, index) => index + 1).filter((maxLength) => isReadable(maxLength)).at(-1);
    const order = readTitled({ type: 'string', maxLength: longest });

    assert.ok(longest > 1 && longest < 255, String(longest));
    assert.ok(encodeCursor(order, toWorstRow(longest)).length <= PAGINATION.maxCursorLength);
    assert.throws(() => encodeCursor(order, toWorstRow(longest + 1)), { name: 'TypeError', message: BACKSTOP_REFUSAL });
    assert.throws(() => readTitled({ type: 'string', enum: ['short', CONTROL_CHARACTER.repeat(longest + 1)] }), { name: 'TypeError', message: BOUND_REFUSAL });
    assert.doesNotThrow(() => readTitled({ type: 'string', enum: ['short', CONTROL_CHARACTER.repeat(longest)] }));
    assert.throws(() => readTitled({ type: 'string', maxLength: 1, enum: [CONTROL_CHARACTER.repeat(longest + 1)] }), { name: 'TypeError', message: BOUND_REFUSAL });
    assert.doesNotThrow(() => readTitled({ type: 'string', maxLength: longest + 1, enum: ['short'] }));
    assert.doesNotThrow(() => readTitled({ type: 'string', maxLength: 0 }));
  });
});

describe('encodeCursor and decodeCursor', () => {
  test('give back the values of the columns of the row: a moment as the Date of its millisecond, text as it is', () => {
    const order = readOrder('name');
    const cursor = encodeCursor(order, { ...ROW, extra: 'unused' });

    assert.match(cursor, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeCursor(cursor, order), [ROW.name, ROW.birthDate, ROW.id]);
    assert.deepEqual(decodeCursor(encodeCursor(readOrder('newest'), ROW), readOrder('newest')), [ROW.createdAt, ROW.id]);
  });

  test('a cursor of one order is read by another of the same columns and directions, and refused by any other', () => {
    const cursor = encodeCursor(readOrder('newest'), ROW);

    assert.deepEqual(decodeCursor(cursor, readOrder('spaced')), [ROW.createdAt, ROW.id]);
    assert.throws(() => decodeCursor(cursor, readOrder('oldest')), isRefusal(cursor));
    assert.throws(() => decodeCursor(cursor, readOrder('name')), isRefusal(cursor));
  });

  test('refuses with VALIDATION_ERROR what encodeCursor() would not write for the order', () => {
    const order = readOrder('newest');
    const { tag } = order;
    const valid = encodeCursor(order, ROW);
    const texts = [
      'not a cursor',
      '',
      `${valid}=`,
      `${valid.slice(0, -1)}${valid.at(-1) === 'A' ? 'B' : 'A'}`,
      encodeBase64Url('{"tag":'),
      encodeBase64Url('{}'),
      writeCursor([tag, ROW.createdAt]),
      writeCursor([tag, ROW.createdAt, ROW.id, ROW.id]),
      writeCursor(['AAAAAAAA', ROW.createdAt, ROW.id]),
      writeCursor([tag, ROW.createdAt.toISOString(), ROW.id]),
      writeCursor([tag, ROW.createdAt, ROW.createdAt]),
      writeCursor([tag, ROW.createdAt, 7]),
      writeCursor([tag, ROW.createdAt, null]),
      writeCursor([tag, new Date(Number.NaN), ROW.id]),
      writeCursor([tag, new Date('+010000-01-01T00:00:00.000Z'), ROW.id]),
      writeCursor([tag, new Date('0999-12-31T23:59:59.999Z'), ROW.id]),
      writeCursor([tag, [ROW.createdAt], ROW.id]),
    ];

    texts.forEach((text) => {
      assert.throws(() => decodeCursor(text, order), isRefusal(text), text);
    });
  });

  test('requires the row to hold each column of the order as its kind: a moment as a Date, text as a string, never null', () => {
    const order = readOrder('newest');

    [
      [{ ...ROW, createdAt: null }, 'createdAt', 'a Date'],
      [{ ...ROW, createdAt: ROW.createdAt.toISOString() }, 'createdAt', 'a Date'],
      [{ ...ROW, id: undefined }, 'id', 'a string'],
      [{ ...ROW, id: 7 }, 'id', 'a string'],
    ].forEach(([row, field, kind]) => {
      assert.throws(() => encodeCursor(order, row), {
        name: 'TypeError',
        message: `encodeCursor(order, row) requires "${field}" of the row to be ${kind}: select the column the order names, never null`,
      }, field);
    });
    assert.throws(() => encodeCursor(order, null), { name: 'TypeError', message: 'encodeCursor(order, row) requires the row the page ends with' });
  });

  test('refuses to write a cursor longer than the query field takes from a text its field does not allow, and names the bound, not the values', () => {
    const order = readOrders([toEntry('name, id')]).get('probe');
    const longest = CONTROL_CHARACTER.repeat(PROPERTIES.name.maxLength);
    const tooLong = 'a'.repeat(1600);

    assert.ok(encodeCursor(order, { ...ROW, name: longest }).length <= PAGINATION.maxCursorLength);
    assert.throws(() => encodeCursor(order, { ...ROW, name: tooLong }), (error) => {
      assert.equal(error.name, 'TypeError');
      assert.match(error.message, BACKSTOP_REFUSAL);
      assert.ok(!error.message.includes(tooLong));

      return true;
    });
  });
});

describe('buildKeysetCondition', () => {
  test('writes the rows past the cursor in the order of the page, as the expanded OR of its columns, each value once in the binding', () => {
    const values = [ROW.createdAt, ROW.id];

    assert.deepEqual(buildKeysetCondition(readOrder('newest'), values), {
      condition: `created_at < :${CURSOR_BINDING_PREFIX}0 OR (created_at = :${CURSOR_BINDING_PREFIX}0 AND id < :${CURSOR_BINDING_PREFIX}1)`,
      binding: { [`${CURSOR_BINDING_PREFIX}0`]: ROW.createdAt, [`${CURSOR_BINDING_PREFIX}1`]: ROW.id },
    });
    assert.equal(
      buildKeysetCondition(readOrder('oldest'), values).condition,
      'created_at > :pagination_cursor_0 OR (created_at = :pagination_cursor_0 AND id > :pagination_cursor_1)',
    );
  });

  test('turns each column by its own direction, and compares a single column alone', () => {
    assert.equal(
      buildKeysetCondition(readOrder('name'), [ROW.name, ROW.birthDate, ROW.id]).condition,
      'name > :pagination_cursor_0 OR (name = :pagination_cursor_0 AND birth_date < :pagination_cursor_1) OR (name = :pagination_cursor_0 AND birth_date = :pagination_cursor_1 AND id > :pagination_cursor_2)',
    );
    assert.deepEqual(buildKeysetCondition(readOrders([toEntry('id DESC')]).get('probe'), [ROW.id]), {
      condition: 'id < :pagination_cursor_0',
      binding: { pagination_cursor_0: ROW.id },
    });
  });

  test('requires a value for each column of the order', () => {
    [null, [], [ROW.createdAt], [ROW.createdAt, ROW.id, ROW.id]].forEach((values) => {
      assert.throws(() => buildKeysetCondition(readOrder('newest'), values), {
        name: 'TypeError',
        message: 'buildKeysetCondition(order, values) requires a value for each column of the order, as decodeCursor() gives them',
      });
    });
  });
});
