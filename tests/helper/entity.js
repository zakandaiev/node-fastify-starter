import {
  assertFitsVarchar,
  findIndexTable,
  readCheckedList,
  readIndexColumns,
  readVarcharLength,
} from '#root/tests/helper/migration.js';
import { camelToSnakeKey, snakeToCamelKey } from '#utils/case.js';
import { UUID_REGEXP } from '#utils/id.js';
import { compact, pick } from '#utils/object.js';
import { isArray, isNonEmptyString } from '#utils/type.js';
import assert from 'node:assert/strict';

const NULLABLE = 'YES';
const UNIQUE = 'YES';
const NULL_TYPE = 'null';

const TYPES = Object.freeze({
  uuid: { type: 'string', pattern: UUID_REGEXP.source },
  'datetime(3)': { type: 'string', format: 'date-time-utc' },
  'tinyint(1)': { type: 'boolean' },
});

function describeType(cells) {
  return Object.hasOwn(TYPES, cells.type)
    ? TYPES[cells.type]
    : { type: 'string', maxLength: readVarcharLength(cells) };
}

export function describeColumn(cells, check) {
  const { maxLength, ...described } = describeType(cells);
  const values = readCheckedList(check);
  const type = cells.nullable === NULLABLE
    ? [described.type, NULL_TYPE]
    : described.type;

  if (values) {
    assertFitsVarchar(values, cells);

    return { ...described, type, enum: values };
  }

  return compact({ ...described, type, maxLength });
}

function describeCodeList(property, cells) {
  const { maxLength, ...described } = describeColumn(cells);

  assertFitsVarchar(property.enum.filter((value) => value !== null), cells);

  return described;
}

export function assertDescribes(properties, table) {
  assert.deepEqual(Object.keys(properties), table.columnOrder.map((column) => snakeToCamelKey(column)));

  table.columnOrder.forEach((column) => {
    const property = properties[snakeToCamelKey(column)];
    const check = table.checks[column];
    const expected = check === undefined && isArray(property.enum)
      ? describeCodeList(property, table.columns[column])
      : describeColumn(table.columns[column], check);

    assert.deepEqual(pick(property, Object.keys(expected)), expected, column);
    assert.ok(isNonEmptyString(property.description), `${column} has no description`);
  });
}

export function assertDescribesTable(properties, table, untoldColumns) {
  const columnOrder = table.columnOrder.filter((column) => !untoldColumns.includes(column));

  assert.deepEqual([...Object.keys(properties).map((key) => camelToSnakeKey(key)), ...untoldColumns].toSorted(), table.columnOrder.toSorted());
  assertDescribes(properties, { ...table, columnOrder });
}

export function assertUniqueIndexes(unique, tables) {
  Object.entries(unique).forEach(([name, field]) => {
    const table = findIndexTable(tables, name);

    assert.ok(table, `No table has the index ${name} its name tells`);

    const index = tables[table].indexes[name];

    assert.equal(index.unique, UNIQUE, name);

    const columns = readIndexColumns(index.columns);

    assert.ok(columns.includes(camelToSnakeKey(field)), `${name} is not on the column of ${field}`);
  });
}
