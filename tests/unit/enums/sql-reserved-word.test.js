import { SQL_RESERVED_WORDS } from '#enums/sql-reserved-word.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const WORD_REGEXP = /^[A-Z][A-Z0-9_]*$/;

// Plurals a module could be named, which MariaDB reserves, and names it leaves free, the tables of the core among them.
const RESERVED_PLURALS = Object.freeze(['DATABASES', 'KEYS', 'LINES', 'READS', 'ROWS', 'SCHEMAS', 'VALUES']);
const FREE_NAMES = Object.freeze(['GROUPS', 'OPTIONS', 'SESSIONS', 'TABLES', 'TASKS', 'USERS', 'WINDOW', 'WINDOWS']);

describe('SQL_RESERVED_WORDS', () => {
  test('holds the plurals MariaDB reserves, and none of the names it leaves free to a table', () => {
    assert.deepEqual(RESERVED_PLURALS.filter((word) => !SQL_RESERVED_WORDS.includes(word)), []);
    assert.deepEqual(FREE_NAMES.filter((word) => SQL_RESERVED_WORDS.includes(word)), []);
  });

  test('is frozen and sorted, each word once and in upper case', () => {
    assert.ok(Object.isFrozen(SQL_RESERVED_WORDS));
    assert.deepEqual(SQL_RESERVED_WORDS, SQL_RESERVED_WORDS.toSorted());
    assert.equal(new Set(SQL_RESERVED_WORDS).size, SQL_RESERVED_WORDS.length);
    assert.deepEqual(SQL_RESERVED_WORDS.filter((word) => !WORD_REGEXP.test(word)), []);
  });
});
