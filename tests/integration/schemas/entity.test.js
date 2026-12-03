import { readStructure } from '#core/db/structure.js';
import { createTestDb } from '#root/tests/helper/db.js';
import {
  assertFitsVarchar,
  bindMigrator,
  readCheckedList,
  readVarcharLength,
} from '#root/tests/helper/migration.js';
import { properties as apiKeyProperties } from '#schemas/entity/api-key.js';
import { properties as groupProperties, unique as groupUnique } from '#schemas/entity/group.js';
import { properties as notificationProperties } from '#schemas/entity/notification.js';
import { properties as sessionProperties } from '#schemas/entity/session.js';
import { properties as userProperties, unique as userUnique } from '#schemas/entity/user.js';
import { camelToSnakeKey, snakeToCamelKey } from '#utils/case.js';
import { UUID_REGEXP } from '#utils/id.js';
import { compact, omit, pick } from '#utils/object.js';
import { isArray, isNonEmptyString } from '#utils/type.js';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const NULLABLE = 'YES';
const UNIQUE = 'YES';
const NULL_TYPE = 'null';

const INDEX_PART_SEPARATOR = ', ';
const INDEX_COLUMN_REGEXP = /^\w+/;

const SESSION_COMPUTED_FIELDS = Object.freeze(['isCurrent']);
const SESSION_UNTOLD_COLUMNS = Object.freeze(['user_id', 'refresh_token_hash', 'revoked_at', 'created_at', 'updated_at']);

// The API gives the URL the storage makes of the key in avatar_key, never the key itself; the chat of Telegram and the deep
// link that links one never leave the server.
const USER_COMPUTED_FIELDS = Object.freeze(['avatarUrl']);
const USER_UNTOLD_COLUMNS = Object.freeze(['telegram_chat_id', 'telegram_link_hash', 'telegram_link_expires_at', 'avatar_key']);

// The rows of group_scopes, gathered by the repository: no column of groups holds them.
const GROUP_COMPUTED_FIELDS = Object.freeze(['scopes']);

// The rows of api_key_scopes, and the key itself, told once by its creation: the table keeps its hash alone.
const API_KEY_COMPUTED_FIELDS = Object.freeze(['scopes', 'key']);
const API_KEY_UNTOLD_COLUMNS = Object.freeze(['user_id', 'key_hash', 'updated_at']);

// The message is rendered from the payload at each read, and the flag tells read_at: no column holds them. The other
// columns are the outbox and the delivery, which the worker and the reports of the providers write and the inbox never
// tells.
const NOTIFICATION_COMPUTED_FIELDS = Object.freeze(['title', 'body', 'url', 'isRead']);
const NOTIFICATION_UNTOLD_COLUMNS = Object.freeze([
  'user_id',
  'channel',
  'provider',
  'provider_message_id',
  'payload',
  'dedup_key',
  'status',
  'attempts',
  'next_attempt_at',
  'claim_token',
  'sent_at',
  'delivered_at',
  'undelivered_at',
  'last_error',
  'updated_at',
]);

// What a type of a column says of its property, in the words of JSON Schema: any other than a varchar has to be added.
const TYPES = Object.freeze({
  uuid: { type: 'string', pattern: UUID_REGEXP.source },
  'datetime(3)': { type: 'string', format: 'date-time-utc' },
  'tinyint(1)': { type: 'boolean' },
});

const testDb = await createTestDb();
const { up } = bindMigrator(testDb);

function describeType(cells) {
  return Object.hasOwn(TYPES, cells.type)
    ? TYPES[cells.type]
    : { type: 'string', maxLength: readVarcharLength(cells) };
}

// A list of values says more than a length: each of them has to fit the column, the schema names the list alone.
function describeColumn(cells, check) {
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

// A list the code owns, such as the languages of the notifications, has no check in the table: the schema names it, and
// each of its values has to fit the column.
function describeCodeList(property, cells) {
  const { maxLength, ...described } = describeColumn(cells);

  assertFitsVarchar(property.enum.filter((value) => value !== null), cells);

  return described;
}

// The schema may say more than the column, such as the format of an email, never less or something else.
function assertDescribes(properties, table) {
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

// The database names the index a duplicate broke, and unique turns that name into the field of the API.
function assertUniqueIndexes(unique, table) {
  Object.entries(unique).forEach(([name, field]) => {
    const index = table.indexes[name];

    assert.ok(index, `The table has no index ${name}`);
    assert.equal(index.unique, UNIQUE, name);

    const columns = index.columns.split(INDEX_PART_SEPARATOR).map((part) => INDEX_COLUMN_REGEXP.exec(part)[0]);

    assert.ok(columns.includes(camelToSnakeKey(field)), `${name} is not on the column of ${field}`);
  });
}

describe('the entity schemas', { skip: testDb.skip }, () => {
  let tables;

  before(async () => {
    await up();

    ({ tables } = await testDb.run(() => readStructure(testDb.name)));
  });

  test('describe a user as the table users holds one: a property for every column, in its order, with its type, its NULL, its length and the values its check allows, the languages of the code each within the length of its column, but for the key of the avatar, told as the URL made of it, and the chat of Telegram and its deep link, told not at all', () => {
    const { users } = tables;
    const described = omit(userProperties, USER_COMPUTED_FIELDS);
    const columnOrder = users.columnOrder.filter((column) => !USER_UNTOLD_COLUMNS.includes(column));

    assert.deepEqual([...Object.keys(described).map((key) => camelToSnakeKey(key)), ...USER_UNTOLD_COLUMNS].toSorted(), users.columnOrder.toSorted());
    assertDescribes(described, { ...users, columnOrder });
    assert.deepEqual(pick(userProperties.avatarUrl, ['type']), pick(describeColumn(users.columns.avatar_key, users.checks.avatar_key), ['type']));
  });

  test('describe a group as the table groups holds one, but for its scopes, which no column of it holds', () => {
    assertDescribes(omit(groupProperties, GROUP_COMPUTED_FIELDS), tables.groups);
  });

  test('describe a scope of a group as the column scope of group_scopes holds one: a text that is never NULL, each code of the catalog within its length', () => {
    const { group_scopes: groupScopes } = tables;
    const column = describeColumn(groupScopes.columns.scope, groupScopes.checks.scope);
    const { items } = groupProperties.scopes;

    assert.deepEqual(pick(items, ['type']), pick(column, ['type']));
    assert.deepEqual(items.enum.filter((code) => code.length > column.maxLength), []);
  });

  test('describe a session by the columns of the table sessions the API tells of: all but the user, the hash of the refresh token, the end and the timestamps', () => {
    const { sessions } = tables;
    const described = omit(sessionProperties, SESSION_COMPUTED_FIELDS);
    const columnOrder = Object.keys(described).map((key) => camelToSnakeKey(key));

    assert.deepEqual([...columnOrder, ...SESSION_UNTOLD_COLUMNS].toSorted(), sessions.columnOrder.toSorted());
    assertDescribes(described, { ...sessions, columnOrder });
  });

  test('describe a notification by the columns of the table notifications the API tells of: its id, its type, each type of the code within the length of its column, and its moments; the message and the flag of read_at are rendered, and the columns of the outbox are none of its fields', () => {
    const { notifications } = tables;
    const described = omit(notificationProperties, NOTIFICATION_COMPUTED_FIELDS);
    const columnOrder = Object.keys(described).map((key) => camelToSnakeKey(key));

    assert.deepEqual([...columnOrder, ...NOTIFICATION_UNTOLD_COLUMNS].toSorted(), notifications.columnOrder.toSorted());
    assertDescribes(described, { ...notifications, columnOrder });
  });

  test('describe an API key by the columns of the table api_keys the API tells of: all but the user, the hash of the key and updated_at; its scopes and the key itself are no columns of it', () => {
    const { api_keys: keys } = tables;
    const described = omit(apiKeyProperties, API_KEY_COMPUTED_FIELDS);
    const columnOrder = Object.keys(described).map((key) => camelToSnakeKey(key));

    assert.deepEqual([...columnOrder, ...API_KEY_UNTOLD_COLUMNS].toSorted(), keys.columnOrder.toSorted());
    assertDescribes(described, { ...keys, columnOrder });
  });

  test('describe a scope of an API key as the column scope of api_key_scopes holds one: a text that is never NULL, each action of the catalog within its length', () => {
    const { api_key_scopes: keyScopes } = tables;
    const column = describeColumn(keyScopes.columns.scope, keyScopes.checks.scope);
    const { items } = apiKeyProperties.scopes;

    assert.deepEqual(pick(items, ['type']), pick(column, ['type']));
    assert.deepEqual(items.enum.filter((code) => code.length > column.maxLength), []);
  });

  test('name in unique the unique indexes of their tables, each on the column of the field a duplicate is reported on', () => {
    assertUniqueIndexes(userUnique, tables.users);
    assertUniqueIndexes(groupUnique, tables.groups);
  });
});
