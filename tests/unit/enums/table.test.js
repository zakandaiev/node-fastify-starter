import { STORAGE_KEY_COLUMNS, TABLE, TABLE_DEPENDENTS } from '#enums/table.js';
import { isDeepFrozen } from '#root/tests/helper/object.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const SNAKE_CASE_REGEXP = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

const CORE_TABLES = Object.freeze({
  USERS: 'users',
  USER_IDENTITIES: 'user_identities',
  GROUPS: 'groups',
  GROUP_SCOPES: 'group_scopes',
  USER_GROUPS: 'user_groups',
  AUDIT_LOGS: 'audit_logs',
  SESSIONS: 'sessions',
  NOTIFICATIONS: 'notifications',
  TASKS: 'tasks',
  JOB_RUNS: 'job_runs',
  VERIFICATION_CODES: 'verification_codes',
  SIGN_IN_CODES: 'sign_in_codes',
  API_KEYS: 'api_keys',
  API_KEY_SCOPES: 'api_key_scopes',
  PUSH_SUBSCRIPTIONS: 'push_subscriptions',
  PROVIDER_TOKENS: 'provider_tokens',
});

// Sorted: partialDeepStrictEqual takes a list in its order, and the test sorts each list of TABLE_DEPENDENTS.
const CORE_DEPENDENTS = Object.freeze({
  [TABLE.USERS]: [
    TABLE.API_KEYS,
    TABLE.NOTIFICATIONS,
    TABLE.PUSH_SUBSCRIPTIONS,
    TABLE.SESSIONS,
    TABLE.SIGN_IN_CODES,
    TABLE.TASKS,
    TABLE.USER_GROUPS,
    TABLE.USER_IDENTITIES,
    TABLE.VERIFICATION_CODES,
  ],
  [TABLE.GROUPS]: [TABLE.GROUP_SCOPES, TABLE.USER_GROUPS],
  [TABLE.API_KEYS]: [TABLE.API_KEY_SCOPES],
  [TABLE.SESSIONS]: [TABLE.PUSH_SUBSCRIPTIONS],
  [TABLE.USER_IDENTITIES]: [TABLE.PROVIDER_TOKENS],
});

describe('TABLE', () => {
  test('names the tables of the core, as the migrations of the core create them', () => {
    assert.partialDeepStrictEqual(TABLE, CORE_TABLES);
    assert.ok(Object.isFrozen(TABLE));
  });

  test('every value is a name in snake_case, and every name is its value in upper case', () => {
    Object.entries(TABLE).forEach(([name, table]) => {
      assert.match(table, SNAKE_CASE_REGEXP);
      assert.equal(name, table.toUpperCase());
    });
  });
});

describe('TABLE_DEPENDENTS', () => {
  test('names for users, for groups, for API keys, for sessions and for identities the tables of the core whose rows a delete of theirs changes through a foreign key', () => {
    Object.entries(CORE_DEPENDENTS).forEach(([table, dependents]) => {
      assert.partialDeepStrictEqual(TABLE_DEPENDENTS[table]?.toSorted(), dependents, table);
    });
  });

  test('never names audit_logs for users or for API keys: a record keeps the actor of a deleted user and the key it acted by', () => {
    [TABLE.USERS, TABLE.API_KEYS].forEach((table) => assert.ok(!TABLE_DEPENDENTS[table].includes(TABLE.AUDIT_LOGS), table));
  });

  test('is frozen, and so is each list of it: a write elsewhere must not change what every later write bumps', () => {
    assert.ok(isDeepFrozen(TABLE_DEPENDENTS));
  });

  test('names only tables of TABLE, as a key and in a list, and each list holds a table once and at least one', () => {
    const tables = Object.values(TABLE);

    Object.entries(TABLE_DEPENDENTS).forEach(([table, dependents]) => {
      assert.ok(tables.includes(table), table);
      assert.ok(dependents.length > 0, table);
      assert.ok(dependents.every((dependent) => tables.includes(dependent)), table);
      assert.equal(new Set(dependents).size, dependents.length, table);
    });
  });
});

describe('STORAGE_KEY_COLUMNS', () => {
  test('names the avatar of a user, the column of the core, as a key of the upload storage', () => {
    assert.partialDeepStrictEqual(STORAGE_KEY_COLUMNS, { [TABLE.USERS]: ['avatar_key'] });
  });

  test('is frozen, and so is each list of it: a column taken out of it at run time would have the cleanup delete the files it names', () => {
    assert.ok(isDeepFrozen(STORAGE_KEY_COLUMNS));
  });

  test('names only tables of TABLE, and for each at least one column in snake_case, each once', () => {
    const tables = Object.values(TABLE);

    Object.entries(STORAGE_KEY_COLUMNS).forEach(([table, columns]) => {
      assert.ok(tables.includes(table), table);
      assert.ok(columns.length > 0, table);
      columns.forEach((column) => assert.match(column, SNAKE_CASE_REGEXP));
      assert.equal(new Set(columns).size, columns.length, table);
    });
  });
});
