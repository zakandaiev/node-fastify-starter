import { SQL_RESERVED_WORDS } from '#enums/sql-reserved-word.js';
import { connectAdmin, createTestDb } from '#root/tests/helper/db.js';
import { mapSeries } from '#utils/async.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const NAME_REGEXP = /^[A-Z][A-Z0-9_]*$/;
const PARSE_ERROR_CODE = 'ER_PARSE_ERROR';
const KEYWORDS_SQL = 'SELECT WORD AS word FROM information_schema.KEYWORDS';

const testDb = await createTestDb();

// PREPARE parses the statement and runs nothing: a word the parser refuses as the name of a table is reserved.
async function isReserved(connection, word) {
  try {
    await connection.query(`PREPARE probe FROM 'CREATE TABLE ${word} (id INT)'`);

    return false;
  } catch (error) {
    if (error.code === PARSE_ERROR_CODE) {
      return true;
    }

    throw error;
  }
}

// A release may free a word, as 12.3.4 freed ROW_NUMBER and TO_DATE: one the list holds over is a name refused for
// nothing, one it misses a table that does not parse.
describe('SQL_RESERVED_WORDS', { skip: testDb.skip }, () => {
  test('holds each keyword of the server that the parser refuses as the name of a table', async (t) => {
    const connection = await connectAdmin(testDb.env);

    t.after(() => connection.end());
    await connection.query(`USE ${testDb.name}`);

    const [rows] = await connection.query(KEYWORDS_SQL);
    const words = rows.map(({ word }) => word).filter((word) => NAME_REGEXP.test(word));
    const reserved = await mapSeries(words, (word) => isReserved(connection, word));

    assert.deepEqual(words.filter((word, index) => reserved[index] && !SQL_RESERVED_WORDS.includes(word)), []);
  });
});
