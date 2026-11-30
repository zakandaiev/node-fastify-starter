import { readStructure } from '#core/db/structure.js';
import { STORAGE_KEY_MAX_LENGTH } from '#core/storage/key.js';
import { COLLATION } from '#enums/collation.js';
import { STORAGE_KEY_COLUMNS, TABLE, TABLE_DEPENDENTS } from '#enums/table.js';
import { createTestDb } from '#root/tests/helper/db.js';
import { bindMigrator, listTableNames, readVarcharLength } from '#root/tests/helper/migration.js';
import { unique } from '#utils/array.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const MIGRATIONS_TABLE = '_migrations';

// The rules by which the server changes the rows of a key itself when the row they reference goes or changes.
const CHANGING_RULES = Object.freeze(['CASCADE', 'SET NULL']);
const REFERENCE_SEPARATOR = ', ';
const NAME_SEPARATOR = '.';
const INDEX_COLUMN_REGEXP = /^\w+/;

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

function isChanging(foreignKey) {
  return CHANGING_RULES.includes(foreignKey.onDelete) || CHANGING_RULES.includes(foreignKey.onUpdate);
}

// readStructure() spells a reference inside the database as <table>.<column>, one for each column of the key.
function readReferencedTable(foreignKey) {
  const [first] = foreignKey.references.split(REFERENCE_SEPARATOR);

  return first.slice(0, first.lastIndexOf(NAME_SEPARATOR));
}

function readDependents(tables) {
  const pairs = Object.entries(tables).flatMap(([table, { foreignKeys }]) => Object.values(foreignKeys)
    .filter((foreignKey) => isChanging(foreignKey))
    .map((foreignKey) => [readReferencedTable(foreignKey), table]));

  return Object.fromEntries(Object.entries(Object.groupBy(pairs, ([referenced]) => referenced))
    .map(([referenced, grouped]) => [referenced, unique(grouped.map(([, table]) => table)).toSorted()]));
}

// readStructure() spells the columns of an index as "avatar_key, id", a part with a prefix or DESC after its name.
function isFirstInIndex(indexes, column) {
  return Object.values(indexes).some((index) => INDEX_COLUMN_REGEXP.exec(index.columns)[0] === column);
}

describe('TABLE', { skip: testDb.skip }, () => {
  test('names exactly the tables the migrations of the repository create, the table of the migrator aside: .cache() of a query takes no other name', async () => {
    await up();

    const names = (await listTableNames(testDb)).filter((name) => name !== MIGRATIONS_TABLE);

    assert.deepEqual(names, Object.values(TABLE).toSorted());
  });
});

describe('TABLE_DEPENDENTS', { skip: testDb.skip }, () => {
  test('names for each table exactly the tables whose foreign keys reference it with CASCADE or SET NULL, on delete or on update, as the migrations of the repository create them: none missing, none extra', async () => {
    await up();

    const { tables } = await testDb.run(() => readStructure(testDb.name));
    const named = Object.fromEntries(Object.entries(TABLE_DEPENDENTS).map(([table, dependents]) => [table, dependents.toSorted()]));

    assert.deepEqual(named, readDependents(tables));
  });
});

describe('STORAGE_KEY_COLUMNS', { skip: testDb.skip }, () => {
  test('names only columns the migrations of the repository create, each a varchar the longest key fits, compared byte by byte, and each first in an index: the cleanup asks which keys of a batch a row still names', async () => {
    await up();

    const { tables } = await testDb.run(() => readStructure(testDb.name));
    const columns = Object.entries(STORAGE_KEY_COLUMNS).flatMap(([table, names]) => names.map((column) => [table, column]));

    columns.forEach(([table, column]) => {
      const name = `${table}.${column}`;
      const cells = tables[table]?.columns[column];

      assert.ok(cells, `The migrations create no column ${name}`);
      assert.ok(readVarcharLength(cells) >= STORAGE_KEY_MAX_LENGTH, `${name} is shorter than a key of the storage`);
      assert.equal(cells.collation, COLLATION.MACHINE, name);
      assert.ok(isFirstInIndex(tables[table].indexes, column), `No index of ${table} starts with ${column}`);
    });
  });
});
